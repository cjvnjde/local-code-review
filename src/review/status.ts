import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { listReviews } from "./output.ts";
import { parseReview } from "./thread.ts";
import type { NoteStatus } from "../shared/review-types.ts";

/** Every note in a review file carries a status line the agent rewrites once it has processed it. */
export function parseStatuses(markdown: string, source = ""): NoteStatus[] {
  return parseReview(markdown)
    .notes.filter((note) => note.status !== "pending" && (note.id || note.key))
    .map((note) => ({
      id: note.id,
      key: note.key,
      status: note.status,
      detail: note.detail,
      source,
    }));
}

/**
 * Statuses from every review file in the output directory, oldest file first, so a later
 * review of the same note overrides an earlier one. Missing or unreadable directories yield none.
 */
export async function collectStatuses(
  repoRoot: string,
  outDir: string,
  limit = 20,
): Promise<NoteStatus[]> {
  const directory = path.resolve(repoRoot, outDir);
  const files = (await listReviews(repoRoot, outDir)).slice(-limit);
  const out: NoteStatus[] = [];
  for (const name of files) {
    const text = await readFile(path.join(directory, name), "utf8").catch(
      () => "",
    );
    if (text) out.push(...parseStatuses(text, name));
  }
  return out;
}

/**
 * {@link collectStatuses} for a long-running server. The review page asks for statuses with every
 * diff and review fetch, and each ask used to read and parse up to `limit` whole files; files whose
 * size and modification time are unchanged now reuse their parsed statuses. Atomic replacement and
 * an agent's appends both move those stamps.
 */
export function createStatusCollector(
  repoRoot: string,
  outDir: string,
  limit = 20,
) {
  const directory = path.resolve(repoRoot, outDir);
  const parsed = new Map<string, { stamp: string; statuses: NoteStatus[] }>();
  return async function collect(): Promise<NoteStatus[]> {
    const files = (await listReviews(repoRoot, outDir)).slice(-limit);
    const out: NoteStatus[] = [];
    for (const name of files) {
      const file = path.join(directory, name);
      const info = await stat(file).catch(() => null);
      if (!info) continue;
      const stamp = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
      let entry = parsed.get(name);
      if (entry?.stamp !== stamp) {
        const text = await readFile(file, "utf8").catch(() => "");
        entry = { stamp, statuses: text ? parseStatuses(text, name) : [] };
        parsed.set(name, entry);
      }
      out.push(...entry.statuses);
    }
    for (const name of parsed.keys())
      if (!files.includes(name)) parsed.delete(name);
    return out;
  };
}
