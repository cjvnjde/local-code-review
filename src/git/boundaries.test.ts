import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readBlob, withMediaHashes } from "./blob.ts";
import { runGit } from "./commands.ts";
import {
  diffBase,
  diffSides,
  getDiff,
  getDiffSnapshot,
  getFileContext,
  INDEX,
  withStableDiffFile,
  validateDiff,
  WORKTREE,
} from "./diff.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function repository() {
  const root = await mkdtemp(path.join(tmpdir(), "lcr-git-boundary-"));
  roots.push(root);
  await runGit(["init", "-q", "-b", "main"], root);
  await runGit(["config", "user.name", "Reviewer"], root);
  await runGit(["config", "user.email", "reviewer@example.test"], root);
  await writeFile(path.join(root, "app.txt"), "one\ntwo\nthree\nfour\nfive\n");
  await runGit(["add", "-A"], root);
  await commit(root, "initial");
  return root;
}

const commit = (root: string, message: string) =>
  runGit(["-c", "commit.gpgsign=false", "commit", "-qam", message], root);
const source = (repoRoot: string, diffArgs: string[] = []) => ({
  repoRoot,
  diffArgs,
  context: 0,
});
const decode = (value: Uint8Array | null) =>
  value === null ? null : new TextDecoder().decode(value);

describe("Git diff isolation and revision boundaries", () => {
  test("option values that name refs are not pinned as revisions", async () => {
    const root = await repository();
    await writeFile(
      path.join(root, "app.txt"),
      "one\nHEAD.. marker\nthree\nfour\nfive\n",
    );
    const head = (await runGit(["rev-parse", "HEAD^{commit}"], root)).trim();

    for (const [args, old] of [
      [["-G", "HEAD"], INDEX],
      [["-G", "HEAD.."], INDEX],
      [["-G", "HEAD", "HEAD"], head],
      [["-U", "HEAD"], head],
      [["--unified", "HEAD"], head],
      [["--inter-hunk-context", "3", "HEAD"], head],
      [["--stat-width", "80", "HEAD"], head],
    ] as const) {
      const snapshot = await getDiffSnapshot(source(root, [...args]));
      expect(snapshot.files.map((file) => file.path)).toContain("app.txt");
      expect(snapshot.sides).toEqual({ old, new: WORKTREE });
    }
  });

  test("adding another changed file preserves the first file's viewed fingerprint", async () => {
    const root = await repository();
    const selected = source(root);
    await writeFile(path.join(root, "app.txt"), "edited\n");
    const [before] = await getDiff(selected);
    await writeFile(path.join(root, "second.txt"), "unrelated\n");
    const [after] = await getDiff(selected);
    expect(after).toEqual(before);
  });

  test("reversed diffs resolve blob sides in displayed order and keep untracked files", async () => {
    const root = await repository();
    const committed = await readFile(path.join(root, "app.txt"), "utf8");
    await writeFile(path.join(root, "app.txt"), "staged\n");
    await runGit(["add", "--", "app.txt"], root);
    await writeFile(path.join(root, "app.txt"), "working\n");
    await writeFile(path.join(root, "untracked.txt"), "new\n");

    for (const [args, oldText, newText] of [
      [["-R"], "working\n", "staged\n"],
      [["--cached", "-R"], "staged\n", committed],
      [["HEAD", "-R"], "working\n", committed],
    ] as const) {
      const selected = source(root, [...args]);
      const sides = await diffSides(selected);
      expect(decode(await readBlob(root, sides.old, "app.txt"))).toBe(oldText);
      expect(decode(await readBlob(root, sides.new, "app.txt"))).toBe(newText);
      const files = await getDiff(selected);
      expect(
        files.find((file) => file.path === "app.txt")!.rows,
      ).toContainEqual({
        t: "del",
        o: 1,
        text: oldText.trim(),
      });
      if (!args.some((arg) => arg === "--cached"))
        expect(
          files.find((file) => file.path === "untracked.txt"),
        ).toMatchObject({
          status: "deleted",
          removed: 1,
        });
    }
    expect(await runGit(["ls-files", "--", "untracked.txt"], root)).toBe("");
  });

  test("reversed binary ranges preserve quoted filenames and display the matching bytes", async () => {
    const root = await repository();
    const file = 'emoji🙂"image.png';
    const before = new Uint8Array([0, 1, 2]);
    const after = new Uint8Array([0, 3, 4]);
    await writeFile(path.join(root, file), before);
    await runGit(["add", "--", file], root);
    await commit(root, "image before");
    await writeFile(path.join(root, file), after);
    await commit(root, "image after");
    const selected = source(root, ["-R", "HEAD~1..HEAD"]);
    const files = await getDiff(selected);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: file, binary: true });
    const sides = await diffSides(selected);
    expect(await readBlob(root, sides.old, file)).toEqual(after);
    expect(await readBlob(root, sides.new, file)).toEqual(before);
  });

  test("validation checks arguments without turning untracked files into intent-to-add entries", async () => {
    const root = await repository();
    await writeFile(path.join(root, "untracked.txt"), "new\n");
    const before = await runGit(["status", "--porcelain=v1", "-z"], root);
    await validateDiff(source(root));
    expect(await runGit(["status", "--porcelain=v1", "-z"], root)).toBe(before);
    await expect(
      validateDiff(source(root, ["missing-revision", "--"])),
    ).rejects.toThrow();
    expect(await runGit(["status", "--porcelain=v1", "-z"], root)).toBe(before);
    expect(await runGit(["ls-files", "--", "untracked.txt"], root)).toBe("");
  });

  test("review reads preserve index bytes, intent-to-add entries, and unstaged deletions", async () => {
    const root = await repository();
    await writeFile(path.join(root, "staged.txt"), "staged\n");
    await runGit(["add", "--", "staged.txt"], root);
    await writeFile(path.join(root, "intent.txt"), "intent\n");
    await runGit(["add", "-N", "--", "intent.txt"], root);
    await rm(path.join(root, "app.txt"));
    await writeFile(path.join(root, "untracked.txt"), "new\n");
    const binary = new Uint8Array([0, 1, 2, 3]);
    await writeFile(path.join(root, "untracked.png"), binary);
    const indexPath = path.join(root, ".git", "index");
    const before = await readFile(indexPath);
    const staged = await runGit(["diff", "--cached", "--binary"], root);
    const status = await runGit(
      ["--no-optional-locks", "status", "--porcelain=v1", "-z"],
      root,
    );
    expect(status).toContain(" D app.txt\0");
    expect(status).toContain(" A intent.txt\0");

    for (const args of [
      [],
      ["HEAD"],
      ["--"],
      ["--cached"],
      ["HEAD..HEAD"],
      ["HEAD...HEAD"],
      ["HEAD", "--", "untracked.txt"],
    ]) {
      const selected = source(root, args);
      await validateDiff(selected);
      const files = await getDiff(selected);
      if (args.length === 0 || args[0] === "--") {
        expect(files.find((file) => file.path === "app.txt")).toMatchObject({
          status: "deleted",
          removed: 5,
        });
        expect(
          files.find((file) => file.path === "untracked.txt"),
        ).toMatchObject({
          status: "added",
          added: 1,
        });
        expect(
          files.find((file) => file.path === "untracked.png"),
        ).toMatchObject({
          status: "added",
          binary: true,
        });
        const sides = await diffSides(selected);
        expect(await readBlob(root, sides.old, "untracked.png")).toBeNull();
        expect(await readBlob(root, sides.new, "untracked.png")).toEqual(
          binary,
        );
      }
      if (args[0] === "--cached")
        expect(files.map((file) => file.path)).toEqual(["staged.txt"]);
      await getFileContext(selected, "app.txt", 1, 5);
      expect(await readFile(indexPath)).toEqual(before);
      expect(await runGit(["diff", "--cached", "--binary"], root)).toBe(staged);
      expect(
        await runGit(
          ["--no-optional-locks", "status", "--porcelain=v1", "-z"],
          root,
        ),
      ).toBe(status);
    }
    await expect(
      getDiff(source(root, ["missing-revision", "--"])),
    ).rejects.toThrow();
    expect(await readFile(indexPath)).toEqual(before);
  });

  test("unborn repositories without an index stay index-free while reading untracked files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lcr-no-index-"));
    roots.push(root);
    await runGit(["init", "-q", "-b", "main"], root);
    await writeFile(path.join(root, "new.txt"), "new\n");
    await validateDiff(source(root));
    expect(await getDiff(source(root))).toMatchObject([
      { path: "new.txt", status: "added", added: 1 },
    ]);
    expect(await getFileContext(source(root), "new.txt", 1, 1)).toEqual([]);
    await expect(
      readFile(path.join(root, ".git", "index")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("a narrow expansion includes a reintroduced untracked file without a prior diff read", async () => {
    const root = await repository();
    await runGit(["rm", "--", "app.txt"], root);
    await commit(root, "remove app");
    await writeFile(
      path.join(root, "app.txt"),
      "one\ntwo\nchanged\nfour\nfive\n",
    );
    const before = await readFile(path.join(root, ".git", "index"));
    const selected = source(root, ["HEAD~1", "--", "app.txt"]);
    expect(await getFileContext(selected, "app.txt", 2, 4)).toEqual([
      { t: "ctx", o: 2, n: 2, text: "two" },
      { t: "ctx", o: 4, n: 4, text: "four" },
    ]);
    expect(await getDiff(selected)).toMatchObject([
      { path: "app.txt", status: "modified", added: 1, removed: 1 },
    ]);
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(before);
    expect(await runGit(["ls-files", "--", "app.txt"], root)).toBe("");
  });

  test("linked worktrees and split indexes keep their original index bytes", async () => {
    const root = await repository();
    const linked = path.join(root, "linked");
    await runGit(["worktree", "add", "-q", "-b", "linked", linked], root);
    await runGit(["update-index", "--split-index"], linked);
    await rm(path.join(linked, "app.txt"));
    const untracked = "new\nliteral[1].txt";
    await writeFile(path.join(linked, untracked), "new\n");
    const indexPath = (
      await runGit(
        ["rev-parse", "--path-format=absolute", "--git-path", "index"],
        linked,
      )
    ).trim();
    const before = await readFile(indexPath);
    const files = await getDiff(source(linked, ["--"]));
    expect(files.find((file) => file.path === "app.txt")).toMatchObject({
      status: "deleted",
      removed: 5,
    });
    expect(files.find((file) => file.path === untracked)).toMatchObject({
      status: "added",
      added: 1,
    });
    expect(await readFile(indexPath)).toEqual(before);
    expect(await runGit(["diff", "--cached"], linked)).toBe("");
  });

  test("cached review uses staged bytes and leaves untracked and later edits alone", async () => {
    const root = await repository();
    await writeFile(path.join(root, "app.txt"), "staged\n");
    await runGit(["add", "--", "app.txt"], root);
    await writeFile(path.join(root, "app.txt"), "working\n");
    await writeFile(path.join(root, "untracked.txt"), "untracked\n");
    const before = await runGit(["status", "--porcelain=v1", "-z"], root);
    const files = await getDiff(
      source(root, ["--cached", "main", "--", "app.txt"]),
    );
    expect(files.map((file) => file.path)).toEqual(["app.txt"]);
    expect(files[0]!.rows.filter((row) => row.t === "add")).toEqual([
      { t: "add", n: 1, text: "staged" },
    ]);
    const sides = await diffSides(
      source(root, ["--cached", "main", "--", "app.txt"]),
    );
    expect(sides).toEqual({ old: "main", new: INDEX });
    expect(decode(await readBlob(root, sides.new, "app.txt"))).toBe("staged\n");
    expect(await runGit(["status", "--porcelain=v1", "-z"], root)).toBe(before);
  });

  test("symmetric revisions use the true common ancestor after both branches diverge", async () => {
    const root = await repository();
    const ancestor = (await runGit(["rev-parse", "HEAD"], root)).trim();
    await runGit(["checkout", "-qb", "feature"], root);
    await writeFile(path.join(root, "app.txt"), "feature\n");
    await commit(root, "feature");
    await runGit(["checkout", "-q", "main"], root);
    await writeFile(path.join(root, "app.txt"), "main moved\n");
    await commit(root, "main moved");
    const selected = source(root, ["main...feature", "--", "app.txt"]);
    expect(await diffSides(selected)).toEqual({
      old: ancestor,
      new: "feature",
    });
    expect(await diffBase(selected)).toBe(ancestor.slice(0, 12));
    const files = await getDiff(selected);
    expect(
      files[0]!.rows.filter((row) => row.t === "del").map((row) => row.text),
    ).toEqual(["one", "two", "three", "four", "five"]);
    expect(files[0]!.rows.some((row) => row.text === "main moved")).toBe(false);
  });

  test("omitted range endpoints resolve to HEAD for both ordinary and symmetric comparisons", async () => {
    const root = await repository();
    const ancestor = (await runGit(["rev-parse", "HEAD"], root)).trim();
    await writeFile(path.join(root, "app.txt"), "second\n");
    await commit(root, "second");
    for (const args of [["main.."], ["..main"]])
      expect(await diffSides(source(root, args))).toEqual({
        old: args[0]!.startsWith("..") ? "HEAD" : "main",
        new: args[0]!.startsWith("..") ? "main" : "HEAD",
      });
    expect(await diffSides(source(root, ["HEAD~1..."]))).toEqual({
      old: ancestor,
      new: "HEAD",
    });
    expect(await diffSides(source(root, ["...HEAD~1"]))).toEqual({
      old: ancestor,
      new: "HEAD~1",
    });
  });

  test("pathspecs after -- never masquerade as revisions even when a branch has that name", async () => {
    const root = await repository();
    await writeFile(path.join(root, "main"), "file named like branch\n");
    const selected = source(root, ["--", "main"]);
    expect(await diffSides(selected)).toEqual({ old: INDEX, new: WORKTREE });
    expect((await getDiff(selected)).map((file) => file.path)).toEqual([
      "main",
    ]);
  });

  test("an explicitly pinned worktree base survives later commits", async () => {
    const root = await repository();
    const base = (await runGit(["rev-parse", "HEAD"], root)).trim();
    await writeFile(path.join(root, "app.txt"), "committed later\n");
    await commit(root, "later");
    const selected = { ...source(root), worktreeBase: base };
    expect(await diffSides(selected)).toEqual({ old: base, new: WORKTREE });
    expect(await getDiff(source(root))).toEqual([]);
    const files = await getDiff(selected);
    expect(files[0]!.removed).toBe(5);
    expect(files[0]!.rows.filter((row) => row.t === "add")).toEqual([
      { t: "add", n: 1, text: "committed later" },
    ]);
  });

  test("Git formatting and external diff configuration cannot replace the review diff", async () => {
    const root = await repository();
    const file = "naïve file.txt";
    await writeFile(path.join(root, file), "header\n\nold\n");
    await runGit(["add", "--", file], root);
    await commit(root, "unicode file");
    await runGit(["config", "core.quotepath", "true"], root);
    await runGit(["config", "diff.noprefix", "true"], root);
    await runGit(["config", "diff.suppressBlankEmpty", "true"], root);
    await runGit(["config", "diff.external", "false"], root);
    await writeFile(path.join(root, file), "header\n\nnew\n");
    const files = await getDiff({ ...source(root), context: 3 });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: file, added: 1, removed: 1 });
    expect(files[0]!.rows.slice(1)).toEqual([
      { t: "ctx", n: 1, o: 1, text: "header" },
      { t: "ctx", n: 2, o: 2, text: "" },
      { t: "del", o: 3, text: "old" },
      { t: "add", n: 3, text: "new" },
    ]);
  });

  test("real Git paths with tabs, newlines, quotes and backslashes roundtrip unchanged", async () => {
    const root = await repository();
    const names = [
      "tab\tname.txt",
      "line\nname.txt",
      'quote"name.txt',
      "back\\slash.txt",
      'emoji🙂"name.txt',
      "emoji🧪\ttab.txt",
    ];
    for (const file of names)
      await writeFile(path.join(root, file), "before\n");
    await runGit(["add", "-A"], root);
    await commit(root, "unusual names");
    for (const file of names) await writeFile(path.join(root, file), "after\n");
    const files = await getDiff(source(root));
    expect(files.map((file) => file.path).sort()).toEqual([...names].sort());
    for (const file of files) {
      expect(file.rows.filter((row) => row.t === "add")).toEqual([
        { t: "add", n: 1, text: "after" },
      ]);
      expect(decode(await readBlob(root, "HEAD", file.path))).toBe("before\n");
    }
  });

  test("renamed files retain old blob identity and deleted files retain old-side rows", async () => {
    const root = await repository();
    await writeFile(path.join(root, "deleted.txt"), "gone\n");
    await runGit(["add", "-A"], root);
    await commit(root, "second file");
    await runGit(["mv", "app.txt", "renamed.txt"], root);
    await runGit(["rm", "-q", "deleted.txt"], root);
    const files = await getDiff(source(root));
    expect(files.find((file) => file.path === "deleted.txt")).toMatchObject({
      status: "deleted",
      added: 0,
      removed: 1,
    });
    const renamed = files.find((file) => file.path === "renamed.txt")!;
    expect(renamed).toMatchObject({
      status: "renamed",
      from: "app.txt",
      added: 0,
      removed: 0,
    });
    expect(decode(await readBlob(root, "HEAD", renamed.from!))).toBe(
      "one\ntwo\nthree\nfour\nfive\n",
    );
    expect(await readBlob(root, "HEAD", renamed.path)).toBeNull();
  });

  test("copy detection retains the source path for before-side media", async () => {
    const root = await repository();
    const bytes = new Uint8Array([0, 12, 255, 34]);
    await writeFile(path.join(root, "source.png"), bytes);
    await runGit(["add", "--", "source.png"], root);
    await commit(root, "add source image");
    await writeFile(path.join(root, "copy.png"), bytes);

    const selected = source(root, ["-C", "--find-copies-harder"]);
    const files = await getDiff(selected);
    const copy = files.find((file) => file.path === "copy.png");
    expect(copy).toMatchObject({
      path: "copy.png",
      from: "source.png",
      status: "added",
    });
    const sides = await diffSides(selected);
    expect(await readBlob(root, sides.old, copy!.from!)).toEqual(bytes);
    expect(await readBlob(root, sides.new, copy!.path)).toEqual(bytes);
  });

  test("a symmetric diff and its media share the current merge-base snapshot", async () => {
    const root = await repository();
    const original = new Uint8Array([0, 1, 1]);
    const mainAsset = new Uint8Array([0, 2, 2]);
    const featureAsset = new Uint8Array([0, 3, 3]);
    await writeFile(path.join(root, "asset.png"), original);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "add baseline image");
    const initialBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "feature"], root);
    await writeFile(path.join(root, "feature.txt"), "feature branch\n");
    await runGit(["add", "--", "feature.txt"], root);
    await commit(root, "start feature");
    const selected = source(root, ["main...feature"]);
    const initial = await getDiffSnapshot(selected);
    expect(initial.sides.old).toBe(initialBase);
    expect(await readBlob(root, initial.sides.old, "asset.png")).toEqual(
      original,
    );

    await runGit(["checkout", "main"], root);
    await writeFile(path.join(root, "asset.png"), mainAsset);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "update main image");
    const advancedBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "feature"], root);
    await runGit(
      ["-c", "commit.gpgsign=false", "merge", "--no-edit", "main"],
      root,
    );
    await writeFile(path.join(root, "asset.png"), featureAsset);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "update feature image");

    const current = await getDiffSnapshot(selected);
    const currentAsset = current.files.find(
      (file) => file.path === "asset.png",
    );
    expect(current.sides.old).toBe(advancedBase);
    expect(currentAsset).toMatchObject({ path: "asset.png", binary: true });
    expect(await readBlob(root, current.sides.old, "asset.png")).toEqual(
      mainAsset,
    );
    expect(await readBlob(root, current.sides.new, "asset.png")).toEqual(
      featureAsset,
    );
  });

  test("context rejects stale and changed-then-reverted worktree snapshots", async () => {
    const root = await repository();
    const app = path.join(root, "app.txt");
    await writeFile(app, "one\ntwo\nchanged\nfour\nfive\n");
    const selected = source(root);
    const [displayed] = await getDiff(selected);
    expect(
      await withStableDiffFile(
        selected,
        "app.txt",
        displayed!.hash,
        (snapshot) => getFileContext(snapshot, "app.txt", 2, 4),
      ),
    ).toEqual([
      { t: "ctx", o: 2, n: 2, text: "two" },
      { t: "ctx", o: 4, n: 4, text: "four" },
    ]);
    let reads = 0;

    await writeFile(app, "one\ntwo\nchanged again\nfour\nfive\n");
    await expect(
      withStableDiffFile(
        selected,
        "app.txt",
        displayed!.hash,
        async (snapshot) => {
          reads++;
          return getFileContext(snapshot, "app.txt", 2, 4);
        },
      ),
    ).rejects.toThrow("The Git diff changed while context was loading.");
    expect(reads).toBe(0);

    const current = (await getDiff(selected))[0]!;
    const original = await readFile(app);
    await expect(
      withStableDiffFile(
        selected,
        "app.txt",
        current.hash,
        async (snapshot) => {
          const temporary = path.join(root, "context-race.tmp");
          await writeFile(temporary, "temporary edit\n");
          await rename(temporary, app);
          await writeFile(temporary, original);
          await rename(temporary, app);
          expect((await getDiff(selected))[0]!.hash).toBe(current.hash);
          return getFileContext(snapshot, "app.txt", 2, 4);
        },
      ),
    ).rejects.toThrow("The Git diff changed while context was loading.");
  });

  test("relative worktree paths keep their actual file identity during context reads", async () => {
    const root = await repository();
    const directory = path.join(root, "src");
    const app = path.join(directory, "sample.txt");
    const temporary = path.join(directory, "sample.tmp");
    await mkdir(directory);
    await writeFile(app, "one\ntwo\nthree\nfour\nfive\n");
    await writeFile(path.join(root, "sr"), "ordinary file\n");
    await runGit(["add", "--", "src/sample.txt", "sr"], root);
    await commit(root, "add relative sample");
    await writeFile(app, "one\ntwo\n--relative=src\nfour\nfive\n");

    for (const [args, displayedPath] of [
      [["--relative=src", "HEAD"], "sample.txt"],
      [["--relative=unused", "--relative=src", "HEAD"], "sample.txt"],
      [["--relative=unused", "--relative=sr", "HEAD"], "c/sample.txt"],
      [["--relative=src", "--no-relative", "HEAD"], "src/sample.txt"],
      [["--relative=src", "--no-relative", "--relative", "HEAD"], "sample.txt"],
      [
        ["--relative=src", "--no-relative", "--relative=", "HEAD"],
        "src/sample.txt",
      ],
      [["-G", "--relative=src", "HEAD"], "src/sample.txt"],
    ] as const) {
      const selected = source(root, [...args]);
      const [displayed] = await getDiff(selected);
      expect(displayed?.path).toBe(displayedPath);
      const original = await readFile(app);
      if (displayedPath === "c/sample.txt") {
        const stableRows = await withStableDiffFile(
          selected,
          displayed!.path,
          displayed!.hash,
          (snapshot) => getFileContext(snapshot, displayed!.path, 1, 2),
        );
        expect(stableRows).toContainEqual({
          t: "ctx",
          o: 1,
          n: 1,
          text: "one",
        });
      }
      await expect(
        withStableDiffFile(
          selected,
          displayed!.path,
          displayed!.hash,
          async (snapshot) => {
            await writeFile(temporary, `prepended\n${original}`);
            await rename(temporary, app);
            try {
              return await getFileContext(snapshot, displayed!.path, 1, 2);
            } finally {
              await writeFile(temporary, original);
              await rename(temporary, app);
            }
          },
        ),
      ).rejects.toThrow("The Git diff changed while context was loading.");
    }

    const optionPath = path.join(root, "--relative=unused");
    const optionTemporary = path.join(root, "relative-option.tmp");
    await writeFile(optionPath, "before\n");
    await runGit(["add", "--", "--relative=unused"], root);
    await commit(root, "add relative-looking filename");
    await writeFile(optionPath, "after\n");
    const afterSeparator = source(root, ["HEAD", "--", "--relative=unused"]);
    const [optionFile] = await getDiff(afterSeparator);
    expect(optionFile?.path).toBe("--relative=unused");
    const optionOriginal = await readFile(optionPath);
    await expect(
      withStableDiffFile(
        afterSeparator,
        optionFile!.path,
        optionFile!.hash,
        async (snapshot) => {
          await writeFile(optionTemporary, `preface\n${optionOriginal}`);
          await rename(optionTemporary, optionPath);
          try {
            return await getFileContext(snapshot, optionFile!.path, 1, 1);
          } finally {
            await writeFile(optionTemporary, optionOriginal);
            await rename(optionTemporary, optionPath);
          }
        },
      ),
    ).rejects.toThrow("The Git diff changed while context was loading.");
  });

  test("context reads stay pinned when range refs move and return to the same patch hash", async () => {
    const root = await repository();
    const app = path.join(root, "app.txt");
    const commitVersion = async (
      shared: string,
      delta: string,
      label: string,
    ) => {
      await writeFile(
        app,
        ["one", shared, "three", "four", delta, "six", "seven"].join("\n") +
          "\n",
      );
      await runGit(["add", "-A"], root);
      await commit(root, label);
      return (await runGit(["rev-parse", "HEAD"], root)).trim();
    };
    const before = await commitVersion(
      "original shared context",
      "before",
      "old",
    );
    const after = await commitVersion(
      "original shared context",
      "after",
      "new",
    );
    const temporaryBefore = await commitVersion(
      "TRANSIENT shared context",
      "before",
      "temporary old",
    );
    const temporaryAfter = await commitVersion(
      "TRANSIENT shared context",
      "after",
      "temporary new",
    );
    const updateRefs = async (base: string, target: string) => {
      await runGit(["update-ref", "refs/heads/base", base], root);
      await runGit(["update-ref", "refs/heads/target", target], root);
    };

    await updateRefs(before, after);
    const selected = source(root, ["base..target"]);
    const [displayed] = await getDiff(selected);
    const rows = await withStableDiffFile(
      selected,
      displayed!.path,
      displayed!.hash,
      async (snapshot) => {
        await updateRefs(temporaryBefore, temporaryAfter);
        try {
          return await getFileContext(snapshot, displayed!.path, 1, 3);
        } finally {
          await updateRefs(before, after);
        }
      },
    );

    expect((await getDiff(selected))[0]!.hash).toBe(displayed!.hash);
    expect(rows[1]).toMatchObject({
      t: "ctx",
      n: 2,
      o: 2,
      text: "original shared context",
    });
  });

  test("dot relative prefixes match Git's literal path stripping", async () => {
    const root = await repository();
    const dotFile = path.join(root, ".sample");
    const dotDirectory = path.join(root, ".tools");
    const dotToolFile = path.join(dotDirectory, "sample");
    await mkdir(dotDirectory);
    await writeFile(dotFile, "before\n");
    await writeFile(dotToolFile, "before\n");
    await runGit(["add", "--", ".sample", ".tools/sample"], root);
    await commit(root, "add dot-prefixed paths");
    await writeFile(dotFile, "after\n");
    await writeFile(dotToolFile, "after\n");

    for (const [args, paths] of [
      [
        ["--relative=.", "HEAD"],
        [
          ["sample", dotFile],
          ["tools/sample", dotToolFile],
        ],
      ],
      [
        ["--relative", "HEAD"],
        [
          [".sample", dotFile],
          [".tools/sample", dotToolFile],
        ],
      ],
    ] as const) {
      const selected = source(root, [...args]);
      const files = await getDiff(selected);
      for (const [displayedPath, actualPath] of paths) {
        const displayed = files.find((file) => file.path === displayedPath);
        expect(displayed).toBeDefined();
        const temporary = `${actualPath}.tmp`;
        const original = await readFile(actualPath);
        await expect(
          withStableDiffFile(
            selected,
            displayedPath,
            displayed!.hash,
            async (snapshot) => {
              await writeFile(
                temporary,
                Buffer.concat([Buffer.from("preface\n"), original]),
              );
              await rename(temporary, actualPath);
              try {
                return await getFileContext(snapshot, displayedPath, 1, 1);
              } finally {
                await writeFile(temporary, original);
                await rename(temporary, actualPath);
              }
            },
          ),
        ).rejects.toThrow("The Git diff changed while context was loading.");
      }
    }
  });

  test("copy-only patch hashes stay stable while media identity follows blob revisions", async () => {
    const root = await repository();
    const firstMedia = new Uint8Array([0, 10, 20, 30]);
    const nextMedia = new Uint8Array([0, 40, 50, 60]);
    const asset = path.join(root, "asset.png");
    const copy = path.join(root, "copied.png");
    await writeFile(asset, firstMedia);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "add first media");
    const firstBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "target-one"], root);
    await writeFile(copy, firstMedia);
    await runGit(["add", "--", "copied.png"], root);
    await commit(root, "copy first media");
    const firstTarget = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "base-two", "main"], root);
    await writeFile(asset, nextMedia);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "advance base media");
    const nextBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "target-two", "base-two"], root);
    await writeFile(copy, nextMedia);
    await runGit(["add", "--", "copied.png"], root);
    await commit(root, "copy next media");
    const nextTarget = (await runGit(["rev-parse", "HEAD"], root)).trim();

    const selected = source(root, [
      "-C",
      "--find-copies-harder",
      "base..target",
    ]);
    await runGit(["update-ref", "refs/heads/base", firstBase], root);
    await runGit(["update-ref", "refs/heads/target", firstTarget], root);
    const firstSnapshot = await getDiffSnapshot(selected);
    const firstFiles = await withMediaHashes(
      root,
      firstSnapshot.files,
      firstSnapshot.sides,
    );
    const firstCopy = firstFiles.find((file) => file.path === "copied.png")!;

    await runGit(["update-ref", "refs/heads/base", nextBase], root);
    await runGit(["update-ref", "refs/heads/target", nextTarget], root);
    const nextSnapshot = await getDiffSnapshot(selected);
    const nextFiles = await withMediaHashes(
      root,
      nextSnapshot.files,
      nextSnapshot.sides,
    );
    const nextCopy = nextFiles.find((file) => file.path === "copied.png")!;

    expect(firstCopy).toMatchObject({ from: "asset.png", status: "added" });
    expect(nextCopy).toMatchObject({ from: "asset.png", status: "added" });
    expect(firstCopy.hash).toBe(nextCopy.hash);
    expect(firstCopy.mediaHash).not.toBe(nextCopy.mediaHash);
    expect(
      await readBlob(root, nextSnapshot.sides.old, nextCopy.from!),
    ).toEqual(nextMedia);
    expect(await readBlob(root, nextSnapshot.sides.new, nextCopy.path)).toEqual(
      nextMedia,
    );
  });

  test("rename-only patch hashes stay stable while media identity follows blob revisions", async () => {
    const root = await repository();
    const firstMedia = new Uint8Array([0, 11, 21, 31]);
    const nextMedia = new Uint8Array([0, 41, 51, 61]);
    const asset = path.join(root, "asset.png");
    await writeFile(asset, firstMedia);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "add first media");
    const firstBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "target-one"], root);
    await runGit(["mv", "--", "asset.png", "renamed.png"], root);
    await commit(root, "rename first media");
    const firstTarget = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "base-two", "main"], root);
    await writeFile(asset, nextMedia);
    await runGit(["add", "--", "asset.png"], root);
    await commit(root, "advance base media");
    const nextBase = (await runGit(["rev-parse", "HEAD"], root)).trim();

    await runGit(["checkout", "-qb", "target-two", "base-two"], root);
    await runGit(["mv", "--", "asset.png", "renamed.png"], root);
    await commit(root, "rename next media");
    const nextTarget = (await runGit(["rev-parse", "HEAD"], root)).trim();

    const selected = source(root, ["-M", "base..target"]);
    await runGit(["update-ref", "refs/heads/base", firstBase], root);
    await runGit(["update-ref", "refs/heads/target", firstTarget], root);
    const firstSnapshot = await getDiffSnapshot(selected);
    const firstFiles = await withMediaHashes(
      root,
      firstSnapshot.files,
      firstSnapshot.sides,
    );
    const firstRename = firstFiles.find((file) => file.path === "renamed.png")!;

    await runGit(["update-ref", "refs/heads/base", nextBase], root);
    await runGit(["update-ref", "refs/heads/target", nextTarget], root);
    const nextSnapshot = await getDiffSnapshot(selected);
    const nextFiles = await withMediaHashes(
      root,
      nextSnapshot.files,
      nextSnapshot.sides,
    );
    const nextRename = nextFiles.find((file) => file.path === "renamed.png")!;

    expect(firstRename).toMatchObject({
      from: "asset.png",
      status: "renamed",
    });
    expect(nextRename).toMatchObject({
      from: "asset.png",
      status: "renamed",
    });
    expect(firstRename.hash).toBe(nextRename.hash);
    expect(firstRename.mediaHash).not.toBe(nextRename.mediaHash);
    expect(
      await readBlob(root, nextSnapshot.sides.old, nextRename.from!),
    ).toEqual(nextMedia);
    expect(
      await readBlob(root, nextSnapshot.sides.new, nextRename.path),
    ).toEqual(nextMedia);
  });
});

describe("context and blob filesystem boundaries", () => {
  test("expansion of an edited rename keeps the old line numbers and literal new name", async () => {
    const root = await repository();
    const file = ":(literal)renamed.txt";
    await runGit(["mv", "--", "app.txt", file], root);
    await writeFile(
      path.join(root, file),
      "inserted\none\ntwo\nthree\nfour\nfive\n",
    );
    const selected = source(root, ["-U0", "HEAD"]);
    expect(await getDiff(selected)).toMatchObject([
      { status: "renamed", from: "app.txt", path: file },
    ]);
    expect(await getFileContext(selected, file, 3, 4)).toEqual([
      { t: "ctx", o: 2, n: 3, text: "two" },
      { t: "ctx", o: 3, n: 4, text: "three" },
    ]);
  });

  test("requesting context cannot widen the review's path selection", async () => {
    const root = await repository();
    await writeFile(
      path.join(root, "app.txt"),
      "one\nTWO\nthree\nfour\nfive\n",
    );
    const selected = source(root, ["HEAD", "--", "other.txt"]);
    expect(await getFileContext(selected, "app.txt", 3, 3)).toEqual([]);
  });

  test("expands paths displayed with Git's relative prefix and optional patch stats", async () => {
    const root = await repository();
    await mkdir(path.join(root, "src"));
    await runGit(["mv", "app.txt", "src/app.txt"], root);
    await commit(root, "move app");
    await writeFile(
      path.join(root, "src/app.txt"),
      "one\nTWO\nthree\nfour\nfive\n",
    );
    const selected = source(root, [
      "--relative=src",
      "--patch",
      "--stat",
      "--unified=0",
      "HEAD",
    ]);
    expect(await getDiff(selected)).toMatchObject([{ path: "app.txt" }]);
    expect(await getFileContext(selected, "app.txt", 4, 4)).toEqual([
      { t: "ctx", o: 4, n: 4, text: "four" },
    ]);
  });

  test("expands unchanged new-side lines with shifted old numbers after an insertion", async () => {
    const root = await repository();
    await writeFile(
      path.join(root, "app.txt"),
      "inserted\none\ntwo\nthree\nfour\nfive\n",
    );
    expect(
      await getFileContext(
        source(root, ["HEAD", "--", "app.txt"]),
        "app.txt",
        2,
        3,
      ),
    ).toEqual([
      { t: "ctx", o: 1, n: 2, text: "one" },
      { t: "ctx", o: 2, n: 3, text: "two" },
    ]);
  });

  test("expansion reads the chosen commit range rather than unrelated working-copy content", async () => {
    const root = await repository();
    await writeFile(
      path.join(root, "app.txt"),
      "one\ntwo\nchanged\nfour\nfive\n",
    );
    await commit(root, "range endpoint");
    await writeFile(path.join(root, "app.txt"), "unrelated working tree\n");
    expect(
      await getFileContext(source(root, ["HEAD~1..HEAD"]), "app.txt", 2, 4),
    ).toEqual([
      { t: "ctx", o: 2, n: 2, text: "two" },
      { t: "ctx", o: 4, n: 4, text: "four" },
    ]);
  });

  test("caps context expansions at 20000 inclusive rows without an off-by-one", async () => {
    const root = await repository();
    const lines = Array.from(
      { length: 20002 },
      (_, index) => `line ${index + 1}`,
    );
    await writeFile(path.join(root, "app.txt"), lines.join("\n") + "\n");
    await commit(root, "large file");
    await writeFile(
      path.join(root, "app.txt"),
      [...lines, "added"].join("\n") + "\n",
    );
    const rows = await getFileContext(source(root), "app.txt", 2, 50000);
    expect(rows).toHaveLength(20000);
    expect(rows[0]).toEqual({ t: "ctx", o: 2, n: 2, text: "line 2" });
    expect(rows.at(-1)).toEqual({
      t: "ctx",
      o: 20001,
      n: 20001,
      text: "line 20001",
    });
  });

  test("invalid numeric expansion inputs return no rows without needing a repository", async () => {
    for (const [start, end] of [
      [1.5, 2],
      [1, 2.5],
      [NaN, 2],
      [1, Infinity],
      [Infinity, Infinity],
    ])
      expect(
        await getFileContext(
          source("/not-a-repository"),
          "app.txt",
          start!,
          end!,
        ),
      ).toEqual([]);
  });

  test("empty blobs are present bytes, while deleted blobs and directories are absent", async () => {
    const root = await repository();
    await writeFile(path.join(root, "empty.png"), new Uint8Array());
    await runGit(["add", "--", "empty.png"], root);
    await commit(root, "empty media");
    for (const side of ["HEAD", INDEX, WORKTREE])
      expect(await readBlob(root, side, "empty.png")).toEqual(new Uint8Array());
    await rm(path.join(root, "empty.png"));
    expect(await readBlob(root, WORKTREE, "empty.png")).toBeNull();
    expect(await readBlob(root, WORKTREE, ".")).toBeNull();
    expect(await readBlob(root, WORKTREE, ".git")).toBeNull();
  });

  test("nested internal symlinks work but directory links to prefix-matching siblings cannot escape", async () => {
    const root = await repository();
    await mkdir(path.join(root, "assets"));
    const bytes = new Uint8Array([0, 255, 128, 42]);
    await writeFile(path.join(root, "assets", "picture.png"), bytes);
    await symlink("assets", path.join(root, "internal"));
    expect(await readBlob(root, WORKTREE, "internal/picture.png")).toEqual(
      bytes,
    );
    const outside = root + "-copy";
    roots.push(outside);
    await mkdir(outside);
    await writeFile(path.join(outside, "private.png"), "secret");
    await symlink(outside, path.join(root, "external"));
    expect(await readBlob(root, WORKTREE, "external/private.png")).toBeNull();
    expect(
      await readBlob(root, WORKTREE, path.join(outside, "private.png")),
    ).toBeNull();
  });
});
