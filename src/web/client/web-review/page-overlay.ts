import type { Theme } from "../../../shared/themes.ts";
import type { WebCapture } from "../../../shared/web-review.ts";

/** Runs in the reviewed page. Keep this function self-contained: its compiled source is injected by CDP. */
export function installPageReview(config: {
  key: string;
  binding: string;
  origin: string;
  reviewUrl: string;
  ownerKey?: string;
  theme?: Theme;
}) {
  const win = globalThis as any;
  if (
    window !== window.top ||
    location.origin !== config.origin ||
    win[config.key]
  )
    return;
  const ownerKey = config.ownerKey ?? "__lcr_page_review__";
  if (win[ownerKey] && win[ownerKey] !== config.key)
    throw new Error(
      "This tab is already connected to another lcr review. Stop that review or reload the tab before attaching.",
    );
  const lifecycle = new AbortController();
  let suspended = false;
  function listen(
    target: EventTarget,
    type: string,
    handler: (event: any) => void,
    options: boolean | AddEventListenerOptions = false,
  ) {
    const interaction =
      config.ownerKey &&
      /^(pointerdown|pointermove|pointerup|pointercancel|click|dblclick|contextmenu|keydown|blur|focusout|wheel)$/.test(
        type,
      );
    target.addEventListener(
      type,
      interaction
        ? (event) => {
            if (!suspended) handler(event);
          }
        : handler,
      {
        ...(typeof options === "boolean" ? { capture: options } : options),
        signal: lifecycle.signal,
      },
    );
  }
  if (document.readyState === "loading") {
    win[ownerKey] = config.key;
    win[config.key] = {
      dispose() {
        lifecycle.abort();
        delete win[config.key];
        if (win[ownerKey] === config.key) delete win[ownerKey];
      },
    };
    listen(
      document,
      "DOMContentLoaded",
      () => {
        delete win[config.key];
        delete win[ownerKey];
        installPageReview(config);
      },
      { once: true },
    );
    return;
  }
  let disposed = false,
    lastReply = Date.now();
  const pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let sequence = 0,
    mode = config.ownerKey ? "element" : "browse",
    selectionMode = "element",
    notes: any[] = [];
  const liveCaptureElements = new Map<string, WeakRef<Element>>();
  const liveCaptureKey = (capture: {
    at?: string;
    url?: string;
    selector?: string;
  }) => `${capture.at ?? ""}\0${capture.url ?? ""}\0${capture.selector ?? ""}`;
  const hasDistinctName = (attributes: Record<string, string>) => {
    const name = attributes.name?.trim().toLowerCase();
    return (
      !!name &&
      name !== attributes.title?.trim().toLowerCase() &&
      name !== attributes["aria-label"]?.trim().toLowerCase()
    );
  };
  const needsLiveCaptureIdentity = (element: any) => {
    if (!element || element.text) return false;
    const attributes = element.attributes ?? {};
    return (
      !attributes.id &&
      !attributes["data-testid"] &&
      (!attributes.title || attributes.title === attributes["aria-label"])
    );
  };
  const rememberLiveCapture = (capture: any, element: Element) => {
    if (!capture.selector || !needsLiveCaptureIdentity(capture.element)) return;
    const key = liveCaptureKey(capture);
    liveCaptureElements.delete(key);
    liveCaptureElements.set(key, new WeakRef(element));
    while (liveCaptureElements.size > 100)
      liveCaptureElements.delete(liveCaptureElements.keys().next().value!);
  };
  let start: any = null,
    hovering: Element | null = null,
    busy = false;
  let frame: HTMLIFrameElement | null = null,
    activeToken = "",
    frameDirty = false,
    panelGeneration = 0;
  let frameKind: "draft" | "note" | "" = "",
    pendingWeb: any = undefined,
    draftWeb: any = null,
    capturingSelection: any = null,
    preparingInitialNote = false,
    preparationTimer: ReturnType<typeof setTimeout> | undefined,
    preparationRetry: (() => void) | undefined,
    minimized = false,
    frameSaving = false,
    frameEditingOriginal = false,
    replyDraftId = "",
    pendingReply = false;
  let dockPosition = { x: innerWidth - 458, y: 18 },
    dockPress: {
      id: number;
      x: number;
      y: number;
      origin: { x: number; y: number };
    } | null = null;
  let dockSize: { width: number; height: number } | null = null;
  let frameHeight = 0;
  const notifications = new Map<
    string,
    { node: HTMLElement; timer?: number }
  >();
  let resizePress: {
    id: number;
    x: number;
    y: number;
    edge: string;
    bounds: { x: number; y: number; width: number; height: number };
  } | null = null;
  let annotationOpen = false,
    imagePreviewOpen = false;
  let expanded = false,
    suppressLauncherClick = false,
    temporaryBrowse = false;
  let addingCapture: { mode: string; multiple: boolean } | null = null;
  let selected: Element[] = [],
    selectionUrl = location.href,
    multiple = false;
  const redactions: { x: number; y: number; width: number; height: number }[] =
    [];
  let redactionView = "";
  const currentRedactionView = () =>
    JSON.stringify([
      location.href,
      innerWidth,
      innerHeight,
      devicePixelRatio,
      scrollX,
      scrollY,
    ]);
  let inspectBase: Element | null = null,
    inspectDepth = 0;
  let launcherPress: {
    id: number;
    x: number;
    y: number;
    origin: { x: number; y: number };
    moved: boolean;
    held: boolean;
    startedAt: number;
    timer: number;
    frame: number;
  } | null = null;
  const reviewOrigin = new URL(config.reviewUrl).origin;
  const host = document.createElement("div");
  host.id = config.key;
  if (config.ownerKey) host.dataset.lcrOwner = config.ownerKey;
  host.dataset.lcrOverlay = "";
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:auto;overflow-anchor:none;overscroll-behavior:contain;scroll-behavior:auto";
  const root = host.attachShadow({ mode: "open" });
  function applyTheme(theme?: Theme) {
    if (!theme || (theme.mode !== "light" && theme.mode !== "dark")) return;
    const aliases = {
      panel: "popover",
      panel2: "card",
      crust: "background",
      hover: "accent",
      edge: "border",
      ink: "foreground",
      "ink-dim": "muted-foreground",
      accent: "primary",
      "primary-ink": "primary-foreground",
      mark: "warning",
      focus: "ring",
    } as const;
    for (const [alias, key] of Object.entries(aliases)) {
      const color = theme.colors?.[key];
      if (typeof color === "string" && /^#[\da-f]{6}$/i.test(color))
        host.style.setProperty(`--${alias}`, color);
    }
    host.style.colorScheme = theme.mode;
  }
  applyTheme(config.theme);
  root.innerHTML = `<style>
    :host{all:initial;--fs-body:13px;--fs-small:11px;--tap:32px;--tap-lg:30px;--icon:16px;--row:36px;--space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;--radius-sm:4px;--radius-md:8px;--bar-height:calc(var(--tap-lg) + var(--space-2)*2);--panel:#222228;--panel2:#18181c;--crust:#111114;--hover:#2a2a32;--edge:#2b2b33;--ink:#e8e8ed;--ink-dim:#91919f;--accent:#b0a0ff;--primary-ink:#19142e;--focus:#b0a0ff;--sel:color-mix(in srgb,var(--accent) 14%,transparent);--mark:#e3b341;color:var(--ink);font:var(--fs-body)/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
    *{box-sizing:border-box}button,a{font:inherit}button,.review-link{min-width:var(--tap-lg);min-height:var(--tap-lg);border:0;background:transparent;color:inherit;border-radius:var(--radius-sm);padding:var(--space-1) var(--space-2);cursor:pointer}
    button:hover,.review-link:hover{background:var(--hover)}button:focus-visible,.review-link:focus-visible,.head b:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}button:disabled{opacity:.55;cursor:wait}button[aria-pressed=true]{background:var(--sel);color:var(--accent)}.review-link{text-decoration:none}
    .launcher{pointer-events:auto;position:fixed;left:var(--space-4);bottom:var(--space-4);display:flex;flex-direction:column;align-items:center;justify-content:center;width:calc(var(--tap) + var(--space-3));height:calc(var(--tap) + var(--space-3));min-width:calc(var(--tap) + var(--space-3));min-height:calc(var(--tap) + var(--space-3));padding:0;border:1px solid var(--edge);border-radius:50%;background:var(--panel2);font-weight:700;touch-action:none;cursor:grab;box-shadow:0 0 0 4px var(--panel2),0 0 0 5px var(--edge),0 4px 24px #0005}
    .launcher:active{cursor:grabbing}.launcher[aria-pressed=true]{background:var(--accent);color:var(--primary-ink);box-shadow:0 0 0 4px var(--panel2),0 0 0 5px var(--edge),0 0 0 9px var(--sel),0 4px 24px #0005}.launcher:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
    .launcher>svg{position:absolute;inset:-4px;width:52px;height:52px;overflow:visible;pointer-events:none}
    .hold-track,.hold-progress{fill:none;stroke-width:3}.hold-track{stroke:var(--edge)}.hold-progress{stroke:var(--accent);stroke-dasharray:150.8;stroke-dashoffset:150.8;stroke-linecap:round;transform:rotate(-90deg);transform-origin:26px 26px}
    .launcher-mark{font-size:12px;line-height:14px}.mode-state{padding:0;border:0;border-radius:0;background:transparent;color:var(--ink-dim);font-size:9px;line-height:12px}.launcher[aria-pressed=true] .mode-state{color:var(--primary-ink)}
    .bar{pointer-events:auto;position:fixed;display:flex;gap:var(--space-1);align-items:center;padding:var(--space-2);border:0;border-radius:var(--radius-md);background:var(--panel2);box-shadow:0 4px 24px #0005;width:280px;max-width:calc(100vw - var(--space-3)*2);max-height:calc(100dvh - 80px);overflow:auto;flex-wrap:wrap}
    .bar [data-mode],.bar [data-multiple]{width:100%;text-align:left;display:flex;align-items:baseline;gap:var(--space-2)}.bar small{font-size:var(--fs-small);color:var(--ink-dim);font-weight:400}.bar [data-notes]{width:100%;text-align:left;color:var(--ink-dim)}
    .outline{position:fixed;pointer-events:none;border:2px solid var(--accent);background:var(--sel);border-radius:var(--radius-sm);display:none}
    .label{position:absolute;bottom:100%;left:0;white-space:nowrap;padding:2px var(--space-2);border-radius:var(--radius-sm) var(--radius-sm) 0 0;background:var(--accent);color:var(--primary-ink);font-size:var(--fs-small)}
    .dock{pointer-events:auto;position:absolute;right:var(--space-4);top:var(--space-4);height:540px;width:min(440px,calc(100vw - var(--space-3)*2));max-width:calc(100vw - var(--space-3)*2);background:var(--panel2);border:0;box-shadow:0 8px 32px #0006;border-radius:var(--radius-md);display:flex;flex-direction:column;overflow:visible;overflow-anchor:none}
    .dock.minimized{height:auto}.dock.minimized .head{border-radius:var(--radius-md)}.dock.minimized .content{position:absolute;top:100%;left:0;right:0;flex:none;height:var(--content-height);visibility:hidden;pointer-events:none}
    .resize{position:absolute;z-index:2;right:0;bottom:0;width:var(--tap-lg);height:var(--tap-lg);padding:0;border:0;border-radius:var(--radius-sm) 0 0 0;background:transparent;cursor:nwse-resize;touch-action:none;display:grid;place-items:center;color:var(--ink-dim)}
    .resize svg{width:var(--icon);height:var(--icon);pointer-events:none}.resize:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}.dock.minimized .resize{display:none}
    .resize-edge{min-width:0;min-height:0;border-radius:0;z-index:1}.resize-edge:is(:hover,:focus-visible){background:var(--sel)}.resize-edge::before{display:none}
    .resize-edge[data-resize=e],.resize-edge[data-resize=w]{top:var(--tap-lg);bottom:var(--tap-lg);width:6px;height:auto;cursor:ew-resize}.resize-edge[data-resize=w]{left:0;right:auto}
    .resize-edge[data-resize=n],.resize-edge[data-resize=s]{left:var(--space-2);right:var(--tap-lg);width:auto;height:6px;cursor:ns-resize}.resize-edge[data-resize=n]{top:0;bottom:auto}
    .bar[hidden],.dock[hidden],.selection-tools[hidden]{display:none}.head{display:flex;flex:none;align-items:center;gap:var(--space-1);min-height:var(--bar-height);padding:var(--space-2) var(--space-3);background:var(--panel);cursor:move;touch-action:none;user-select:none}.head b{display:block;flex:1;min-width:0;min-height:var(--tap-lg);line-height:var(--tap-lg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:var(--radius-sm)}.head button,.head .review-link{flex:none}.head button{width:var(--tap-lg);padding:0}.head .review-link{display:inline-flex;align-items:center;color:var(--ink-dim)}.head svg{width:var(--icon);height:var(--icon);pointer-events:none}.content{display:flex;flex-direction:column;flex:1;min-height:0}.content iframe{display:block;width:100%;flex:1;min-height:0;border:0;background:var(--panel2)}.status,.error{padding:var(--space-3) var(--space-4);margin:0}
    .head select{flex:none;min-width:0;max-width:118px;height:var(--tap-lg);border:1px solid var(--edge);border-radius:var(--radius-sm);padding:0 var(--space-1);background:var(--panel2);color:var(--ink);font:inherit;cursor:pointer;touch-action:auto}.head select:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}.head [hidden]{display:none}
    .head{border-radius:var(--radius-md) var(--radius-md) 0 0}.content iframe{border-radius:0 0 var(--radius-md) var(--radius-md)}.dock.resizing iframe{pointer-events:none}.dock.fullscreen iframe{border-radius:0}
    .dock.fullscreen .head,.dock.fullscreen .resize{display:none}
    .dock.fullscreen{position:fixed;border:0;border-radius:0;box-shadow:none;max-width:none}
    .dock.fullscreen~.launcher,.dock.fullscreen~.bar{display:none}
    .pin{pointer-events:auto;position:fixed;display:grid;place-items:center;border-radius:50%;background:var(--mark);border:0;box-shadow:0 2px 8px #0007;color:var(--crust);font-weight:700;padding:0;width:var(--tap);height:var(--tap)}.pin:hover{background:var(--mark);color:var(--crust);box-shadow:0 0 0 2px var(--crust),0 2px 8px #0007}.draft-pin{outline:2px dashed var(--accent);outline-offset:2px}
    .selected{position:fixed;pointer-events:none;border:2px solid var(--accent);background:var(--sel);border-radius:var(--radius-sm)}
    .selection-tools{pointer-events:auto;position:fixed;bottom:var(--space-4);left:50%;transform:translateX(-50%);display:flex;flex-wrap:wrap;gap:var(--space-2);align-items:center;padding:var(--space-2);border:0;border-radius:var(--radius-md);background:var(--panel2);box-shadow:0 4px 24px #0005;max-width:calc(100vw - var(--space-3)*2)}[data-write]{background:var(--accent);color:var(--crust)}[data-write]:hover{background:var(--accent);color:var(--crust)}
    .error{color:#f38ba8;white-space:pre-wrap}
    .capture-prompt{pointer-events:auto;position:fixed;top:72px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:var(--space-2);max-width:calc(100vw - 24px);padding:var(--space-2) var(--space-3);background:var(--panel2);border:1px solid var(--accent);border-radius:var(--radius-md);box-shadow:0 4px 24px #0005}.capture-prompt[hidden]{display:none}
    .notifications{position:fixed;right:var(--space-4);bottom:var(--space-4);z-index:3;display:flex;flex-direction:column;gap:var(--space-2);width:360px;max-width:calc(100vw - var(--space-4)*2);pointer-events:none}.notification{pointer-events:auto;display:flex;gap:var(--space-2);padding:var(--space-3);border:1px solid var(--edge);border-radius:var(--radius-md);background:var(--panel);color:var(--ink);box-shadow:0 4px 24px #0005;overflow-wrap:anywhere}.notification div{flex:1;min-width:0}.notification p{margin:0}.notification p+p{margin-top:var(--space-1);color:var(--ink-dim)}.notification button{align-self:start;flex:none}
    @media(max-width:600px){.selection-tools{bottom:72px}.launcher{font-size:12px}}
  </style><div class="outline"><span class="label"></span></div><div class="selections"></div><div class="pins"></div>
  <div class="capture-prompt" hidden role="status"><span data-capture-instruction></span><button data-cancel-capture>Cancel · Esc</button></div>
  <div class="selection-tools" hidden><span data-selection-count></span><button data-write>Write note</button><button data-clear>Clear</button></div>
  <div class="dock" hidden><div class="head"><b tabindex="0" title="Drag to move; arrow keys move the note window"></b><select data-triage aria-label="Note triage" hidden></select><a class="review-link" data-panel-review target="lcr-review" rel="noopener" aria-label="Open full review" title="Open full review"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M21 14v7H3V3h7"/></svg></a><button type="button" data-minimize aria-label="Minimize note panel" title="Minimize note panel" aria-expanded="true">−</button><button type="button" data-close aria-label="Close note panel" title="Close note panel"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg></button></div><div class="content"></div><button type="button" class="resize" data-resize="se" aria-label="Resize note panel" title="Drag to resize; arrow keys resize; Shift moves farther"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 13 13 3M8 13l5-5M12 13l1-1"/></svg></button>${(["n", "e", "s", "w"] as const).map((edge, i) => `<button type="button" class="resize resize-edge" data-resize="${edge}" aria-label="Resize note panel from ${["top", "right", "bottom", "left"][i]}" title="Drag to resize; arrow keys resize; Shift moves farther"></button>`).join("")}</div>
  <button class="launcher" data-launcher type="button" aria-label="Toggle page review mode" aria-keyshortcuts="ArrowDown" aria-pressed="false" aria-expanded="false" aria-controls="capture-tools" title="Click to toggle Browse or Annotate. Hold to choose a capture type. Press ArrowDown to open the chooser. Drag to move. Hold Alt to browse temporarily."><svg viewBox="0 0 52 52" aria-hidden="true"><circle class="hold-track" cx="26" cy="26" r="24"></circle><circle class="hold-progress" data-hold-progress data-progress="0" cx="26" cy="26" r="24"></circle></svg><span class="launcher-mark" aria-hidden="true">lcr</span><span class="mode-state" aria-hidden="true">OFF</span></button>
  <div class="bar" id="capture-tools" role="group" aria-label="Capture targeting" hidden><button data-mode="element" aria-pressed="true" title="Hover for dimensions; Alt + wheel picks parents; Shift-click selects multiple; drag selects an area">Element <small>One element</small></button><button data-mode="block" aria-pressed="false" title="Select the containing layout section">Block <small>Containing section</small></button><button data-multiple aria-pressed="false" title="Collect elements for one note, then choose Write note">Multiple <small>Several elements, one note</small></button><button data-mode="area" aria-pressed="false" title="Drag a rectangle to capture an area">Area <small>Drag a rectangle</small></button><button data-mode="point" aria-pressed="false" title="Click a point to capture its surroundings">Point <small>Click a location</small></button><button data-notes>Notes ↗</button></div><section class="notifications" aria-label="Notifications"></section>`;
  // A transformed body must not become the containing block of the overlay.
  document.documentElement.append(host);
  const redactButton = document.createElement("button");
  redactButton.dataset.mode = "redact";
  redactButton.setAttribute("aria-pressed", "false");
  redactButton.textContent = "Redact · draw privacy regions";
  redactButton.title = "Permanently mask pixels before capture.";
  root
    .querySelector(".bar")!
    .insertBefore(redactButton, root.querySelector("[data-notes]"));
  const privacyLayer = document.createElement("div");
  privacyLayer.className = "privacy-regions";
  const privacyControls = document.createElement("section");
  privacyControls.setAttribute("aria-label", "Pre-capture privacy");
  privacyControls.style.cssText =
    "position:fixed;bottom:16px;left:16px;max-width:360px;padding:12px;background:var(--panel2);color:var(--ink);border:1px solid var(--accent);border-radius:8px;pointer-events:auto";
  root.append(privacyLayer, privacyControls);
  function renderPrivacy() {
    privacyLayer.replaceChildren();
    privacyControls.replaceChildren();
    privacyControls.hidden = mode !== "redact" && !redactions.length;
    redactButton.disabled = busy;
    const description = document.createElement("p");
    description.textContent =
      "Drag rectangles in Redact mode, then choose Area or Element to capture. Black pixels are permanently removed before saving. DOM/text/style/diagnostic and full-page context are omitted. Earlier evidence is unchanged.";
    privacyControls.append(description);
    redactions.forEach((region, index) => {
      const mask = document.createElement("div");
      mask.style.cssText = `position:fixed;left:${region.x}px;top:${region.y}px;width:${region.width}px;height:${region.height}px;background:#000;border:1px solid #fff;box-sizing:border-box;pointer-events:none`;
      privacyLayer.append(mask);
      const remove = document.createElement("button");
      remove.textContent = `Remove region ${index + 1}`;
      remove.disabled = busy;
      remove.onclick = () => {
        redactions.splice(index, 1);
        if (!redactions.length) redactionView = "";
        renderPrivacy();
      };
      privacyControls.append(remove);
    });
    if (mode === "redact") {
      const done = document.createElement("button");
      done.textContent = "Done · select capture area";
      done.onclick = () => setMode("area");
      privacyControls.append(done);
    }
  }
  renderPrivacy();
  const $ = (s: string) => root.querySelector(s) as HTMLElement;
  const dock = $(".dock"),
    content = $(".content"),
    outline = $(".outline");
  const launcher = $(".launcher"),
    targeting = $("[data-launcher]"),
    bar = $(".bar"),
    holdProgress = root.querySelector<SVGCircleElement>(
      "[data-hold-progress]",
    )!;
  const launcherHoldDuration = 450,
    launcherProgressCircumference = 150.8;
  function updateLauncherProgress(progress: number) {
    const value = Math.max(0, Math.min(1, progress));
    holdProgress.dataset.progress = String(value);
    holdProgress.style.strokeDashoffset = String(
      launcherProgressCircumference * (1 - value),
    );
  }
  const positionKey = "lcr:launcher:" + config.reviewUrl;
  let launcherPosition = { x: 18, y: innerHeight - 62 };
  try {
    const saved = JSON.parse(sessionStorage.getItem(positionKey) || "null");
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y))
      launcherPosition = saved;
  } catch {}
  function positionLauncher() {
    const width = launcher.offsetWidth,
      height = launcher.offsetHeight;
    // Layout may clamp the control, but only dragging changes the user's preferred position.
    // Screenshot capture can temporarily resize even a desktop viewport to 1×1.
    const x = Math.max(
      12,
      Math.min(innerWidth - width - 12, launcherPosition.x),
    );
    let y =
      innerWidth <= 600 && (!dock.hidden || selected.length > 0)
        ? innerHeight - height - 12
        : Math.max(12, Math.min(innerHeight - height - 12, launcherPosition.y));
    if (innerWidth > 600 && selected.length) {
      const tools = $(".selection-tools").getBoundingClientRect();
      if (
        x < tools.right &&
        x + width > tools.left &&
        y < tools.bottom &&
        y + height > tools.top
      )
        y = Math.max(12, tools.top - height - 8);
    }
    launcher.style.left = x + "px";
    launcher.style.top = y + "px";
    launcher.style.bottom = "auto";
    bar.style.left =
      Math.max(12, Math.min(innerWidth - bar.offsetWidth - 12, x)) + "px";
    const above = y - bar.offsetHeight - 8;
    bar.style.top =
      Math.max(
        12,
        Math.min(
          innerHeight - bar.offsetHeight - 12,
          above >= 12 ? above : y + height + 8,
        ),
      ) + "px";
  }
  function positionDock() {
    const fullscreen = annotationOpen || imagePreviewOpen;
    dock.classList.toggle("fullscreen", fullscreen);
    if (fullscreen) {
      dock.style.left = "0";
      dock.style.right = "auto";
      dock.style.top = "0";
      dock.style.width = innerWidth + "px";
      dock.style.height = innerHeight + "px";
      return;
    }
    const width = Math.max(
      1,
      Math.min(dockSize?.width ?? 440, innerWidth - 24),
    );
    const headHeight = $(".head").offsetHeight || 50;
    // Content grows downward; only explicit resizing or viewport changes move the anchor.
    const placementHeight = Math.max(
      1,
      Math.min(
        dockSize?.height ?? 540,
        innerHeight - (innerWidth <= 600 ? 80 : 24),
      ),
    );
    const expandedHeight = Math.max(frameHeight + headHeight, placementHeight);
    dockPosition.x = Math.max(
      12,
      Math.min(innerWidth - width - 12, dockPosition.x),
    );
    dockPosition.y = Math.max(
      12,
      Math.min(
        innerHeight -
          (minimized ? headHeight : placementHeight) -
          (innerWidth <= 600 ? 68 : 12),
        dockPosition.y,
      ),
    );
    dock.style.left = dockPosition.x + "px";
    dock.style.right = "auto";
    dock.style.top = dockPosition.y + "px";
    dock.style.width = width + "px";
    dock.style.height = minimized ? "auto" : expandedHeight + "px";
    // Send the requested floor, not the grown frame height, so shorter content can shrink again.
    tellFrame("layout", {
      minimumHeight: Math.max(0, placementHeight - headHeight),
    });
    positionLauncher();
  }
  function resizeDock(
    width: number,
    height: number,
    edge = "se",
    bounds = {
      ...dockPosition,
      width: dock.offsetWidth,
      height: dock.offsetHeight,
    },
  ) {
    const west = edge.includes("w"),
      north = edge.includes("n");
    const right = bounds.x + bounds.width,
      bottom = bounds.y + bounds.height;
    const maxWidth = Math.max(
        1,
        west ? right - 12 : innerWidth - bounds.x - 12,
      ),
      maxHeight = Math.max(
        1,
        north
          ? bottom - 12
          : innerHeight - bounds.y - (innerWidth <= 600 ? 68 : 12),
      );
    const css = getComputedStyle(host);
    dockSize = {
      width: Math.max(
        Math.min(parseFloat(css.getPropertyValue("--tap")) * 10, maxWidth),
        Math.min(width, maxWidth),
      ),
      height: Math.max(
        Math.min(parseFloat(css.getPropertyValue("--row")) * 10, maxHeight),
        Math.min(height, maxHeight),
      ),
    };
    dockPosition = {
      x: west ? right - dockSize.width : bounds.x,
      y: north ? bottom - dockSize.height : bounds.y,
    };
    positionDock();
  }
  function minimize(value: boolean) {
    const changed = minimized !== value;
    if (value && !minimized)
      dock.style.setProperty(
        "--content-height",
        content.getBoundingClientRect().height + "px",
      );
    minimized = value;
    dock.classList.toggle("minimized", value);
    const button = $("[data-minimize]");
    button.textContent = value ? "□" : "−";
    button.setAttribute(
      "aria-label",
      value ? "Restore note panel" : "Minimize note panel",
    );
    button.setAttribute("aria-expanded", String(!value));
    positionDock();
    if (changed && frameKind === "note") pins();
  }
  function tellFrame(action: string, value: any = {}) {
    frame?.contentWindow?.postMessage(
      { type: "lcr:ui", token: activeToken, action, ...value },
      reviewOrigin,
    );
  }
  function dismissNotification(key: string) {
    const item = notifications.get(key);
    if (!item) return;
    clearTimeout(item.timer);
    item.node.remove();
    notifications.delete(key);
  }
  function notify(message: Record<string, unknown>) {
    if (
      (typeof message.id !== "string" && typeof message.id !== "number") ||
      typeof message.title !== "string" ||
      !message.title
    )
      return;
    const token = activeToken;
    const source = frame?.contentWindow;
    const key = JSON.stringify([token, message.id]);
    dismissNotification(key);
    const node = document.createElement("div");
    node.className = "notification";
    node.setAttribute("role", message.kind === "error" ? "alert" : "status");
    const text = document.createElement("div");
    const title = document.createElement("p");
    title.textContent = message.title;
    text.append(title);
    if (typeof message.description === "string" && message.description) {
      const description = document.createElement("p");
      description.textContent = message.description;
      text.append(description);
    }
    const dismiss = (automatic: boolean) => {
      dismissNotification(key);
      if (token === activeToken && source === frame?.contentWindow)
        tellFrame("notification-dismiss", { id: message.id, automatic });
    };
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", "Dismiss notification");
    button.textContent = "×";
    button.onclick = () => dismiss(false);
    node.append(text, button);
    $(".notifications").append(node);
    const duration =
      typeof message.duration === "number" &&
      Number.isFinite(message.duration) &&
      message.duration > 0
        ? message.duration
        : 6000;
    notifications.set(key, {
      node,
      ...(message.duration === Infinity
        ? {}
        : { timer: window.setTimeout(() => dismiss(true), duration) }),
    });
  }
  function hideTools() {
    expanded = false;
    bar.hidden = true;
    targeting.setAttribute("aria-expanded", "false");
  }
  function expand(value: boolean) {
    if (value === expanded) return;
    expanded = value;
    bar.hidden = !value;
    targeting.setAttribute("aria-expanded", String(value));
    positionLauncher();
    if (value && mode === "browse") void refresh().catch(error);
  }
  function rpc(action: string, payload: any = {}): Promise<any> {
    if (disposed)
      return Promise.reject(new Error("The review connection closed."));
    const seq = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(seq))
          reject(new Error("lcr did not respond. Check the review server."));
      }, 30000);
      pending.set(seq, { resolve, reject, timer });
      win[config.binding](JSON.stringify({ seq, action, payload }));
    });
  }
  function trackCaptureRoute() {
    const url = location.href;
    let lastUrl = url,
      changed = false;
    const observe = () => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      changed = true;
    };
    const methods = ["pushState", "replaceState"] as const;
    const patches: {
      method: (typeof methods)[number];
      wrapper: History[(typeof methods)[number]];
      descriptor?: PropertyDescriptor;
    }[] = [];
    for (const method of methods) {
      const descriptor = Object.getOwnPropertyDescriptor(history, method);
      const original = history[method];
      const wrapper = function (this: History, ...args: any[]) {
        const previous = location.href;
        const result = original.apply(this, args as any);
        if (location.href !== previous) {
          lastUrl = location.href;
          changed = true;
        }
        return result;
      } as History[(typeof methods)[number]];
      try {
        Object.defineProperty(history, method, {
          configurable: true,
          enumerable: descriptor?.enumerable ?? true,
          writable: true,
          value: wrapper,
        });
        if (history[method] === wrapper)
          patches.push({ method, wrapper, descriptor });
      } catch {}
    }
    const onRoute = () => observe();
    window.addEventListener("popstate", onRoute);
    window.addEventListener("hashchange", onRoute);
    return {
      url,
      changed: () => {
        observe();
        return changed;
      },
      dispose() {
        window.removeEventListener("popstate", onRoute);
        window.removeEventListener("hashchange", onRoute);
        for (const { method, wrapper, descriptor } of patches) {
          if (history[method] !== wrapper) continue;
          try {
            if (descriptor) Object.defineProperty(history, method, descriptor);
            else delete (history as any)[method];
          } catch {}
        }
      },
    };
  }
  function assertCaptureRoute(
    tracking: ReturnType<typeof trackCaptureRoute>,
    capture: { url?: unknown },
    identity?: { url?: unknown; revision?: unknown },
  ) {
    if (
      tracking.changed() ||
      location.href !== tracking.url ||
      capture.url !== tracking.url ||
      !identity ||
      identity.url !== tracking.url ||
      !Number.isSafeInteger(identity.revision)
    )
      throw new Error(
        "The page changed during capture. Retry after the page settles.",
      );
  }
  function error(e: any) {
    if (disposed) return;
    if (dock.hidden) {
      dock.hidden = false;
      $(".head b").textContent = "UI review";
    }
    let node = $(".error");
    if (!node) {
      node = document.createElement("p");
      node.className = "error";
      node.setAttribute("role", "alert");
      content.append(node);
    }
    node.textContent = e instanceof Error ? e.message : String(e);
  }
  function close(discard = false) {
    if (!discard && frameDirty) {
      if (!content.querySelector("[data-discard-prompt]")) {
        const prompt = document.createElement("div");
        prompt.className = "error";
        prompt.setAttribute("data-discard-prompt", "");
        const label = document.createElement("span");
        label.textContent = "Discard the open note changes? ";
        const keep = document.createElement("button");
        keep.textContent = "Keep editing";
        keep.onclick = () => prompt.remove();
        const discardButton = document.createElement("button");
        discardButton.textContent = "Discard note";
        discardButton.onclick = () => close(true);
        prompt.append(label, keep, discardButton);
        content.prepend(prompt);
      }
      return false;
    }
    content.querySelector("[data-discard-prompt]")?.remove();
    clearTimeout(preparationTimer);
    preparationTimer = undefined;
    preparingInitialNote = false;
    preparationRetry = undefined;
    busy = false;
    ($("[data-cancel-capture]") as HTMLButtonElement).disabled = false;
    dock.style.visibility = "";
    dock.style.pointerEvents = "";
    dock.removeAttribute("aria-hidden");
    if (frameKind === "draft" && activeToken)
      void rpc("discard", { draftId: activeToken }).catch(() => {});
    panelGeneration++;
    addingCapture = null;
    $(".capture-prompt").hidden = true;
    $("[data-write]").textContent = "Write note";
    frame = null;
    frameHeight = 0;
    host.scrollTop = 0;
    activeToken = "";
    frameKind = "";
    pendingWeb = undefined;
    draftWeb = null;
    capturingSelection = null;
    frameDirty = false;
    frameSaving = false;
    frameEditingOriginal = false;
    replyDraftId = "";
    pendingReply = false;
    endResize();
    annotationOpen = false;
    imagePreviewOpen = false;
    dock.hidden = true;
    content.textContent = "";
    minimize(false);
    clearSelections();
    start = null;
    hovering = null;
    outline.style.display = "none";
    pins();
    return true;
  }
  function setMode(value: string) {
    const enteringAnnotate = mode === "browse" && value !== "browse";
    inspectBase = null;
    inspectDepth = 0;
    mode = value;
    if (mode !== "browse") selectionMode = mode;
    multiple = false;
    $("[data-multiple]").setAttribute("aria-pressed", "false");
    clearSelections();
    hideTools();
    start = null;
    hovering = null;
    outline.style.display = "none";
    updateLauncher();
    root
      .querySelectorAll("[data-mode]")
      .forEach((b) =>
        b.setAttribute(
          "aria-pressed",
          String((b as HTMLElement).dataset.mode === mode),
        ),
      );
    pins();
    renderPrivacy();
    if (enteringAnnotate) void refresh().catch(error);
  }
  function updateLauncher() {
    const targetMode = mode === "browse" ? selectionMode : mode;
    const label = multiple
      ? "Multiple"
      : targetMode[0].toUpperCase() + targetMode.slice(1);
    const annotating = mode !== "browse" && !temporaryBrowse;
    targeting.setAttribute("aria-pressed", String(annotating));
    $(".mode-state").textContent = annotating ? "ON" : "OFF";
    targeting.title =
      `${annotating ? "Annotate" : "Browse"} · ${label}. Click to toggle. ` +
      "Hold to choose a capture type. Press ArrowDown to open the chooser. " +
      "Drag to move. Hold Alt to browse temporarily.";
    $("[data-capture-instruction]").textContent =
      mode === "browse"
        ? "Choose Annotate to add a capture."
        : multiple
          ? "Select elements, then choose Add capture."
          : mode === "area"
            ? "Drag an area to add a capture."
            : mode === "point"
              ? "Click a point to add a capture."
              : "Click " +
                (mode === "block" ? "a block" : "an element") +
                " or drag an area to add a capture.";
    positionLauncher();
  }
  function finishAddCapture() {
    if (!addingCapture) return;
    const previous = addingCapture;
    addingCapture = null;
    $(".capture-prompt").hidden = true;
    $("[data-write]").textContent = "Write note";
    if (mode !== previous.mode) setMode(previous.mode);
    else {
      clearSelections();
      hideTools();
      start = null;
      hovering = null;
      outline.style.display = "none";
    }
    multiple = previous.multiple;
    $("[data-multiple]").setAttribute("aria-pressed", String(multiple));
    updateLauncher();
    minimize(false);
    frame?.focus({ preventScroll: true });
  }
  function addCapture() {
    if (
      !frame ||
      !activeToken ||
      addingCapture ||
      busy ||
      frameSaving ||
      frameEditingOriginal ||
      annotationOpen ||
      imagePreviewOpen
    )
      return;
    addingCapture = { mode, multiple };
    if (mode === "browse") setMode(selectionMode);
    else clearSelections();
    hideTools();
    minimize(true);
    $(".capture-prompt").hidden = false;
    ($("[data-cancel-capture]") as HTMLButtonElement).disabled = false;
    $("[data-write]").textContent = "Add capture";
    updateLauncher();
    $("[data-cancel-capture]").focus({ preventScroll: true });
  }
  function rect(el: Element) {
    const r = el.getBoundingClientRect();
    return clamp({ x: r.x, y: r.y, width: r.width, height: r.height });
  }
  function clamp(r: any) {
    const x = Math.max(0, Math.min(innerWidth - 1, r.x)),
      y = Math.max(0, Math.min(innerHeight - 1, r.y));
    return {
      x,
      y,
      width: Math.max(1, Math.min(innerWidth, r.x + r.width) - x),
      height: Math.max(1, Math.min(innerHeight, r.y + r.height) - y),
    };
  }
  function outsideViewport(r: CaptureRect) {
    return (
      r.x + r.width <= 0 ||
      r.y + r.height <= 0 ||
      r.x >= innerWidth ||
      r.y >= innerHeight
    );
  }
  function paint(r: any, label = "") {
    outline.style.cssText =
      "display:block;left:" +
      r.x +
      "px;top:" +
      r.y +
      "px;width:" +
      r.width +
      "px;height:" +
      r.height +
      "px";
    $(".label").textContent = label;
    $(".label").style.top = "";
    $(".label").style.bottom = "";
  }
  function childPosition(el: Element) {
    const siblings = el.parentNode?.children;
    if (!siblings) return 0;
    let first = 0,
      last = siblings.length - 1;
    while (first <= last) {
      const index = Math.floor((first + last) / 2);
      const candidate = siblings[index]!;
      if (candidate === el) return index + 1;
      if (
        candidate.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
      )
        first = index + 1;
      else last = index - 1;
    }
    return 0;
  }
  function selector(el: Element) {
    const tree = el.getRootNode();
    const scope =
      config.ownerKey &&
      tree instanceof ShadowRoot &&
      tree.host.hasAttribute("data-lcr-owner")
        ? tree
        : document;
    if (tree !== scope) return "";
    const prefix =
      scope instanceof ShadowRoot
        ? `[data-lcr-owner="${CSS.escape(scope.host.getAttribute("data-lcr-owner")!)}"] >>> `
        : "";
    const parts: string[] = [];
    let checkedAnchor = false,
      siblingSteps = 0;
    for (
      let e: Element | null = el;
      e && parts.length < 12;
      e = e.parentElement
    ) {
      const tag = CSS.escape(e.localName);
      let part = tag;
      if (e.id) part += "#" + CSS.escape(e.id);
      else if (e.hasAttribute("data-testid"))
        part +=
          '[data-testid="' + CSS.escape(e.getAttribute("data-testid")!) + '"]';
      else if (scope instanceof ShadowRoot && e.classList.length)
        part += [...e.classList].map((name) => "." + CSS.escape(name)).join("");
      const named = part !== tag;
      if (!named) {
        if (e === el) {
          // A unique tag only needs the first two matches, regardless of document size.
          const matches =
            scope === document
              ? document.getElementsByTagName(el.localName)
              : scope.querySelectorAll(part);
          if (matches[0] === el && !matches[1]) return prefix + part;
        }
        let before = e.previousElementSibling,
          after = e.nextElementSibling;
        if (before || after) {
          let fromStart = 1,
            fromEnd = 1;
          // Prefer a type-relative position near either edge. Farther in, find
          // the child by document order without copying or walking the full list.
          while (before && after && siblingSteps < 64) {
            siblingSteps++;
            if (
              before.localName === e.localName &&
              before.namespaceURI === e.namespaceURI
            )
              fromStart++;
            if (
              after.localName === e.localName &&
              after.namespaceURI === e.namespaceURI
            )
              fromEnd++;
            before = before.previousElementSibling;
            after = after.nextElementSibling;
          }
          if (before && after) {
            const position = childPosition(e);
            if (!position) return "";
            part += `:nth-child(${position})`;
          } else
            part += before
              ? `:nth-last-of-type(${fromEnd})`
              : `:nth-of-type(${fromStart})`;
        }
      }
      parts.unshift(part);
      if (
        (named && !checkedAnchor) ||
        !e.parentElement ||
        parts.length === 12
      ) {
        checkedAnchor ||= named;
        const result = parts.join(" > ");
        const matches = scope.querySelectorAll(result);
        if (matches.length === 1 && matches[0] === el) return prefix + result;
      }
    }
    return "";
  }
  function queryCapture(value: string): NodeListOf<Element> | Element[] {
    const boundary = config.ownerKey ? value.indexOf(" >>> ") : -1;
    if (boundary < 0) return document.querySelectorAll(value);
    const container = document.querySelector(value.slice(0, boundary));
    if (container === host || !container?.hasAttribute("data-lcr-owner"))
      return [];
    return (
      container.shadowRoot?.querySelectorAll(value.slice(boundary + 5)) ?? []
    );
  }
  function uniqueNameInScope(el: Element, name: string) {
    const path = selector(el);
    if (!path) return false;
    const boundary = config.ownerKey ? path.indexOf(" >>> ") : -1;
    const prefix = boundary >= 0 ? path.slice(0, boundary + 5) : "";
    try {
      const matches = queryCapture(
        `${prefix}${CSS.escape(el.localName)}[name="${CSS.escape(name)}"]`,
      );
      return matches.length === 1 && matches[0] === el;
    } catch {
      return false;
    }
  }
  function playgroundTarget(x: number, y: number): Element | null {
    for (const container of document.querySelectorAll<HTMLElement>(
      "[data-lcr-owner][inert]",
    )) {
      if (container === host || !container.shadowRoot) continue;
      const scope = container.shadowRoot;
      // Inert suppresses hit testing too. Keep input suspended while querying its
      // real shadow tree, then restore inert before the browser dispatches input.
      container.inert = false;
      try {
        const found = scope.elementFromPoint(x, y);
        if (found?.getRootNode() === scope)
          return found.closest("button,a,.dock") ?? found;
      } finally {
        container.inert = true;
      }
    }
    return null;
  }
  function components(el: any) {
    const found: any[] = [];
    const seen = new Set();
    function add(framework: string, name: any, source?: any) {
      if (typeof name !== "string" || !name || found.length >= 30) return;
      const key = framework + name;
      if (seen.has(key)) return;
      seen.add(key);
      found.push({
        framework,
        name: name.slice(0, 200),
        ...(typeof source?.fileName === "string"
          ? { file: source.fileName.slice(0, 1000) }
          : {}),
        ...(Number.isSafeInteger(source?.lineNumber)
          ? { line: source.lineNumber }
          : {}),
      });
    }
    // Runtime handles are best-effort and read only. Never collect component props or state.
    try {
      let node = el,
        fiber: any;
      for (
        let i = 0;
        node && i < 20 && !fiber;
        i++, node = node.parentElement
      ) {
        const key = Object.keys(node).find(
          (k) =>
            k.startsWith("__reactFiber$") ||
            k.startsWith("__reactInternalInstance$"),
        );
        if (key) fiber = node[key];
      }
      for (let i = 0; fiber && i < 60; i++, fiber = fiber.return) {
        const t = fiber.type;
        if (t && typeof t !== "string")
          add(
            "React",
            t.displayName ||
              t.name ||
              t.render?.displayName ||
              t.render?.name ||
              t.type?.displayName ||
              t.type?.name,
            fiber._debugSource,
          );
      }
    } catch {}
    try {
      let node = el,
        component: any;
      for (
        let i = 0;
        node && i < 20 && !component;
        i++, node = node.parentElement
      )
        component = node.__vueParentComponent || node.__vue__;
      for (
        let i = 0;
        component && i < 30;
        i++, component = component.parent || component.$parent
      ) {
        const t = component.type || component.$options;
        add(
          "Vue",
          t?.name || t?.__name,
          t?.__file ? { fileName: t.__file } : undefined,
        );
      }
    } catch {}
    return found;
  }
  function metadata(el: Element | null, r: any, kind = mode) {
    const attributes: Record<string, string> = {},
      styles: Record<string, string> = {};
    if (el) {
      for (const name of [
        "id",
        "class",
        "role",
        "aria-label",
        "title",
        "data-testid",
        "name",
        "type",
        "placeholder",
        "alt",
      ]) {
        const v = el.getAttribute(name);
        if (v) attributes[name] = v.slice(0, 1000);
      }
      const css = getComputedStyle(el);
      for (const name of [
        "display",
        "position",
        "width",
        "height",
        "color",
        "background-color",
        "font-family",
        "font-size",
        "font-weight",
        "line-height",
        "padding",
        "margin",
        "gap",
        "border",
        "border-radius",
        "align-items",
        "justify-content",
        "row-gap",
        "column-gap",
        "align-self",
        "border-top",
        "border-right",
        "border-bottom",
        "border-left",
      ])
        styles[name] = css.getPropertyValue(name).slice(0, 1000);
    }
    const text = el
      ? ((el as HTMLElement).innerText || el.textContent || "")
          .trim()
          .slice(0, 2000)
      : "";
    const name = attributes.name;
    const nameUnique =
      !!el &&
      !!name &&
      !text &&
      !attributes.id &&
      !attributes["data-testid"] &&
      hasDistinctName(attributes) &&
      uniqueNameInScope(el, name);
    return {
      url: location.href,
      title: document.title,
      at: new Date().toISOString(),
      mode: kind,
      rect: r,
      viewport: {
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
      },
      scroll: { x: scrollX, y: scrollY },
      ...(el
        ? {
            selector: selector(el),
            element: {
              tag: el.localName,
              text,
              attributes,
              styles,
              ...(nameUnique ? { nameUnique: true as const } : {}),
            },
          }
        : {}),
      components: el ? components(el) : [],
    };
  }
  function inspectTarget(el: Element | null) {
    if (el !== inspectBase) {
      inspectBase = el;
      inspectDepth = 0;
    }
    for (let i = 0; el && i < inspectDepth; i++)
      el = el.parentElement || (el.getRootNode() as ShadowRoot).host || el;
    return el;
  }
  function inspectLabel(el: Element) {
    const b = el.getBoundingClientRect();
    const size = (value: number) => String(Math.round(value * 100) / 100);
    return `${el.localName} · ${size(b.width)} × ${size(b.height)} CSS px · rendered`;
  }
  function paintInspection(el: Element) {
    paint(rect(el), inspectLabel(el));
    // Keep the dimension label visible for elements touching the top edge.
    $(".label").style.bottom =
      el.getBoundingClientRect().top < 24 ? "auto" : "";
    $(".label").style.top = el.getBoundingClientRect().top < 24 ? "100%" : "";
  }
  function union(rects: any[]) {
    const x = Math.min(...rects.map((r) => r.x)),
      y = Math.min(...rects.map((r) => r.y));
    return {
      x,
      y,
      width: Math.max(...rects.map((r) => r.x + r.width)) - x,
      height: Math.max(...rects.map((r) => r.y + r.height)) - y,
    };
  }
  type CaptureRect = { x: number; y: number; width: number; height: number };
  type CaptureSettings = {
    aiContext: boolean;
    contextHtml: boolean;
    contextFullPage: boolean;
    contextDiagnostics: boolean;
  };
  type ContextPart = { data: string; truncated: boolean };
  let contextSettings: CaptureSettings | undefined,
    contextRevision = 0,
    interactionClipped = false,
    lastScrollAt = 0;
  const interactionEvents: { at: string; type: string; selector?: string }[] =
    [];
  function configureContext(settings: CaptureSettings) {
    contextRevision++;
    contextSettings = {
      aiContext: settings?.aiContext === true,
      contextHtml: settings?.contextHtml === true,
      contextFullPage: settings?.contextFullPage === true,
      contextDiagnostics: settings?.contextDiagnostics === true,
    };
    if (!contextSettings.aiContext || !contextSettings.contextDiagnostics) {
      interactionEvents.length = 0;
      interactionClipped = false;
      lastScrollAt = 0;
    }
  }
  async function currentContextSettings() {
    const revision = contextRevision;
    const settings = await rpc("context-settings", {});
    if (contextRevision === revision) configureContext(settings);
    return contextSettings!;
  }
  const contextExclusions =
    "No form values, editable content, keystrokes, props/state, storage, cookies, URL data, embedded documents or overlay actions. Identity uses existing capture selectors and explicit semantic labels only.";
  function contextElement(el: Element) {
    return (
      el !== host &&
      !host.contains(el) &&
      el.getRootNode() !== root &&
      !el.closest(
        "script,style,noscript,template,iframe,object,embed,[hidden],[inert],[aria-hidden=true]",
      ) &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    );
  }
  function contextSelector(el: Element): string {
    for (
      let node: Element | null = el, depth = 0;
      node && depth < 12;
      node = node.parentElement, depth++
    ) {
      if (
        node.id.length > 256 ||
        (node.getAttribute("data-testid")?.length ?? 0) > 256 ||
        (node.getAttribute("class")?.length ?? 0) > 1024 ||
        node.classList.length > 40
      )
        return "";
    }
    const value = selector(el);
    return value.length <= 1024 ? value : "";
  }
  function contextIdentity(el: Element | null) {
    if (!el || !contextElement(el)) return undefined;
    const value = contextSelector(el);
    return value ? { selector: value, tag: el.localName } : undefined;
  }
  function pruneInteractions(now: number) {
    while (
      interactionEvents.length &&
      Date.parse(interactionEvents[0]!.at) < now - 60000
    )
      interactionEvents.shift();
  }
  function recordInteraction(event: Event) {
    if (
      !contextSettings?.aiContext ||
      !contextSettings.contextDiagnostics ||
      !event.isTrusted ||
      event.composedPath().includes(host) ||
      busy ||
      suspended
    )
      return;
    const navigation = ["pageshow", "popstate", "hashchange"].includes(
      event.type,
    );
    if (
      !navigation &&
      mode !== "browse" &&
      !(event instanceof MouseEvent && event.altKey)
    )
      return;
    const now = Date.now();
    if (navigation) {
      interactionEvents.length = 0;
      interactionClipped = false;
    }
    if (event.type === "scroll") {
      if (now - lastScrollAt < 250) return;
      lastScrollAt = now;
    }
    const el = event.target instanceof Element ? event.target : null;
    const identity = el ? contextIdentity(el) : undefined;
    if (el && !identity) return;
    pruneInteractions(now);
    if (interactionEvents.length === 50) {
      interactionEvents.shift();
      interactionClipped = true;
    }
    interactionEvents.push({
      at: new Date(now).toISOString(),
      type: event.type,
      ...(identity ? { selector: identity.selector } : {}),
    });
  }
  function layoutContext(
    capture: { rect: CaptureRect },
    elements: Element[],
  ): ContextPart {
    const limits = {
      nodes: 40,
      targets: 20,
      ancestorsPerTarget: 6,
      siblingsPerTarget: 4,
      scannedElements: 500,
      bytes: 128 * 1024,
    };
    const nodes: {
      id: string;
      selector: string;
      relation: "target" | "ancestor" | "sibling";
      targets: string[];
      tag: string;
      role?: string;
      name?: string;
      rect: CaptureRect;
      styles: Record<string, string>;
      states: Record<string, boolean | string>;
    }[] = [];
    const byElement = new Map<Element, (typeof nodes)[number]>();
    const targets: Element[] = [];
    let truncated = false,
      excluded = 0;
    const properties = [
      "display",
      "position",
      "box-sizing",
      "width",
      "height",
      "min-width",
      "max-width",
      "min-height",
      "max-height",
      "top",
      "right",
      "bottom",
      "left",
      "margin",
      "padding",
      "border-width",
      "border-style",
      "border-color",
      "border-radius",
      "color",
      "background-color",
      "font-family",
      "font-size",
      "font-weight",
      "line-height",
      "white-space",
      "text-align",
      "flex-direction",
      "flex-wrap",
      "flex-grow",
      "flex-shrink",
      "flex-basis",
      "align-items",
      "align-content",
      "align-self",
      "justify-content",
      "justify-items",
      "justify-self",
      "gap",
      "row-gap",
      "column-gap",
      "order",
      "grid-template-columns",
      "grid-template-rows",
      "grid-auto-flow",
      "grid-auto-columns",
      "grid-auto-rows",
      "grid-column",
      "grid-row",
      "overflow-x",
      "overflow-y",
      "z-index",
      "isolation",
      "opacity",
      "transform",
      "transform-origin",
      "contain",
      "container-type",
      "visibility",
      "pointer-events",
    ];
    function add(
      el: Element,
      relation: (typeof nodes)[number]["relation"],
      target: string,
    ) {
      if (!contextElement(el)) {
        excluded++;
        return;
      }
      const previous = byElement.get(el);
      if (previous) {
        if (!previous.targets.includes(target)) previous.targets.push(target);
        if (relation === "target") previous.relation = relation;
        return;
      }
      if (nodes.length === limits.nodes) {
        truncated = true;
        return;
      }
      const key = relation === "target" ? target : contextSelector(el);
      if (!key) {
        excluded++;
        truncated = true;
        return;
      }
      const css = getComputedStyle(el),
        styles: Record<string, string> = {};
      const variables = new Set<string>();
      for (const name of properties) {
        const value = css.getPropertyValue(name);
        if (value.length > 256) {
          truncated = true;
          continue;
        }
        if (value && !/url\s*\(|https?:|data:|content\s*:/i.test(value))
          styles[name] = value;
        const inline = (el as HTMLElement).style?.getPropertyValue(name) ?? "";
        if (inline.length > 512) {
          truncated = true;
          continue;
        }
        for (const match of inline.matchAll(/var\(\s*(--[\w-]+)/g)) {
          if (variables.size === 12) {
            truncated = true;
            break;
          }
          variables.add(match[1]!);
        }
      }
      for (const name of variables) {
        const value = css.getPropertyValue(name).trim();
        // Only resolved numeric/color tokens, never arbitrary custom-property strings.
        if (
          value.length <= 128 &&
          /^[-+.\d%\s,/#()a-f]+$/i.test(
            value.replace(
              /px|rem|em|vh|vw|vmin|vmax|ch|ex|deg|rad|fr|auto|none|rgba?|hsla?/gi,
              "0",
            ),
          )
        )
          styles[name] = value;
        else excluded++;
      }
      const states: Record<string, boolean | string> = {};
      for (const name of [
        "expanded",
        "pressed",
        "selected",
        "checked",
        "disabled",
        "modal",
      ]) {
        const value = el.getAttribute("aria-" + name);
        if (value === "true" || value === "false" || value === "mixed")
          states[name] = value;
      }
      if (el.localName === "dialog" || el.localName === "details")
        states.open = el.hasAttribute("open");
      const editable = el.closest(
        "input,textarea,select,option,[contenteditable]:not([contenteditable=false])",
      );
      const label = editable
        ? null
        : el.getAttribute("aria-label") ||
          el.getAttribute("alt") ||
          el.getAttribute("title");
      const role = el.getAttribute("role");
      if ((label?.length ?? 0) > 160) truncated = true;
      const bounds = el.getBoundingClientRect();
      const node: (typeof nodes)[number] = {
        id: `n${nodes.length + 1}`,
        selector: key,
        relation,
        targets: [target],
        tag: el.localName,
        ...(role && /^[a-z -]{1,80}$/.test(role) ? { role } : {}),
        ...(label ? { name: label.slice(0, 160) } : {}),
        rect: {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        },
        styles,
        states,
      };
      byElement.set(el, node);
      nodes.push(node);
    }
    if (elements.length) {
      for (let i = 0; i < Math.min(elements.length, limits.targets); i++) {
        const el = elements[i]!;
        if (contextElement(el)) targets.push(el);
        else excluded++;
      }
      if (elements.length > limits.targets) truncated = true;
    } else {
      const walker = document.createTreeWalker(
        document.body || document.documentElement,
        NodeFilter.SHOW_ELEMENT,
      );
      let visited = 0,
        node: Node | null;
      while ((node = walker.nextNode())) {
        if (
          ++visited > limits.scannedElements ||
          targets.length === limits.targets
        ) {
          truncated = true;
          break;
        }
        const el = node as Element,
          bounds = el.getBoundingClientRect(),
          r = capture.rect;
        if (
          bounds.width > 0 &&
          bounds.height > 0 &&
          bounds.right > r.x &&
          bounds.bottom > r.y &&
          bounds.x < r.x + r.width &&
          bounds.y < r.y + r.height &&
          contextElement(el)
        )
          targets.push(el);
      }
    }
    // Add targets before their neighbors so a large neighborhood cannot displace them.
    for (const el of targets) {
      const key = contextSelector(el);
      if (key) add(el, "target", key);
      else {
        truncated = true;
        excluded++;
      }
    }
    for (const el of targets) {
      const key = byElement.get(el)?.selector;
      if (!key) continue;
      let ancestor = el.parentElement;
      for (
        let depth = 0;
        ancestor && depth < limits.ancestorsPerTarget;
        depth++, ancestor = ancestor.parentElement
      )
        add(ancestor, "ancestor", key);
      if (ancestor) truncated = true;
      let before = el.previousElementSibling,
        after = el.nextElementSibling;
      for (let i = 0; i < limits.siblingsPerTarget / 2; i++) {
        if (before) {
          add(before, "sibling", key);
          before = before.previousElementSibling;
        }
        if (after) {
          add(after, "sibling", key);
          after = after.nextElementSibling;
        }
      }
      if (before || after) truncated = true;
    }
    const payload = {
      version: 1,
      coordinateSpace: "capture viewport CSS pixels",
      nodes,
      limits,
      exclusions:
        contextExclusions +
        " No text-content names or arbitrary CSS/attributes; custom properties cover only inline var() references with numeric/color values. Area targets use bounded DOM-order intersection, not exhaustive hit testing.",
      excludedNodes: excluded,
    };
    const encoder = new TextEncoder();
    let data = JSON.stringify(payload);
    while (encoder.encode(data).length > limits.bytes && nodes.length) {
      nodes.pop();
      truncated = true;
      data = JSON.stringify(payload);
    }
    return { data, truncated };
  }
  function environmentContext(): ContextPart {
    let truncated = false,
      scanned = 0,
      hovered: Element | null = null;
    const states: {
      selector: string;
      tag: string;
      dialog: boolean;
      expanded: boolean;
    }[] = [];
    const walker = document.createTreeWalker(
      document.body || document.documentElement,
      NodeFilter.SHOW_ELEMENT,
    );
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (++scanned > 500) {
        truncated = true;
        break;
      }
      const el = node as Element;
      if (!contextElement(el)) continue;
      if (el.matches(":hover")) hovered = el;
      const dialog = el.matches(
        "dialog[open],[role=dialog],[role=alertdialog]",
      );
      const expanded = el.getAttribute("aria-expanded") === "true";
      if (!dialog && !expanded) continue;
      if (states.length === 20) {
        truncated = true;
        continue;
      }
      const identity = contextIdentity(el);
      if (identity) states.push({ ...identity, dialog, expanded });
      else truncated = true;
    }
    const bounded = (value: string, limit = 256) => {
      if (value.length > limit) truncated = true;
      return value.slice(0, limit);
    };
    const viewport = window.visualViewport;
    const build = document
      .querySelector('meta[name="lcr-build-id"]')
      ?.getAttribute("content");
    const declaredTheme = document.documentElement.getAttribute("data-theme");
    const data = JSON.stringify({
      version: 1,
      at: new Date().toISOString(),
      browser: {
        userAgent: bounded(navigator.userAgent, 512),
        platform: bounded(navigator.platform),
      },
      locale: bounded(navigator.language),
      timezone: bounded(Intl.DateTimeFormat().resolvedOptions().timeZone),
      documentLang: bounded(document.documentElement.lang),
      theme: {
        colorScheme: bounded(
          getComputedStyle(document.documentElement).colorScheme,
        ),
        declared:
          declaredTheme && /^[a-zA-Z0-9_-]{1,80}$/.test(declaredTheme)
            ? declaredTheme
            : null,
        classHints: ["light", "dark"].filter((name) =>
          document.documentElement.classList.contains(name),
        ),
      },
      media: {
        dark: matchMedia("(prefers-color-scheme: dark)").matches,
        reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
        forcedColors: matchMedia("(forced-colors: active)").matches,
      },
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      visualViewport: viewport
        ? {
            width: viewport.width,
            height: viewport.height,
            offsetLeft: viewport.offsetLeft,
            offsetTop: viewport.offsetTop,
            scale: viewport.scale,
          }
        : null,
      zoom: {
        status: "partial",
        detail:
          "Visual viewport scale and device pixel ratio only; desktop zoom is not independently available.",
      },
      focused: contextIdentity(document.activeElement) ?? null,
      hovered: contextIdentity(hovered) ?? null,
      visibleStates: states,
      appBuild: build
        ? {
            status: "captured",
            source: 'meta[name="lcr-build-id"]',
            id: bounded(build),
          }
        : {
            status: "unavailable",
            detail: "No explicit lcr-build-id meta value.",
          },
      limits: { scannedElements: 500, visibleStates: 20 },
      exclusions:
        contextExclusions +
        " Focus/hover can be unavailable; hovered identity and visible states cover only the bounded document scan, not embedded/shadow documents.",
    });
    return { data, truncated };
  }
  function captureContext<T extends { rect: CaptureRect; mode: string }>(
    capture: T,
    elements: Element[],
    settings: CaptureSettings,
  ) {
    if (redactions.length && redactionView !== currentRedactionView())
      throw new Error(
        "The page moved or resized after privacy regions were selected. Remove them and select fresh regions before capture.",
      );
    const result = {
      ...capture,
      ...(redactions.length
        ? { redactions: redactions.map((r) => ({ ...r })) }
        : {}),
      contextSettings: {
        aiContext: settings.aiContext === true,
        contextHtml: settings.contextHtml === true,
        contextFullPage: settings.contextFullPage === true,
        contextDiagnostics: settings.contextDiagnostics === true,
      },
      contextHtml: undefined as
        { data: string; truncated: boolean } | undefined,
      contextLayout: undefined as ContextPart | undefined,
      contextEnvironment: undefined as ContextPart | undefined,
      contextInteractions: undefined as ContextPart | undefined,
    };
    configureContext(settings);
    if (redactions.length) return result;
    if (!result.contextSettings.aiContext) return result;
    try {
      result.contextLayout = layoutContext(capture, elements);
    } catch {}
    try {
      result.contextEnvironment = environmentContext();
    } catch {}
    if (result.contextSettings.contextDiagnostics) {
      pruneInteractions(Date.now());
      result.contextInteractions = {
        data: JSON.stringify({
          version: 1,
          events: interactionEvents,
          windowMs: 60000,
          limit: 50,
          coverage:
            "Trusted click/focusin/scroll events in browse mode and Alt-assisted clicks since explicit opt-in; scroll sampled at 250ms. Trusted pageshow/popstate/hashchange reset history. Programmatic trusted focus/scroll may be included. No history before installation, iframe/shadow internals, pushState interception or cross-document persistence.",
          exclusions: contextExclusions,
        }),
        truncated: interactionClipped,
      };
    }
    if (!result.contextSettings.contextHtml) return result;
    try {
      const nodes: { selector: string; rect: CaptureRect; html: string }[] = [];
      const encoder = new TextEncoder();
      let visited = 0,
        bytes = 0,
        htmlBytes = 0,
        truncated = false,
        excluded = 0;
      const escape = (text: string) =>
        text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      const allowed = [
        "id",
        "class",
        "role",
        "aria-label",
        "title",
        "data-testid",
        "alt",
      ];
      function visible(el: Element) {
        return (
          el !== host &&
          !host.contains(el) &&
          !el.closest(
            "script,style,noscript,template,iframe,object,embed,input,textarea,select,option,[hidden],[inert],[aria-hidden=true],[contenteditable]:not([contenteditable=false])",
          ) &&
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        );
      }
      function fragment(text: string) {
        const size = encoder.encode(text).length;
        if (htmlBytes + size > 120 * 1024) {
          truncated = true;
          return "";
        }
        htmlBytes += size;
        return text;
      }
      function serialize(el: Element, deep: boolean, depth = 0): string {
        if (++visited > 2500 || depth > 40) {
          truncated = true;
          return "";
        }
        if (!visible(el)) {
          excluded++;
          return "";
        }
        const attributes = allowed
          .flatMap((name) => {
            const value = el.getAttribute(name);
            if (value && value.length > 500) truncated = true;
            return value ? [` ${name}="${escape(value.slice(0, 500))}"`] : [];
          })
          .join("");
        let html = fragment(`<${el.localName}${attributes}>`);
        for (const child of el.childNodes) {
          if (++visited > 2500 || htmlBytes >= 120 * 1024) {
            truncated = true;
            break;
          }
          if (child.nodeType === Node.TEXT_NODE) {
            const text = child.textContent || "";
            if (text.length > 2000) truncated = true;
            html += fragment(escape(text.slice(0, 2000)));
          } else if (deep && child instanceof Element)
            html += serialize(child, true, depth + 1);
          if (visited > 2500) break;
        }
        return html + fragment(`</${el.localName}>`);
      }
      function add(el: Element, deep: boolean) {
        if (!visible(el)) {
          excluded++;
          return;
        }
        const bounds = el.getBoundingClientRect(),
          r = capture.rect;
        if (
          bounds.right <= r.x ||
          bounds.bottom <= r.y ||
          bounds.x >= r.x + r.width ||
          bounds.y >= r.y + r.height
        )
          return;
        const html = serialize(el, deep);
        const record = { selector: selector(el), rect: rect(el), html };
        const size = encoder.encode(JSON.stringify(record)).length;
        if (bytes + size > 128 * 1024) {
          truncated = true;
          return;
        }
        bytes += size;
        nodes.push(record);
      }
      if (elements.length) {
        for (const el of elements) {
          if (nodes.length >= 200 || visited > 2500) {
            truncated = true;
            break;
          }
          add(el, true);
        }
      } else {
        let node: Node | null,
          scanned = 0;
        const walker = document.createTreeWalker(
          document.body || document.documentElement,
          NodeFilter.SHOW_ELEMENT,
          {
            acceptNode: (node) => {
              if (++scanned > 5000) return NodeFilter.FILTER_ACCEPT;
              if (visible(node as Element)) return NodeFilter.FILTER_ACCEPT;
              excluded++;
              return NodeFilter.FILTER_REJECT;
            },
          },
        );
        while ((node = walker.nextNode())) {
          if (scanned > 5000 || nodes.length >= 200 || visited > 2500) {
            truncated = true;
            break;
          }
          add(node as Element, false);
        }
      }
      result.contextHtml = {
        data: JSON.stringify({
          scope: "selection",
          coordinateSpace: "capture viewport CSS pixels",
          rect: capture.rect,
          exclusions:
            "Form controls, editable content, hidden subtrees, scripts, embedded documents, non-whitelisted attributes, props and state are omitted.",
          excludedNodes: excluded,
          nodes,
        }),
        truncated,
      };
    } catch {
      // The controller records an explicit unavailable part.
    }
    return result;
  }
  function selectionCapture(elements: Element[], kind: string) {
    const captures = elements.map((el) => {
      const r = el.getBoundingClientRect();
      if (!el.isConnected || outsideViewport(r))
        throw new Error(
          "Bring all selected elements into view before writing the note.",
        );
      return metadata(el, rect(el), kind);
    });
    const selections = captures.map(
      ({ selector, element, components, rect }) => ({
        selector,
        element,
        components,
        rect,
      }),
    );
    return {
      ...captures[0],
      rect: union(selections.map((s) => s.rect)),
      ...(selections.length > 1 ? { selections } : {}),
    };
  }
  function areaCapture(r: any) {
    const capture = metadata(null, r, "area"),
      selections: any[] = [],
      seen = new Set<string>();
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (node) =>
          node === host ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
      },
    );
    const points = [
      [0.5, 0.5],
      [0.1, 0.1],
      [0.9, 0.1],
      [0.1, 0.9],
      [0.9, 0.9],
    ];
    let node: Node | null,
      visited = 0;
    while (
      selections.length < 100 &&
      visited++ < 2500 &&
      (node = walker.nextNode())
    ) {
      const el = node as Element,
        b = el.getBoundingClientRect();
      const x = Math.max(r.x, b.x),
        y = Math.max(r.y, b.y);
      const width = Math.min(r.x + r.width, b.right) - x,
        height = Math.min(r.y + r.height, b.bottom) - y;
      if (
        width <= 0 ||
        height <= 0 ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      )
        continue;
      // Ignore occluded elements, but keep containers and visible pointer-events:none children.
      if (
        !points.some(([dx, dy]) => {
          const front = document
            .elementsFromPoint(x + width * dx, y + height * dy)
            .find((n) => n !== host);
          return front && (el.contains(front) || front.contains(el));
        })
      )
        continue;
      const bounds = rect(el),
        { selector, element, components } = metadata(el, bounds, "area");
      selections.push({ selector, element, components, rect: bounds });
      rememberLiveCapture(
        { at: capture.at, url: capture.url, selector, element },
        el,
      );
      for (const component of components) {
        const key = JSON.stringify(component);
        if (seen.has(key) || capture.components.length >= 30) continue;
        seen.add(key);
        capture.components.push(component);
      }
    }
    return { ...capture, ...(selections.length ? { selections } : {}) };
  }
  function paintSelections() {
    if (selectionUrl !== location.href) {
      selected = [];
      selectionUrl = location.href;
    }
    const container = $(".selections");
    container.textContent = "";
    selected.forEach((el) => {
      if (!el.isConnected) return;
      const r = el.getBoundingClientRect(),
        box = document.createElement("div");
      box.className = "selected";
      box.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`;
      container.append(box);
    });
    $(".selection-tools").hidden = !selected.length;
    $("[data-selection-count]").textContent = selected.length + " selected";
    positionLauncher();
    pins();
  }
  function clearSelections() {
    selected = [];
    paintSelections();
  }
  function toggleSelection(el: Element) {
    if (selectionUrl !== location.href) clearSelections();
    const index = selected.indexOf(el);
    if (index >= 0) selected.splice(index, 1);
    else if (selected.length < 100) selected.push(el);
    paintSelections();
  }
  function target(event: any) {
    let el = document
      .elementsFromPoint(event.clientX, event.clientY)
      .find((n) => n !== host);
    if (config.ownerKey)
      el = playgroundTarget(event.clientX, event.clientY) ?? el;
    if (!el) return null;
    if (mode === "block")
      for (let i = 0; el.parentElement && i < 12; i++) {
        if (
          ["block", "flex", "grid", "table", "list-item"].includes(
            getComputedStyle(el).display,
          ) &&
          el.getBoundingClientRect().width > 40
        )
          break;
        el = el.parentElement;
      }
    return mode === "element" ? inspectTarget(el) : el;
  }
  function keyboardTarget() {
    let el: Element | null = document.activeElement;
    while (el && el.shadowRoot?.activeElement instanceof Element)
      el = el.shadowRoot.activeElement;
    if (
      !el ||
      el === host ||
      host.contains(el) ||
      el.matches("textarea,select,[contenteditable='true']") ||
      (el instanceof HTMLInputElement &&
        !["button", "submit", "reset", "image", "checkbox", "radio"].includes(
          el.type,
        )) ||
      !el.matches(
        "button,a[href],input[type=button],input[type=submit],input[type=reset],input[type=image],input[type=checkbox],input[type=radio],[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[tabindex]:not([tabindex='-1'])",
      ) ||
      el.matches(":disabled,[aria-disabled='true']")
    )
      return null;
    if (mode === "block")
      for (let i = 0; el.parentElement && i < 12; i++) {
        if (
          ["block", "flex", "grid", "table", "list-item"].includes(
            getComputedStyle(el).display,
          ) &&
          el.getBoundingClientRect().width > 40
        )
          break;
        el = el.parentElement;
      }
    return mode === "element" ? inspectTarget(el) : el;
  }
  function ours(e: Event) {
    return e.composedPath().includes(host);
  }
  function stop(e: Event) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function showFrame(kind: "draft" | "note", token: string) {
    content.textContent = "";
    activeToken = token;
    frameKind = kind;
    frameHeight = 0;
    $("[data-triage]").hidden = true;
    ($("[data-panel-review]") as HTMLAnchorElement).href =
      config.reviewUrl +
      (kind === "note"
        ? "/#note=" + encodeURIComponent(token.split("|#").pop() || token)
        : "/");
    pendingWeb = undefined;
    frameDirty = false;
    frameSaving = false;
    frameEditingOriginal = false;
    replyDraftId = "";
    pendingReply = false;
    const status = document.createElement("p");
    status.className = "status";
    status.textContent = preparingInitialNote
      ? "Preparing your note…"
      : "Loading review editor…";
    content.append(status);
    const editor = document.createElement("iframe");
    frame = editor;
    editor.title =
      kind === "draft"
        ? "New visual review note"
        : "Visual review conversation";
    editor.allow = "clipboard-read; clipboard-write";
    editor.src =
      config.reviewUrl + "/?ui-" + kind + "=" + encodeURIComponent(token);
    editor.onload = () => {
      if (frame === editor && !preparingInitialNote) status.remove();
    };
    editor.onerror = () => {
      if (frame === editor) {
        if (preparingInitialNote)
          failPreparedNote("The review editor could not load.");
        else {
          status.remove();
          error(
            new Error(
              "The review editor could not load. Open Review to continue.",
            ),
          );
        }
      }
    };
    content.append(editor);
  }
  function concealDock(conceal: boolean) {
    dock.style.visibility = conceal ? "hidden" : "";
    dock.style.pointerEvents = conceal ? "none" : "";
    if (conceal) dock.setAttribute("aria-hidden", "true");
    else dock.removeAttribute("aria-hidden");
  }
  function failPreparedNote(message: string) {
    if (!preparingInitialNote) return;
    clearTimeout(preparationTimer);
    preparationTimer = undefined;
    preparingInitialNote = false;
    busy = false;
    ($("[data-cancel-capture]") as HTMLButtonElement).disabled = false;
    tellFrame("capturing", { busy: false });
    concealDock(false);
    dock.hidden = false;
    frame?.remove();
    frame = null;
    const status = content.querySelector(".status");
    status?.remove();
    error(new Error(`${message} Open Review to continue.`));
    const retry = document.createElement("button");
    retry.textContent = "Retry capture";
    retry.onclick = () => {
      const run = preparationRetry;
      close(true);
      run?.();
    };
    content.append(retry);
  }
  function revealPreparedNote(screenshotLoaded: boolean) {
    if (!preparingInitialNote || !frame) return;
    const generation = panelGeneration;
    const token = activeToken;
    clearTimeout(preparationTimer);
    preparationTimer = undefined;
    requestAnimationFrame(() => {
      if (
        generation !== panelGeneration ||
        activeToken !== token ||
        !preparingInitialNote ||
        !frame
      )
        return;
      const status = content.querySelector<HTMLElement>(".status");
      if (screenshotLoaded) status?.remove();
      else {
        status?.setAttribute("role", "alert");
        status?.classList.add("error");
        if (status)
          status.textContent =
            "The captured screenshot could not be loaded. You can continue writing and open Review to inspect the capture.";
      }
      concealDock(false);
      dock.hidden = false;
      positionDock();
      tellFrame("note-reveal");
      preparingInitialNote = false;
      preparationRetry = undefined;
    });
  }
  function showEvidence(
    web: typeof pendingWeb,
    result: { reply?: boolean; draftId?: string } = {},
  ) {
    pendingWeb = web;
    pendingReply = result.reply === true;
    if (pendingReply && typeof result.draftId === "string")
      replyDraftId = result.draftId;
    draftWeb = frameKind === "draft" || pendingReply ? web : null;
    pins();
    tellFrame("evidence", {
      web,
      ...(pendingReply ? { reply: true, draftId: replyDraftId } : {}),
    });
    updateHeader();
    void refresh().catch(() => {});
  }
  function updateHeader() {
    if (!frameKind) return;
    const index = notes.findIndex((note) => note.id === activeToken);
    const title =
      frameKind === "draft"
        ? "New web note"
        : (frameEditingOriginal ? "Edit web note" : "Web note") +
          (index >= 0 ? " " + (index + 1) : "");
    const web =
      frameKind === "draft" || pendingReply
        ? draftWeb
        : index >= 0
          ? notes[index].web
          : null;
    const count = web ? 1 + (web.additional?.length || 0) : 0;
    $(".head b").textContent =
      title +
      (pendingReply ? " · Reply" : "") +
      (count > 1 ? " · " + count + " captures" : "");
  }
  async function removeSelection(index: number, key: string, draftId?: string) {
    if (!frame || !activeToken) return;
    if (busy || frameSaving) {
      tellFrame("evidence", {
        error: "Wait for the current selection or save to finish.",
      });
      if (!busy) tellFrame("capturing", { busy: false });
      return;
    }
    const generation = panelGeneration;
    busy = true;
    tellFrame("capturing", { busy: true });
    try {
      const result = await rpc("remove-selection", {
        index,
        key,
        ...(draftId
          ? { draftId }
          : frameKind === "draft"
            ? { draftId: activeToken }
            : { id: activeToken }),
      });
      if (generation === panelGeneration)
        showEvidence(result.web, draftId ? { reply: true, draftId } : result);
    } catch (e) {
      if (generation === panelGeneration)
        tellFrame("evidence", {
          error: e instanceof Error ? e.message : String(e),
        });
    } finally {
      busy = false;
      if (generation === panelGeneration)
        tellFrame("capturing", { busy: false });
    }
  }
  async function choose(
    el: Element | null,
    r: any,
    kind = mode,
    elements: Element[] = [],
    point?: { x: number; y: number },
  ) {
    if (busy || frameSaving || preparingInitialNote) return;
    const appending = !!frame && !!activeToken;
    if (!appending && !close()) return;
    hideTools();
    outline.style.display = "none";
    const generation = panelGeneration;
    if (!appending) {
      preparingInitialNote = true;
      preparationRetry = () => void choose(el, r, kind, elements, point);
    }
    if (!appending) {
      concealDock(false);
      dock.hidden = true;
    }
    busy = true;
    const captureRoute = trackCaptureRoute();
    ($("[data-cancel-capture]") as HTMLButtonElement).disabled = true;
    tellFrame("capturing", { busy: true });
    try {
      const targets = elements.length ? elements : el ? [el] : [];
      const capture = {
        ...(kind === "area"
          ? areaCapture(r)
          : kind !== "point" && targets.length
            ? selectionCapture(targets, kind)
            : metadata(el, r, kind)),
        ...(kind === "point" && point ? { point } : {}),
      };
      for (const [index, target] of targets.entries()) {
        const selectedCapture = (capture as any).selections?.[index] ?? capture;
        rememberLiveCapture(
          { ...selectedCapture, at: capture.at, url: capture.url },
          target,
        );
      }
      capturingSelection = capture;
      pins();
      const captureIdentity = await rpc("capture-identity", {
        url: capture.url,
      });
      assertCaptureRoute(captureRoute, capture, captureIdentity);
      const settings = await currentContextSettings();
      assertCaptureRoute(captureRoute, capture, captureIdentity);
      const evidenceCapture = captureContext(capture, targets, settings);
      assertCaptureRoute(captureRoute, capture, captureIdentity);
      const result = await rpc("capture", {
        capture: evidenceCapture,
        captureIdentity,
        ...(appending
          ? frameKind === "draft"
            ? { draftId: activeToken }
            : { id: activeToken, editOriginal: frameEditingOriginal }
          : {}),
      });
      if (generation !== panelGeneration) {
        if (result.draftId)
          void rpc("discard", { draftId: result.draftId }).catch(() => {});
        return;
      }
      clearSelections();
      if (appending) showEvidence(result.web, result);
      else {
        if (typeof result.draftId !== "string" || !result.draftId)
          throw new Error("The page capture did not return a draft.");
        dock.hidden = false;
        concealDock(true);
        $(".head b").textContent = "New web note";
        minimize(false);
        showFrame("draft", result.draftId);
        showEvidence(result.web);
        preparationTimer = setTimeout(
          () =>
            failPreparedNote(
              "The review editor did not finish preparing the captured note.",
            ),
          30_000,
        );
      }
    } catch (e) {
      if (generation !== panelGeneration) return;
      if (!appending) {
        preparingInitialNote = false;
        clearTimeout(preparationTimer);
        preparationTimer = undefined;
        concealDock(false);
        dock.hidden = false;
        $(".head b").textContent = "New web note";
      }
      minimize(false);
      error(e);
      const retry = document.createElement("button");
      retry.textContent = "Retry capture";
      retry.onclick = () => {
        retry.remove();
        $(".error")?.remove();
        void choose(el, r, kind, elements, point);
      };
      content.append(retry);
    } finally {
      captureRoute.dispose();
      if (generation === panelGeneration) {
        busy = false;
        ($("[data-cancel-capture]") as HTMLButtonElement).disabled = false;
        finishAddCapture();
        capturingSelection = null;
        pins();
        tellFrame("capturing", { busy: false });
      }
    }
  }
  listen(window, "message", (event) => {
    const message = event.data;
    if (
      event.origin !== reviewOrigin ||
      !frame ||
      event.source !== frame.contentWindow ||
      !message ||
      message.type !== "lcr:ui" ||
      message.token !== activeToken
    )
      return;
    if (message.action === "notification") {
      notify(message);
      return;
    }
    if (message.action === "notification-dismiss") {
      dismissNotification(JSON.stringify([activeToken, message.id]));
      return;
    }
    if (message.action === "header") {
      const triage = $("[data-triage]") as HTMLSelectElement;
      if (Array.isArray(message.options)) {
        triage.replaceChildren();
        for (const option of message.options) {
          if (
            typeof option?.value !== "string" ||
            typeof option?.label !== "string"
          )
            continue;
          const item = document.createElement("option");
          item.value = option.value;
          item.textContent = option.label;
          triage.append(item);
        }
      }
      triage.hidden = !triage.options.length;
      triage.value = typeof message.triage === "string" ? message.triage : "";
      triage.disabled = message.disabled === true;
    } else if (
      message.action === "content-size" &&
      Number.isFinite(message.height) &&
      message.height >= 0 &&
      message.height !== frameHeight
    ) {
      frameHeight = Math.ceil(message.height);
      positionDock();
    } else if (message.action === "dirty") {
      if (typeof message.dirty === "boolean") frameDirty = message.dirty;
      if (typeof message.saving === "boolean") frameSaving = message.saving;
      if (typeof message.editOriginal === "boolean")
        frameEditingOriginal = message.editOriginal;
      if (typeof message.draftId === "string") replyDraftId = message.draftId;
      updateHeader();
    } else if (message.action === "evidence-changed") {
      draftWeb = message.web;
      pins();
      updateHeader();
    } else if (
      message.action === "annotation" &&
      typeof message.open === "boolean"
    ) {
      annotationOpen = message.open;
      if (!annotationOpen) pendingWeb = undefined;
      positionDock();
    } else if (
      message.action === "image-preview" &&
      typeof message.open === "boolean"
    ) {
      imagePreviewOpen = message.open;
      positionDock();
    } else if (message.action === "add-capture") {
      addCapture();
    } else if (message.action === "ready") {
      positionDock();
      tellFrame("capturing", { busy });
      if (pendingWeb !== undefined)
        tellFrame("evidence", {
          web: pendingWeb,
          ...(pendingReply ? { reply: true, draftId: replyDraftId } : {}),
        });
      if (frameKind === "draft" && !preparingInitialNote)
        tellFrame("note-reveal");
    } else if (
      message.action === "note-ready" &&
      typeof message.screenshotLoaded === "boolean"
    ) {
      revealPreparedNote(message.screenshotLoaded);
    } else if (
      message.action === "remove-selection" &&
      Number.isSafeInteger(message.index) &&
      typeof message.key === "string"
    ) {
      void removeSelection(
        message.index,
        message.key,
        typeof message.draftId === "string" ? message.draftId : undefined,
      );
    } else if (message.action === "reply-sent") {
      replyDraftId = "";
      pendingReply = false;
      pendingWeb = undefined;
      draftWeb = null;
      pins();
      updateHeader();
    } else if (message.action === "close") {
      frameDirty = false;
      close();
      void refresh().catch(() => {});
    } else if (
      message.action === "review" &&
      (message.id === undefined ||
        (typeof message.id === "string" && message.id))
    ) {
      void rpc(
        "review",
        message.id === undefined ? {} : { id: message.id },
      ).catch(error);
    }
  });
  listen(document, "securitypolicyviolation", (event) => {
    if (
      frame &&
      event.effectiveDirective === "frame-src" &&
      event.blockedURI.startsWith(reviewOrigin)
    )
      if (preparingInitialNote)
        failPreparedNote("This page blocks the review editor in a frame.");
      else
        error(
          new Error(
            "This page blocks the review editor in a frame. Open Review to continue.",
          ),
        );
  });
  function locateArea(c: any) {
    const candidates = (c.selections || []).filter(
      (s: any) =>
        s.selector &&
        s.element &&
        s.rect.x > 0 &&
        s.rect.y > 0 &&
        s.rect.x + s.rect.width < c.viewport.width &&
        s.rect.y + s.rect.height < c.viewport.height,
    );
    const inside = candidates.filter(
      (s: any) =>
        s.rect.x >= c.rect.x &&
        s.rect.y >= c.rect.y &&
        s.rect.x + s.rect.width <= c.rect.x + c.rect.width &&
        s.rect.y + s.rect.height <= c.rect.y + c.rect.height,
    );
    const strong = (s: any) =>
      !!(s.element.attributes.id || s.element.attributes["data-testid"]);
    const anchors = (
      inside.length
        ? inside
        : candidates.filter((s: any) => strong(s) || s.components.length)
    )
      .sort(
        (a: any, b: any) =>
          Number(strong(b)) - Number(strong(a)) ||
          a.rect.width * a.rect.height - b.rect.width * b.rect.height,
      )
      .slice(0, 3);
    if (!anchors.length) return null;
    let dx: number | undefined, dy: number | undefined;
    for (const anchor of anchors) {
      const match = locate({ ...c, ...anchor, mode: "element" });
      if (!match?.el) return null;
      const el = match.el as HTMLElement;
      if (
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
        match.rect.width <= 0 ||
        match.rect.height <= 0
      )
        return null;
      if (
        (el.innerText || el.textContent || "").trim().slice(0, 2000) !==
        anchor.element.text
      )
        return null;
      if (anchor.components.length) {
        const current = components(el);
        if (
          anchor.components.some(
            (saved: any) =>
              !current.some(
                (now) =>
                  now.framework === saved.framework && now.name === saved.name,
              ),
          )
        )
          return null;
      }
      const x = match.rect.x - anchor.rect.x,
        y = match.rect.y - anchor.rect.y;
      if (dx !== undefined && (Math.abs(x - dx) > 2 || Math.abs(y - dy!) > 2))
        return null;
      dx = x;
      dy = y;
    }
    return {
      el: null,
      rect: { ...c.rect, x: c.rect.x + dx!, y: c.rect.y + dy! },
    };
  }
  function locate(c: any) {
    if (c.url !== location.href) return null;
    if (c.mode === "area") return locateArea(c);
    // Point evidence describes an element, but its pin belongs to the pointed neighborhood.
    if (c.mode === "point") {
      if (innerWidth !== c.viewport.width || innerHeight !== c.viewport.height)
        return null;
      return {
        el: null,
        rect: {
          ...c.rect,
          x: c.rect.x + c.scroll.x - scrollX,
          y: c.rect.y + c.scroll.y - scrollY,
        },
      };
    }
    if (c.selector || c.element) {
      const el = locateElement(c);
      return el ? { el, rect: el.getBoundingClientRect() } : null;
    }
    if (innerWidth !== c.viewport.width || innerHeight !== c.viewport.height)
      return null;
    const r = {
      ...c.rect,
      x: c.rect.x + c.scroll.x - scrollX,
      y: c.rect.y + c.scroll.y - scrollY,
    };
    return { el: null, rect: r };
  }
  function locateElement({
    selector,
    element,
    at,
    url,
  }: Pick<WebCapture, "selector" | "element" | "at" | "url">) {
    if (!element) return null;
    const { tag, text, attributes } = element;
    const keys = ["id", "data-testid", "role", "aria-label", "name"];
    const stable = attributes.id || attributes["data-testid"];
    const distinctName =
      !text && element.nameUnique === true && hasDistinctName(attributes);
    const ambiguousTextless =
      !stable &&
      !text &&
      (!attributes.title || attributes.title === attributes["aria-label"]);
    const nameOnly = distinctName && ambiguousTextless;
    const match = (el: Element) =>
      el.localName === tag &&
      keys.every(
        (key) => !attributes[key] || el.getAttribute(key) === attributes[key],
      ) &&
      (stable ||
        !attributes.title ||
        el.getAttribute("title") === attributes.title);
    const matchText = (el: Element) =>
      ((el as HTMLElement).innerText || el.textContent || "")
        .trim()
        .slice(0, 2000) === text;
    const hasIdentity =
      stable || text || attributes.title || distinctName || ambiguousTextless;
    const matchesCapturedIdentity = (el: Element) =>
      ambiguousTextless && !distinctName
        ? liveCaptureElements
            .get(liveCaptureKey({ at, url, selector }))
            ?.deref() === el
        : stable ||
          distinctName ||
          (text
            ? matchText(el)
            : !!attributes.title &&
              el.getAttribute("title") === attributes.title);
    if (selector) {
      try {
        const matches = queryCapture(selector);
        if (
          matches.length === 1 &&
          match(matches[0]!) &&
          (!nameOnly ||
            liveCaptureElements
              .get(liveCaptureKey({ at, url, selector }))
              ?.deref() === matches[0]!) &&
          matchesCapturedIdentity(matches[0]!)
        )
          return matches[0]!;
      } catch {}
    }
    // A remount can invalidate the DOM path. Require a unique saved identity.
    // Role alone and empty text cannot identify a replacement.
    if (!hasIdentity) return null;
    const boundary = config.ownerKey ? selector?.indexOf(" >>> ") : undefined;
    const prefix =
      selector && boundary !== undefined && boundary >= 0
        ? selector.slice(0, boundary + 5)
        : "";
    try {
      const identity = [
        ...keys,
        ...(!stable && attributes.title ? ["title"] : []),
      ]
        .filter((key) => attributes[key])
        .map((key) => `[${key}="${CSS.escape(attributes[key]!)}"]`)
        .join("");
      const candidates = queryCapture(prefix + CSS.escape(tag) + identity);
      if (candidates.length > 200) return null;
      let found: Element | null = null;
      for (const candidate of candidates) {
        // A generic accessible name identifies a kind of control, not the
        // specific control the reviewer captured. Keep its visible label as
        // part of the identity when a remount invalidates the selector.
        if (!matchesCapturedIdentity(candidate)) continue;
        if (found) return null;
        found = candidate;
      }
      return found;
    } catch {
      return null;
    }
  }
  function visibleNoteId() {
    return frameKind === "note" && !dock.hidden && !minimized
      ? activeToken
      : "";
  }
  function pins() {
    const container = $(".pins");
    container.textContent = "";
    const activeId = visibleNoteId();
    if (mode === "browse" && !activeId) return;
    const add = (
      r: CaptureRect,
      text: string,
      label: string,
      open: () => void,
      draft = false,
      centered = false,
    ) => {
      if (
        r.y + r.height < 0 ||
        r.y > innerHeight ||
        r.x + r.width < 0 ||
        r.x > innerWidth
      )
        return;
      const b = document.createElement("button");
      b.className = draft ? "pin draft-pin" : "pin";
      b.textContent = text;
      b.title = label;
      b.setAttribute(
        "aria-label",
        draft ? label : "UI note " + text + ": " + label.slice(0, 120),
      );
      b.style.left = Math.max(0, r.x) + "px";
      b.style.top = Math.max(0, r.y) + "px";
      if (centered) b.style.transform = "translate(-50%, -50%)";
      b.onclick = open;
      container.append(b);
    };
    const reopen = () => {
      if (dock.hidden) return;
      if (addingCapture) {
        if (!busy) finishAddCapture();
        return;
      }
      minimize(false);
      frame?.focus({ preventScroll: true });
    };
    const draw = (
      capture: any,
      text: string,
      label: string,
      open: () => void,
      draft = false,
      active = false,
    ) => {
      if (capture.url !== location.href) return;
      const targets = (["element", "block"].includes(capture.mode) &&
        capture.selections) || [capture];
      for (const selection of targets) {
        const c = { ...capture, ...selection };
        const p = locate(c);
        const r =
          p?.rect ??
          (draft &&
          innerWidth === c.viewport.width &&
          innerHeight === c.viewport.height
            ? {
                ...c.rect,
                x: c.rect.x + c.scroll.x - scrollX,
                y: c.rect.y + c.scroll.y - scrollY,
              }
            : null);
        if (!r) continue;
        if (active) {
          const block = document.createElement("div");
          block.className = "selected";
          block.dataset.activeCapture = "";
          block.style.left = r.x + "px";
          block.style.top = r.y + "px";
          block.style.width = r.width + "px";
          block.style.height = r.height + "px";
          container.append(block);
        }
        if (mode === "browse") continue;
        const point = c.mode === "point";
        add(
          point
            ? {
                x: r.x + (c.point?.x ?? c.rect.x + c.rect.width / 2) - c.rect.x,
                y:
                  r.y + (c.point?.y ?? c.rect.y + c.rect.height / 2) - c.rect.y,
                width: 0,
                height: 0,
              }
            : r,
          text,
          label,
          open,
          draft,
          point,
        );
      }
    };
    notes.forEach((n, i) => {
      const active = n.id === activeId;
      if (mode === "browse" && !active) return;
      [n.web.before, ...(n.web.additional || [])].forEach((capture: any) =>
        draw(
          capture,
          String(i + 1),
          n.body,
          () => showNote(n.id),
          false,
          active,
        ),
      );
    });
    if (mode === "browse") return;
    if (draftWeb)
      [draftWeb.before, ...(draftWeb.additional || [])].forEach((capture) =>
        draw(capture, "+", "Unsaved UI note · reopen editor", reopen, true),
      );
    if (capturingSelection)
      draw(capturingSelection, "+", "Capturing UI selection", reopen, true);
    else
      selected.forEach((el) => {
        if (!el.isConnected) return;
        add(
          el.getBoundingClientRect(),
          "+",
          "Unsaved selection · write note",
          () => void choose(el, rect(el), mode, [...selected]),
          true,
        );
      });
  }
  function showNote(id: string) {
    const n = notes.find((n) => n.id === id);
    if (!n || busy || !close()) return;
    hideTools();
    clearSelections();
    const place = locate(n.web.before);
    if (place && outsideViewport(place.rect)) {
      if (place.el)
        place.el.scrollIntoView({
          block: "nearest",
          inline: "nearest",
          behavior: "instant",
        });
      else
        scrollBy({
          left: place.rect.x + place.rect.width / 2 - innerWidth / 2,
          top: place.rect.y + place.rect.height / 2 - innerHeight / 2,
          behavior: "instant",
        });
    }
    dock.hidden = false;
    $(".head b").textContent = "Web note " + (notes.indexOf(n) + 1);
    minimize(false);
    showFrame("note", id);
    updateHeader();
    pins();
  }
  let pendingRefresh: { notes: boolean; done: Promise<void> } | undefined;
  function refresh(forceNotes = false): Promise<void> {
    const needsNotes =
      forceNotes || mode !== "browse" || expanded || frameKind === "note";
    if (pendingRefresh) {
      if (needsNotes && !pendingRefresh.notes)
        return pendingRefresh.done
          .catch(() => {})
          .then(() => refresh(forceNotes));
      return pendingRefresh.done;
    }
    const done = rpc(needsNotes ? "notes" : "page-status")
      .then((result) => {
        if (disposed) return;
        applyTheme(result.theme);
        if (!needsNotes) return;
        notes = result.notes;
        $("[data-notes]").textContent = "Notes · " + notes.length + " ↗";
        updateHeader();
        pins();
      })
      .finally(() => {
        pendingRefresh = undefined;
      });
    pendingRefresh = { notes: needsNotes, done };
    return done;
  }
  root.querySelectorAll("[data-mode]").forEach(
    (b) =>
      ((b as HTMLElement).onclick = () => {
        hideTools();
        setMode((b as HTMLElement).dataset.mode!);
        targeting.focus({ preventScroll: true });
      }),
  );
  $("[data-cancel-capture]").onclick = () => {
    if (!busy) finishAddCapture();
  };
  $("[data-multiple]").onclick = () => {
    hideTools();
    const value = !multiple;
    if (value && mode !== "element" && mode !== "block") setMode("element");
    multiple = value;
    $("[data-multiple]").setAttribute("aria-pressed", String(value));
    hideTools();
    updateLauncher();
    targeting.focus({ preventScroll: true });
  };
  $("[data-notes]").onclick = () => {
    hideTools();
    void rpc("review").catch(error);
  };
  root
    .querySelectorAll<HTMLAnchorElement>("[data-panel-review]")
    .forEach((link) => {
      link.href = config.reviewUrl;
      link.onclick = (e) => {
        hideTools();
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
          return;
        e.preventDefault();
        void rpc(
          "review",
          link.hasAttribute("data-panel-review") && frameKind === "note"
            ? { id: activeToken }
            : {},
        ).catch(error);
      };
    });
  $("[data-close]").onclick = () => {
    close(true);
  };
  $("[data-minimize]").onclick = () => {
    if (addingCapture) {
      if (!busy) finishAddCapture();
    } else minimize(!minimized);
  };
  ($("[data-triage]") as HTMLSelectElement).onchange = (event) => {
    tellFrame("triage", {
      triage: (event.currentTarget as HTMLSelectElement).value,
    });
  };
  const head = $(".head");
  head.onpointerdown = (e) => {
    if (e.button !== 0 || (e.target as Element).closest("button,a,select"))
      return;
    dockPress = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      origin: { ...dockPosition },
    };
    head.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  head.onpointermove = (e) => {
    if (!dockPress || dockPress.id !== e.pointerId) return;
    dockPosition = {
      x: dockPress.origin.x + e.clientX - dockPress.x,
      y: dockPress.origin.y + e.clientY - dockPress.y,
    };
    positionDock();
  };
  head.onpointerup =
    head.onpointercancel =
    head.onlostpointercapture =
      (e) => {
        if (dockPress?.id === e.pointerId) dockPress = null;
      };
  $(".head b").onkeydown = (e) => {
    const delta: { [key: string]: [number, number] } = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    if (!delta[e.key]) return;
    e.preventDefault();
    const step = e.shiftKey ? 40 : 10;
    dockPosition.x += delta[e.key][0] * step;
    dockPosition.y += delta[e.key][1] * step;
    positionDock();
  };
  function endResize() {
    resizePress = null;
    dock.classList.remove("resizing");
  }
  for (const resize of root.querySelectorAll<HTMLButtonElement>(
    "[data-resize]",
  )) {
    const edge = resize.dataset.resize!;
    const dx = edge.includes("w") ? -1 : edge.includes("e") ? 1 : 0;
    const dy = edge.includes("n") ? -1 : edge.includes("s") ? 1 : 0;
    resize.onpointerdown = (e) => {
      if (e.button !== 0 || minimized || annotationOpen || imagePreviewOpen)
        return;
      resizePress = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        edge,
        bounds: {
          ...dockPosition,
          width: dock.offsetWidth,
          height: dock.offsetHeight,
        },
      };
      start = null;
      outline.style.display = "none";
      dock.classList.add("resizing");
      resize.setPointerCapture(e.pointerId);
      e.preventDefault();
    };
    resize.onpointermove = (e) => {
      if (
        !resizePress ||
        resizePress.id !== e.pointerId ||
        resizePress.edge !== edge
      )
        return;
      resizeDock(
        resizePress.bounds.width + (e.clientX - resizePress.x) * dx,
        resizePress.bounds.height + (e.clientY - resizePress.y) * dy,
        edge,
        resizePress.bounds,
      );
    };
    resize.onpointerup =
      resize.onpointercancel =
      resize.onlostpointercapture =
        (e) => {
          if (resizePress?.id === e.pointerId) endResize();
        };
    resize.onkeydown = (e) => {
      const delta: { [key: string]: [number, number] } = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      if (!delta[e.key] || minimized || annotationOpen || imagePreviewOpen)
        return;
      e.preventDefault();
      const step = e.shiftKey ? 40 : 10;
      resizeDock(
        dock.offsetWidth + delta[e.key][0] * step * dx,
        dock.offsetHeight + delta[e.key][1] * step * dy,
        edge,
      );
    };
  }
  $("[data-write]").onclick = () => {
    if (selected.length)
      void choose(selected[0], rect(selected[0]), mode, [...selected]);
  };
  $("[data-clear]").onclick = clearSelections;
  listen(root, "focusout", (event) => {
    if (
      !(event.relatedTarget instanceof Node) ||
      !root.contains(event.relatedTarget)
    )
      hideTools();
  });
  targeting.onpointerdown = (e) => {
    if (e.button !== 0 || launcherPress) return;
    suppressLauncherClick = false;
    const rendered = launcher.getBoundingClientRect();
    const press = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      origin: { x: rendered.x, y: rendered.y },
      moved: false,
      held: false,
      startedAt: performance.now(),
      timer: 0,
      frame: 0,
    };
    launcherPress = press;
    updateLauncherProgress(0);
    targeting.setPointerCapture(e.pointerId);
    e.preventDefault();
    const animateProgress = () => {
      if (launcherPress !== press || press.moved || press.held) return;
      const progress = Math.min(
        1,
        (performance.now() - press.startedAt) / launcherHoldDuration,
      );
      updateLauncherProgress(progress);
      if (progress < 1) press.frame = requestAnimationFrame(animateProgress);
    };
    press.frame = requestAnimationFrame(animateProgress);
    press.timer = window.setTimeout(() => {
      if (launcherPress !== press || press.moved) return;
      press.held = true;
      cancelAnimationFrame(press.frame);
      updateLauncherProgress(1);
      expand(true);
    }, launcherHoldDuration);
  };
  targeting.onpointermove = (e) => {
    if (
      !launcherPress ||
      e.pointerId !== launcherPress.id ||
      launcherPress.held
    )
      return;
    const dx = e.clientX - launcherPress.x,
      dy = e.clientY - launcherPress.y;
    if (Math.hypot(dx, dy) > 6) {
      launcherPress.moved = true;
      window.clearTimeout(launcherPress.timer);
      cancelAnimationFrame(launcherPress.frame);
      updateLauncherProgress(0);
    }
    if (!launcherPress.moved) return;
    launcherPosition = {
      x: launcherPress.origin.x + dx,
      y: launcherPress.origin.y + dy,
    };
    positionLauncher();
  };
  function endLauncher(cancelled = false) {
    if (!launcherPress) return;
    window.clearTimeout(launcherPress.timer);
    cancelAnimationFrame(launcherPress.frame);
    updateLauncherProgress(0);
    suppressLauncherClick =
      cancelled || launcherPress.moved || launcherPress.held;
    if (launcherPress.moved) {
      const rendered = launcher.getBoundingClientRect();
      launcherPosition = { x: rendered.x, y: rendered.y };
      try {
        sessionStorage.setItem(positionKey, JSON.stringify(launcherPosition));
      } catch {}
    }
    launcherPress = null;
  }
  targeting.onpointerup = (e) => {
    if (e.pointerId === launcherPress?.id) endLauncher();
  };
  targeting.onpointercancel = targeting.onlostpointercapture = (e) => {
    if (e.pointerId === launcherPress?.id) endLauncher(true);
  };
  targeting.onclick = (e) => {
    const suppressed = suppressLauncherClick;
    suppressLauncherClick = false;
    if (suppressed && e.detail !== 0) return;
    hideTools();
    setMode(mode === "browse" ? selectionMode : "browse");
  };
  targeting.oncontextmenu = (e) => {
    e.preventDefault();
    expand(true);
  };
  targeting.onkeydown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      expand(true);
      bar.querySelector<HTMLButtonElement>("[data-mode]")?.focus({
        preventScroll: true,
      });
    }
  };
  function areaRect(a: any, x: number, y: number) {
    return clamp({
      x: Math.min(a.x, x),
      y: Math.min(a.y, y),
      width: Math.max(1, Math.abs(a.x - x)),
      height: Math.max(1, Math.abs(a.y - y)),
    });
  }
  listen(
    document,
    "pointermove",
    (e) => {
      if (resizePress) return;
      if (e.altKey) {
        outline.style.display = "none";
        return;
      }
      if (mode === "browse" || busy) return;
      if (ours(e)) return;
      if (start) {
        if (
          mode !== "point" &&
          Math.hypot(start.x - e.clientX, start.y - e.clientY) > 6
        )
          start.area = true;
        if (start.area) {
          paint(
            areaRect(start, e.clientX, e.clientY),
            mode === "redact" ? "Privacy region" : "Area",
          );
          return;
        }
        return;
      }
      hovering = target(e);
      if (hovering && (mode === "element" || mode === "block"))
        paintInspection(hovering);
    },
    true,
  );
  listen(
    document,
    "pointerdown",
    (e) => {
      if (!ours(e)) hideTools();
      if (
        mode === "browse" ||
        busy ||
        frameSaving ||
        resizePress ||
        ours(e) ||
        e.altKey ||
        e.button !== 0
      )
        return;
      stop(e);
      const el = target(e);
      start = {
        x: e.clientX,
        y: e.clientY,
        id: e.pointerId,
        el,
        area: mode === "area" || mode === "redact",
        multiple: multiple || e.shiftKey,
      };
    },
    true,
  );
  listen(
    document,
    "pointerup",
    (e) => {
      if (!start || e.pointerId !== start.id) return;
      const a = start;
      start = null;
      if (mode === "browse" || busy || ours(e) || e.altKey) return;
      stop(e);
      if (mode === "redact") {
        if (redactions.length >= 100) return;
        if (redactions.length && redactionView !== currentRedactionView()) {
          error(
            new Error(
              "Remove existing privacy regions after moving or resizing the page, then select them again.",
            ),
          );
          return;
        }
        redactionView = currentRedactionView();
        redactions.push(areaRect(a, e.clientX, e.clientY));
        outline.style.display = "none";
        renderPrivacy();
        return;
      }
      if (mode === "point") {
        void choose(
          target(e) || a.el,
          clamp({
            x: e.clientX - 48,
            y: e.clientY - 48,
            width: 96,
            height: 96,
          }),
          "point",
          [],
          { x: e.clientX, y: e.clientY },
        );
        return;
      }
      if (a.area || Math.hypot(a.x - e.clientX, a.y - e.clientY) > 6)
        void choose(null, areaRect(a, e.clientX, e.clientY), "area");
      else {
        const el = target(e) || a.el;
        if (!el) return;
        if (a.multiple) {
          toggleSelection(el);
          outline.style.display = "none";
        } else if (selected.length) {
          if (!selected.includes(el) && selected.length < 100)
            selected.push(el);
          void choose(el, rect(el), mode, [...selected]);
        } else void choose(el, rect(el));
      }
    },
    true,
  );
  for (const type of ["click", "dblclick", "contextmenu"])
    listen(
      document,
      type,
      (e) => {
        if (mode !== "browse" && !ours(e) && !(e as MouseEvent).altKey) stop(e);
      },
      true,
    );
  listen(
    document,
    "pointercancel",
    () => {
      start = null;
      outline.style.display = "none";
    },
    true,
  );
  listen(window, "blur", () => {
    temporaryBrowse = false;
    updateLauncher();
    start = null;
    dockPress = null;
    endResize();
    outline.style.display = "none";
    endLauncher(true);
    hideTools();
  });
  listen(window, "beforeunload", (e) => {
    if (frameDirty || busy) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  listen(
    window,
    "keydown",
    (e) => {
      if (e.key === "Alt") {
        temporaryBrowse = true;
        updateLauncher();
        start = null;
        outline.style.display = "none";
      }
      if (
        (e.key === "Enter" || e.key === " " || e.code === "Space") &&
        e.isTrusted &&
        !e.repeat &&
        !e.isComposing &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (mode === "element" || mode === "block") &&
        !temporaryBrowse &&
        !busy &&
        !frameSaving &&
        !preparingInitialNote &&
        !ours(e)
      ) {
        const el = keyboardTarget();
        if (el) {
          stop(e);
          if (multiple) {
            toggleSelection(el);
            outline.style.display = "none";
          } else if (selected.length) {
            if (!selected.includes(el) && selected.length < 100)
              selected.push(el);
            void choose(el, rect(el), mode, [...selected]);
          } else void choose(el, rect(el), mode);
          return;
        }
      }
      if (e.key === "Escape") {
        if (preparingInitialNote) {
          if (activeToken && frameKind === "draft") close(true);
          else {
            panelGeneration++;
            preparingInitialNote = false;
            preparationRetry = undefined;
            busy = false;
            clearTimeout(preparationTimer);
            preparationTimer = undefined;
            capturingSelection = null;
            ($("[data-cancel-capture]") as HTMLButtonElement).disabled = false;
            clearSelections();
          }
          stop(e);
          return;
        } else if (addingCapture) {
          if (!busy) finishAddCapture();
        } else if (expanded) {
          hideTools();
          targeting.focus({ preventScroll: true });
        } else if (selected.length) clearSelections();
        else if (!dock.hidden) close();
        else if (mode !== "browse") setMode("browse");
        else return;
        stop(e);
        return;
      }
      if (e.key === "Enter" && selected.length && !ours(e)) {
        stop(e);
        void choose(selected[0], rect(selected[0]), mode, [...selected]);
      }
    },
    true,
  );
  listen(window, "keyup", (e) => {
    if (e.key !== "Alt") return;
    temporaryBrowse = false;
    updateLauncher();
  });
  let scheduled = false,
    pinsFrame = 0;
  function schedulePins() {
    if (scheduled || disposed || (mode === "browse" && !visibleNoteId()))
      return;
    scheduled = true;
    pinsFrame = requestAnimationFrame(() => {
      scheduled = false;
      if (mode === "browse") {
        pins();
        return;
      }
      paintSelections();
      if (
        !start &&
        !busy &&
        (mode === "element" || mode === "block") &&
        hovering?.isConnected
      )
        paintInspection(hovering);
    });
  }
  listen(window, "scroll", schedulePins, true);
  listen(
    window,
    "wheel",
    (e) => {
      if (mode !== "element" || !e.altKey || ours(e)) return;
      stop(e);
      const base = inspectBase;
      if (!base) return;
      inspectDepth = Math.max(0, inspectDepth + (e.deltaY > 0 ? 1 : -1));
      const el = inspectTarget(base);
      if (el) {
        hovering = el;
        paintInspection(el);
      }
    },
    { capture: true, passive: false },
  );
  listen(window, "resize", () => {
    positionLauncher();
    positionDock();
    schedulePins();
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    endLauncher(true);
    interactionEvents.length = 0;
    lifecycle.abort();
    clearInterval(refreshTimer);
    clearTimeout(preparationTimer);
    for (const key of notifications.keys()) dismissNotification(key);
    cancelAnimationFrame(pinsFrame);
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("The review connection closed."));
    }
    pending.clear();
    host.remove();
    delete win[config.key];
    if (win[ownerKey] === config.key) delete win[ownerKey];
  }
  win[ownerKey] = config.key;
  win[config.key] = {
    configureContext,
    dispose,
    suspend(value: boolean) {
      suspended = value;
      host.inert = value;
      start = null;
      dockPress = null;
      endResize();
      outline.style.display = "none";
      endLauncher(true);
    },
    resolve(seq: number, result: any) {
      const call = pending.get(seq);
      if (!call) return;
      pending.delete(seq);
      clearTimeout(call.timer);
      lastReply = Date.now();
      if (result.ok) call.resolve(result.value);
      else call.reject(new Error(result.error));
    },
    privacyState() {
      return { active: redactions.length > 0 };
    },
    async visible(value: boolean) {
      host.style.visibility = value ? "visible" : "hidden";
      if (value) return;
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
    },
    async focus(id: string) {
      await refresh(true);
      const n = notes.find((n) => n.id === id);
      if (!n) throw new Error("That UI note no longer exists.");
      if (busy || !close()) return;
      showNote(id);
    },
    async prepare(c: any) {
      if (c.redaction)
        throw new Error(
          "Select new privacy regions before capturing this redacted page again.",
        );
      const grouped = ["element", "block"].includes(c.mode) && c.selections;
      const captures = grouped || [c],
        places = captures.map((s: any) => locate({ ...c, ...s }));
      if (places.some((p: any) => !p))
        throw new Error(
          "The original element or viewport cannot be matched. Restore the original URL, viewport and page state, or create a new note.",
        );
      const elements = places.map((p: any) => p.el);
      if (grouped && places.some((p: any) => outsideViewport(p.rect))) {
        const r = union(places.map((p: any) => p.rect));
        window.scrollBy({
          left: r.x + r.width / 2 - innerWidth / 2,
          top: r.y + r.height / 2 - innerHeight / 2,
          behavior: "instant",
        });
      } else if (!grouped && elements[0])
        elements[0].scrollIntoView({
          block: "nearest",
          inline: "nearest",
          behavior: "instant",
        });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const settings = await currentContextSettings();
      if (grouped)
        return captureContext(
          selectionCapture(elements, c.mode),
          elements,
          settings,
        );
      const p = places[0],
        r = clamp(p.el ? rect(p.el) : p.rect);
      return captureContext(
        {
          ...(c.mode === "area" ? areaCapture(r) : metadata(p.el, r, c.mode)),
          ...(c.mode === "point" && c.point
            ? {
                point: {
                  x: p.rect.x + c.point.x - c.rect.x,
                  y: p.rect.y + c.point.y - c.rect.y,
                },
              }
            : {}),
        },
        p.el ? [p.el] : [],
        settings,
      );
    },
  };
  for (const type of [
    "click",
    "focusin",
    "scroll",
    "pageshow",
    "popstate",
    "hashchange",
  ])
    listen(window, type, recordInteraction, { capture: true, passive: true });
  const initialContextRevision = contextRevision;
  void rpc("context-settings", {})
    .then((settings) => {
      if (!disposed && contextRevision === initialContextRevision)
        configureContext(settings);
    })
    .catch(() => {});
  setMode(mode);
  positionLauncher();
  void refresh().catch(error);
  const refreshTimer = setInterval(() => {
    if (pendingRefresh) return;
    void refresh().catch(() => {
      if (Date.now() - lastReply < 30000) return;
      if (frameDirty || frameSaving || busy) {
        setMode("browse");
        error(
          "The review connection closed. Your unfinished note is still here; reopen the page from lcr to reconnect.",
        );
      } else dispose();
    });
  }, 2000);
}
