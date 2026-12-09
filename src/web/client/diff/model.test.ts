import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../../../shared/review-types.ts";
import { renderMarkdown } from "../../../review/render.ts";
import {
  makeComment,
  orderFiles,
  placeNote,
  rowKeysBetween,
  rowRange,
  suggestionBlock,
} from "./model.ts";
import {
  noteFromComment,
  parseReview,
  renderNote,
} from "../../../review/thread.ts";

const file: DiffFile = {
  path: "src/app.ts",
  hash: "h",
  status: "modified",
  added: 1,
  removed: 1,
  rows: [
    { t: "hunk", text: "@@ -1,3 +1,3 @@" },
    { t: "ctx", text: "function run() {", n: 1, o: 1 },
    { t: "del", text: "  return 1;", o: 2 },
    { t: "add", text: "  return 2;", n: 2 },
    { t: "ctx", text: "}", n: 3, o: 3 },
  ],
};
describe("React review anchors", () => {
  test("line, range, file and overall notes round-trip through the existing review format", () => {
    for (const comment of [
      makeComment(file, 3),
      makeComment(file, 4, 1),
      makeComment(file),
      makeComment(),
    ]) {
      comment.body = "A comment with **Markdown**.";
      if (!comment.id) throw new Error("Expected a generated comment ID");
      const note = noteFromComment(comment);
      const read = parseReview(
        `# Review notes\n\n## ${comment.file || "Overall"}\n\n${renderNote(note).join("\n")}\n\n<!-- lcr:end -->`,
      ).notes[0]!;
      expect(read.id).toBe(comment.id);
      expect(read.body).toBe(comment.body);
      expect(read.scope).toBe(comment.scope);
      expect(read.code || "").toBe(comment.code || "");
    }
  });
  test("new notes at the same anchor have distinct identities", () => {
    expect(makeComment(file, 3).id).not.toBe(makeComment(file, 3).id);
    expect(makeComment(file, 2)).toMatchObject({
      side: "old",
      start: 2,
      code: "-  return 1;",
    });
    expect(makeComment(file, 4, 1)).toMatchObject({
      side: "new",
      start: 1,
      end: 3,
    });
  });
  test("mixed-side notes preserve exact row endpoints and use the selected new-side range", () => {
    const mixed: DiffFile = {
      ...file,
      rows: [
        { t: "hunk", text: "@@ -24,4 +14,1 @@" },
        { t: "del", o: 25, text: "old first" },
        { t: "add", n: 15, text: "replacement" },
        { t: "del", o: 26, text: "old last" },
      ],
    };
    const comment = makeComment(mixed, 1, 3, { ca: 0, cb: 4 });
    expect(comment.id).toMatch(/\|o25\|o26\|0-4\|#/);
    expect(comment).toMatchObject({
      side: "new",
      start: 15,
      end: 15,
      code: "-old first\n+replacement\n-old last",
      snippet: "old ",
    });
    const note = parseReview(
      renderMarkdown({ range: "HEAD", notes: [noteFromComment(comment)] }),
    ).notes[0]!;
    expect(note).toMatchObject({
      id: comment.id,
      side: "new",
      start: 15,
      end: 15,
      ca: 0,
      cb: 4,
      snippet: "old ",
      code: comment.code,
    });
    expect(placeNote(mixed, note)).toEqual({ from: 1, to: 3, kind: "exact" });

    const shifted: DiffFile = {
      ...mixed,
      rows: [{ t: "add", n: 16, text: "replacement" }],
    };
    expect(placeNote(shifted, note)).toEqual({ from: 0, to: 0, kind: "moved" });
  });
  test("row ranges follow stable keys and detect rows inserted inside a selection", () => {
    const before: DiffFile = {
      ...file,
      rows: [
        { t: "ctx", n: 10, o: 10, text: "first" },
        { t: "hunk", text: "@@" },
        { t: "ctx", n: 20, o: 20, text: "last" },
      ],
    };
    const after: DiffFile = {
      ...before,
      rows: [
        { t: "ctx", n: 10, o: 10, text: "first" },
        { t: "ctx", n: 15, o: 15, text: "inserted" },
        { t: "ctx", n: 20, o: 20, text: "last" },
      ],
    };
    expect(rowRange(after, "n10", "n20")).toEqual({ from: 0, to: 2 });
    expect(rowKeysBetween(before, 0, 2)).toEqual(["n10", "n20"]);
    expect(rowKeysBetween(after, 0, 2)).toEqual(["n10", "n15", "n20"]);
  });
  test("anchors follow captured code once and never choose between duplicates", () => {
    const note = noteFromComment({
      ...makeComment(file, 3),
      body: "Change this",
    });
    expect(placeNote(file, note)).toEqual({ from: 3, to: 3, kind: "exact" });
    const moved = {
      ...file,
      rows: [{ t: "add" as const, n: 12, text: "  return 2;" }],
    };
    expect(placeNote(moved, note)).toEqual({ from: 0, to: 0, kind: "moved" });
    expect(
      placeNote(
        {
          ...moved,
          rows: [...moved.rows, { t: "add", n: 20, text: "return 2;" }],
        },
        note,
      ),
    ).toBeNull();
    expect(
      placeNote(
        { ...moved, rows: [{ t: "add", n: 2, text: "unrelated" }] },
        note,
      ),
    ).toBeNull();
  });
  test("suggestions use replacement lines and outgrow literal backticks", () => {
    expect(suggestionBlock("-old\n+new\n kept")).toBe(
      "```suggestion\nnew\nkept\n```",
    );
    expect(suggestionBlock(makeComment(file, 1, 4).code!)).toBe(
      "```suggestion\nfunction run() {\n  return 2;\n}\n```",
    );
    expect(
      suggestionBlock("+  const prefix = '+keep';\n+\n+  return prefix;"),
    ).toBe("```suggestion\n  const prefix = '+keep';\n\n  return prefix;\n```");
    expect(suggestionBlock("-  return 1;\n-}")).toBe(
      "```suggestion\n  return 1;\n}\n```",
    );
    expect(suggestionBlock("+```inside")).toBe(
      "````suggestion\n```inside\n````",
    );
  });
  test("navigation puts directories before sibling files", () => {
    expect(
      orderFiles(
        ["src/index.ts", "README.md", "src/z/file.ts", "src/a.ts"].map(
          (path) => ({ ...file, path }),
        ),
      ).map((f) => f.path),
    ).toEqual(["src/z/file.ts", "src/a.ts", "src/index.ts", "README.md"]);
  });
});
