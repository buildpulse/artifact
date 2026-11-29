import * as core from "@actions/core";
import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import * as fs from "fs";
import { minimatch } from "minimatch";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

import { artifactId, artifactKey, nameFromKey, RunRef, runPrefix } from "./naming";
import { explainS3Error, openStorage, Storage } from "./storage";
import { sha256File, unzipTo } from "./zip";

export interface DownloadInputs {
    name: string;
    artifactIds: string[];
    path: string;
    pattern: string;
    mergeMultiple: boolean;
    repository: string;
    runId: string;
}

export function readInputs(): DownloadInputs {
    const ids = core
        .getInput("artifact-ids")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
    const name = core.getInput("name").trim();
    if (name && ids.length) {
        throw new Error("Set either name or artifact-ids, not both");
    }
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    const p = core.getInput("path").trim();
    const resolved = p ? path.resolve(workspace, p.replace(/^~(?=$|\/)/, os.homedir())) : workspace;
    if (core.getInput("github-token").trim()) {
        core.info(
            "github-token is not needed: BuildPulse storage gives every job of your organization access to its artifacts"
        );
    }
    return {
        name,
        artifactIds: ids,
        path: resolved,
        pattern: core.getInput("pattern").trim(),
        mergeMultiple: core.getInput("merge-multiple").trim().toLowerCase() === "true",
        repository: core.getInput("repository").trim() || process.env.GITHUB_REPOSITORY || "",
        runId: core.getInput("run-id").trim() || process.env.GITHUB_RUN_ID || ""
    };
}

interface Listed {
    name: string;
    key: string;
    id: string;
}

async function listRun(s: Storage, ref: RunRef): Promise<Listed[]> {
    const prefix = runPrefix(ref);
    const out: Listed[] = [];
    let token: string | undefined;
    do {
        let page;
        try {
            page = await s.client.send(
                new ListObjectsV2Command({ Bucket: s.bucket, Prefix: prefix, ContinuationToken: token })
            );
        } catch (err) {
            throw explainS3Error(err, "Listing artifacts");
        }
        for (const o of page.Contents ?? []) {
            const name = o.Key ? nameFromKey(prefix, o.Key) : undefined;
            if (name && o.Key) {
                out.push({ name, key: o.Key, id: artifactId(o.Key) });
            }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
}

class NotFound extends Error {}

async function fetchOne(s: Storage, key: string, name: string, dest: string): Promise<number> {
    const tmp = await fs.promises.mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "bp-artifact-"));
    const zipPath = path.join(tmp, "artifact.zip");
    try {
        let res;
        try {
            res = await s.client.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }));
        } catch (err) {
            const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
            if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
                throw new NotFound(`Artifact not found: ${name}`);
            }
            throw explainS3Error(err, `Downloading artifact "${name}"`);
        }
        const meta = res.Metadata ?? {};
        const expires = meta["bp-expires-at"] ? new Date(meta["bp-expires-at"]) : undefined;
        if (expires && expires.getTime() < Date.now()) {
            (res.Body as Readable | undefined)?.destroy?.();
            throw new NotFound(`Artifact "${name}" expired on ${expires.toISOString()}`);
        }
        await pipeline(res.Body as Readable, fs.createWriteStream(zipPath));
        const want = meta["bp-digest"];
        if (want) {
            const got = await sha256File(zipPath);
            if (got !== want) {
                throw new Error(`Artifact "${name}" failed its integrity check: expected sha256 ${want}, got ${got}`);
            }
        }
        const n = await unzipTo(zipPath, dest);
        core.info(`Artifact "${name}": ${n} file(s) extracted to ${dest}`);
        return n;
    } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
    }
}

export async function runDownload(inputs: DownloadInputs, storage?: Storage): Promise<void> {
    const s = storage ?? openStorage();
    const ref: RunRef = { namespace: s.namespace, repository: inputs.repository, runId: inputs.runId };

    if (inputs.name) {
        await fetchOne(s, artifactKey(ref, inputs.name), inputs.name, inputs.path);
        core.setOutput("download-path", inputs.path);
        return;
    }

    let all = await listRun(s, ref);
    if (inputs.artifactIds.length) {
        const missing = inputs.artifactIds.filter(id => !all.some(a => a.id === id));
        if (missing.length) {
            throw new Error(`Artifact(s) not found in run ${ref.runId}: ${missing.join(", ")}`);
        }
        all = all.filter(a => inputs.artifactIds.includes(a.id));
    }
    if (inputs.pattern) {
        all = all.filter(a => minimatch(a.name, inputs.pattern));
    }
    if (all.length === 0) {
        core.info("No artifacts found to download");
        core.setOutput("download-path", inputs.path);
        return;
    }
    core.info(`Downloading ${all.length} artifact(s)`);
    let skipped = 0;
    for (const a of all) {
        const dest = inputs.mergeMultiple ? inputs.path : path.join(inputs.path, a.name);
        try {
            await fetchOne(s, a.key, a.name, dest);
        } catch (err) {
            if (err instanceof NotFound) {
                core.info(err.message);
                skipped++;
                continue;
            }
            throw err;
        }
    }
    if (skipped === all.length) {
        core.info("Every matching artifact has expired");
    }
    core.setOutput("download-path", inputs.path);
}
