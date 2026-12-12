import type { Server } from "bun";
import page from "../web/shell.html";
import type { Hub } from "./events.ts";
import type { GhostGroup, ReviewInfo } from "../review/history.ts";
import { ReviewChangedError, type ReviewSession } from "../review/session.ts";
import { ReviewFormatError, type ReviewNote } from "../review/thread.ts";
import type {
  DiffFile,
  DiffRow,
  NoteStatus,
  ReviewComment,
} from "../shared/review-types.ts";
import { VERSION } from "../version.ts";
import type { AgentAdapter } from "../agent/agent-connection.ts";
import {
  WebAnnotationInvalid,
  WebSelectionConflict,
} from "../shared/web-review.ts";
import {
  DEFAULT_UI_SETTINGS,
  parseUiSettings,
  type UiSettings,
} from "../shared/settings.ts";
import { contextRoute } from "./context.ts";
import { foreignRequest, loopbackRequest } from "./access.ts";
import {
  BUILTIN_THEMES,
  type Theme,
  type ThemeCatalog,
  type ThemeDraft,
} from "../shared/themes.ts";
import { RequestInputError } from "./request.ts";
import {
  createReviewRoundStore,
  ReviewRoundError,
  type ReviewRoundStore,
} from "../review/rounds.ts";
import { reviewToolsRoute } from "./review-tools.ts";
import type { TreeSitterSetup } from "./tree-sitter-setup.ts";
import { createRouter, type Handler, type Route } from "./router.ts";
import { agentRoutes } from "./routes/agent.ts";
import { codeRoutes } from "./routes/code.ts";
import { conversationRoutes } from "./routes/conversation.ts";
import { preferenceRoutes } from "./routes/preferences.ts";
import type { RouteDeps } from "./routes/support.ts";
import { webRoutes } from "./routes/web.ts";

export { repoId } from "./routes/support.ts";

export interface ServerOptions {
  web?: import("../web-review/controller.ts").WebReviewController;
  rounds?: ReviewRoundStore;
  port: number;
  repoRoot: string;
  outDir: string;
  range: string;
  /**
   * Name this review was started under, from `--id`; empty when the diff is the identity. The page
   * keys its own store on it, so a name it has not seen before starts with nothing stored.
   */
  reviewId: string;
  /** `-U` value the diff was produced with; the page needs it to spot a trailing hidden region. */
  context: number;
  /** The current diff with syntax tokens, as the page shows it. */
  getDiff: () => Promise<DiffFile[]>;
  /** One file of the current diff without highlighting, for routes that serve only listed paths. */
  diffFile: (path: string) => Promise<DiffFile | undefined>;
  getContext: (path: string, start: number, end: number) => Promise<DiffRow[]>;
  /** One side of one file as bytes, for media content a binary diff prints no lines of. */
  readBlob: (side: "old" | "new", path: string) => Promise<Uint8Array | null>;
  /** Keeps exact attachment bytes beside the review and returns their immutable filename. */
  saveAttachment: (
    bytes: Uint8Array,
    type: string,
    filename?: string,
  ) => Promise<string>;
  /** Reads a bounded file from the review's attachment locations. */
  readAttachment: (
    name: string,
  ) => Promise<{ bytes: Uint8Array; type: string } | null>;
  /** Opens one current diff file with a configured executable, or the system default when empty. */
  openFile: (path: string, editor: string) => Promise<boolean>;
  getStatuses: () => Promise<NoteStatus[]>;
  listReviews: () => Promise<string[]>;
  deleteReviews: () => Promise<string[]>;
  /** Every saved review described for the picker. */
  describeReviews: () => Promise<ReviewInfo[]>;
  /** Notes from the other reviews of this branch, for the page to mark beside the diff. */
  getGhosts: () => Promise<GhostGroup[]>;
  /** Carries one note from an earlier review into the session; null when the original is gone. */
  importNote: (
    from: { file: string; id: string },
    comment: ReviewComment,
    expectedReview: string,
  ) => Promise<ReviewNote | null>;
  /** The one review file this run is talking through. */
  session: ReviewSession;
  /** Open pages, told whenever the review file or the diff moved. */
  hub: Hub;
  /** Optional ACP connection that queues saved reviewer feedback for managed work. */
  agent?: AgentAdapter;
  /** Effective defaults read from the user's configuration. */
  uiDefaults?: Partial<UiSettings>;
  saveUiSettings?: (patch: Partial<UiSettings>) => Promise<void>;
  getThemes?: () => Promise<ThemeCatalog>;
  saveTheme?: (draft: ThemeDraft) => Promise<{ theme: Theme; file: string }>;
  treeSitter?: TreeSitterSetup;
}

/**
 * Bun's HTML route answers with one ETag for every build, so a browser that kept an older page
 * revalidates straight back into it and then asks for asset chunks that build no longer has: no
 * styles and no client script. The bundle therefore stays on `PAGE_PATH`, which keeps its hashed
 * chunk URLs reachable, while `/` hands out the same markup with caching switched off.
 */
const PAGE_PATH = "/index.html";

/** Ports tried, counting the requested one, before start gives up. */
export const PORT_ATTEMPTS = 10;

export function startServer(options: ServerOptions) {
  const server = listen(options.port, (port) => serve(options, port));

  if (options.port !== 0 && server.port !== options.port) {
    console.log(
      `\n  port ${options.port} is in use, using ${server.port} instead`,
    );
  }
  // The banner carries the build stamp: this line is the one place that says which lcr is serving.
  console.log(`\n  git review ${VERSION}  ->  http://localhost:${server.port}`);
  if (options.reviewId) console.log(`  id:   ${options.reviewId}`);
  console.log(`  diff: ${options.range}`);
  if (options.web) console.log(`  page: ${options.web.status().url}`);
  console.log(`  repo: ${options.repoRoot}`);
  console.log(`  out:  ${options.outDir}/`);
  console.log(
    options.session.file
      ? `  review: ${options.session.shownFile} (continuing)\n`
      : "  review: starts on your first save\n",
  );
  return server;
}

/**
 * Walks up from the requested port until one is free, the way a dev server does, so a second
 * review in another repository starts instead of failing. Port 0 means the OS picks, so it is
 * never walked.
 */
export function listen<T>(port: number, open: (port: number) => T): T {
  const last = port === 0 ? port : Math.min(65535, port + PORT_ATTEMPTS - 1);
  for (let candidate = port; candidate <= last; candidate++) {
    try {
      return open(candidate);
    } catch (error) {
      if (!isPortTaken(error)) throw error;
    }
  }
  throw new Error(
    `ports ${port}-${last} are all in use; pass --port to pick another`,
  );
}

function isPortTaken(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "EADDRINUSE"
  );
}

function serve(options: ServerOptions, port: number) {
  // Browser storage is partitioned in an editor embedded under the reviewed app's origin.
  // Editors can open before a full review tab, so this run starts with effective file defaults.
  const defaults = parseUiSettings(options.uiDefaults ?? {});
  const contextToken = crypto.randomUUID();
  const deps: RouteDeps = {
    options,
    server: () => server,
    rounds:
      options.rounds ??
      createReviewRoundStore({
        repoRoot: options.repoRoot,
        outDir: options.outDir,
      }),
    runId: crypto.randomUUID(),
    contextToken,
    defaults,
    prefs: { settings: { ...DEFAULT_UI_SETTINGS, ...defaults } },
    getThemes: () =>
      options.getThemes?.() ??
      Promise.resolve({ themes: BUILTIN_THEMES, directory: "", errors: [] }),
  };
  options.web?.configureContext(deps.prefs.settings);
  options.agent?.contextMode?.(deps.prefs.settings.aiContext);

  // These endpoints parse their own sub-paths and check the strict origin themselves.
  const tools: Handler = async ({ request, url }) => {
    server.timeout(request, 120);
    return reviewToolsRoute(request, url, options, deps.rounds, server.port!);
  };
  const routes: Route[] = [
    {
      path: "/api/ai-context",
      prefix: true,
      all: ({ request }) =>
        contextRoute(request, options, contextToken, server.port!),
    },
    { path: "/api/review-rounds", prefix: true, all: tools },
    { path: "/api/web/accessibility", all: tools },
    { path: "/api/web/accessibility/notes", all: tools },
    ...conversationRoutes(deps),
    ...codeRoutes(deps),
    ...webRoutes(deps),
    ...preferenceRoutes(deps),
    ...agentRoutes(deps),
  ];
  const dispatch = createRouter(routes, () => server.port!);

  const server: Server<undefined> = Bun.serve<undefined>({
    port,
    hostname: "127.0.0.1",
    routes: {
      "/": async (request: Request) => {
        if (!loopbackRequest(request, server.port!))
          return foreignRequest(server.port!);
        // The bundle is only reachable as a route, so the built markup comes back over loopback.
        const bundled = await fetch(
          `http://127.0.0.1:${server.port}${PAGE_PATH}`,
        );
        return new Response(await bundled.bytes(), {
          headers: {
            "content-type": "text/html;charset=utf-8",
            "cache-control": "no-store",
          },
        });
      },
      [PAGE_PATH]: page,
    },
    async fetch(request) {
      try {
        return await dispatch(request);
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
  options.agent?.contextAccess?.({
    url: `http://127.0.0.1:${server.port}/api/ai-context`,
    token: contextToken,
  });

  return server;
}

/** Domain errors carry their status; anything else is logged and reported as a server failure. */
function errorResponse(error: unknown): Response {
  if (error instanceof ReviewChangedError || error instanceof ReviewFormatError)
    return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof RequestInputError || error instanceof ReviewRoundError)
    return Response.json({ error: error.message }, { status: error.status });
  if (error instanceof WebSelectionConflict)
    return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof WebAnnotationInvalid)
    return Response.json({ error: error.message }, { status: 400 });
  console.error(error);
  const message = error instanceof Error ? error.message : String(error);
  return Response.json({ error: message }, { status: 500 });
}
