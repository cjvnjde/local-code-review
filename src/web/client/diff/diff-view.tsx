import { useUi } from "../app/ui-preferences.tsx";
import { bmKey } from "../navigation/bookmarks.ts";
import { wordDiff } from "./word-diff.ts";
import { useCodeSelection } from "./selection.ts";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type VirtualItem,
} from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  DiffFile,
  DiffRow,
  ReviewComment,
  ReviewNote,
} from "../../../shared/review-types.ts";
import { request } from "../app/api.ts";
import { NoteCard } from "../notes/note-card.tsx";
import { Composer, type Draft } from "../notes/composer.tsx";
import { excerptOffsets, makeComment, placeNote, rowKey } from "./model.ts";
import {
  gapContainingLine,
  gapOf,
  insertContext,
  insertContextWindow,
  markTails,
  expandRange,
} from "./gaps.ts";
import { FileHeader } from "./file-header.tsx";
import { FileMedia } from "./media.tsx";
import { CodeRow } from "./row.tsx";
import { canPreviewMarkdown } from "./markdown-preview.ts";
import { MarkdownPreviewBlock } from "./markdown-block.tsx";
import { cn } from "../components/ui/button.tsx";
import {
  diffItems,
  itemKey,
  readingAnchor,
  readingIndex,
  type ReadingAnchor,
  type DiffItem,
} from "./reading-model.ts";

export interface DiffViewHandle {
  scrollToFile: (path: string) => void;
  scrollToNote: (note: ReviewNote) => void;
  scrollToRow: (path: string, row: string, expectedText?: string) => void;
  resumeReading: (place: ReadingAnchor) => void;
  focusEditor: () => void;
}

const isCodeItem = (item: DiffItem) =>
  item.kind === "row" && item.file.rows[item.row]!.t !== "hunk";

/** Include the pinned draft when recording the first unobscured reading position. */
function readingInset(element: HTMLElement) {
  const top = element.getBoundingClientRect().top;
  let inset = 0;
  for (const pinned of element.querySelectorAll<HTMLElement>(
    '[data-sticky="true"], [data-sticky-editor="true"]',
  )) {
    const bounds = pinned.getBoundingClientRect();
    if (bounds.top <= top + inset + 1)
      inset = Math.max(inset, bounds.bottom - top);
  }
  return inset;
}

export function DiffView({
  files,
  hasHiddenFiles,
  notes,
  context,
  marks,
  onViewed,
  onComment,
  onCompose,
  onActiveChange,
  onVisibleNoteChange,
  agent,
  bookmarks,
  onBookmark,
  onReading,
  onAutoViewed,
  draft,
  draftStorageError,
  onChangeDraft,
  onCloseDraft,
  onSavedDraft,
  onBusy,
  ref,
}: {
  files: DiffFile[];
  hasHiddenFiles: boolean;
  notes: ReviewNote[];
  context: number;
  marks: Record<string, string>;
  onViewed: (path: string) => void;
  onComment: (comment: ReviewComment) => boolean | void;
  onCompose: (draft: Draft) => void;
  onActiveChange: (path: string) => void;
  onVisibleNoteChange?: (noteId: string | null) => void;
  agent: boolean;
  onAutoViewed: (paths: string[], back?: string) => void;
  bookmarks: string[];
  onBookmark: (file: DiffFile, row: DiffRow) => void;
  onReading: (anchor: ReadingAnchor) => void;
  draft: Draft | null;
  draftStorageError: string;
  onChangeDraft: (draft: Draft) => void;
  onCloseDraft: () => void;
  onSavedDraft: () => void;
  onBusy: (busy: boolean) => void;
  ref?: Ref<DiffViewHandle>;
}) {
  "use no memo";
  // TanStack Virtual exposes a stable mutable instance. Its range and measured
  // offsets must be read on every scroll render, not cached by React Compiler.
  const { settings } = useUi();
  const manualTop = useRef({ top: 0, at: Date.now() });
  const lastScroll = useRef(0);
  const readStarted = useRef(new Map<string, number>());
  const manualUntil = useRef(0);
  const readingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sources = useMemo(
    () =>
      files.map((initial) => {
        const f = structuredClone(initial);
        markTails([f], context);
        return f;
      }),
    [files, context],
  );
  const [expanded, setExpanded] = useState<Record<string, DiffFile>>({});
  const prepared = useMemo(
    () =>
      sources.map((file) =>
        expanded[file.path]?.hash === file.hash ? expanded[file.path]! : file,
      ),
    [sources, expanded],
  );
  const displayedFiles = useRef(prepared);
  displayedFiles.current = prepared;
  const gutterStyles = useMemo(() => {
    const styles = new Map<string, CSSProperties>();
    for (const file of prepared) {
      let oldMax = 1;
      let newMax = 1;
      for (const row of file.rows) {
        oldMax = Math.max(oldMax, row.o ?? 0);
        newMax = Math.max(newMax, row.n ?? 0);
      }
      styles.set(file.path, {
        "--old-line-width": `calc(${String(oldMax).length}ch + 0.5rem)`,
        "--new-line-width": `calc(${String(newMax).length}ch + 0.5rem)`,
        "--gutter-control-width": "1.25rem",
        "--diff-marker-width": "1rem",
        "--code-inset": settings.lineNumbers
          ? "calc(var(--old-line-width) + var(--new-line-width) + var(--gutter-control-width) + var(--diff-marker-width))"
          : "var(--diff-marker-width)",
      } as CSSProperties);
    }
    return styles;
  }, [prepared, settings.lineNumbers]);
  const [folds, setFolds] = useState<
    Record<string, { hash: string; folded: boolean }>
  >({});
  const [removed, setRemoved] = useState<Record<string, boolean>>({});
  const [openRuns, setOpenRuns] = useState<Set<string>>(new Set());
  const [previews, setPreviews] = useState<ReadonlySet<string>>(new Set());
  const [expanding, setExpanding] = useState("");
  const [error, setError] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const fileScroll = useRef(new Map<string, FileScroll>());
  const { selection, pressed, select, commentOnSelection, clearSelection } =
    useCodeSelection(
      scroll,
      prepared,
      onComment,
      (file, first, last, start, end) => {
        if (
          draft?.kind !== "note" ||
          draft.editing ||
          draft.comment.file !== file.path
        )
          return;
        const place = placeNote(file, draft.comment);
        if (!place || first < place.from || last > place.to) return;
        const refined = makeComment(
          file,
          place.from,
          place.to,
          excerptOffsets(file, place.from, first, last, start, end),
        );
        onChangeDraft({
          ...draft,
          comment: {
            ...draft.comment,
            ca: refined.ca,
            cb: refined.cb,
            snippet: refined.snippet,
            label: refined.label,
          },
        });
        return refined.snippet;
      },
      {
        editorOpen: !!draft,
        reviewMode: settings.reviewMode,
      },
    );
  const anchor = useRef<ReadingAnchor | null>(null);
  const pendingJump = useRef<{
    path: string;
    note?: ReviewNote;
    row?: string;
    expectedText?: string;
    reading?: ReadingAnchor;
  } | null>(null);
  const jumpGeneration = useRef(0);
  const [jumpVersion, setJumpVersion] = useState(0);
  const draftFile = draft?.kind === "note" ? draft.comment.file : draft?.file;
  const draftHost = draft?.host;
  const folded = useCallback(
    (file: DiffFile) =>
      draftHost !== "panel" && draftFile === file.path
        ? false
        : folds[file.path]?.hash === file.hash
          ? folds[file.path]!.folded
          : false,
    [folds, draftHost, draftFile],
  );
  // The reading model needs only the anchor; typing must not rebuild the virtualized diff.
  const { id, file, scope, side, code, label, start, end } =
    (draft?.kind === "note" && draft.host !== "panel" && !draft.editing
      ? draft.comment
      : undefined) ?? {};
  const editorSubject = useMemo(
    () =>
      file === undefined
        ? undefined
        : {
            id,
            file,
            scope,
            side,
            code,
            label,
            start: start ?? 0,
            end: end ?? 0,
            body: "",
          },
    [id, file, scope, side, code, label, start, end],
  );
  const items = useMemo(
    () =>
      diffItems(prepared, notes, {
        folded,
        removed: Object.fromEntries(
          prepared.map((file) => [
            file.path,
            removed[file.path] ?? settings.foldDel,
          ]),
        ),
        openRuns,
        previews,
        editor: editorSubject,
        horizontalScroll: !settings.wrapLines,
      }),
    [
      prepared,
      notes,
      folded,
      removed,
      openRuns,
      previews,
      editorSubject,
      settings.foldDel,
      settings.wrapLines,
    ],
  );
  const editingId =
    draft?.host !== "panel"
      ? draft?.kind === "note"
        ? draft.comment.id
        : draft?.id
      : undefined;
  const editorIndex = useMemo(
    () =>
      items.findIndex(
        (item) =>
          item.kind === "editor" ||
          (item.kind === "note" && editingId === item.note.id),
      ),
    [items, editingId],
  );
  const stickyEditor =
    editorIndex >= 0 &&
    draft?.kind === "note" &&
    draft.host !== "panel" &&
    !draft.editing &&
    draft.comment.scope === "file" &&
    !draft.comment.image;
  const appliedItems = useRef(items);
  const headers = useMemo(
    () =>
      items.flatMap((item, index) => (item.kind === "header" ? [index] : [])),
    [items],
  );
  const headerEnds = useMemo(() => {
    const ends = new Map<number, number>();
    let header = -1;
    for (let index = 0; index < items.length; index++) {
      if (header >= 0 && items[index]!.path !== items[header]!.path) {
        ends.set(header, index);
        header = -1;
      }
      if (items[index]!.kind === "header") header = index;
    }
    if (header >= 0) ends.set(header, items.length);
    return ends;
  }, [items]);
  const indexByKey = useMemo(
    () => new Map(items.map((item, i) => [item.key, i])),
    [items],
  );
  const frame = useRef(0);
  const visibleNote = useRef<string | null>(null);
  const visibleNoteCallback = useRef(onVisibleNoteChange);
  useLayoutEffect(() => {
    visibleNoteCallback.current = onVisibleNoteChange;
  }, [onVisibleNoteChange]);
  const updateVisibleNote = useCallback((inset?: number) => {
    const element = scroll.current;
    if (!element || !visibleNoteCallback.current) return;
    const viewport = element.getBoundingClientRect();
    const top = viewport.top + (inset ?? readingInset(element));
    let next: string | null = null;
    let nearest = Infinity;
    if (top < viewport.bottom)
      for (const note of element.querySelectorAll<HTMLElement>(
        '[data-diff-kind="note"] [data-note-surface][data-note-id]',
      )) {
        const bounds = note.getBoundingClientRect();
        const edge = Math.max(top, bounds.top);
        if (
          bounds.bottom > top &&
          bounds.top < viewport.bottom &&
          bounds.right > viewport.left &&
          bounds.left < viewport.right &&
          edge < nearest
        ) {
          next = note.dataset.noteId!;
          nearest = edge;
        }
      }
    if (next !== visibleNote.current) {
      visibleNote.current = next;
      visibleNoteCallback.current(next);
    }
  }, []);
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroll.current,
    getItemKey: useCallback((index: number) => items[index]!.key, [items]),
    estimateSize: (index) => {
      const entry = items[index]!;
      switch (entry.kind) {
        case "markdown":
          return 24 * (entry.block.to - entry.block.from + 1);
        case "header":
          return 58;
        case "scrollbar":
          return fileScroll.current.get(items[index]!.path)?.scrollbar ?? 0;
        case "media":
          return 360;
        case "note":
          return 280;
        case "editor":
          return 360;
        case "empty":
          return 100;
        default:
          return 26;
      }
    },
    overscan: 12,
    rangeExtractor: useCallback(
      (range) => {
        let lo = 0,
          hi = headers.length - 1,
          found = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (headers[mid]! <= range.startIndex) {
            found = headers[mid]!;
            lo = mid + 1;
          } else hi = mid - 1;
        }
        return [
          ...new Set([
            ...(found >= 0 ? [found] : []),
            ...(editorIndex >= 0 ? [editorIndex] : []),
            ...(pressed
              ? items.flatMap((item, index) =>
                  item.kind === "row" &&
                  itemKey(item.path, String(item.row)) === pressed
                    ? [index]
                    : [],
                )
              : []),
            ...defaultRangeExtractor(range),
          ]),
        ].sort((a, b) => a - b);
      },
      [headers, editorIndex, pressed, items],
    ),
    onChange: (instance) => {
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        if (appliedItems.current !== items || !scroll.current) return;
        const sticky = readingInset(scroll.current);
        updateVisibleNote(sticky);
        const visible = instance.getVirtualItemForOffset(
          scroll.current.scrollTop + sticky + 1,
        );
        const item = visible && items[visible.index];
        if (item)
          anchor.current = readingAnchor(
            item,
            visible!.start - scroll.current.scrollTop,
          );
        if (Date.now() < manualUntil.current && anchor.current && !pressed) {
          if (readingTimer.current) clearTimeout(readingTimer.current);
          const snapshot = { ...anchor.current };
          const top = scroll.current.scrollTop;
          const goingBack = top < lastScroll.current;
          lastScroll.current = top;
          const start = headers.map((index) => ({
            path: items[index]!.path,
            top: instance.measurementsCache[index]?.start || 0,
          }));
          const now = Date.now();
          const bottom = top + scroll.current.clientHeight;
          for (let i = 0; i < start.length; i++)
            if (
              start[i]!.top < bottom &&
              (start[i + 1]?.top ?? instance.getTotalSize()) > top &&
              !readStarted.current.has(start[i]!.path)
            )
              readStarted.current.set(start[i]!.path, now);
          const speed =
            (Math.abs(top - (manualTop.current.top || top)) /
              Math.max(1, Math.min(now - manualTop.current.at, 250))) *
            1000;
          manualTop.current = { top, at: now };
          const done = start
            .filter(
              (entry, i) =>
                readStarted.current.has(entry.path) &&
                (start[i + 1]?.top ?? instance.getTotalSize()) <= bottom + 2,
            )
            .map((entry) => entry.path);
          readingTimer.current = setTimeout(
            () => {
              onReading(snapshot);
              if (
                settings.auto &&
                !draft &&
                (!settings.limit || speed <= settings.limit)
              )
                onAutoViewed(
                  done.filter(
                    (path) =>
                      Date.now() -
                        (readStarted.current.get(path) ?? Date.now()) >
                      400,
                  ),
                  settings.back && goingBack ? snapshot.path : undefined,
                );
            },
            speed > (settings.limit || 1800) ? 2800 : 1300,
          );
        }
      });
    },
  });
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      if (readingTimer.current) clearTimeout(readingTimer.current);
      if (visibleNote.current !== null) {
        visibleNote.current = null;
        visibleNoteCallback.current?.(null);
      }
    },
    [],
  );
  const rendered = virtual.getVirtualItems();
  const top = virtual.scrollOffset ?? 0;
  let activeHeader = -1;
  let lo = 0,
    hi = headers.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const index = headers[mid]!;
    if ((virtual.measurementsCache[index]?.start ?? Infinity) <= top) {
      activeHeader = index;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const active = items[activeHeader]?.path || files[0]?.path || "";
  useEffect(() => {
    if (active) onActiveChange(active);
  }, [active, onActiveChange]);

  function jump(
    path: string,
    note?: ReviewNote,
    row?: string,
    reading?: ReadingAnchor,
    expectedText?: string,
  ) {
    const generation = ++jumpGeneration.current;
    manualUntil.current = 0;
    readStarted.current.clear();
    if (readingTimer.current) clearTimeout(readingTimer.current);
    const file = prepared.find((entry) => entry.path === path);
    if (file)
      setFolds((current) => ({
        ...current,
        [path]: { hash: file.hash, folded: false },
      }));
    if (file && row) {
      if (previews.has(path)) setPreview(path, false);
      const at = file.rows.findIndex((entry) => rowKey(entry) === row);
      if (
        at >= 0 &&
        expectedText != null &&
        !file.rows[at]!.text.trim().startsWith(expectedText.slice(0, 60))
      ) {
        setError("That bookmarked line has changed since it was saved.");
        return;
      }
      if (at < 0) {
        const line = /^n(\d+)$/.exec(row);
        const hidden = line && gapContainingLine(file, Number(line[1]));
        if (hidden) {
          pendingJump.current = null;
          void revealHiddenRow(
            file,
            hidden.index,
            Number(line![1]),
            row,
            expectedText,
            generation,
          ).then((revealed) => {
            if (!revealed || jumpGeneration.current !== generation) return;
            pendingJump.current = {
              path,
              note,
              row,
              expectedText,
              reading,
            };
            setJumpVersion((value) => value + 1);
          });
          return;
        }
      }
      if (at >= 0 && file.rows[at]!.t === "del") {
        let from = at;
        while (from > 0 && file.rows[from - 1]!.t === "del") from--;
        setOpenRuns(
          (current) =>
            new Set([
              ...current,
              itemKey(path, `removed:${rowKey(file.rows[from]!)}`),
            ]),
        );
      }
    }
    pendingJump.current = { path, note, row, expectedText, reading };
    setJumpVersion((value) => value + 1);
  }

  async function revealHiddenRow(
    file: DiffFile,
    index: number,
    line: number,
    row: string,
    expectedText: string | undefined,
    generation: number,
  ) {
    const gap = gapOf(file, index);
    if (!gap) return false;
    const radius = settings.expand;
    const from = Math.max(gap.from, line - radius);
    const end = Math.min(gap.to ?? line + radius, line + radius);
    const requested = end - from + 1;
    setError("");
    try {
      const params = new URLSearchParams({
        path: file.path,
        start: String(from),
        end: String(end),
        hash: file.hash,
      });
      const result = await request<{ rows: DiffRow[] }>(
        `/api/context?${params}`,
      );
      if (jumpGeneration.current !== generation) return false;
      const current = displayedFiles.current.find(
        (entry) => entry.path === file.path && entry.hash === file.hash,
      );
      if (!current) return false;
      const currentGap = gapContainingLine(current, line);
      if (!currentGap) {
        const existing = current.rows.find((entry) => rowKey(entry) === row);
        if (
          existing &&
          (expectedText == null ||
            existing.text.trim().startsWith(expectedText.slice(0, 60)))
        )
          return true;
        setError("That bookmarked line has changed since it was saved.");
        return false;
      }
      const next = structuredClone(current);
      const rows = result.rows.filter(
        (entry) =>
          entry.n != null &&
          entry.n >= currentGap.gap.from &&
          (currentGap.gap.to == null || entry.n <= currentGap.gap.to),
      );
      insertContextWindow(
        next,
        currentGap.index,
        rows,
        result.rows.length === requested,
      );
      const target = next.rows.find((entry) => rowKey(entry) === row);
      if (
        !target ||
        (expectedText != null &&
          !target.text.trim().startsWith(expectedText.slice(0, 60)))
      ) {
        setError("That bookmarked line has changed since it was saved.");
        return false;
      }
      setExpanded((currentExpanded) => ({
        ...currentExpanded,
        [file.path]: next,
      }));
      return true;
    } catch (e) {
      if (jumpGeneration.current === generation)
        setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }
  useImperativeHandle(ref, () => ({
    scrollToFile: (path) => jump(path),
    scrollToNote: (note) => jump(note.file, note),
    scrollToRow: (path, row, expectedText) =>
      jump(path, undefined, row, undefined, expectedText),
    resumeReading: (place) => jump(place.path, undefined, undefined, place),
    focusEditor: () => {
      requestAnimationFrame(() =>
        scroll.current
          ?.querySelector<HTMLTextAreaElement>("[data-review-editor] textarea")
          ?.focus({ preventScroll: true }),
      );
    },
  }));
  useLayoutEffect(() => {
    const target = pendingJump.current;
    if (target) {
      const resumed = target.reading && readingIndex(items, target.reading);
      const index = resumed
        ? resumed.index
        : indexByKey.get(
            itemKey(
              target.path,
              target.note ? `note:${target.note.id}` : target.row || "header",
            ),
          );
      if (index != null) {
        anchor.current = null;
        const measurement = virtual.measurementsCache[index];
        if (resumed && measurement && scroll.current) {
          const header = readingInset(scroll.current) || 58;
          const offset = Math.max(
            header,
            Math.min(resumed.offset, scroll.current.clientHeight - header),
          );
          virtual.scrollToOffset(Math.max(0, measurement.start - offset));
        } else
          virtual.scrollToIndex(index, {
            align: target.note || target.row ? "center" : "start",
          });
      }
      pendingJump.current = null;
    } else if (appliedItems.current !== items && anchor.current) {
      const keep = readingIndex(items, anchor.current);
      if (keep) {
        // Mount refs can measure replacement cards after render. Refresh offsets
        // before restoring the anchor, or stale estimates undo that correction.
        virtual.getTotalSize();
        const item = virtual.measurementsCache[keep.index];
        if (item) {
          let offset = keep.offset;
          if (scroll.current && items[keep.index]?.kind === "note") {
            // A tall editor can shrink before ResizeObserver measures its card.
            // Keep the note below the sticky header if its old offset no longer fits.
            const height =
              virtual.elementsCache.get(item.key)?.getBoundingClientRect()
                .height ?? item.size;
            const inset = readingInset(scroll.current);
            if (offset + height <= inset) offset = inset;
          }
          virtual.scrollToOffset(Math.max(0, item.start - offset));
        }
      }
    }
    appliedItems.current = items;
  }, [items, jumpVersion, virtual, indexByKey]);

  async function expand(file: DiffFile, index: number, direction = "down") {
    const gap = gapOf(file, index);
    if (!gap || expanding) return;
    setExpanding(file.path);
    setError("");
    try {
      const range = expandRange(gap, settings.expand, direction);
      const from = range.from,
        end = range.to ?? from + 99999;
      const params = new URLSearchParams({
        path: file.path,
        start: String(from),
        end: String(end),
        hash: file.hash,
      });
      const result = await request<{ rows: DiffRow[] }>(
        `/api/context?${params}`,
      );
      const current = displayedFiles.current.find(
        (entry) => entry.path === file.path && entry.hash === file.hash,
      );
      if (!current) return;
      const currentIndex = current.rows.findIndex((_, at) => {
        const currentGap = gapOf(current, at);
        return (
          currentGap != null &&
          currentGap.from === gap.from &&
          currentGap.to === gap.to
        );
      });
      if (currentIndex < 0) return;
      const next = structuredClone(current);
      insertContext(next, currentIndex, direction, result.rows, end - from + 1);
      setExpanded((current) => ({ ...current, [file.path]: next }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExpanding("");
    }
  }
  function toggleFile(file: DiffFile) {
    setFolds((current) => ({
      ...current,
      [file.path]: { hash: file.hash, folded: !folded(file) },
    }));
  }
  function setPreview(path: string, enabled: boolean) {
    setPreviews((current) => {
      const next = new Set(current);
      if (enabled) next.add(path);
      else next.delete(path);
      return next;
    });
  }
  function mark(file: DiffFile) {
    const value = marks[file.path] !== file.hash;
    setFolds((current) => ({
      ...current,
      [file.path]: { hash: file.hash, folded: value },
    }));
    onViewed(file.path);
  }
  const previousSubject = useRef("");
  const subject =
    draft?.host !== "panel"
      ? (draft?.kind === "note" ? draft.comment.id : draft?.id) || ""
      : "";
  useLayoutEffect(() => {
    if (!subject && previousSubject.current) clearSelection();
    previousSubject.current = subject;
  }, [subject, clearSelection]);
  useLayoutEffect(() => {
    // Settings and committed content can change geometry without a scroll event.
    updateVisibleNote();
  });
  const editor =
    draft && draft.host !== "panel" ? (
      <Composer
        draft={draft}
        draftStorageError={draftStorageError}
        onChange={onChangeDraft}
        onClose={onCloseDraft}
        onSaved={onSavedDraft}
        agent={agent}
        onBusy={onBusy}
      />
    ) : null;
  const wordChanges = useMemo(
    () => new Map(prepared.map((file) => [file.path, wordDiff(file)])),
    [prepared],
  );
  const {
    id: markId,
    file: markFile,
    side: markSide,
    code: markCode,
    snippet: markText,
    ca: markStart,
    cb: markEnd,
  } = draft?.kind === "note" ? draft.comment : {};
  const { notesAt, commentedRows, marksAt } = useMemo(() => {
    const notesAt = new Map<string, ReviewNote[]>();
    const commentedRows = new Set<string>();
    for (const file of prepared)
      for (const note of notes.filter((n) => n.file === file.path)) {
        const place = placeNote(file, note);
        if (place) {
          const key = itemKey(file.path, String(place.to));
          const at = notesAt.get(key);
          if (at) at.push(note);
          else notesAt.set(key, [note]);
          for (let row = place.from; row <= place.to; row++)
            if (file.rows[row]!.t !== "hunk")
              commentedRows.add(itemKey(file.path, String(row)));
        }
      }
    const marksAt = new Map<string, { ca: number; cb: number }[]>();
    const marked =
      markText && markFile
        ? [
            ...notes,
            {
              id: markId,
              file: markFile,
              side: markSide,
              code: markCode,
              snippet: markText,
              ca: markStart,
              cb: markEnd,
            },
          ]
        : notes;
    for (const note of marked) {
      if (!note.snippet || note.ca == null || note.cb == null) continue;
      const file = prepared.find((f) => f.path === note.file);
      const place = file && placeNote(file, note);
      if (!file || !place) continue;
      const rows = file.rows.slice(place.from, place.to + 1);
      const text = rows
        .filter((row) => row.t !== "hunk")
        .map((row) => row.text)
        .join("\n");
      let start = note.ca;
      if (text.slice(start, note.cb) !== note.snippet) {
        start = text.indexOf(note.snippet);
        if (start < 0 || text.indexOf(note.snippet, start + 1) >= 0) continue;
      }
      let offset = 0;
      rows.forEach((row, i) => {
        if (row.t === "hunk") return;
        const ca = Math.max(0, start - offset),
          cb = Math.min(row.text.length, start + note.snippet!.length - offset);
        if (cb > ca) {
          const key = itemKey(file.path, String(place.from + i));
          marksAt.set(key, [...(marksAt.get(key) ?? []), { ca, cb }]);
        }
        offset += row.text.length + 1;
      });
    }
    return { notesAt, commentedRows, marksAt };
  }, [
    prepared,
    notes,
    markId,
    markFile,
    markSide,
    markCode,
    markText,
    markStart,
    markEnd,
  ]);
  const headerByPath = useMemo(
    () => new Map(headers.map((index) => [items[index]!.path, index])),
    [headers, items],
  );
  const codeFiles = new Map<string, VirtualItem[]>();
  for (const item of rendered) {
    const entry = items[item.index]!;
    if (
      entry.kind === "header" &&
      entry.file.rows.length &&
      !previews.has(entry.path) &&
      !folded(entry.file)
    )
      codeFiles.set(entry.path, []);
    if (isCodeItem(entry) || entry.kind === "scrollbar") {
      if (!codeFiles.has(entry.path)) codeFiles.set(entry.path, []);
      if (isCodeItem(entry)) codeFiles.get(entry.path)!.push(item);
    }
  }
  // Keep wide notes aligned to code, but reclaim the gutter as the diff pane narrows.
  // Resolve ch-based widths with code metrics without changing note typography.
  const renderInlineNote = (
    entry: Extract<DiffItem, { kind: "note" | "editor" }>,
  ) => (
    <div
      className={cn(
        "flex min-w-0 py-2 pr-2 before:shrink-0 before:w-[clamp(0.5rem,calc(25cqi_-_10rem),var(--code-inset,0.5rem))] before:font-mono before:text-xs before:content-['']",
        entry.anchorType === "add" && "diff-add",
        entry.anchorType === "del" && "diff-del",
      )}
      style={gutterStyles.get(entry.path)}
      data-inline-note-width={settings.noteWidth}
    >
      <div
        className={cn(
          "pointer-events-auto min-w-0 flex-1",
          settings.noteWidth === "compact" && "max-w-4xl",
        )}
        data-inline-note-content
      >
        {entry.kind === "editor" ? (
          editor
        ) : (
          <NoteCard
            note={entry.note}
            file={entry.file}
            agent={agent}
            onCompose={onCompose}
            inline
            editorDraft={draft ?? undefined}
            onChangeDraft={onChangeDraft}
            editor={editingId === entry.note.id ? editor : undefined}
          />
        )}
      </div>
    </div>
  );
  const renderItem = (item: VirtualItem, offset = 0) => {
    const entry = items[item.index]!;
    if (entry.kind === "header") {
      const end =
        virtual.measurementsCache[headerEnds.get(item.index)!]?.start ??
        virtual.getTotalSize();
      return (
        <div
          key={item.key}
          className="pointer-events-none absolute left-0 w-full"
          style={{
            top: item.start,
            height: Math.max(item.size, end - item.start),
          }}
        >
          {/* The file bounds sticky travel; measure only the header itself. */}
          <div
            ref={virtual.measureElement}
            data-index={item.index}
            data-file-path={entry.path}
            data-diff-kind={entry.kind}
            data-item-key={entry.key}
            data-sticky={item.index === activeHeader || undefined}
            className="pointer-events-auto sticky top-0 z-20 w-full"
          >
            <FileHeader
              file={entry.file}
              folded={folded(entry.file)}
              viewed={marks[entry.path] === entry.file.hash}
              preview={previews.has(entry.path)}
              onPreview={
                canPreviewMarkdown(entry.file)
                  ? () => {
                      if (folded(entry.file)) toggleFile(entry.file);
                      setPreview(entry.path, !previews.has(entry.path));
                    }
                  : undefined
              }
              removed={removed[entry.path] ?? settings.foldDel}
              onRemoved={() => {
                setRemoved((current) => ({
                  ...current,
                  [entry.path]: !(current[entry.path] ?? settings.foldDel),
                }));
                setOpenRuns(
                  (current) =>
                    new Set(
                      [...current].filter(
                        (key) => JSON.parse(key)[0] !== entry.path,
                      ),
                    ),
                );
              }}
              blocked={!!draft}
              onFold={() => toggleFile(entry.file)}
              onViewed={() => mark(entry.file)}
              onComment={() => onComment(makeComment(entry.file))}
            />
          </div>
        </div>
      );
    }
    if (
      entry.kind === "editor" &&
      stickyEditor &&
      item.size <
        (virtual.scrollRect?.height ?? scroll.current?.clientHeight ?? 0) - 104
    ) {
      const header = headerByPath.get(entry.path);
      if (header != null) {
        const end =
          virtual.measurementsCache[headerEnds.get(header)!]?.start ??
          virtual.getTotalSize();
        const headerHeight = virtual.measurementsCache[header]!.size;
        return (
          <div
            key={item.key}
            className="pointer-events-none absolute left-0 w-full"
            style={{
              top: item.start,
              height: Math.max(item.size, end - item.start),
            }}
          >
            {/* Measure only the single editor, not its file-bounded sticky track. */}
            <div
              ref={virtual.measureElement}
              data-index={item.index}
              data-file-path={entry.path}
              data-diff-kind={entry.kind}
              data-item-key={entry.key}
              data-sticky-editor={header === activeHeader || undefined}
              className="sticky z-[15] w-full"
              style={{ top: headerHeight }}
            >
              {renderInlineNote(entry)}
            </div>
          </div>
        );
      }
    }
    return (
      <div
        key={item.key}
        ref={entry.kind === "scrollbar" ? undefined : virtual.measureElement}
        data-index={item.index}
        data-file-path={entry.path}
        data-diff-kind={entry.kind}
        data-row-index={entry.kind === "row" ? entry.row : undefined}
        data-item-key={entry.key}
        className={`absolute top-0 left-0 w-full min-w-0 ${isCodeItem(entry) || entry.kind === "scrollbar" ? "" : "z-10"}`}
        style={{
          transform: `translateY(${item.start - offset}px)`,
          ...(entry.kind === "scrollbar"
            ? { height: fileScroll.current.get(entry.path)?.scrollbar ?? 0 }
            : {}),
        }}
      >
        {entry.kind === "markdown" && (
          <MarkdownPreviewBlock block={entry.block} />
        )}
        {entry.kind === "media" && (
          <FileMedia
            file={entry.file}
            notes={notes}
            onComment={onComment}
            onRead={(note) => jump(note.file, note)}
            blocked={!!draft}
          />
        )}
        {entry.kind === "empty" && (
          <p className="p-8 text-center text-sm text-muted-foreground">
            No text changes in this file.
          </p>
        )}
        {entry.kind === "removed" && (
          <button
            className="flex h-[26px] w-full items-center gap-2 bg-muted/30 px-5 text-left text-xs text-muted-foreground hover:bg-accent"
            disabled={entry.hasNotes}
            onClick={() =>
              setOpenRuns((current) => {
                const next = new Set(current);
                if (next.has(entry.key)) next.delete(entry.key);
                else next.add(entry.key);
                return next;
              })
            }
          >
            {entry.open ? (
              <ChevronDown className="size-3" />
            ) : (
              <ChevronRight className="size-3" />
            )}
            {entry.open ? "Hide" : "Show"} {entry.to - entry.from + 1} removed
            lines{entry.hasNotes && " · contains notes"}
          </button>
        )}
        {(entry.kind === "editor" || entry.kind === "note") &&
          renderInlineNote(entry)}
        {entry.kind === "row" && (
          <CodeRow
            file={entry.file}
            index={entry.row}
            gutterStyle={gutterStyles.get(entry.path)!}
            selected={
              !!selection &&
              selection.path === entry.path &&
              selection.hash === entry.file.hash &&
              entry.row >= Math.min(selection.from, selection.to) &&
              entry.row <= Math.max(selection.from, selection.to)
            }
            expanding={expanding === entry.path}
            notes={
              notesAt.get(itemKey(entry.path, String(entry.row)))?.length || 0
            }
            commented={commentedRows.has(
              itemKey(entry.path, String(entry.row)),
            )}
            noteCharacters={marksAt.get(itemKey(entry.path, String(entry.row)))}
            characters={
              selection?.path === entry.path &&
              selection.hash === entry.file.hash &&
              selection.startOffset != null &&
              selection.endOffset != null &&
              (entry.row === selection.from || entry.row === selection.to)
                ? {
                    ca:
                      entry.row === Math.min(selection.from, selection.to)
                        ? selection.startOffset
                        : 0,
                    cb:
                      entry.row === Math.max(selection.from, selection.to)
                        ? selection.endOffset
                        : entry.file.rows[entry.row]!.text.length,
                  }
                : selection?.path === entry.path &&
                    selection.from === entry.row &&
                    selection.to === entry.row &&
                    selection.ca != null
                  ? { ca: selection.ca, cb: selection.cb! }
                  : undefined
            }
            pressing={pressed === itemKey(entry.path, String(entry.row))}
            selectionEnd={selection?.to === entry.row}
            onAdd={() => commentOnSelection(entry.file, entry.row)}
            onSelect={(extend) => select(entry.file, entry.row, extend)}
            bookmarked={bookmarks.includes(
              bmKey(entry.path, rowKey(entry.file.rows[entry.row]!)),
            )}
            onBookmark={() =>
              onBookmark(entry.file, entry.file.rows[entry.row]!)
            }
            changes={wordChanges.get(entry.path)?.get(entry.row)}
            onExpand={(direction) =>
              void expand(entry.file, entry.row, direction)
            }
            onRead={() =>
              jump(
                entry.path,
                notesAt.get(itemKey(entry.path, String(entry.row)))?.[0],
              )
            }
          />
        )}
      </div>
    );
  };
  return (
    <>
      {error && (
        <p role="alert" className="p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {!files.length && (
        <div className="p-8 text-center text-sm text-muted-foreground">
          {hasHiddenFiles
            ? "All changed files are hidden."
            : "Working tree is clean. You can still leave an overall note."}
        </div>
      )}
      <div
        ref={scroll}
        // Notes outside a file align with the first file in the diff.
        style={gutterStyles.values().next().value}
        className="@container relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [overflow-anchor:none]"
        tabIndex={0}
        role="region"
        aria-label="Code diff"
        onWheel={() => {
          manualUntil.current = Date.now() + 500;
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget)
            manualUntil.current = Date.now() + 30000;
        }}
        onPointerUp={() => {
          if (manualUntil.current > Date.now())
            manualUntil.current = Date.now() + 500;
        }}
        onTouchMove={() => {
          manualUntil.current = Date.now() + 500;
        }}
        onKeyDown={(event) => {
          if (
            [
              "PageDown",
              "PageUp",
              "Home",
              "End",
              "ArrowDown",
              "ArrowUp",
              " ",
            ].includes(event.key) &&
            event.target === event.currentTarget
          )
            manualUntil.current = Date.now() + 500;
        }}
      >
        <div
          className="relative w-full min-w-0"
          style={{ height: virtual.getTotalSize() }}
        >
          {rendered
            .filter((item) => !isCodeItem(items[item.index]!))
            .map((item) => renderItem(item))}
          {[...codeFiles].map(([path, code]) => {
            const header = headerByPath.get(path)!;
            const file = items[header]!;
            if (file.kind !== "header") return null;
            const start = virtual.measurementsCache[header]!.end;
            const end =
              virtual.measurementsCache[headerEnds.get(header)!]?.start ??
              virtual.getTotalSize();
            let memory = fileScroll.current.get(path);
            if (!memory || memory.hash !== file.file.hash) {
              memory = {
                hash: file.file.hash,
                width: 0,
                left: 0,
                scrollbar: 0,
              };
              fileScroll.current.set(path, memory);
            }
            return (
              <FileCodeViewport
                key={path}
                path={path}
                start={start}
                end={end}
                wrap={settings.wrapLines}
                memory={memory}
                onScrollbar={(size) => {
                  const index = indexByKey.get(itemKey(path, "scrollbar"));
                  if (index != null) virtual.resizeItem(index, size);
                }}
              >
                {code.map((item) => renderItem(item, start))}
              </FileCodeViewport>
            );
          })}
        </div>
      </div>
    </>
  );
}

interface FileScroll {
  hash: string;
  width: number;
  left: number;
  scrollbar: number;
}

/** Only code participates in horizontal scrolling; the review owns all vertical scrolling. */
function FileCodeViewport({
  path,
  start,
  end,
  wrap,
  memory,
  onScrollbar,
  children,
}: {
  path: string;
  start: number;
  end: number;
  wrap: boolean;
  memory: FileScroll;
  onScrollbar: (size: number) => void;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = viewport.current!;
    element.scrollLeft = wrap ? 0 : memory.left;
  }, [memory, wrap]);
  useLayoutEffect(() => {
    const element = viewport.current!;
    const inner = content.current!;
    const measure = () => {
      if (!wrap) {
        // Retain real DOM widths when their rows leave the virtual window.
        // This keeps the file's native scroll range stable without guessing text widths.
        for (const row of inner.children) {
          const code = row.firstElementChild as HTMLElement | null;
          if (code)
            memory.width = Math.max(
              memory.width,
              code.scrollWidth,
              code.offsetWidth,
            );
        }
        inner.style.minWidth = `${memory.width}px`;
      }
      const size = wrap ? 0 : element.offsetHeight - element.clientHeight;
      if (size !== memory.scrollbar) {
        memory.scrollbar = size;
        onScrollbar(size);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const row of inner.children)
      if (row.firstElementChild) observer.observe(row.firstElementChild);
    return () => observer.disconnect();
  });
  return (
    <div
      ref={viewport}
      role="region"
      aria-label={`Code for ${path}`}
      data-file-code-scroll={path}
      className="absolute left-0 w-full min-w-0"
      style={{
        top: start,
        height: Math.max(0, end - start),
        overflowX: wrap ? "hidden" : "auto",
        overflowY: "hidden",
      }}
      tabIndex={wrap ? undefined : 0}
      onScroll={(event) => {
        if (!wrap) memory.left = event.currentTarget.scrollLeft;
      }}
    >
      <div
        ref={content}
        className="relative w-full"
        style={{
          height: Math.max(0, end - start - (wrap ? 0 : memory.scrollbar)),
          minWidth: wrap ? undefined : memory.width,
        }}
      >
        {children}
      </div>
    </div>
  );
}
