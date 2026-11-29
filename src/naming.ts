import { createHash } from "crypto";

/**
 * Artifact names follow actions/upload-artifact's rule: these characters are
 * not allowed, and neither is an empty name.
 */
const INVALID_NAME_CHARS = ['"', ":", "<", ">", "|", "*", "?", "\r", "\n", "\\", "/"];

export function validateName(name: string): void {
    if (!name) {
        throw new Error("Artifact name must not be empty");
    }
    for (const c of INVALID_NAME_CHARS) {
        if (name.includes(c)) {
            throw new Error(
                `Artifact name "${name}" is not valid: it contains ${JSON.stringify(c)}. ` +
                    `These characters are not allowed: " : < > | * ? \\r \\n \\ /`
            );
        }
    }
    if (Buffer.byteLength(name, "utf8") > 512) {
        throw new Error(`Artifact name is longer than 512 bytes`);
    }
}

/**
 * Where an artifact lives in the bucket.
 *
 *   <namespace>/<owner>/<repo>/<run id>/<name>.zip
 *
 * The namespace comes first because it is what isolates one organization from
 * another: the runner's credentials carry the namespace as a session tag and
 * the role only allows objects under that prefix. Owner and repository are
 * lower-cased because GitHub treats them case-insensitively.
 */
export interface RunRef {
    namespace: string;
    repository: string; // owner/repo
    runId: string;
}

const NAMESPACE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_RE = /^[0-9]+$/;

export function validateRunRef(ref: RunRef): void {
    if (!NAMESPACE_RE.test(ref.namespace)) {
        throw new Error(
            `Unexpected storage namespace ${JSON.stringify(ref.namespace)}. ` +
                "This action runs on BuildPulse runners, which set it."
        );
    }
    if (!REPO_RE.test(ref.repository)) {
        throw new Error(`Invalid repository ${JSON.stringify(ref.repository)}, expected owner/repo`);
    }
    if (!RUN_RE.test(ref.runId)) {
        throw new Error(`Invalid run id ${JSON.stringify(ref.runId)}`);
    }
}

export function runPrefix(ref: RunRef): string {
    validateRunRef(ref);
    return `${ref.namespace}/${ref.repository.toLowerCase()}/${ref.runId}/`;
}

export function artifactKey(ref: RunRef, name: string): string {
    validateName(name);
    return `${runPrefix(ref)}${name}.zip`;
}

/** The artifact name from a key under a run prefix, or undefined if it is not one. */
export function nameFromKey(prefix: string, key: string): string | undefined {
    if (!key.startsWith(prefix) || !key.endsWith(".zip")) {
        return undefined;
    }
    const rest = key.slice(prefix.length, -".zip".length);
    if (!rest || rest.includes("/")) {
        return undefined;
    }
    return rest;
}

/**
 * A stable id for an artifact, derived from its key, so download-artifact can
 * be given artifact-ids without a database. GitHub's ids are numbers; ours are
 * the first 16 hex digits of sha256(key), which is just as opaque to a workflow
 * that passes the upload step's output to the download step.
 */
export function artifactId(key: string): string {
    return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
