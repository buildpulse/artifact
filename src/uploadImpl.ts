import * as core from "@actions/core";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { artifactId, artifactKey, RunRef } from "./naming";
import { expiresAt, resolveRetention, RETENTION_TAG } from "./retention";
import { findFilesToUpload } from "./search";
import { explainS3Error, openStorage, runPageUrl, Storage } from "./storage";
import { zipFiles } from "./zip";

type IfNoFiles = "warn" | "error" | "ignore";

/** Above this an artifact goes up in parallel 16 MiB parts. */
const SINGLE_PUT_MAX = 64 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;

export interface UploadInputs {
    name: string;
    path: string;
    ifNoFilesFound: IfNoFiles;
    retentionDays: string;
    compressionLevel: number;
    overwrite: boolean;
    includeHiddenFiles: boolean;
}

function bool(name: string, dflt: boolean): boolean {
    const v = core.getInput(name).trim().toLowerCase();
    if (!v) return dflt;
    return v === "true";
}

export function readInputs(): UploadInputs {
    const ifNo = (core.getInput("if-no-files-found").trim() || "warn") as IfNoFiles;
    if (!["warn", "error", "ignore"].includes(ifNo)) {
        throw new Error(`if-no-files-found must be warn, error or ignore, got ${ifNo}`);
    }
    const levelRaw = core.getInput("compression-level").trim() || "6";
    const level = Number(levelRaw);
    if (!Number.isInteger(level) || level < 0 || level > 9) {
        throw new Error(`compression-level must be 0 to 9, got ${levelRaw}`);
    }
    return {
        name: core.getInput("name").trim() || "artifact",
        path: core.getInput("path", { required: true }),
        ifNoFilesFound: ifNo,
        retentionDays: core.getInput("retention-days"),
        compressionLevel: level,
        overwrite: bool("overwrite", false),
        includeHiddenFiles: bool("include-hidden-files", false)
    };
}

export function currentRun(namespace: string): RunRef {
    return {
        namespace,
        repository: process.env.GITHUB_REPOSITORY || "",
        runId: process.env.GITHUB_RUN_ID || ""
    };
}

async function exists(s: Storage, key: string): Promise<boolean> {
    try {
        await s.client.send(new HeadObjectCommand({ Bucket: s.bucket, Key: key }));
        return true;
    } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404) {
            return false;
        }
        throw explainS3Error(err, "Checking for an existing artifact");
    }
}

export async function runUpload(inputs: UploadInputs, storage?: Storage): Promise<void> {
    const retention = resolveRetention(inputs.retentionDays);
    if (retention.capped) {
        core.warning(`retention-days above 90 is not supported; keeping this artifact for 90 days`);
    }

    const { files, root } = await findFilesToUpload(inputs.path, inputs.includeHiddenFiles);
    if (files.length === 0) {
        const msg = `No files were found with the provided path: ${inputs.path}. No artifacts will be uploaded.`;
        if (inputs.ifNoFilesFound === "error") {
            throw new Error(msg);
        }
        if (inputs.ifNoFilesFound === "warn") {
            core.warning(msg);
        } else {
            core.info(msg);
        }
        return;
    }
    core.info(`${files.length} file(s) to upload from ${root}`);

    const s = storage ?? openStorage();
    const run = currentRun(s.namespace);
    const key = artifactKey(run, inputs.name);

    if (!inputs.overwrite && (await exists(s, key))) {
        throw new Error(
            `An artifact named "${inputs.name}" already exists in this workflow run. ` +
                "Use a different name, or set overwrite: true to replace it."
        );
    }

    const tmp = await fs.promises.mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "bp-artifact-"));
    const zipPath = path.join(tmp, "artifact.zip");
    try {
        const z = await zipFiles(files, root, zipPath, inputs.compressionLevel);
        core.info(`Zipped ${z.fileCount} file(s): ${z.size} bytes, sha256:${z.digest}`);

        const created = new Date();
        const metadata: Record<string, string> = {
            "bp-name": encodeURIComponent(inputs.name),
            "bp-digest": z.digest,
            "bp-files": String(z.fileCount),
            "bp-retention-days": String(retention.days),
            "bp-expires-at": expiresAt(created, retention.days).toISOString(),
            "bp-run-attempt": process.env.GITHUB_RUN_ATTEMPT || "",
            "bp-job": process.env.GITHUB_JOB || "",
            "bp-workflow": encodeURIComponent(process.env.GITHUB_WORKFLOW || ""),
            "bp-sha": process.env.GITHUB_SHA || "",
            "bp-ref": encodeURIComponent(process.env.GITHUB_REF || "")
        };
        const params = {
            Bucket: s.bucket,
            Key: key,
            ContentType: "application/zip",
            Metadata: metadata,
            Tagging: `${RETENTION_TAG}=${retention.tier}`
        };
        try {
            if (z.size <= SINGLE_PUT_MAX) {
                // One request, and S3 checks the body against our digest before
                // it stores anything.
                await s.client.send(
                    new PutObjectCommand({
                        ...params,
                        Body: fs.createReadStream(zipPath),
                        ContentLength: z.size,
                        ChecksumSHA256: Buffer.from(z.digest, "hex").toString("base64")
                    })
                );
            } else {
                await new Upload({
                    client: s.client,
                    params: { ...params, Body: fs.createReadStream(zipPath), ChecksumAlgorithm: "SHA256" },
                    queueSize: 4,
                    partSize: PART_SIZE
                }).done();
            }
        } catch (err) {
            throw explainS3Error(err, `Uploading artifact "${inputs.name}"`);
        }

        const id = artifactId(key);
        const url = runPageUrl(s.bucket, run.repository, run.runId);
        core.setOutput("artifact-id", id);
        core.setOutput("artifact-url", url);
        core.setOutput("artifact-digest", z.digest);
        core.info(`Artifact "${inputs.name}" uploaded (id ${id}), kept for ${retention.days} day(s): ${url}`);
    } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
    }
}
