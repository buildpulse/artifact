import * as core from "@actions/core";
import { S3Client } from "@aws-sdk/client-s3";

import { CredentialSource, resolveCredentials, resolveRegion } from "./credentials";

function env(name: string): string {
    return (process.env[name] || "").trim();
}

/**
 * The bucket. Explicit input, then the runner's BP_ARTIFACT_S3_BUCKET, then
 * derived from the cache bucket the runner already names: both are per
 * environment and follow one naming scheme, so a runner image that predates
 * the artifact variable still finds the right bucket.
 */
export function resolveBucket(): string {
    const explicit = core.getInput("bucket").trim() || env("BP_ARTIFACT_S3_BUCKET");
    if (explicit) {
        return explicit;
    }
    const cache = env("BP_CACHE_S3_BUCKET");
    const m = /^bp-runners-cache-gha-(.+)$/.exec(cache);
    if (m) {
        return `bp-runners-artifacts-${m[1]}`;
    }
    return "";
}

/** The organization's prefix. The runner sets it; the role only allows it. */
export function resolveNamespace(): string {
    return env("BP_ARTIFACT_KEY_PREFIX") || env("BP_CACHE_KEY_PREFIX");
}

export interface Storage {
    client: S3Client;
    bucket: string;
    namespace: string;
}

export const NOT_ON_BUILDPULSE =
    "BuildPulse artifact storage is available on BuildPulse runners (runs-on: bp-*). " +
    "This job has no BuildPulse storage credentials. If it runs on a GitHub-hosted " +
    "runner, keep actions/upload-artifact and actions/download-artifact for it for now.";

export function openStorage(): Storage {
    const bucket = resolveBucket();
    const namespace = resolveNamespace();
    const creds = resolveCredentials();
    if (!bucket || !namespace || creds.source === CredentialSource.None) {
        throw new Error(NOT_ON_BUILDPULSE);
    }
    core.info(
        `Artifact storage: s3://${bucket}/${namespace}/ (credentials from ${creds.source}${creds.detail ? `: ${creds.detail}` : ""})`
    );
    const client = new S3Client({
        region: resolveRegion(),
        credentials: creds.credentials,
        maxAttempts: 5
    });
    return { client, bucket, namespace };
}

/** The BuildPulse page that lists a run's artifacts. */
export function runPageUrl(bucket: string, repository: string, runId: string): string {
    const dev = /-development$/.test(bucket);
    const base = env("BP_WEB_URL") || (dev ? "https://dev.buildpulse.io" : "https://buildpulse.io");
    const q = new URLSearchParams({ repository, run: runId });
    return `${base}/organizations/artifacts?${q.toString()}`;
}

/** Turns S3's terse denial into what the reader needs to know. */
export function explainS3Error(err: unknown, what: string): Error {
    const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const status = e?.$metadata?.httpStatusCode;
    if (e?.name === "AccessDenied" || status === 403) {
        return new Error(
            `${what}: access denied by BuildPulse storage. Artifacts are only readable and writable ` +
                "by jobs of the organization that owns them."
        );
    }
    return new Error(`${what}: ${e?.message || String(err)}`);
}
