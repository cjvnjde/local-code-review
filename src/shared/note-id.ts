import type { ReviewComment } from "./review-types.ts";

export function mintNoteId(
  path: string,
  a: string,
  b: string,
  ca?: number,
  cb?: number,
) {
  return `${path}|${a}|${b}${ca == null ? "" : `|${ca}-${cb}`}|#${crypto.randomUUID().replaceAll("-", "")}`;
}

export interface ParsedNoteId {
  path: string;
  from: string;
  to: string;
  ca?: number;
  cb?: number;
  mixedSide: boolean;
}

export interface NoteIdMarker {
  version: "plain" | "v2";
  value: string;
}

/** Read current and legacy note anchors without splitting paths that contain pipes. */
export function parseNoteId(id: string): ParsedNoteId | null {
  const match =
    /^(.*)\|([no]\d+|\*|@)\|([no]\d+|\*|@)(?:\|(\d+)-(\d+))?(?:\|#[^|]+)?$/.exec(
      id,
    );
  if (!match) return null;
  const parsed: ParsedNoteId = {
    path: match[1]!,
    from: match[2]!,
    to: match[3]!,
    mixedSide:
      (match[2]!.startsWith("n") || match[2]!.startsWith("o")) &&
      (match[3]!.startsWith("n") || match[3]!.startsWith("o")) &&
      match[2]![0] !== match[3]![0],
  };
  if (match[4] != null) {
    parsed.ca = Number(match[4]);
    parsed.cb = Number(match[5]);
  }
  return parsed;
}

/** Keep ordinary markers byte-compatible and encode paths that would break an HTML comment. */
export function encodeNoteIdMarker(id: string): NoteIdMarker {
  const anchor = parseNoteId(id);
  if (!anchor || !/(?:--|[<>])/.test(anchor.path))
    return { version: "plain", value: id };
  const path = encodeURIComponent(anchor.path).replaceAll("-", "%2D");
  const anchors = id.slice(anchor.path.length);
  return {
    version: "v2",
    value: path + anchors.replace(/(\|#[^|]+)?$/, "|v2$1"),
  };
}

/** The version component follows the anchors, where legacy ids allow only a reference or the end. */
export function decodeNoteIdMarker(value: string): string | null {
  const encodedId = value.replace(/\|v2(?=(?:\|#[^|]+)?$)/, "");
  if (encodedId === value) return value;
  const anchor = parseNoteId(encodedId);
  if (!anchor) return value;
  try {
    const path = decodeURIComponent(anchor.path);
    const id = path + encodedId.slice(anchor.path.length);
    return encodeNoteIdMarker(id).value === value ? id : value;
  } catch {
    return value;
  }
}

export function noteKey(note: ReviewComment): string {
  if (note.scope === "global") return "Overall note";
  if (note.scope === "file") return `${note.file} (whole file)`;
  return `${note.file}:${note.label || (note.start === note.end ? note.start : `${note.start}-${note.end}`)}`;
}
