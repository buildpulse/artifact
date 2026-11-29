import archiver from "archiver";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import yauzl from "yauzl";

export interface ZipResult {
    /** sha256 of the zip, hex. GitHub's artifact-digest is the same thing. */
    digest: string;
    size: number;
    fileCount: number;
}

/**
 * Zips `files` (paths relative to `root` inside the archive) into `dest`,
 * hashing the archive as it is written. Unix modes are kept, so an executable
 * stays executable after a download, which actions/upload-artifact does not do.
 */
export async function zipFiles(
    files: string[],
    root: string,
    dest: string,
    level: number
): Promise<ZipResult> {
    const archive = archiver("zip", { zlib: { level } });
    const hash = createHash("sha256");
    let size = 0;
    const tap = new Transform({
        transform(chunk, _enc, cb) {
            hash.update(chunk);
            size += chunk.length;
            cb(null, chunk);
        }
    });
    const done = pipeline(archive, tap, fs.createWriteStream(dest));
    for (const f of files) {
        const name = path.relative(root, f).split(path.sep).join("/");
        const st = await fs.promises.stat(f);
        archive.file(f, { name, mode: st.mode & 0o777, date: st.mtime });
    }
    await archive.finalize();
    await done;
    return { digest: hash.digest("hex"), size, fileCount: files.length };
}

export async function sha256File(file: string): Promise<string> {
    const hash = createHash("sha256");
    await pipeline(fs.createReadStream(file), hash);
    return hash.digest("hex");
}

/**
 * Extracts `zipPath` into `destDir`. Refuses any entry that would land outside
 * `destDir` (an absolute path or a `..` segment), so a crafted archive cannot
 * write elsewhere on the runner.
 */
export async function unzipTo(zipPath: string, destDir: string): Promise<number> {
    const dest = path.resolve(destDir);
    await fs.promises.mkdir(dest, { recursive: true });
    const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
        yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, z) => (err || !z ? reject(err) : resolve(z)))
    );
    let count = 0;
    await new Promise<void>((resolve, reject) => {
        zip.on("error", reject);
        zip.on("end", resolve);
        zip.on("entry", (entry: yauzl.Entry) => {
            const target = path.resolve(dest, entry.fileName);
            if (target !== dest && !target.startsWith(dest + path.sep)) {
                zip.close();
                reject(new Error(`Refusing to extract ${entry.fileName}: it points outside ${dest}`));
                return;
            }
            if (/\/$/.test(entry.fileName)) {
                fs.promises.mkdir(target, { recursive: true }).then(() => zip.readEntry(), reject);
                return;
            }
            const mode = (entry.externalFileAttributes >>> 16) & 0o777;
            fs.promises
                .mkdir(path.dirname(target), { recursive: true })
                .then(
                    () =>
                        new Promise<void>((res, rej) =>
                            zip.openReadStream(entry, (err, rs) => {
                                if (err || !rs) {
                                    rej(err);
                                    return;
                                }
                                pipeline(rs, fs.createWriteStream(target, mode ? { mode } : {})).then(res, rej);
                            })
                        )
                )
                .then(async () => {
                    if (mode) {
                        await fs.promises.chmod(target, mode);
                    }
                    count++;
                    zip.readEntry();
                })
                .catch(reject);
        });
        zip.readEntry();
    });
    return count;
}
