import type { DiffFile } from "../shared/review-types.ts";

export interface DiffSnapshotOptions {
  /** Produces the diff from Git: a private index copy, untracked intents, `git diff`, parse. */
  read: () => Promise<DiffFile[]>;
  /** Attaches syntax tokens; reads both blob sides of every changed file. */
  highlight: (files: DiffFile[]) => Promise<DiffFile[]>;
  /**
   * How long a finished snapshot may answer without a change notice. Watchers report the working
   * tree, the index, and the review folder; this bounds staleness for what they cannot see, such as
   * a fetched ref the diff is measured against or tracked files under an ignored build directory.
   */
  maxAge?: number;
  now?: () => number;
}

interface Entry<T> {
  generation: number;
  /** When the read finished; undefined while it is in flight, which every caller joins. */
  done?: number;
  value: Promise<T>;
}

/**
 * The diff as of the last change notice, shared by every reader. Without it each page fetch, media
 * request, and editor launch computed the whole diff again, and the page fetch highlighted it all
 * again too, so a review with many images re-highlighted the diff once per picture.
 *
 * A notice (`invalidate`) makes the next reader compute afresh; readers already waiting keep the
 * answer they joined. Highlighting is tied to the exact diff it was computed for, never to a hash of
 * it, so a hash collision can never serve another diff's rows.
 */
export function createDiffSnapshot({
  read,
  highlight,
  maxAge = 2000,
  now = Date.now,
}: DiffSnapshotOptions) {
  let generation = 0;
  let raw: Entry<DiffFile[]> | undefined;
  let shown: { source: DiffFile[]; value: Promise<DiffFile[]> } | undefined;

  function fresh(entry: Entry<unknown> | undefined): boolean {
    return (
      !!entry &&
      entry.generation === generation &&
      (entry.done === undefined || now() - entry.done < maxAge)
    );
  }

  function files(): Promise<DiffFile[]> {
    if (raw && fresh(raw)) return raw.value;
    const entry: Entry<DiffFile[]> = { generation, value: read() };
    raw = entry;
    entry.value.then(
      () => {
        entry.done = now();
      },
      () => {
        // A failed read is reported to its callers, never served to later ones.
        if (raw === entry) raw = undefined;
      },
    );
    return entry.value;
  }

  return {
    files,
    /** One file of the current diff, for routes that only serve paths the diff lists. */
    async file(path: string): Promise<DiffFile | undefined> {
      return (await files()).find((entry) => entry.path === path);
    },
    /** The current diff with syntax tokens, computed once per snapshot. */
    async highlighted(): Promise<DiffFile[]> {
      const source = await files();
      if (shown?.source !== source) {
        const entry = { source, value: highlight(source) };
        shown = entry;
        entry.value.catch(() => {
          if (shown === entry) shown = undefined;
        });
      }
      return shown.value;
    },
    /** Something the diff is computed from changed; the next reader computes it again. */
    invalidate(): void {
      generation++;
    },
    /** The highlighter changed (parsers installed or reset) while the diff did not. */
    resetHighlight(): void {
      shown = undefined;
    },
  };
}

export type DiffSnapshot = ReturnType<typeof createDiffSnapshot>;
