import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { DiffFile, ReviewComment } from "../../../shared/review-types.ts";
import { atStart, charRange } from "./drag.ts";
import { makeComment } from "./model.ts";
import { itemKey } from "./reading-model.ts";

export interface CodeSelection {
  path: string;
  hash: string;
  from: number;
  to: number;
  ca?: number;
  cb?: number;
  startOffset?: number;
  endOffset?: number;
}
interface Press {
  id: number;
  file: DiffFile;
  from: number;
  origin: number;
  to: number;
  x: number;
  y: number;
  px: number;
  py: number;
  cell: HTMLElement | null;
  off: number | null;
  extended: boolean;
  wandered: boolean;
  native: boolean;
  previous: CodeSelection | null;
}
function offsetAt(cell: HTMLElement, node: Node, offset: number) {
  if (!cell.contains(node)) return null;
  const range = document.createRange();
  range.setStart(cell, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}
function caretAt(cell: HTMLElement, x: number, y: number) {
  const documentWithCaret = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const caret = documentWithCaret.caretPositionFromPoint?.(x, y);
  if (caret) return offsetAt(cell, caret.offsetNode, caret.offset);
  const range = documentWithCaret.caretRangeFromPoint?.(x, y);
  return range ? offsetAt(cell, range.startContainer, range.startOffset) : null;
}
function nativeRange(press: Press) {
  const selected = window.getSelection();
  if (
    !press.cell ||
    !selected ||
    selected.isCollapsed ||
    selected.rangeCount !== 1
  )
    return null;
  const range = selected.getRangeAt(0);
  const from = offsetAt(press.cell, range.startContainer, range.startOffset),
    to = offsetAt(press.cell, range.endContainer, range.endOffset);
  return from == null || to == null
    ? null
    : { startOffset: from, endOffset: to };
}

export function useCodeSelection(
  pane: RefObject<HTMLDivElement | null>,
  files: DiffFile[],
  submit: (comment: ReviewComment) => boolean | void,
  { editorOpen, reviewMode }: { editorOpen: boolean; reviewMode: boolean },
) {
  const [selection, setSelection] = useState<CodeSelection | null>(null);
  const [pressed, setPressed] = useState<string | null>(null);
  const press = useRef<Press | null>(null);
  const latest = useRef({ files, submit, selection, editorOpen, reviewMode });
  latest.current = { files, submit, selection, editorOpen, reviewMode };
  const clearSelection = useCallback(() => setSelection(null), []);
  useEffect(() => {
    const root = pane.current;
    if (!root) return;
    let frame = 0;
    function paint(current: Press) {
      setSelection({
        path: current.file.path,
        hash: current.file.hash,
        from: current.from,
        to: current.to,
      });
    }
    function locate(x: number, y: number) {
      const current = press.current;
      if (!current || current.native) return;
      current.px = x;
      current.py = y;
      const row = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>('[data-diff-kind="row"][data-row-index]');
      if (!row || row.dataset.filePath !== current.file.path) return;
      const index = Number(row.dataset.rowIndex);
      if (current.file.rows[index]?.t === "hunk") return;
      current.to = index;
      if (index !== current.origin) {
        current.wandered = true;
        root!.dataset.selectingRows = "true";
        window.getSelection()?.removeAllRanges();
      }
      paint(current);
    }
    function autoScroll() {
      const current = press.current;
      if (!current || !root) return;
      const bounds = root.getBoundingClientRect();
      const head =
        root.querySelector<HTMLElement>('[data-sticky="true"]')?.offsetHeight ||
        0;
      const delta =
        current.py < bounds.top + head + 24
          ? -Math.min(28, (bounds.top + head + 24 - current.py) / 2)
          : current.py > bounds.bottom - 24
            ? Math.min(28, (current.py - bounds.bottom + 24) / 2)
            : 0;
      if (delta) {
        root.scrollTop += delta;
        locate(
          current.px,
          Math.max(
            bounds.top + head + 2,
            Math.min(bounds.bottom - 2, current.py),
          ),
        );
      }
      frame = requestAnimationFrame(autoScroll);
    }
    function down(event: PointerEvent) {
      if (
        event.button !== 0 ||
        !(event.target instanceof Element) ||
        event.target.closest("[data-row-action]")
      )
        return;
      const row = event.target.closest<HTMLElement>(
        '[data-diff-kind="row"][data-row-index]',
      );
      if (!row || !root?.contains(row)) return;
      const cell = event.target.closest<HTMLElement>("[data-code-cell]");
      const { reviewMode, editorOpen } = latest.current;
      if (!reviewMode && event.altKey) return;
      const file = latest.current.files.find(
        (file) => file.path === row.dataset.filePath,
      );
      const index = Number(row.dataset.rowIndex);
      if (!file || file.rows[index]?.t === "hunk") return;
      // Normal mode also allows plain text drags while a draft is open.
      const native = !!cell && !event.shiftKey && (reviewMode || editorOpen);
      if (!cell) event.preventDefault();
      // A note gesture over previously copied text needs a fresh character range.
      else window.getSelection()?.removeAllRanges();
      const previous = latest.current.selection;
      const extended = !!(
        event.shiftKey &&
        previous?.path === file.path &&
        previous.hash === file.hash
      );
      press.current = {
        id: event.pointerId,
        file,
        origin: index,
        from: extended ? previous!.from : index,
        to: index,
        x: event.clientX,
        y: event.clientY,
        px: event.clientX,
        py: event.clientY,
        cell,
        off: cell ? caretAt(cell, event.clientX, event.clientY) : null,
        extended,
        wandered: false,
        native,
        previous,
      };
      if (native) return;
      setPressed(itemKey(file.path, String(index)));
      paint(press.current);
      frame = requestAnimationFrame(autoScroll);
    }
    function move(event: PointerEvent) {
      if (press.current?.id === event.pointerId)
        locate(event.clientX, event.clientY);
    }
    function release(event?: PointerEvent) {
      const current = press.current;
      if (!current || (event && event.pointerId !== current.id)) return;
      press.current = null;
      cancelAnimationFrame(frame);
      delete root!.dataset.selectingRows;
      setPressed(null);
      if (!event) {
        setSelection(current.previous);
        return;
      }
      const selected = window.getSelection();
      if (current.native && selected && !selected.isCollapsed) {
        if (!latest.current.reviewMode) return;
        const range = selected.getRangeAt(0);
        const endpoint = (node: Node, offset: number) => {
          const cell = (
            node instanceof Element ? node : node.parentElement
          )?.closest<HTMLElement>("[data-code-cell]");
          const row = cell?.closest<HTMLElement>("[data-row-index]");
          if (!cell || row?.dataset.filePath !== current.file.path) return null;
          return {
            index: Number(row.dataset.rowIndex),
            offset: offsetAt(cell, node, offset)!,
          };
        };
        const first = endpoint(range.startContainer, range.startOffset);
        const last = endpoint(range.endContainer, range.endOffset);
        if (first && last)
          setSelection({
            path: current.file.path,
            hash: current.file.hash,
            from: first.index,
            to: last.index,
            startOffset: first.offset,
            endOffset: last.offset,
            ...(first.index === last.index
              ? { ca: first.offset, cb: last.offset }
              : {}),
          });
        else setSelection(null);
        return;
      }
      // A plain click keeps the existing comment/focus behavior.
      let offsets =
        !current.extended && !current.wandered ? nativeRange(current) : null;
      let chars = offsets
        ? charRange(
            current.file.rows[current.origin]!.text,
            offsets.startOffset,
            offsets.endOffset,
          )
        : null;
      if (
        current.wandered &&
        current.to === current.origin &&
        current.cell &&
        current.off != null &&
        !atStart(event.clientX, event.clientY, current.x, current.y)
      ) {
        const end = caretAt(current.cell, event.clientX, event.clientY);
        if (end != null)
          chars = charRange(
            current.file.rows[current.origin]!.text,
            current.off,
            end,
          );
      }
      if (
        current.cell &&
        current.off != null &&
        !current.extended &&
        current.origin !== current.to
      ) {
        const endCell = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>("[data-code-cell]");
        const endRow = endCell?.closest<HTMLElement>("[data-row-index]");
        if (
          endCell &&
          endRow?.dataset.filePath === current.file.path &&
          Number(endRow.dataset.rowIndex) === current.to
        ) {
          const end = caretAt(endCell, event.clientX, event.clientY);
          if (end != null)
            offsets =
              current.origin < current.to
                ? { startOffset: current.off, endOffset: end }
                : { startOffset: end, endOffset: current.off };
        }
      }
      const next = {
        path: current.file.path,
        hash: current.file.hash,
        from: current.from,
        to: current.to,
        ...offsets,
        ...(chars ? { ca: chars.a, cb: chars.b } : {}),
      };
      const comment = makeComment(
        current.file,
        next.from,
        next.to,
        chars ? { ca: chars.a, cb: chars.b } : undefined,
      );
      if (chars || current.wandered) window.getSelection()?.removeAllRanges();
      const accepted = latest.current.reviewMode
        ? true
        : latest.current.submit(comment);
      if (accepted !== false) setSelection(next);
      else setSelection(current.previous);
    }
    function copy(event: ClipboardEvent) {
      const selected = window.getSelection();
      const target = event.target instanceof Element ? event.target : null;
      const editor = target?.closest("[data-review-editor]");
      const field = target?.closest("input,textarea,[contenteditable]");
      const active = latest.current.selection;
      if (
        active &&
        event.clipboardData &&
        (!selected || selected.isCollapsed) &&
        (target === document.body || root?.contains(target) || editor) &&
        (!field ||
          (editor &&
            field instanceof HTMLTextAreaElement &&
            field.selectionStart === field.selectionEnd))
      ) {
        const file = latest.current.files.find(
          (file) => file.path === active.path && file.hash === active.hash,
        );
        if (!file) return;
        const rows = file.rows
          .slice(
            Math.min(active.from, active.to),
            Math.max(active.from, active.to) + 1,
          )
          .filter((row) => row.t !== "hunk");
        const text = rows
          .map((row, i) =>
            row.text.slice(
              i === 0 ? (active.startOffset ?? active.ca) : 0,
              i === rows.length - 1
                ? (active.endOffset ?? active.cb)
                : undefined,
            ),
          )
          .join("\n");
        event.clipboardData.setData("text/plain", text);
        event.preventDefault();
        return;
      }
      if (
        !event.clipboardData ||
        !selected ||
        selected.isCollapsed ||
        selected.rangeCount !== 1 ||
        (event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable]"))
      )
        return;
      const range = selected.getRangeAt(0);
      const cellAt = (node: Node) =>
        (node instanceof Element ? node : node.parentElement)?.closest(
          "[data-code-cell]",
        );
      const first = cellAt(range.startContainer),
        last = cellAt(range.endContainer);
      if (
        !first ||
        !last ||
        first === last ||
        !root?.contains(first) ||
        !root.contains(last) ||
        first.closest<HTMLElement>("[data-file-path]")?.dataset.filePath !==
          last.closest<HTMLElement>("[data-file-path]")?.dataset.filePath
      )
        return;
      // Native copying inserts extra newlines between the positioned diff rows.
      // The cloned cells retain partial endpoints without gutters or layout text.
      const cells = range.cloneContents().querySelectorAll("[data-code-cell]");
      event.clipboardData.setData(
        "text/plain",
        Array.from(cells, (cell) => cell.textContent).join("\n"),
      );
      event.preventDefault();
    }
    function copyShortcut(event: KeyboardEvent) {
      if (
        (!event.ctrlKey && !event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        (event.key.toLowerCase() !== "c" && event.code !== "KeyC")
      )
        return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const editor = target.closest("[data-review-editor]");
      if (
        !editor &&
        !(
          latest.current.selection &&
          (root?.contains(target) || target === document.body)
        )
      )
        return;
      // Dispatch the browser's synchronous copy action for either modifier, including
      // Ctrl+C on macOS. Text fields retain their native selected-text behavior.
      if (document.execCommand("copy")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    document.addEventListener("keydown", copyShortcut, true);
    const cancel = () => release();
    root.addEventListener("pointerdown", down);
    document.addEventListener("copy", copy);
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", copyShortcut, true);
      root.removeEventListener("pointerdown", down);
      document.removeEventListener("copy", copy);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      delete root.dataset.selectingRows;
    };
  }, [pane]);
  return {
    selection,
    pressed,
    clearSelection,
    commentOnSelection: (file: DiffFile, index: number) => {
      const active = selection;
      if (
        active &&
        active.hash === file.hash &&
        active.path === file.path &&
        index >= Math.min(active.from, active.to) &&
        index <= Math.max(active.from, active.to)
      ) {
        return submit(
          makeComment(
            file,
            active.from,
            active.to,
            active.ca != null && active.cb != null
              ? { ca: active.ca, cb: active.cb }
              : undefined,
          ),
        );
      }
      if (submit(makeComment(file, index)) !== false)
        setSelection({
          path: file.path,
          hash: file.hash,
          from: index,
          to: index,
        });
    },
    select: (file: DiffFile, index: number, extend: boolean) => {
      const previous = latest.current.selection;
      const from =
        extend && previous?.path === file.path ? previous.from : index;
      const accepted = latest.current.submit(makeComment(file, from, index));
      if (accepted !== false)
        setSelection({ path: file.path, hash: file.hash, from, to: index });
      return accepted;
    },
  };
}

const highlightedCode = new Map<string, Map<HTMLElement, Range[]>>();
export function highlightCharacters(
  element: HTMLElement,
  from?: number,
  to?: number,
  group = "lcr-selection",
  others: { ca: number; cb: number }[] = [],
) {
  const selectedCode =
    highlightedCode.get(group) || new Map<HTMLElement, Range[]>();
  highlightedCode.set(group, selectedCode);
  selectedCode.delete(element);
  const spans = [
    ...others,
    ...(from != null && to != null ? [{ ca: from, cb: to }] : []),
  ];
  for (const { ca: from, cb: to } of spans) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0,
      start = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length || 0;
      if (!start && from <= offset + length) {
        range.setStart(node, Math.max(0, from - offset));
        start = true;
      }
      if (start && to <= offset + length) {
        range.setEnd(node, Math.max(0, to - offset));
        selectedCode.set(element, [
          ...(selectedCode.get(element) || []),
          range,
        ]);
        break;
      }
      offset += length;
    }
  }
  if (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    typeof Highlight !== "undefined"
  )
    CSS.highlights.set(
      group,
      new Highlight(...[...selectedCode.values()].flat()),
    );
}
