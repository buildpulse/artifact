import * as core from "@actions/core";
import * as glob from "@actions/glob";
import * as fs from "fs";
import * as path from "path";

/**
 * Which files an upload contains, and the directory their paths inside the
 * artifact are relative to. Same rules as actions/upload-artifact v4, so a
 * workflow that swaps the action gets the same tree on the other side:
 *
 * - `path` is newline separated; globs and `!` exclusions work.
 * - Hidden files (any path segment starting with ".") are left out unless
 *   include-hidden-files is true.
 * - Only files are uploaded; a directory contributes the files under it.
 * - The root is the least common ancestor of the search paths; a single file
 *   is stored by its name alone.
 */
export interface SearchResult {
    files: string[];
    root: string;
}

export async function findFilesToUpload(
    searchPath: string,
    includeHiddenFiles: boolean
): Promise<SearchResult> {
    const globber = await glob.create(searchPath, {
        followSymbolicLinks: true,
        implicitDescendants: true,
        omitBrokenSymbolicLinks: true,
        excludeHiddenFiles: !includeHiddenFiles
    });
    const raw = await globber.glob();

    const files: string[] = [];
    const seen = new Set<string>();
    for (const p of raw) {
        let st: fs.Stats;
        try {
            st = await fs.promises.stat(p);
        } catch {
            continue;
        }
        if (st.isDirectory()) {
            continue;
        }
        // Artifact paths are case-insensitive on the way back down (Windows,
        // macOS), so two files differing only in case would overwrite each other.
        const k = p.toLowerCase();
        if (seen.has(k)) {
            core.warning(`${p} differs from another file only in letter case; only the first is uploaded`);
            continue;
        }
        seen.add(k);
        files.push(p);
    }

    const searchPaths = globber.getSearchPaths();
    let root: string;
    if (searchPaths.length > 1) {
        root = leastCommonAncestor(searchPaths);
    } else if (files.length === 1 && searchPaths[0] === files[0]) {
        root = path.dirname(files[0]);
    } else {
        root = searchPaths[0] ?? process.cwd();
    }
    return { files, root };
}

export function leastCommonAncestor(paths: string[]): string {
    const split = paths.map(p => path.resolve(p).split(path.sep));
    const first = split[0];
    let i = 0;
    while (i < first.length && split.every(s => s[i] === first[i])) {
        i++;
    }
    const common = first.slice(0, i).join(path.sep);
    return common || path.sep;
}
