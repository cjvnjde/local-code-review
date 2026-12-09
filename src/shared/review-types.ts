import type { ImageRegion } from "./image-region.ts";
import type { UiSettings } from "./settings.ts";
import type { SyntaxToken } from "./syntax.ts";

export type FileStatus = "modified" | "added" | "deleted" | "renamed";
export type DiffRowType = "hunk" | "add" | "del" | "ctx";

export interface DiffRow {
  t: DiffRowType;
  text: string;
  n?: number;
  o?: number;
  /** Section heading git appended to a hunk header, kept so the header can be rebuilt after expansion. */
  head?: string;
  /** Optional tokens from the complete source version, with exactly the row's text. */
  syntax?: SyntaxToken[];
}

export interface DiffFile {
  path: string;
  /** Where a renamed or copied file's old-side content was read from. */
  from?: string;
  status: FileStatus;
  rows: DiffRow[];
  added: number;
  removed: number;
  binary?: boolean;
  hash: string;
  /** Content identity for media whose bytes can change without changing the Git patch text. */
  mediaHash?: string;
}

export type NoteStatusKind =
  "applied" | "answered" | "skipped" | "needs-input" | "pending" | "unknown";

/** One note's outcome, read back from the `Status:` lines an agent wrote into a review file. */
export interface NoteStatus {
  /** lcr note id from the heading marker; empty when the marker was lost. */
  id: string;
  /** `<file>:<label>` heading text, used when the id is missing. */
  key: string;
  status: NoteStatusKind;
  detail: string;
  source: string;
}

/** Note classification, chosen by the reviewer or filled in by an agent when unclassified. */
export type NoteTriage = "blocker" | "bug" | "suggestion" | "question";

export interface ReviewComment {
  /** Stable anchor id, also written into the review file so statuses can be matched back. */
  id?: string;
  /** Empty for a note about the review as a whole, which belongs to no file. */
  file: string;
  body: string;
  triage?: NoteTriage;
  start: number;
  end: number;
  label?: string;
  side?: "new" | "old";
  code?: string;
  /** Set when the note covers the file as a whole, or the review as a whole; it then has no lines. */
  scope?: "file" | "global";
  /** Half-open character range inside the single anchored line, when the note targets part of it. */
  ca?: number;
  cb?: number;
  /** Exact selected text of that range. */
  snippet?: string;
  /** Selected pixels of an image, with a capture that survives later file changes. */
  image?: ImageRegion;
  web?: import("./web-review.ts").WebReview;
}

export interface ReviewSubmission {
  comments: ReviewComment[];
}

export interface CliOptions {
  port: number;
  outDir: string;
  context: number;
  /** Open the page in the default browser on start; `--no-open` turns it off. */
  open: boolean;
  /**
   * Name this review is asked for by, from `--id`; empty when the run did not name one. A named review
   * is identified by that name instead of by the diff it was opened on.
   */
  id: string;
  /** Print the build stamp and release version without starting a server. */
  version: boolean;
  /** Print usage without touching Git or starting a server. */
  help: boolean;
  /** JSON configuration of an external ACP v1 executable. */
  acp?: string;
  /** Skip the user default and run a manual review. */
  noAgent?: boolean;
  /** Local page to annotate instead of a Git diff. */
  web?: string;
  /** Launch a dedicated shared/project browser, or attach to an existing browser. */
  browserProfile?: "shared" | "project" | "existing";
  /** Read-only discovery of an existing browser's user data directory. */
  browserDataDir?: string;
  /** Prefer the installed Tree-sitter CLI; false keeps bundled highlight.js only. */
  treeSitter?: boolean;
  /** UI defaults for this run, including explicit command-line overrides. */
  ui?: Partial<UiSettings>;
  diffArgs: string[];
}

export type MessageRole = "reviewer" | "agent";

export interface ReviewMessage {
  role: MessageRole;
  /** ISO stamp from the marker; empty when the writer left it out. */
  at: string;
  body: string;
}

/** One note as the review file holds it: the page's fields, plus what the agent wrote back. */
export interface ReviewNote {
  id: string;
  /** `<file>:<label>` heading text, used to match a status when the id marker was lost. */
  key: string;
  /** Empty for a note about the review as a whole, which belongs to no file. */
  file: string;
  /** Line label such as `42` or `12:7-14`; empty for a note on the whole file. */
  label: string;
  scope?: "file" | "global";
  side?: "new" | "old";
  start: number;
  end: number;
  ca?: number;
  cb?: number;
  snippet?: string;
  image?: ImageRegion;
  web?: import("./web-review.ts").WebReview;
  code?: string;
  body: string;
  triage?: NoteTriage;
  status: NoteStatusKind;
  detail: string;
  messages: ReviewMessage[];
  /** `<review file>#<note id>` of the note this one continues, for a note carried in from an earlier review. */
  from?: string;
}
