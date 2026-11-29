import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";

import { runDownload } from "../src/downloadImpl";
import { artifactId, artifactKey, nameFromKey, runPrefix, validateName } from "../src/naming";
import { resolveRetention } from "../src/retention";
import { leastCommonAncestor } from "../src/search";
import { resolveBucket } from "../src/storage";
import { runUpload, UploadInputs } from "../src/uploadImpl";

// An in-memory S3 that enforces the one rule that matters for isolation: the
// caller may only touch keys under its own namespace, the way the role's
// ${aws:PrincipalTag/kubernetes-namespace}/* resource does.
class FakeS3 {
    objects = new Map<string, { body: Buffer; meta: Record<string, string>; tagging?: string }>();
    constructor(public allowedPrefix: string) {}
    config = { requestChecksumCalculation: async () => "WHEN_REQUIRED", requestHandler: undefined };
    private deny() {
        const e = new Error("Access Denied") as Error & { name: string; $metadata: { httpStatusCode: number } };
        e.name = "AccessDenied";
        e.$metadata = { httpStatusCode: 403 };
        return e;
    }
    async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> {
        const input = cmd.input;
        const key = (input.Key ?? input.Prefix) as string;
        if (!key.startsWith(this.allowedPrefix)) throw this.deny();
        switch (cmd.constructor.name) {
            case "HeadObjectCommand": {
                if (!this.objects.has(key)) {
                    const e = new Error("NotFound") as Error & { name: string; $metadata: { httpStatusCode: number } };
                    e.name = "NotFound";
                    e.$metadata = { httpStatusCode: 404 };
                    throw e;
                }
                return { Metadata: this.objects.get(key)!.meta };
            }
            case "PutObjectCommand": {
                let body: Buffer;
                if (input.Body instanceof Uint8Array) {
                    body = Buffer.from(input.Body);
                } else {
                    const chunks: Buffer[] = [];
                    for await (const c of input.Body as Readable) chunks.push(Buffer.from(c));
                    body = Buffer.concat(chunks);
                }
                this.objects.set(key, {
                    body,
                    meta: input.Metadata as Record<string, string>,
                    tagging: input.Tagging as string
                });
                return {};
            }
            case "GetObjectCommand": {
                const o = this.objects.get(key);
                if (!o) {
                    const e = new Error("NoSuchKey") as Error & { name: string; $metadata: { httpStatusCode: number } };
                    e.name = "NoSuchKey";
                    e.$metadata = { httpStatusCode: 404 };
                    throw e;
                }
                return { Body: Readable.from(o.body), Metadata: o.meta };
            }
            case "ListObjectsV2Command": {
                const Contents = [...this.objects.keys()].filter(k => k.startsWith(key)).map(k => ({ Key: k }));
                return { Contents, IsTruncated: false };
            }
        }
        throw new Error(`unexpected command ${cmd.constructor.name}`);
    }
}

function tmpdir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bpa-test-"));
}

function inputs(over: Partial<UploadInputs>): UploadInputs {
    return {
        name: "build",
        path: "",
        ifNoFilesFound: "warn",
        retentionDays: "",
        compressionLevel: 6,
        overwrite: false,
        includeHiddenFiles: false,
        ...over
    };
}

beforeEach(() => {
    process.env.GITHUB_REPOSITORY = "Acme/Widgets";
    process.env.GITHUB_RUN_ID = "4242";
    process.env.RUNNER_TEMP = os.tmpdir();
});

describe("naming", () => {
    it("keys an artifact under namespace/owner/repo/run", () => {
        expect(artifactKey({ namespace: "org-acme", repository: "Acme/Widgets", runId: "1" }, "dist")).toBe(
            "org-acme/acme/widgets/1/dist.zip"
        );
    });
    it("rejects names GitHub rejects", () => {
        for (const bad of ["a/b", "a\\b", "a:b", "", "a*"]) expect(() => validateName(bad)).toThrow();
    });
    it("refuses a namespace that could widen the prefix", () => {
        for (const ns of ["", "org-a/../org-b", "org-a/", "ORG"]) {
            expect(() => runPrefix({ namespace: ns, repository: "a/b", runId: "1" })).toThrow();
        }
    });
    it("reads the name back from a key and nothing deeper", () => {
        const p = "org-a/a/b/1/";
        expect(nameFromKey(p, p + "x y.zip")).toBe("x y");
        expect(nameFromKey(p, p + "sub/x.zip")).toBeUndefined();
    });
    it("gives a stable id per key", () => {
        expect(artifactId("k")).toBe(artifactId("k"));
        expect(artifactId("k")).toHaveLength(16);
    });
});

describe("retention", () => {
    it("defaults to 90", () => expect(resolveRetention("")).toEqual({ days: 90, tier: 90, capped: false }));
    it("rounds up to the next tier", () => expect(resolveRetention("5")).toEqual({ days: 5, tier: 7, capped: false }));
    it("caps at 90", () => expect(resolveRetention("400")).toEqual({ days: 90, tier: 90, capped: true }));
    it("rejects nonsense", () => {
        for (const bad of ["0", "-1", "1.5", "abc"]) expect(() => resolveRetention(bad)).toThrow();
    });
});

describe("bucket", () => {
    afterEach(() => {
        delete process.env.BP_CACHE_S3_BUCKET;
        delete process.env.BP_ARTIFACT_S3_BUCKET;
    });
    it("derives the artifact bucket from the runner's cache bucket", () => {
        process.env.BP_CACHE_S3_BUCKET = "bp-runners-cache-gha-production";
        expect(resolveBucket()).toBe("bp-runners-artifacts-production");
    });
    it("prefers the explicit variable", () => {
        process.env.BP_CACHE_S3_BUCKET = "bp-runners-cache-gha-production";
        process.env.BP_ARTIFACT_S3_BUCKET = "other";
        expect(resolveBucket()).toBe("other");
    });
});

describe("search", () => {
    it("finds the common ancestor", () => {
        expect(leastCommonAncestor(["/a/b/c", "/a/b/d/e"])).toBe("/a/b");
    });
});

describe("upload then download", () => {
    it("round-trips a tree, keeps modes, tags retention and leaves hidden files out", async () => {
        const src = tmpdir();
        fs.mkdirSync(path.join(src, "out/bin"), { recursive: true });
        fs.writeFileSync(path.join(src, "out/a.txt"), "hello");
        fs.writeFileSync(path.join(src, "out/bin/run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
        fs.writeFileSync(path.join(src, "out/.secret"), "nope");
        const s3 = new FakeS3("org-acme/");
        const storage = { client: s3 as never, bucket: "bp-runners-artifacts-development", namespace: "org-acme" };

        await runUpload(inputs({ path: path.join(src, "out"), retentionDays: "5" }), storage);
        const key = "org-acme/acme/widgets/4242/build.zip";
        expect(s3.objects.has(key)).toBe(true);
        expect(s3.objects.get(key)!.tagging).toBe("bp-retention=7");
        expect(s3.objects.get(key)!.meta["bp-retention-days"]).toBe("5");

        const dest = tmpdir();
        await runDownload(
            { name: "build", artifactIds: [], path: dest, pattern: "", mergeMultiple: false, repository: "Acme/Widgets", runId: "4242" },
            storage
        );
        expect(fs.readFileSync(path.join(dest, "a.txt"), "utf8")).toBe("hello");
        expect(fs.statSync(path.join(dest, "bin/run.sh")).mode & 0o111).not.toBe(0);
        expect(fs.existsSync(path.join(dest, ".secret"))).toBe(false);
    });

    it("refuses a second upload with the same name unless overwrite is set", async () => {
        const src = tmpdir();
        fs.writeFileSync(path.join(src, "f.txt"), "1");
        const s3 = new FakeS3("org-acme/");
        const storage = { client: s3 as never, bucket: "b", namespace: "org-acme" };
        await runUpload(inputs({ path: path.join(src, "f.txt") }), storage);
        await expect(runUpload(inputs({ path: path.join(src, "f.txt") }), storage)).rejects.toThrow(/already exists/);
        await runUpload(inputs({ path: path.join(src, "f.txt"), overwrite: true }), storage);
    });

    it("fails when no files match and if-no-files-found is error", async () => {
        const s3 = new FakeS3("org-acme/");
        const storage = { client: s3 as never, bucket: "b", namespace: "org-acme" };
        await expect(
            runUpload(inputs({ path: path.join(tmpdir(), "missing"), ifNoFilesFound: "error" }), storage)
        ).rejects.toThrow(/No files were found/);
    });

    it("downloads several artifacts by pattern, each into its own directory", async () => {
        const s3 = new FakeS3("org-acme/");
        const storage = { client: s3 as never, bucket: "b", namespace: "org-acme" };
        for (const n of ["logs-a", "logs-b", "other"]) {
            const d = tmpdir();
            fs.writeFileSync(path.join(d, `${n}.txt`), n);
            await runUpload(inputs({ name: n, path: path.join(d, `${n}.txt`) }), storage);
        }
        const dest = tmpdir();
        await runDownload(
            { name: "", artifactIds: [], path: dest, pattern: "logs-*", mergeMultiple: false, repository: "acme/widgets", runId: "4242" },
            storage
        );
        expect(fs.readFileSync(path.join(dest, "logs-a/logs-a.txt"), "utf8")).toBe("logs-a");
        expect(fs.existsSync(path.join(dest, "other"))).toBe(false);
    });

    it("cannot read another organization's artifact", async () => {
        const owner = new FakeS3("org-acme/");
        const d = tmpdir();
        fs.writeFileSync(path.join(d, "f.txt"), "private");
        await runUpload(inputs({ path: path.join(d, "f.txt") }), {
            client: owner as never,
            bucket: "b",
            namespace: "org-acme"
        });
        // A job of another org runs with credentials scoped to org-evil/ and
        // points the action at org-acme's prefix.
        const intruder = new FakeS3("org-evil/");
        intruder.objects = owner.objects;
        await expect(
            runDownload(
                { name: "build", artifactIds: [], path: tmpdir(), pattern: "", mergeMultiple: false, repository: "acme/widgets", runId: "4242" },
                { client: intruder as never, bucket: "b", namespace: "org-acme" }
            )
        ).rejects.toThrow(/access denied/);
    });

    it("treats an artifact past its retention date as gone", async () => {
        const s3 = new FakeS3("org-acme/");
        const storage = { client: s3 as never, bucket: "b", namespace: "org-acme" };
        const d = tmpdir();
        fs.writeFileSync(path.join(d, "f.txt"), "x");
        await runUpload(inputs({ path: path.join(d, "f.txt"), retentionDays: "1" }), storage);
        const o = s3.objects.get("org-acme/acme/widgets/4242/build.zip")!;
        o.meta["bp-expires-at"] = new Date(Date.now() - 1000).toISOString();
        await expect(
            runDownload(
                { name: "build", artifactIds: [], path: tmpdir(), pattern: "", mergeMultiple: false, repository: "acme/widgets", runId: "4242" },
                storage
            )
        ).rejects.toThrow(/expired/);
    });
});
