import type { Server } from "bun";
import type { ServerOptions } from "../http.ts";
import type { ReviewRoundStore } from "../../review/rounds.ts";
import {
  ReviewChangedError,
  type ReviewSession,
} from "../../review/session.ts";
import type { parseUiSettings, UiSettings } from "../../shared/settings.ts";
import type { ThemeCatalog } from "../../shared/themes.ts";
import { RequestInputError } from "../request.ts";
import { fingerprint } from "../../git/diff.ts";

/** What each route module is built from: the run's services plus the values this server owns. */
export interface RouteDeps {
  options: ServerOptions;
  /** The bound server, for per-request timeouts and this run's port. */
  server: () => Server<undefined>;
  rounds: ReviewRoundStore;
  /** Identifies this run to an editor embedded under the reviewed app's partitioned storage. */
  runId: string;
  contextToken: string;
  defaults: ReturnType<typeof parseUiSettings>;
  /** Effective UI settings: replaced by the settings route, read whenever a save may ask the agent. */
  prefs: { settings: UiSettings };
  getThemes: () => Promise<ThemeCatalog>;
}

export const agentState = (options: ServerOptions) =>
  options.agent
    ? {
        ...(options.agent.snapshot ? { queue: options.agent.snapshot() } : {}),
        connection: options.agent.status?.() ?? {
          agent: options.agent.agent,
          state: "ready",
          detail: "ACP agent connection.",
        },
        agent: options.agent.agent,
      }
    : {};

/** A stale tab must never apply a mutation to another tab's selected conversation. */
export function reviewTarget(request: Request, session: ReviewSession): string {
  const header = request.headers.get("x-lcr-review");
  if (header === null)
    throw new RequestInputError(
      "Review identity is required. Reload the review before saving.",
    );
  let expected: string;
  try {
    expected = decodeURIComponent(header);
  } catch {
    throw new RequestInputError("Invalid review identity.");
  }
  if (expected !== session.shownFile) throw new ReviewChangedError();
  return expected;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Which repository the page is reading, for the browser store to key itself on. Every run serves
 * from `localhost`, and a port freed by one review is taken by the next, so the origin alone cannot
 * tell two projects apart: without this they share one localStorage record. Hashed rather than sent
 * whole, because the store outlives the run and a working-copy path is not the page's to keep.
 */
export const repoId = (repoRoot: string) => fingerprint(repoRoot);
