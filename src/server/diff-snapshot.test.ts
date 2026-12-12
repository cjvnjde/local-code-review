import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../shared/review-types.ts";
import { createDiffSnapshot } from "./diff-snapshot.ts";

const file = (path: string, hash = "h"): DiffFile => ({
  path,
  hash,
  status: "modified",
  rows: [],
  added: 0,
  removed: 0,
});

function harness(start = 0) {
  let clock = start;
  let version = 0;
  const reads: number[] = [];
  const highlights: DiffFile[][] = [];
  const pending: (() => void)[] = [];
  let hold = false;
  const snapshot = createDiffSnapshot({
    read: () => {
      const current = ++version;
      reads.push(current);
      const files = [file("a.ts", `v${current}`), file("b.png")];
      if (!hold) return Promise.resolve(files);
      return new Promise((resolve) => pending.push(() => resolve(files)));
    },
    highlight: async (files) => {
      highlights.push(files);
      return files.map((entry) => ({ ...entry, highlighted: true }));
    },
    maxAge: 1000,
    now: () => clock,
  });
  return {
    snapshot,
    reads,
    highlights,
    tick: (ms: number) => (clock += ms),
    hold: (value: boolean) => (hold = value),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
  };
}

describe("createDiffSnapshot", () => {
  test("serves pages, media lookups, and parser setup from one read and one highlight", async () => {
    const h = harness();
    const [shown, again, media, raw] = await Promise.all([
      h.snapshot.highlighted(),
      h.snapshot.highlighted(),
      h.snapshot.file("b.png"),
      h.snapshot.files(),
    ]);
    expect(h.reads).toEqual([1]);
    expect(h.highlights).toHaveLength(1);
    expect(again).toBe(shown);
    expect(media?.path).toBe("b.png");
    expect(raw[0]?.hash).toBe("v1");
    expect(await h.snapshot.file("missing")).toBeUndefined();
  });

  test("a change notice makes the next reader compute again, while joined readers keep theirs", async () => {
    const h = harness();
    h.hold(true);
    const joined = h.snapshot.files();
    h.snapshot.invalidate();
    const fresh = h.snapshot.files();
    h.release();
    expect((await joined)[0]?.hash).toBe("v1");
    expect((await fresh)[0]?.hash).toBe("v2");
    expect(h.reads).toEqual([1, 2]);
    h.hold(false);
    expect((await h.snapshot.files())[0]?.hash).toBe("v2");
    expect(h.reads).toEqual([1, 2]);
  });

  test("expires a finished snapshot after maxAge for changes no watcher reports", async () => {
    const h = harness();
    await h.snapshot.files();
    h.tick(999);
    await h.snapshot.files();
    expect(h.reads).toEqual([1]);
    h.tick(1);
    expect((await h.snapshot.files())[0]?.hash).toBe("v2");
  });

  test("ties highlighting to the snapshot it was computed for", async () => {
    const h = harness();
    await h.snapshot.highlighted();
    await h.snapshot.highlighted();
    expect(h.highlights).toHaveLength(1);
    h.snapshot.resetHighlight();
    await h.snapshot.highlighted();
    expect(h.highlights).toHaveLength(2);
    expect(h.reads).toEqual([1]);
    h.snapshot.invalidate();
    const next = await h.snapshot.highlighted();
    expect(h.highlights).toHaveLength(3);
    expect(next[0]?.hash).toBe("v2");
  });

  test("does not keep a failed read or highlight for later callers", async () => {
    let fail = true;
    let reads = 0;
    let highlights = 0;
    const snapshot = createDiffSnapshot({
      read: async () => {
        reads++;
        if (fail) throw new Error("git failed");
        return [file("a.ts")];
      },
      highlight: async (files) => {
        highlights++;
        if (highlights === 1) throw new Error("parser failed");
        return files;
      },
    });
    await expect(snapshot.files()).rejects.toThrow("git failed");
    fail = false;
    expect(await snapshot.files()).toHaveLength(1);
    expect(reads).toBe(2);
    await expect(snapshot.highlighted()).rejects.toThrow("parser failed");
    expect(await snapshot.highlighted()).toHaveLength(1);
    expect(highlights).toBe(2);
  });
});
