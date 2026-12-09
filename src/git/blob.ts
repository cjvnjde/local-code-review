import path from "node:path";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { INDEX, WORKTREE } from "./diff.ts";
import type { DiffSides } from "./diff.ts";
import type { DiffFile } from "../shared/review-types.ts";
import { runGit, runGitBytes } from "./commands.ts";

/**
 * The content behind a file rather than the lines of it. A text diff carries both sides in itself,
 * while a binary diff only says that the file differs. Media files are useful only when the
 * reviewer can see or hear their contents, so both sides are fetched from the repository. The diff
 * on screen says which files may be asked for, and nothing outside the run's repository is served.
 */

/** Media types browsers can render inline. Anything else stays "binary file — not shown". */
const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  apng: "image/apng",
};
const AUDIO_TYPES = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  weba: "audio/webm",
};

function fileType(file: string, types: Record<string, string>) {
  const at = file.lastIndexOf(".");
  if (at < 0) return "";
  return types[file.slice(at + 1).toLowerCase()] ?? "";
}

/** Media type of a path lcr will draw as a picture, or empty when it will not. */
export function imageType(file: string): string {
  return fileType(file, IMAGE_TYPES);
}

/** Media type of a path lcr can render inline, or empty when it cannot. */
export function mediaType(file: string): string {
  return imageType(file) || fileType(file, AUDIO_TYPES);
}

/** The Git object identity of one side, matching the bytes `readBlob` serves. */
export async function blobIdentity(
  repoRoot: string,
  side: string,
  file: string,
): Promise<string | null> {
  if (!file) return null;
  try {
    if (side === WORKTREE) {
      const full = path.resolve(repoRoot, file);
      if (full !== repoRoot && !full.startsWith(repoRoot + path.sep))
        return null;
      const [root, resolved] = await Promise.all([
        realpath(repoRoot),
        realpath(full),
      ]);
      if (!resolved.startsWith(root + path.sep)) return null;
      return (await runGit(["hash-object", "--", resolved], repoRoot)).trim();
    }
    const object = side === INDEX ? `:${file}` : `${side}:${file}`;
    return (await runGit(["rev-parse", "--verify", object], repoRoot)).trim();
  } catch {
    return null;
  }
}

/** Adds a stable before/after blob identity to renderable media diff entries. */
export async function withMediaHashes(
  repoRoot: string,
  files: DiffFile[],
  sides: DiffSides,
): Promise<DiffFile[]> {
  const result = [...files];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, files.length) }, async () => {
      while (next < files.length) {
        const at = next++;
        const file = files[at]!;
        // Pure copies and renames have no blob IDs in their patch text, so their
        // ordinary fingerprint can stay the same while the bytes change.
        if (
          (file.status !== "added" && file.status !== "renamed") ||
          !file.from ||
          !mediaType(file.path)
        )
          continue;
        const [before, after] = await Promise.all([
          blobIdentity(repoRoot, sides.old, file.from),
          blobIdentity(repoRoot, sides.new, file.path),
        ]);
        const identity = createHash("sha256")
          .update(`${before ?? "-"}\\0${after ?? "-"}`)
          .digest("hex");
        result[at] = { ...file, mediaHash: identity };
      }
    }),
  );
  return result;
}

/**
 * One side of one file, as bytes. `side` is a revision, or the sentinels `diffSides` answers with:
 * the working tree is read off disk, and the index through `git show :<path>`. A blob that is not
 * there — the side that added the file, a working copy since deleted — is not an error, it is the
 * absence the page draws as "no image on this side".
 */
export async function readBlob(
  repoRoot: string,
  side: string,
  file: string,
  maxBytes?: number,
): Promise<Uint8Array | null> {
  if (!file) return null;
  try {
    if (side === WORKTREE) {
      const full = path.resolve(repoRoot, file);
      // The caller only ever passes a path out of the diff, and this keeps it that way.
      if (full !== repoRoot && !full.startsWith(repoRoot + path.sep))
        return null;
      const [root, resolved] = await Promise.all([
        realpath(repoRoot),
        realpath(full),
      ]);
      // A tracked symlink (or directory symlink) is still a path from the diff; its target need not
      // belong to this repository. Check the resolved path before reading any media bytes.
      if (!resolved.startsWith(root + path.sep)) return null;
      const handle = Bun.file(resolved);
      if (maxBytes !== undefined && handle.size > maxBytes) return null;
      return (await handle.exists())
        ? new Uint8Array(await handle.arrayBuffer())
        : null;
    }
    return await runGitBytes(
      ["show", `${side === INDEX ? "" : side}:${file}`],
      repoRoot,
      maxBytes,
    );
  } catch {
    return null;
  }
}
