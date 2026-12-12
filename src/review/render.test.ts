import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "./render.ts";
import { noteFromComment, parseReview } from "./thread.ts";
import type { ReviewComment } from "../shared/review-types.ts";

const write = (comments: ReviewComment[], range = "HEAD") =>
  renderMarkdown({ range, notes: comments.map(noteFromComment) });

const overall = (id: string, body: string): ReviewComment => ({
  id,
  file: "",
  body,
  scope: "global",
  start: 0,
  end: 0,
});

describe("renderMarkdown", () => {
  test("names its layout version, and reads files from before that line as format 1", () => {
    const markdown = write([overall("|@|@|#g1", "Keep it small.")]);
    expect(markdown.split("\n").slice(0, 4)).toEqual([
      "# Review notes",
      "",
      "<!-- lcr:format 1 -->",
      "Diff under review: `HEAD`",
    ]);
    expect(parseReview(markdown).format).toBe(1);

    const legacy = markdown.replace("<!-- lcr:format 1 -->\n", "");
    const doc = parseReview(legacy);
    expect(doc.format).toBeUndefined();
    expect(renderMarkdown(doc)).toBe(markdown);
  });

  test("reads a file from a newer layout but refuses to rewrite it", () => {
    const newer = write([overall("|@|@|#g1", "Keep it small.")]).replace(
      "lcr:format 1",
      "lcr:format 2",
    );
    const doc = parseReview(newer);
    expect(doc).toMatchObject({ format: 2, range: "HEAD" });
    expect(doc.notes[0]!.body).toBe("Keep it small.");
    expect(() => renderMarkdown(doc)).toThrow("newer lcr");
  });

  test("multiline excerpts preserve exact whitespace and embedded Markdown fences", () => {
    const snippet = "  first\n```\nStatus: resolved\nlast ";
    const comment = {
      id: "a|n1|n4|#abc",
      file: "a",
      start: 1,
      end: 4,
      label: "1-4",
      code: "+prefix " + snippet.replaceAll("\n", "\n+") + "suffix",
      ca: 7,
      cb: 7 + snippet.length,
      snippet,
      body: "Check this fragment",
    };
    const markdown = write([comment]);
    expect(markdown).toContain(snippet);
    expect(parseReview(markdown).notes[0]).toMatchObject(comment);
  });

  test("renders overall and anchored old-line feedback", () => {
    const markdown = write(
      [
        overall("|@|@|#g1", "Check all call sites."),
        {
          file: "src/example.ts",
          body: "Keep compatibility.",
          start: 4,
          end: 5,
          side: "old",
          code: "-oldCall()",
        },
      ],
      "HEAD~1",
    );

    expect(markdown).toContain("Diff under review: `HEAD~1`");
    expect(markdown).toContain(
      "## Overall\n\n### Overall note <!-- lcr:|@|@|#g1 -->",
    );
    expect(markdown).toContain("Check all call sites.\n\nStatus: pending");
    expect(markdown).toContain(
      "### src/example.ts:4-5 (line numbers before the change)",
    );
    expect(markdown).toContain("```diff\n-oldCall()\n```");
    expect(markdown).toContain("Keep compatibility.");
  });

  test("every overall note reads before the files, in the order they were written", () => {
    const markdown = write([
      {
        file: "src/example.ts",
        body: "Rename this.",
        start: 9,
        end: 9,
        code: "+function h() {}",
      },
      overall("|@|@|#g1", "The naming is inconsistent."),
      overall("|@|@|#g2", "No tests came with this."),
    ]);

    const first = markdown.indexOf("The naming is inconsistent.");
    const second = markdown.indexOf("No tests came with this.");
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(markdown.indexOf("## src/example.ts"));
    // No path and no line range: an overall note is about the review, not about a place in it.
    expect(markdown).not.toContain("### :0");
    expect(markdown).not.toContain("(line numbers before the change)");
  });

  test("renders a note anchored to part of a line", () => {
    const markdown = write([
      {
        file: "src/example.ts",
        body: "Rename this variable.",
        start: 12,
        end: 12,
        label: "12:7-14",
        side: "new",
        code: "+  const tmpValue = load();",
        ca: 6,
        cb: 14,
        snippet: "tmpValue",
      },
    ]);

    expect(markdown).toContain("### src/example.ts:12:7-14");
    expect(markdown).toContain(
      "Applies to this part of the line only: `tmpValue`",
    );
    expect(markdown).toContain("Rename this variable.");
  });

  test("heads a whole-file note without lines and puts it before the line notes", () => {
    const markdown = write([
      {
        id: "src/example.ts|n9|n9",
        file: "src/example.ts",
        body: "Rename the helper.",
        start: 9,
        end: 9,
        code: "+function h() {}",
      },
      {
        id: "src/example.ts|*|*",
        file: "src/example.ts",
        body: "This module does two unrelated jobs. Split it.",
        scope: "file",
        start: 0,
        end: 0,
      },
    ]);

    expect(markdown).toContain(
      "### src/example.ts (whole file) <!-- lcr:src/example.ts|*|* -->",
    );
    expect(markdown).not.toContain("src/example.ts:0");
    expect(markdown.indexOf("(whole file)")).toBeLessThan(
      markdown.indexOf("### src/example.ts:9"),
    );
    expect(markdown).toContain(
      "This module does two unrelated jobs. Split it.\n\nStatus: pending",
    );
  });

  test("fences a selected fragment that contains backticks", () => {
    const markdown = write([
      {
        file: "src/example.ts",
        body: "Drop the template literal.",
        start: 3,
        end: 3,
        label: "3:1-8",
        snippet: "`a${b}`",
      },
    ]);

    expect(markdown).toContain("only: `` `a${b}` ``");
  });

  test("fences captured code that contains a fence of its own", () => {
    const markdown = write([
      {
        file: "docs/guide.md",
        body: "Drop this block.",
        start: 2,
        end: 3,
        code: "+```js\n+run()",
      },
    ]);

    expect(markdown).toContain("````diff\n+```js\n+run()\n````");
  });

  test("tells the agent to answer in the file as it works", () => {
    const markdown = write([]);
    expect(markdown).toContain("**Agent** <!-- lcr:m -->");
    expect(markdown).toContain("one at a time");
    expect(markdown).toContain("Preserve any existing category.");
    expect(markdown).toContain("Triage: <category> <!-- lcr:triage -->");
    expect(markdown).toContain("immediately after the note heading");
    expect(markdown).toContain("Leave it unclassified if evidence");
  });
});

test("file notes lead, line notes sort numerically, and whole-line notes precede character selections", () => {
  const at = (suffix: string, start: number, ca?: number): ReviewComment => ({
    id: `src/app.ts|n${start}|n${start}|${ca === undefined ? "" : `${ca}-${ca + 2}|`}#${suffix}`,
    file: "src/app.ts",
    start,
    end: start,
    ...(ca === undefined ? {} : { ca, cb: ca + 2 }),
    body: suffix,
  });
  const notes = [
    at("late", 20),
    at("right", 2, 5),
    at("left", 2, 0),
    at("whole-line", 2),
    {
      id: "src/app.ts|*|*|#file",
      scope: "file" as const,
      file: "src/app.ts",
      start: 0,
      end: 0,
      body: "File-wide concern.",
    },
    overall("|@|@|#overall", "Overall concern."),
  ].map(noteFromComment);
  const originalOrder = notes.map((note) => note.id);
  const doc = parseReview(renderMarkdown({ range: "HEAD", notes }));
  expect(doc.notes.map((note) => note.body)).toEqual([
    "Overall concern.",
    "File-wide concern.",
    "whole-line",
    "left",
    "right",
    "late",
  ]);
  expect(doc.notes.slice(3, 5).map((note) => note.ca)).toEqual([0, 5]);
  expect(notes.map((note) => note.id)).toEqual(originalOrder);
});
