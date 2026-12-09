#!/usr/bin/env bun
import { readAcpConfig } from "./agent/acp.ts";
import { createManagedAgent } from "./agent/managed-agent.ts";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readAttachment, saveAttachment } from "./review/attach.ts";
import { readBlob, withMediaHashes } from "./git/blob.ts";
import { openInBrowser } from "./browser/open.ts";
import { HELP, parseArgs } from "./cli/args.ts";
import { runContextCli } from "./cli/context.ts";
import { runDoctorCli } from "./cli/doctor.ts";
import { libraryNotices } from "./cli/licenses.ts";
import { createReviewRoundStore } from "./review/rounds.ts";
import {
  loadUserSettings,
  resolveAcpPath,
  resolveBrowserDataDir,
  saveUiSettings,
  userConfigFile,
} from "./cli/config.ts";
import { loadThemes, saveTheme } from "./cli/themes.ts";
import { DEFAULT_THEME } from "./shared/themes.ts";
import {
  diffBase,
  diffRangeLabel,
  diffSides,
  fingerprint,
  getDiff,
  getDiffSnapshot,
  getFileContext,
  resolveWorktreeBase,
  validateDiff,
  withStableDiffFile,
} from "./git/diff.ts";
import type { DiffSides, DiffSource } from "./git/diff.ts";
import { openInEditor } from "./cli/editor.ts";
import { createHub } from "./server/events.ts";
import {
  currentBranch,
  findRepoRoot,
  gitIndexPath,
  runGit,
} from "./git/commands.ts";
import { collectGhosts, describeReviews } from "./review/history.ts";
import {
  deleteReviews,
  excludeRelativeOutput,
  listReviews,
} from "./review/output.ts";
import { createSession } from "./review/session.ts";
import { startServer } from "./server/http.ts";
import { createDiffSyntax } from "./server/diff-syntax.ts";
import { createTreeSitter, MAX_SYNTAX_BYTES } from "./server/tree-sitter.ts";
import { createTreeSitterSetup } from "./server/tree-sitter-setup.ts";
import { collectStatuses } from "./review/status.ts";
import { hydrateContextDoc } from "./review/web-context.ts";
import { parseReview } from "./review/thread.ts";
import { RELEASE_VERSION, VERSION } from "./version.ts";
import { createWebReview } from "./web-review/controller.ts";
import { isNoise, watchDir, watchTree } from "./server/watch.ts";
import type { DiffFile } from "./shared/review-types.ts";

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "context") {
    console.log(await runContextCli(argv.slice(1)));
    return;
  }
  if (argv[0] === "doctor") {
    console.log(await runDoctorCli(argv.slice(1)));
    return;
  }
  if (argv[0] === "licenses") {
    if (argv.length !== 1) throw new Error("Usage: lcr licenses");
    console.log(libraryNotices());
    return;
  }
  const explicit = parseArgs(argv);
  if (explicit.help) {
    console.log(HELP);
    return;
  }
  // Asked before anything else: which build this is is answerable outside a repository too.
  if (explicit.version) {
    console.log(`${VERSION} (${RELEASE_VERSION})`);
    process.exit(0);
  }
  const configFile = userConfigFile();
  const settings = await loadUserSettings(explicit, configFile);
  const options = parseArgs(argv, settings);
  const repoRoot = await findRepoRoot();
  process.chdir(repoRoot);
  const acpFile = resolveAcpPath(options, repoRoot);
  const agentConfig = acpFile ? await readAcpConfig(acpFile) : undefined;

  const range = diffRangeLabel(options.diffArgs);
  const diffSource = {
    repoRoot,
    context: options.context,
    diffArgs: options.diffArgs,
    ...(options.diffArgs.length === 0
      ? { worktreeBase: await resolveWorktreeBase(repoRoot) }
      : {}),
  };

  // Reject invalid Git options, revisions and paths before opening any review resources.
  await validateDiff(diffSource);
  await excludeRelativeOutput(repoRoot, options.outDir);
  const initialDiff = await getDiff(diffSource);

  // The revisions the diff is between are fixed by the arguments it was started with, so they are
  // worked out once; what they point at — the working tree, the index — is re-read on every request.
  const [branch, base, sides, indexPath] = await Promise.all([
    currentBranch(repoRoot),
    diffBase(diffSource),
    diffSides(diffSource),
    gitIndexPath(repoRoot),
  ]);
  const backend = createTreeSitter({ enabled: options.treeSitter });
  const diffSidesByFile = new WeakMap<DiffFile, DiffSides>();
  const syntaxFor = (blobSides: DiffSides) =>
    createDiffSyntax(
      (side, file) =>
        readBlob(
          repoRoot,
          side === "old" ? blobSides.old : blobSides.new,
          file,
          MAX_SYNTAX_BYTES,
        ),
      backend,
    );
  const session = createSession(repoRoot, options.outDir, range, {
    range,
    branch,
    base,
    ...(options.id ? { id: options.id } : {}),
  });
  // A restart on the same diff continues its conversation; any other context starts its own. A run
  // given a name continues the review of that name instead, whatever diff it was opened on. The files
  // that did not match are history, reachable from the page's review picker.
  if (!(await session.adoptMatching())) {
    const others = (await listReviews(repoRoot, options.outDir)).length;
    if (others && options.id)
      console.log(
        `\n  nothing saved under "${options.id}" yet; starting that review`,
      );
    else if (others)
      console.log(
        `\n  ${others} earlier review file${others === 1 ? " is" : "s are"} for other diffs; starting fresh`,
      );
  }
  const hub = createHub();
  const treeSitter = createTreeSitterSetup({
    enabled: options.treeSitter,
    getFiles: () => getDiff(diffSource),
    onRefresh: () => {
      backend.reset();
      hub.emit({ type: "diff" });
      hub.emit({ type: "parsers" });
    },
  });
  let webUrl = "";
  const rounds = createReviewRoundStore({
    repoRoot,
    outDir: options.outDir,
    readNotes: async (review) => {
      const absolute = path.resolve(repoRoot, review);
      const name = path.relative(
        path.resolve(repoRoot, options.outDir),
        absolute,
      );
      const doc = await readReview(name);
      return (doc?.notes ?? []).map((note) => ({
        review: absolute,
        noteId: note.id,
        file: note.file,
        label: note.label,
      }));
    },
  });
  const agent = agentConfig
    ? createManagedAgent({
        repoRoot,
        outDir: options.outDir,
        session,
        rounds,
        directory: path.resolve(
          repoRoot,
          (
            await runGit(["rev-parse", "--git-path", "lcr-managed"], repoRoot)
          ).trim(),
        ),
        config: agentConfig,
        notify: () => hub.emit({ type: "review", file: session.file }),
      })
    : undefined;

  /** One saved review parsed back, for reading a ghost note's thread out of its own file. */
  async function readReview(name: string) {
    if (!(await listReviews(repoRoot, options.outDir)).includes(name))
      return null;
    const text = await readFile(
      path.resolve(repoRoot, options.outDir, name),
      "utf8",
    ).catch(() => "");
    return text
      ? hydrateContextDoc(repoRoot, options.outDir, parseReview(text))
      : null;
  }

  let web: ReturnType<typeof createWebReview> | undefined;
  let server: ReturnType<typeof startServer>;
  try {
    web = options.web
      ? createWebReview({
          url: options.web,
          browserProfile: options.browserProfile,
          browserDataDir: resolveBrowserDataDir(
            options.browserDataDir,
            repoRoot,
          ),
          repoRoot,
          outDir: options.outDir,
          session,
          hub,
          reviewUrl: () => webUrl,
        })
      : undefined;
    if (web) {
      const catalog = await loadThemes(configFile);
      web.configureTheme(
        catalog.themes.find((theme) => theme.id === settings.ui?.theme) ??
          DEFAULT_THEME,
      );
    }
    server = startServer({
      port: options.port,
      repoRoot,
      outDir: options.outDir,
      range,
      reviewId: options.id,
      context: options.context,
      uiDefaults: options.ui,
      saveUiSettings: (patch) => saveUiSettings(patch, configFile),
      getThemes: () => loadThemes(configFile),
      treeSitter,
      saveTheme: (draft) => saveTheme(draft, configFile),
      getDiff: async () => {
        const snapshot = await getDiffSnapshot(diffSource);
        const withMedia = await withMediaHashes(
          repoRoot,
          snapshot.files,
          snapshot.sides,
        );
        const files = await syntaxFor(snapshot.sides).files(withMedia);
        for (const file of files) diffSidesByFile.set(file, snapshot.sides);
        return files;
      },
      getContext: async (file, start, end, hash) => {
        const read = async (snapshot: DiffSource) => {
          const [rows, snapshotSides] = await Promise.all([
            getFileContext(snapshot, file, start, end),
            diffSides(snapshot),
          ]);
          return syntaxFor(snapshotSides).context(file, rows);
        };
        return hash === undefined
          ? read(diffSource)
          : withStableDiffFile(diffSource, file, hash, read);
      },
      readBlob: (side, file, diffFile) => {
        const blobSides = diffFile
          ? (diffSidesByFile.get(diffFile) ?? sides)
          : sides;
        return readBlob(
          repoRoot,
          side === "old" ? blobSides.old : blobSides.new,
          file,
        );
      },
      // Beside the review file, because that is what a note's link to one resolves against.
      saveAttachment: (bytes, type, filename) =>
        saveAttachment(repoRoot, options.outDir, bytes, type, filename),
      readAttachment: (name) => readAttachment(repoRoot, options.outDir, name),
      openFile: (file, editor) => openInEditor(repoRoot, file, editor),
      getStatuses: () => collectStatuses(repoRoot, options.outDir),
      listReviews: () => listReviews(repoRoot, options.outDir),
      deleteReviews: () => deleteReviews(repoRoot, options.outDir),
      describeReviews: () => describeReviews(repoRoot, options.outDir),
      // The branch is asked for per request rather than kept from startup: the reviewer can check
      // another one out mid-run, and the ghosts on offer should follow them there.
      getGhosts: async () => {
        const doc = await session.read();
        const taken = new Set(
          doc.notes
            .map((note) => note.from)
            .filter((from): from is string => !!from),
        );
        return collectGhosts(repoRoot, options.outDir, {
          except: session.file,
          branch: await currentBranch(repoRoot),
          taken,
        });
      },
      importNote: async (from, comment, expectedReview) => {
        const doc = await readReview(from.file);
        const source = doc?.notes.find((note) => note.id === from.id);
        if (!source) return null;
        return session.import(
          { ...comment, triage: comment.triage ?? source.triage },
          source.messages,
          `${from.file}#${from.id}`,
          expectedReview,
        );
      },
      session,
      hub,
      agent,
      web,
      rounds,
    });
  } catch (error) {
    // The queue already owns its lock; a failed HTTP bind must release that ownership.
    await agent?.close();
    await web?.close();
    throw error;
  }
  webUrl = `http://localhost:${server.port}`;
  void agent?.check?.();

  /* ---------- following the agent ---------- */

  const outPath = path.resolve(repoRoot, options.outDir);
  /** Output inside the repository is our own writing; the tree watcher must not read it as work. */
  const outRelative = path.relative(repoRoot, outPath);
  const ignoreTree = (file: string) => {
    const relative = file.split("\\").join("/");
    if (isNoise(relative)) return true;
    return (
      !!outRelative &&
      !outRelative.startsWith("..") &&
      (relative === outRelative || relative.startsWith(`${outRelative}/`))
    );
  };

  /** Fingerprint of the whole diff, so a save that changes nothing does not repaint the page. */
  let digest: string | undefined = fingerprint(
    initialDiff.map((file) => `${file.path}:${file.hash}`).join("\n"),
  );
  let checking = false;
  let recheck = false;
  async function checkDiff(): Promise<void> {
    // An edit that lands while git is running would otherwise be the one nobody hears about.
    if (checking) {
      recheck = true;
      return;
    }
    // A reconnecting page fetches its own snapshot. A later edit can restore the
    // old fingerprint while still changing what that page currently displays.
    if (!hub.size) {
      digest = undefined;
      return;
    }
    checking = true;
    try {
      const files = await getDiff(diffSource);
      const next = fingerprint(
        files.map((file) => `${file.path}:${file.hash}`).join("\n"),
      );
      if (next !== digest) hub.emit({ type: "diff" });
      digest = next;
    } catch {
      // A diff that cannot be produced right now is reported by the page's own fetch.
    } finally {
      checking = false;
    }
    if (recheck) {
      recheck = false;
      await checkDiff();
    }
  }

  const watchers = [
    watchTree(repoRoot, () => checkDiff(), { ignore: ignoreTree }),
    // Staging changes only the index. Git replaces it atomically, including in linked worktrees.
    watchDir(
      path.dirname(indexPath),
      checkDiff,
      120,
      (file) => file !== path.basename(indexPath),
    ),
    watchDir(
      outPath,
      () => {
        if (hub.size) hub.emit({ type: "review", file: session.file });
      },
      120,
      (file) => file === ".lcr.lock" || /^\.lcr-[0-9a-f-]{36}\.tmp$/.test(file),
    ),
  ];
  const heartbeat = setInterval(() => hub.ping(), 25_000);

  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(heartbeat);
    for (const watcher of watchers) watcher.close();
    await agent?.close();
    await web?.close();
    server.stop(true);
    process.exit(0);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, shutdown);

  if (options.open) {
    let opened = false;
    if (web) {
      opened = await web
        .open()
        .then(() => true)
        .catch((error) => {
          console.error(
            "  " + error.message + " Open the review URL to retry.",
          );
          return false;
        });
    }
    if (!opened && !openInBrowser(webUrl)) {
      console.log("  could not open browser; open the URL above manually\n");
    }
  }
}

main().catch((error) => {
  console.error(`lcr: ${error instanceof Error ? error.message : error}`);
  console.error("Run lcr --help for usage.");
  process.exit(1);
});
