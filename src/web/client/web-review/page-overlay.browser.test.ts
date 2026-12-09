import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CdpCommand, CdpParams } from "../../../browser/cdp.ts";
import {
  launchReviewBrowser,
  type ReviewBrowser,
} from "../../../browser/review-browser.ts";

const browserTest = process.env.LCR_TEST_BROWSER === "1" ? test : test.skip;
type Point = { x: number; y: number };

browserTest(
  "the reviewed page accepts input until Annotate is selected, and captures keep live evidence and draft markers",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "page-overlay.ts")],
      target: "browser",
    });
    if (!bundle.success) throw new AggregateError(bundle.logs);
    const script = await bundle.outputs[0]!.text();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/overlay.js")
          return new Response(script, {
            headers: { "content-type": "text/javascript" },
          });
        if (
          url.searchParams.has("ui-draft") ||
          url.searchParams.has("ui-note")
        ) {
          const token =
            url.searchParams.get("ui-draft") ||
            url.searchParams.get("ui-note") ||
            "";
          return new Response(
            `<!doctype html><textarea id="draft"></textarea><script>
              const token=${JSON.stringify(token)};
              const tell=(action,values={})=>parent.postMessage({type:'lcr:ui',token,action,...values},location.origin);
              addEventListener('message',event=>{
                if(event.source!==parent||event.origin!==location.origin||event.data?.token!==token)return;
                if(event.data.action==='evidence')tell('note-ready',{screenshotLoaded:true});
              });
              tell('ready');
            </script>`,
            { headers: { "content-type": "text/html" } },
          );
        }
        return new Response(
          `<!doctype html><style>
        body{margin:0;height:2000px;font:16px Arial}#parent{position:absolute;left:80px;top:100px;padding:24px;display:flex;gap:17px;align-items:center;background:rgb(240,240,240)}
        #target{box-sizing:content-box;width:120px;height:32px;padding:12px;margin:3px;border:2px solid rgb(10,20,30);border-radius:9px;font:600 18px/24px Arial;color:rgb(20,40,60);background:rgb(200,210,220);transform:scale(1.25)}
      </style><button id="page-search">Find</button><dialog id="search-dialog"><input aria-label="Find"></dialog><section id="parent"><button id="target">Target</button><span id="other">Another element</span></section><script type="module">
        import {installPageReview} from '/overlay.js';
        window.requests=[];window.clicks=0;document.querySelector('#target').onclick=()=>window.clicks++;
        const dialog=document.querySelector('#search-dialog');
        document.querySelector('#page-search').onclick=()=>dialog.showModal();
        document.addEventListener('keydown',event=>{
          if(event.ctrlKey && event.shiftKey && event.code==='KeyF'){
            event.preventDefault();dialog.showModal();
          }else if(event.key==='Escape' && dialog.open){
            event.preventDefault();dialog.close('dismissed by page');
          }
        });
        window.bridge=encoded=>{
          const message=JSON.parse(encoded);requests.push(message);
          let value={};
          if(message.action==='notes')value={notes:window.savedNotes||[]};
          if(message.action==='capture-identity')value={url:location.href,revision:0};
          if(message.action==='context-settings')value=window.contextSettings||{aiContext:false,contextHtml:false,contextFullPage:false,contextDiagnostics:false};
          if(message.action==='capture'){
            const capture=message.payload.capture;
            if(message.payload.id){
              window.replyWeb=window.replyWeb
                ? {...window.replyWeb,additional:[...(window.replyWeb.additional||[]),capture]}
                : {before:capture,after:[]};
              value={draftId:'reply-draft',reply:true,capture,web:window.replyWeb};
            }else{
              window.draftWeb=message.payload.draftId
                ? {...window.draftWeb,additional:[...(window.draftWeb.additional||[]),capture]}
                : {before:capture,after:[]};
              value={draftId:'draft',capture,web:window.draftWeb};
            }
          }
          const reply=()=>window.overlay.resolve(message.seq,{ok:true,value});
          if(message.action==='page-status' && !window.releaseStatus)window.releaseStatus=reply;
          else if(message.action==='capture' && window.holdCapture)window.releaseCapture=reply;
          else queueMicrotask(reply);
        };
        // Exercise the same self-contained function boundary used by CDP injection.
        const injected=(0,eval)('('+installPageReview.toString()+')');
        const schedule=window.setInterval;
        window.setInterval=(callback,...args)=>{
          window.pollReview=callback;
          return schedule.call(window,callback,...args);
        };
        injected({key:'overlay',binding:'bridge',origin:location.origin,reviewUrl:location.origin});
        window.setInterval=schedule;
      </script>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const profile = await mkdtemp(path.join(tmpdir(), "lcr-inspect-browser-"));
    let chrome: ReviewBrowser | undefined;
    try {
      chrome = await launchReviewBrowser(profile, [
        "--headless=new",
        "--window-size=1280,900",
      ]);
      const { targetId } = await chrome.cdp.send("Target.createTarget", {
        url: "about:blank",
      });
      const { sessionId } = await chrome.cdp.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const send = <M extends CdpCommand>(method: M, params: CdpParams<M>) =>
        chrome!.cdp.send(method, params, sessionId);
      await send("Page.enable", {});
      const loaded = Promise.withResolvers<void>();
      const off = chrome.cdp.on("Page.loadEventFired", (_, session) => {
        if (session === sessionId) loaded.resolve();
      });
      await send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });
      await loaded.promise;
      off();
      const js = async (expression: string) => {
        try {
          const result = await send("Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
          });
          if (result.exceptionDetails)
            throw new Error(JSON.stringify(result.exceptionDetails));
          return result.result.value;
        } catch (error) {
          throw new Error(`Runtime.evaluate failed for: ${expression}`, {
            cause: error,
          });
        }
      };
      const until = (condition: string) =>
        js(`(()=>{
      const gate=Promise.withResolvers();
      const check=()=>{if(${condition})gate.resolve(true);else requestAnimationFrame(check)};
      check();return gate.promise;
    })()`);
      const root = "document.getElementById('overlay').shadowRoot";
      await until("!!window.overlay");
      const control = (selector: string) =>
        js(`${root}.querySelector(${JSON.stringify(selector)}).click()`);
      const message = (action: string, extra = {}, token?: string) =>
        js(`window.dispatchEvent(new MessageEvent('message',{
          origin:location.origin,source:savedFrame.contentWindow,
          data:{type:'lcr:ui',token:${token === undefined ? "new URL(savedFrame.src).searchParams.get('ui-draft')||new URL(savedFrame.src).searchParams.get('ui-note')" : JSON.stringify(token)},action:${JSON.stringify(action)},...${JSON.stringify(extra)}}
        }))`);
      const dockBounds = () =>
        js(
          `(()=>{const r=${root}.querySelector('.dock').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()`,
        );
      const center = async (selector: string): Promise<Point> =>
        js(
          `(()=>{const b=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`,
        );
      const mouse = (
        type: CdpParams<"Input.dispatchMouseEvent">["type"],
        at: Point,
        extra: Record<string, unknown> = {},
      ) =>
        send("Input.dispatchMouseEvent", {
          type,
          ...at,
          button: type === "mouseMoved" && !extra.buttons ? "none" : "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
          ...extra,
        });
      const click = async (at: Point) => {
        await mouse("mouseMoved", at);
        await mouse("mousePressed", at);
        await mouse("mouseReleased", at);
      };
      const pinCenter = (selector = ".draft-pin"): Promise<Point> =>
        js(
          `(()=>{const b=${root}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`,
        );
      const captures = () =>
        js(
          "requests.filter(r=>r.action==='capture').map(r=>r.payload.capture)",
        );
      const press = async (key: string, code: string, modifiers = 0) => {
        for (const type of ["keyDown", "keyUp"] as const)
          await send("Input.dispatchKeyEvent", {
            type,
            key,
            code,
            modifiers,
          });
      };
      const activate = async (key: string, code: string) => {
        const virtualKeyCode = key === "Enter" ? 13 : 32;
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key,
          code,
          text: key === "Enter" ? "\r" : " ",
          unmodifiedText: key === "Enter" ? "\r" : " ",
          windowsVirtualKeyCode: virtualKeyCode,
          nativeVirtualKeyCode: virtualKeyCode,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          windowsVirtualKeyCode: virtualKeyCode,
          nativeVirtualKeyCode: virtualKeyCode,
        });
      };
      const at = await center("#target");
      const pressed = (selector: string) =>
        js(
          `${root}.querySelector(${JSON.stringify(selector)}).getAttribute('aria-pressed')`,
        );
      const toggleLauncher = async () =>
        click(await pinCenter("[data-launcher]"));
      const openTools = async () => {
        await js(
          `${root}.querySelector('[data-launcher]').focus({preventScroll:true})`,
        );
        await press("ArrowDown", "ArrowDown");
      };
      const mode = async (value: string) => {
        if (value === "browse") {
          if ((await pressed("[data-launcher]")) === "true")
            await toggleLauncher();
          return;
        }
        await openTools();
        await control(`[data-mode="${value}"]`);
      };
      const holdLauncher = async (
        expectedPressed: string,
        suspendWhileOpen = false,
      ) => {
        const point = await pinCenter("[data-launcher]");
        await mouse("mouseMoved", point);
        await mouse("mousePressed", point);
        await until(
          `(()=>{const value=Number(${root}.querySelector('[data-hold-progress]').dataset.progress);return value>0&&value<1})()`,
        );
        const ring = await js(`(()=>{
          const circle=${root}.querySelector('[data-hold-progress]');
          const button=${root}.querySelector('[data-launcher]');
          const svg=circle.ownerSVGElement;
          return {
            progress:Number(circle.dataset.progress),
            innerRadius:Number(circle.getAttribute('r'))-parseFloat(getComputedStyle(circle).strokeWidth)/2,
            buttonRadius:button.getBoundingClientRect().width/2,
            stroke:getComputedStyle(circle).stroke,
            svgWidth:svg.getBoundingClientRect().width
          };
        })()`);
        expect(ring.progress).toBeGreaterThan(0);
        expect(ring.progress).toBeLessThan(1);
        expect(ring.innerRadius).toBeGreaterThan(ring.buttonRadius);
        expect(ring.stroke).not.toBe("none");
        expect(ring.svgWidth).toBeGreaterThan(ring.buttonRadius * 2);
        await until(`${root}.querySelector('.bar').hidden===false`);
        expect(await pressed("[data-launcher]")).toBe(expectedPressed);
        const moved = { x: point.x + 24, y: point.y + 12 };
        await mouse("mouseMoved", moved, { buttons: 1 });
        expect(await pinCenter("[data-launcher]")).toEqual(point);
        expect(
          await js(
            `${root}.querySelector('[data-hold-progress]').dataset.progress`,
          ),
        ).toBe("1");
        if (suspendWhileOpen) {
          await js("window.overlay.suspend(true)");
          expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(false);
          expect(
            await js(
              `${root}.querySelector('[data-launcher]').getAttribute('aria-expanded')`,
            ),
          ).toBe("true");
          await js("window.overlay.suspend(false)");
        }
        await mouse("mouseReleased", moved);
        await until(
          `${root}.querySelector('[data-hold-progress]').dataset.progress==='0'`,
        );
        expect(await pressed("[data-launcher]")).toBe(expectedPressed);
      };
      await click(await center("#page-search"));
      expect(await js("document.querySelector('#search-dialog').open")).toBe(
        true,
      );
      await press("Escape", "Escape");
      expect(
        await js("document.querySelector('#search-dialog').returnValue"),
      ).toBe("dismissed by page");
      await press("F", "KeyF", 10);
      expect(await js("document.querySelector('#search-dialog').open")).toBe(
        true,
      );
      await press("Escape", "Escape");
      expect(await js("document.querySelector('#search-dialog').open")).toBe(
        false,
      );
      expect(await captures()).toHaveLength(0);
      expect(await pressed("[data-launcher]")).toBe("false");
      expect(
        await js(
          `${root}.querySelector('[data-launcher]').getAttribute('aria-keyshortcuts')`,
        ),
      ).toBe("ArrowDown");
      expect(
        await js(`${root}.querySelector('[data-launcher]').title`),
      ).toContain("ArrowDown");
      expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(true);
      await js("window.pollReview();window.pollReview()");
      expect(
        await js("requests.filter(r=>r.action==='page-status').length"),
      ).toBe(1);
      expect(await js("requests.filter(r=>r.action==='notes').length")).toBe(0);
      await holdLauncher("false", true);
      await press("Escape", "Escape");
      expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(true);
      expect(
        await js(
          `${root}.activeElement===${root}.querySelector('[data-launcher]')`,
        ),
      ).toBe(true);
      await openTools();
      expect(
        await js(`${root}.querySelector('[data-notes]').textContent`),
      ).toBe("Notes ↗");
      await js("window.releaseStatus()");
      await until(
        `${root}.querySelector('[data-notes]').textContent==='Notes · 0 ↗'`,
      );
      expect(await js("requests.filter(r=>r.action==='notes').length")).toBe(1);
      await toggleLauncher();
      expect(await pressed("[data-launcher]")).toBe("true");
      await toggleLauncher();
      expect(await pressed("[data-launcher]")).toBe("false");
      await toggleLauncher();
      expect(await pressed("[data-launcher]")).toBe("true");
      await holdLauncher("true");
      await press("Escape", "Escape");
      expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(true);
      expect(
        await js(
          `${root}.activeElement===${root}.querySelector('[data-launcher]')`,
        ),
      ).toBe(true);
      await openTools();
      expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(false);
      expect(
        await js(
          `${root}.activeElement===${root}.querySelector('[data-mode="element"]')`,
        ),
      ).toBe(true);
      expect(
        await js(`getComputedStyle(${root}.activeElement).outlineStyle`),
      ).not.toBe("none");
      await control('[data-mode="block"]');
      expect(
        await js(
          `${root}.activeElement===${root}.querySelector('[data-launcher]')`,
        ),
      ).toBe(true);
      await mode("element");
      for (const target of ["block", "area", "point", "element"]) {
        await mode(target);
        expect(await pressed(`[data-mode="${target}"]`)).toBe("true");
        expect(await pressed("[data-launcher]")).toBe("true");
        expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(true);
      }
      await openTools();
      await control("[data-multiple]");
      expect(await pressed("[data-multiple]")).toBe("true");
      await click(at);
      expect(await js(`${root}.querySelector('.selection-tools').hidden`)).toBe(
        false,
      );
      expect(await captures()).toHaveLength(0);
      await press("Escape", "Escape");
      expect(await js(`${root}.querySelector('.selection-tools').hidden`)).toBe(
        true,
      );
      await mode("element");
      for (const type of ["keyDown", "keyUp"] as const) {
        await send("Input.dispatchKeyEvent", {
          type,
          key: "Alt",
          code: "AltLeft",
          modifiers: type === "keyDown" ? 1 : 0,
        });
        expect(await pressed("[data-launcher]")).toBe(
          type === "keyDown" ? "false" : "true",
        );
        if (type === "keyDown") {
          await mouse("mouseMoved", at, { modifiers: 1 });
          await mouse("mousePressed", at, { modifiers: 1 });
          await mouse("mouseReleased", at, { modifiers: 1 });
          expect(await js("clicks")).toBe(1);
          expect(await captures()).toHaveLength(0);
        }
      }
      const launcherBefore = await pinCenter("[data-launcher]");
      const modeBeforeDrag = await pressed("[data-launcher]");
      const clicksBeforeDrag = await js("clicks");
      await mouse("mouseMoved", launcherBefore);
      await mouse("mousePressed", launcherBefore);
      await mouse(
        "mouseMoved",
        { x: launcherBefore.x + 70, y: launcherBefore.y - 40 },
        { buttons: 1 },
      );
      await mouse("mouseReleased", {
        x: launcherBefore.x + 70,
        y: launcherBefore.y - 40,
      });
      expect(await pinCenter("[data-launcher]")).toEqual({
        x: launcherBefore.x + 70,
        y: launcherBefore.y - 40,
      });
      expect(await js(`${root}.querySelector('.bar').hidden`)).toBe(true);
      expect(await pressed("[data-launcher]")).toBe(modeBeforeDrag);
      expect(await js("clicks")).toBe(clicksBeforeDrag);

      await mode("point");
      await js("window.holdCapture=true");
      await click(at);
      await until("typeof window.releaseCapture==='function'");
      expect(await js(`${root}.querySelector('.dock').hidden`)).toBe(true);
      expect(await js(`${root}.querySelector('iframe')`)).toBeNull();
      expect(await js(`${root}.querySelector('.capture-preview')`)).toBeNull();
      await press("Escape", "Escape");
      expect(await js(`${root}.querySelector('.dock').hidden`)).toBe(true);
      await js(
        "window.holdCapture=false;window.releaseCapture();delete window.releaseCapture",
      );
      await until("requests.some(request=>request.action==='discard')");
      await js(
        "requests.splice(0,requests.length,...requests.filter(request=>request.action!=='capture'))",
      );
      expect(await js(`${root}.querySelector('iframe')`)).toBeNull();

      await click(at);
      await until(
        `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
      );
      await until(
        `${root}.querySelector('.dock').hidden===false && getComputedStyle(${root}.querySelector('.dock')).visibility==='visible'`,
      );
      const live = (await captures())[0];
      expect(live.mode).toBe("point");
      expect(live.element.text).toBe("Target");
      expect(live.rect).toEqual({
        x: at.x - 48,
        y: at.y - 48,
        width: 96,
        height: 96,
      });
      expect(live.point).toEqual(at);
      expect(await pinCenter()).toEqual(at);
      await js(
        `window.savedFrame=${root}.querySelector('iframe');savedFrame.contentDocument.querySelector('#draft').value='Keep this draft'`,
      );

      expect(await dockBounds()).toMatchObject({ width: 440, height: 540 });
      expect(await js(`${root}.querySelector('.head b').textContent`)).toBe(
        "New web note",
      );
      await js(
        `${root}.querySelector('[data-resize]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}))`,
      );
      const resized = await dockBounds();
      expect(resized.width).toBe(430);
      for (const [edge, delta] of [
        ["w", { x: -40, y: 0 }],
        ["e", { x: 10, y: 0 }],
        ["n", { x: 0, y: -6 }],
        ["s", { x: 0, y: 20 }],
      ] as const) {
        const before = await dockBounds();
        const handle = await pinCenter(`[data-resize="${edge}"]`);
        const end = { x: handle.x + delta.x, y: handle.y + delta.y };
        await mouse("mouseMoved", handle);
        await mouse("mousePressed", handle);
        await mouse("mouseMoved", end, { buttons: 1 });
        await mouse("mouseReleased", end);
        const after = await dockBounds();
        expect(after.width).toBe(
          before.width + (edge === "w" ? -delta.x : delta.x),
        );
        expect(after.height).toBe(
          before.height + (edge === "n" ? -delta.y : delta.y),
        );
        expect(after.x).toBe(before.x + (edge === "w" ? delta.x : 0));
        expect(after.y).toBe(before.y + (edge === "n" ? delta.y : 0));
        await mouse("mouseMoved", end);
        await mouse("mousePressed", end);
        await mouse("mouseMoved", handle, { buttons: 1 });
        await mouse("mouseReleased", handle);
        expect(await dockBounds()).toEqual(before);
        expect(
          await js("savedFrame.contentDocument.querySelector('#draft').value"),
        ).toBe("Keep this draft");
      }
      await message("annotation", { open: true });
      expect(await dockBounds()).toMatchObject(
        await js("({x:0,y:0,width:innerWidth,height:innerHeight})"),
      );
      await message("add-capture");
      expect(await js(`${root}.querySelector('.capture-prompt').hidden`)).toBe(
        true,
      );
      await message("annotation", { open: false });
      expect(await dockBounds()).toEqual(resized);
      await message("image-preview", { open: true });
      expect(await dockBounds()).toMatchObject(
        await js("({x:0,y:0,width:innerWidth,height:innerHeight})"),
      );
      await message("image-preview", { open: false });
      expect(await dockBounds()).toEqual(resized);
      await message("header", {
        triage: "bug",
        options: [{ value: "bug", label: "Bug" }],
        disabled: false,
      });
      expect(await js(`${root}.querySelector('[data-triage]').value`)).toBe(
        "bug",
      );
      expect(
        await js(`${root}.querySelector('[data-editor-help],.capture-help')`),
      ).toBeNull();
      const pageScroll = await js("({x:scrollX,y:scrollY})");
      await message("content-size", { height: 1400 }, "wrong-token");
      expect(await dockBounds()).toEqual(resized);
      await message("content-size", { height: 1400 });
      const grown = await dockBounds();
      expect(grown.x).toBe(resized.x);
      expect(grown.y).toBe(resized.y);
      expect(grown.height).toBeGreaterThan(1400);
      expect(await js("({x:scrollX,y:scrollY})")).toEqual(pageScroll);
      expect(
        await js(
          `getComputedStyle(${root}.querySelector('.content')).overflowY`,
        ),
      ).toBe("visible");
      expect(
        await js(
          "getComputedStyle(document.getElementById('overlay')).pointerEvents",
        ),
      ).toBe("none");
      expect(
        await js(
          "document.getElementById('overlay').parentElement===document.documentElement",
        ),
      ).toBe(true);
      await message("content-size", { height: 0 });
      expect(await dockBounds()).toEqual(resized);

      await js(`window.frameMessages=[];
        savedFrame.contentWindow.addEventListener('message',event=>{
          if(event.source===window && event.origin===location.origin) frameMessages.push(event.data);
        });
        for(const invalid of [
          {origin:'https://untrusted.invalid',source:savedFrame.contentWindow},
          {origin:location.origin,source:window},
        ]) window.dispatchEvent(new MessageEvent('message',{
          ...invalid,data:{type:'lcr:ui',token:new URL(savedFrame.src).searchParams.get('ui-draft'),
          action:'notification',id:'untrusted',title:'Do not render'}
        }));`);
      await message(
        "notification",
        { id: "untrusted", title: "Do not render" },
        "wrong-token",
      );
      expect(await js(`${root}.querySelector('.notification')`)).toBeNull();
      await message("notification", {
        id: "save-error",
        title: "Could not save note",
        description: "<img src=x onerror=alert(1)>",
        kind: "error",
        duration: 60_000,
      });
      expect(
        await js(
          `${root}.querySelector('.notifications [role=alert] p').textContent`,
        ),
      ).toBe("Could not save note");
      expect(
        await js(
          `${root}.querySelector('.dock .notification,.notifications img')`,
        ),
      ).toBeNull();
      await control("[data-minimize]");
      expect(
        await js(
          `${root}.querySelector('.notification').getBoundingClientRect().bottom<=innerHeight`,
        ),
      ).toBe(true);
      await control("[data-minimize]");
      await message(
        "notification-dismiss",
        { id: "save-error" },
        "wrong-token",
      );
      expect(await js(`${root}.querySelectorAll('.notification').length`)).toBe(
        1,
      );
      await control('[aria-label="Dismiss notification"]');
      await until(
        "frameMessages.some(message=>message.action==='notification-dismiss' && message.id==='save-error' && !message.automatic)",
      );
      expect(await js(`${root}.querySelector('.notification')`)).toBeNull();
      await message("notification", {
        id: 9,
        title: "Updated",
        duration: 60_000,
      });
      await message("notification-dismiss", { id: 9 });
      expect(await js(`${root}.querySelector('.notification')`)).toBeNull();
      await message("add-capture", {}, "wrong-token");
      expect(await js(`${root}.querySelector('.capture-prompt').hidden`)).toBe(
        true,
      );
      for (const protectedState of [{ saving: true }, { editOriginal: true }]) {
        await message("dirty", protectedState);
        await message("add-capture");
        expect(
          await js(`${root}.querySelector('.capture-prompt').hidden`),
        ).toBe(true);
        await message("dirty", { saving: false, editOriginal: false });
      }
      await mode("browse");
      await message("add-capture");
      expect(
        await js(
          `${root}.querySelector('.dock').classList.contains('minimized')`,
        ),
      ).toBe(true);
      expect(await js(`${root}.querySelector('.capture-prompt').hidden`)).toBe(
        false,
      );
      await press("Escape", "Escape");
      expect(await dockBounds()).toEqual(resized);
      expect(await js(`${root}.querySelector('.capture-prompt').hidden`)).toBe(
        true,
      );
      expect(await pressed("[data-launcher]")).toBe("false");
      expect(
        await js(
          `${root}.querySelector('iframe')===savedFrame && savedFrame.contentDocument.querySelector('#draft').value==='Keep this draft'`,
        ),
      ).toBe(true);
      const elementAt = { x: at.x + 40, y: at.y };
      await mode("element");
      await message("add-capture");
      await mouse("mouseMoved", elementAt);
      const bounds = await js(
        "(()=>{const b=document.querySelector('#target').getBoundingClientRect();return {width:b.width,height:b.height}})()",
      );
      expect(await js(`${root}.querySelector('.label').textContent`)).toContain(
        `${bounds.width} × ${bounds.height} CSS px`,
      );
      await click(elementAt);
      await until("requests.filter(r=>r.action==='capture').length===2");
      const element = (await captures()).at(-1);
      expect(element.mode).toBe("element");
      expect(element.element.styles).toMatchObject({
        width: "120px",
        padding: "12px",
        "border-radius": "9px",
        "font-weight": "600",
        "line-height": "24px",
        color: "rgb(20, 40, 60)",
      });
      expect(await js("clicks")).toBe(1);
      expect(
        await js(
          `${root}.querySelector('iframe')===savedFrame && savedFrame.contentDocument.querySelector('#draft').value==='Keep this draft'`,
        ),
      ).toBe(true);
      await until(`${root}.querySelectorAll('.draft-pin').length===2`);
      expect(await js(`${root}.querySelector('.capture-prompt').hidden`)).toBe(
        true,
      );
      expect(await dockBounds()).toEqual(resized);
      expect(await js(`${root}.querySelector('.head b').textContent`)).toBe(
        "New web note · 2 captures",
      );
      expect(
        await js(
          "requests.filter(r=>r.action==='capture').at(-1).payload.draftId",
        ),
      ).toBe("draft");
      await control("[data-minimize]");
      await control(".draft-pin");
      expect(
        await js(
          `${root}.querySelector('.dock').classList.contains('minimized')`,
        ),
      ).toBe(false);
      expect(await js(`${root}.querySelector('iframe')===savedFrame`)).toBe(
        true,
      );

      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        ...elementAt,
        deltaX: 0,
        deltaY: 100,
        modifiers: 1,
      });
      await click(elementAt);
      await until("requests.filter(r=>r.action==='capture').length===3");
      const parent = (await captures()).at(-1);
      expect(
        await js(
          `document.querySelector(${JSON.stringify(parent.selector)})===document.querySelector('#parent')`,
        ),
      ).toBe(true);
      expect(parent.element.styles.gap).toBe("17px");
      await click(await center("#other"));
      await until("requests.filter(r=>r.action==='capture').length===4");
      const other = (await captures()).at(-1);
      expect(
        await js(
          `document.querySelector(${JSON.stringify(other.selector)})===document.querySelector('#other')`,
        ),
      ).toBe(true);
      await control("[data-close]");
      expect(await js(`${root}.querySelector('.draft-pin')`)).toBeNull();
      await mode("browse");
      await click(at);
      expect(await js("clicks")).toBe(2);

      await mode("element");
      await js(`{
        const work = document.createElement('section');
        work.id = 'area-icon-anchor-test';
        work.style.cssText = 'position:fixed;left:64px;top:332px';
        work.innerHTML = '<button aria-label="Remove" style="width:48px;height:48px;padding:8px"><svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M4 6h16M9 6V4h6v2m-9 0 1 14h10l1-14"/></svg></button>';
        document.body.append(work);
      }`);
      await js("window.holdCapture=true");
      const area = { x: 20, y: 300, width: 180, height: 90 };
      await mouse("mouseMoved", { x: area.x, y: area.y });
      await mouse("mousePressed", { x: area.x, y: area.y });
      await mouse(
        "mouseMoved",
        { x: area.x + area.width, y: area.y + area.height },
        { buttons: 1 },
      );
      await mouse("mouseReleased", {
        x: area.x + area.width,
        y: area.y + area.height,
      });
      await until("typeof window.releaseCapture==='function'");
      expect(
        await js(
          `(()=>{const p=${root}.querySelector('.draft-pin');return {x:parseFloat(p.style.left),y:parseFloat(p.style.top)}})()`,
        ),
      ).toEqual({ x: area.x, y: area.y });
      await js("window.holdCapture=false;window.releaseCapture()");
      await until(
        `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
      );
      const capturedArea = (await captures()).at(-1);
      expect(capturedArea.rect).toEqual(area);
      const iconAnchor = capturedArea.selections.find(
        (selection: any) =>
          selection.element.tag === "button" &&
          selection.element.attributes["aria-label"] === "Remove",
      );
      expect(iconAnchor?.element).toMatchObject({ text: "", tag: "button" });
      expect(await js(`${root}.querySelectorAll('.draft-pin').length`)).toBe(1);
      await js(
        `window.savedNotes = [{id:'area-icon-anchor-note',body:'Track the icon area',web:{before:${JSON.stringify(capturedArea)},after:[]}}]`,
      );
      await mode("browse");
      await mode("element");
      const areaIconPin = `${root}.querySelector('[aria-label="UI note 1: Track the icon area"]')`;
      await until(`!!${areaIconPin}`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>true,()=>false)",
        ),
      ).toBe(true);
      await js(`{
        document.querySelector('#area-icon-anchor-test').innerHTML = '<button aria-label="Remove" style="width:48px;height:48px;padding:8px"><svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M4 6h16M9 6V4h6v2m-9 0 1 14h10l1-14"/></svg></button>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${areaIconPin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(`window.savedFrame=${root}.querySelector('iframe');
        window.closedFrameMessages=[];
        savedFrame.contentWindow.addEventListener('message',event=>closedFrameMessages.push(event.data));`);
      await message("notification", {
        id: "persistent",
        title: "Page notification",
        duration: 60_000,
      });
      await js("window.scrollTo(0,40)");
      await until(`${root}.querySelector('.draft-pin').style.top==='260px'`);
      await control("[data-close]");
      expect(await js(`${root}.querySelector('.draft-pin')`)).toBeNull();
      expect(
        await js(`${root}.querySelector('.notification p').textContent`),
      ).toBe("Page notification");
      await control('[aria-label="Dismiss notification"]');
      await js(
        "(()=>{const gate=Promise.withResolvers();requestAnimationFrame(()=>requestAnimationFrame(gate.resolve));return gate.promise})()",
      );
      expect(
        await js(
          "closedFrameMessages.some(message=>message.action==='notification-dismiss')",
        ),
      ).toBe(false);
      await js("window.scrollTo(0,0)");

      // New evidence is bounded, opt-in, and never includes editable values or event payloads.
      await mode("browse");
      await js("window.savedNotes = []");
      await mode("element");
      await mode("browse");
      await js(`window.contextSettings={aiContext:true,contextHtml:false,contextFullPage:false,contextDiagnostics:true};
        window.overlay.configureContext(window.contextSettings);
        const privateInput=document.createElement('input');privateInput.id='private-input';
        privateInput.value='PRIVATE_VALUE_SENTINEL';privateInput.setAttribute('aria-label','PRIVATE_LABEL_SENTINEL');
        privateInput.style.cssText='position:absolute;left:900px;top:100px;width:100px';
        document.body.append(privateInput);
        document.querySelector('#parent').style.setProperty('--unused-secret','PRIVATE_CSS_SENTINEL');
        document.querySelector('#parent').style.setProperty('--layout-gap','19px');
        document.querySelector('#parent').style.gap='var(--layout-gap)';
        const build=document.createElement('meta');build.name='lcr-build-id';build.content='build-before';document.head.append(build);
        window.prepareEvidence=()=>window.overlay.prepare({mode:'element',url:location.href,selector:'button#target',element:{tag:'button',attributes:{id:'target'}}});
      `);
      await click(await center("#target"));
      await js(`document.querySelector('#private-input').focus({preventScroll:true});
        document.querySelector('#target').dispatchEvent(new MouseEvent('click',{bubbles:true}));
        document.querySelector('#private-input').dispatchEvent(new InputEvent('input',{bubbles:true,data:'PRIVATE_EVENT_SENTINEL'}));
      `);
      const evidence = await js("window.prepareEvidence()");
      const layout = JSON.parse(evidence.contextLayout.data);
      const environment = JSON.parse(evidence.contextEnvironment.data);
      const interactions = JSON.parse(evidence.contextInteractions.data);
      expect(layout.nodes.length).toBeLessThanOrEqual(40);
      expect(
        new Set(layout.nodes.map((node: { id: string }) => node.id)).size,
      ).toBe(layout.nodes.length);
      const selectedTarget = layout.nodes.find(
        (node: { relation: string }) => node.relation === "target",
      );
      const layoutParent = layout.nodes.find(
        (node: { selector: string }) => node.selector === "section#parent",
      );
      expect(layoutParent.targets).toContain(selectedTarget.selector);
      expect(layoutParent.styles["--layout-gap"]).toBe("19px");
      expect(environment.focused.tag).toBe("input");
      expect(environment.appBuild.id).toBe("build-before");
      expect(
        interactions.events.filter(
          (event: { type: string }) => event.type === "click",
        ),
      ).toHaveLength(1);
      expect(JSON.stringify([layout, environment, interactions])).not.toContain(
        "PRIVATE_",
      );
      for (const part of [
        evidence.contextLayout,
        evidence.contextEnvironment,
        evidence.contextInteractions,
      ])
        expect(new TextEncoder().encode(part.data).length).toBeLessThanOrEqual(
          128 * 1024,
        );
      await js(
        `for(let i=0;i<60;i++)document.querySelector(i%2?'#target':'#private-input').focus({preventScroll:true})`,
      );
      const cappedInteractions = (await js("window.prepareEvidence()"))
        .contextInteractions;
      expect(JSON.parse(cappedInteractions.data).events).toHaveLength(50);
      expect(cappedInteractions.truncated).toBe(true);
      await js(`window.overlay.configureContext({...window.contextSettings,contextDiagnostics:false});
        window.overlay.configureContext(window.contextSettings)`);
      await js(
        `${root}.querySelector('[data-launcher]').focus({preventScroll:true})`,
      );
      expect(
        JSON.parse(
          (await js("window.prepareEvidence()")).contextInteractions.data,
        ).events,
      ).toEqual([]);
      await js(`window.overlay.configureContext({...window.contextSettings,aiContext:false});
        document.querySelector('#private-input').focus({preventScroll:true});
        window.overlay.configureContext(window.contextSettings)`);
      expect(
        JSON.parse(
          (await js("window.prepareEvidence()")).contextInteractions.data,
        ).events,
      ).toEqual([]);
      await js("document.querySelector('#private-input').remove()");

      await mode("point");
      await js(
        "document.querySelector('#target').textContent='Updated target';document.querySelector('#target').style.color='red';document.querySelector('meta[name=lcr-build-id]').content='build-after'",
      );
      await click(at);
      await until(
        `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
      );
      const updated = (await captures()).at(-1);
      expect(updated.mode).toBe("point");
      expect(updated.element.text).toBe("Updated target");
      expect(updated.element.styles.color).toBe("rgb(255, 0, 0)");
      expect(updated.rect).toEqual(live.rect);
      expect(updated.point).toEqual(at);
      expect(await pinCenter()).toEqual(at);
      expect(JSON.parse(updated.contextEnvironment.data).appBuild.id).toBe(
        "build-after",
      );
      await control("[data-close]");
      await until(`${root}.querySelector('.dock').hidden`);
      await mode("browse");
      await js(`window.savedNotes=[{id:'target-note',body:'Target note',web:{before:requests.filter(r=>r.action==='capture').at(-1).payload.capture,after:[]}}];
        window.overlay.focus('target-note')`);
      expect(await pressed("[data-launcher]")).toBe("false");
      expect(await pinCenter("[data-active-capture]")).toEqual(at);
      expect(await js(`${root}.querySelector('.pin')`)).toBeNull();
      const clicksBefore = await js("clicks");
      await click(at);
      expect(await js("clicks")).toBe(clicksBefore + 1);
      await control("[data-close]");
      expect(
        await js(`${root}.querySelector('[data-active-capture]')`),
      ).toBeNull();
      await js("window.savedNotes=[]");
      await mode("point");
      const viewport = await js(
        "({width:document.documentElement.clientWidth,height:innerHeight})",
      );
      // Stay clear of native scrollbar controls while clipping the Point neighborhood.
      for (const edge of [
        { x: 4, y: 4 },
        { x: viewport.width - 24, y: 4 },
        { x: 4, y: viewport.height - 4 },
        { x: viewport.width - 24, y: viewport.height - 4 },
      ]) {
        await click(edge);
        await until(
          `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
        );
        expect((await captures()).at(-1).point).toEqual(edge);
        expect(await js("scrollY")).toBe(0);
        expect(await pinCenter()).toEqual(edge);
        await control("[data-close]");
      }
      await js(
        `window.savedNotes=[{id:'saved-point',body:'Saved point',web:{before:requests.filter(r=>r.action==='capture').at(-1).payload.capture,after:[]}}]`,
      );
      await until(`${root}.querySelector('.pin[title="Saved point"]')`);
      expect(await pinCenter(".pin")).toEqual({
        x: viewport.width - 24,
        y: viewport.height - 4,
      });
      await js("window.scrollTo(0,40)");
      await until(
        `${root}.querySelector('.pin').style.top==='${viewport.height - 44}px'`,
      );
      expect(await pinCenter(".pin")).toEqual({
        x: viewport.width - 24,
        y: viewport.height - 44,
      });
      await control(".pin");
      await until(
        `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
      );
      await js(
        `window.savedFrame=${root}.querySelector('iframe');savedFrame.contentDocument.querySelector('#draft').value='Keep this reply'`,
      );
      await mode("element");
      await message("add-capture");
      await click(await center("#other"));
      await until(`${root}.querySelector('.capture-prompt').hidden`);
      expect(
        await js("requests.filter(r=>r.action==='capture').at(-1).payload.id"),
      ).toBe("saved-point");
      expect(await js(`${root}.querySelector('.head b').textContent`)).toBe(
        "Web note 1 · Reply",
      );
      await message("add-capture");
      await control("[data-cancel-capture]");
      expect(
        await js(
          `${root}.querySelector('iframe')===savedFrame && savedFrame.contentDocument.querySelector('#draft').value==='Keep this reply'`,
        ),
      ).toBe(true);
      await message("add-capture");
      await click(await center("#target"));
      await until(`${root}.querySelector('.capture-prompt').hidden`);
      expect(await js("window.replyWeb.additional.length")).toBe(1);
      expect(await js(`${root}.querySelector('.head b').textContent`)).toBe(
        "Web note 1 · Reply · 2 captures",
      );
      expect(
        await js(
          `${root}.querySelector('iframe')===savedFrame && savedFrame.contentDocument.querySelector('#draft').value==='Keep this reply'`,
        ),
      ).toBe(true);
      await send("Emulation.setDeviceMetricsOverride", {
        width: 360,
        height: 480,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await until(
        `innerWidth===360 && innerHeight===480 && ${root}.querySelector('.dock').offsetWidth===336 && ${root}.querySelector('.dock').offsetHeight===400 && ${root}.querySelector('.dock').getBoundingClientRect().right<=348 && ${root}.querySelector('.dock').getBoundingClientRect().bottom<=412`,
      );
      const compact = await dockBounds();
      expect(compact.width).toBeLessThanOrEqual(336);
      expect(compact.height).toBeLessThanOrEqual(400);
      expect(compact.x + compact.width).toBeLessThanOrEqual(348);
      expect(compact.y + compact.height).toBeLessThanOrEqual(412);
      expect(
        await js(`(()=>{
        const panel=${root}.querySelector('.dock').getBoundingClientRect();
        const launcher=${root}.querySelector('.launcher').getBoundingClientRect();
        const button=${root}.querySelector('[data-launcher]');
        const r=button.getBoundingClientRect();
        return launcher.top >= panel.bottom && launcher.bottom <= innerHeight &&
          ${root}.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('[data-launcher]')===button;
      })()`),
      ).toBe(true);
      await message("annotation", { open: true });
      expect(await dockBounds()).toEqual({
        x: 0,
        y: 0,
        width: 360,
        height: 480,
      });
      await message("annotation", { open: false });
      expect(await dockBounds()).toEqual(compact);

      const launcherPosition = () =>
        js(`(()=>{
        const rect=${root}.querySelector('.launcher').getBoundingClientRect();
        return {x:rect.x,y:rect.y};
      })()`);
      const settledLayout = () =>
        js(`new Promise(resolve=>
        requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
      await control("[data-close]");
      await send("Emulation.clearDeviceMetricsOverride", {});
      await until("innerWidth>600");
      await settledLayout();
      const launcherViewport = await js(
        "({width:innerWidth,height:innerHeight})",
      );
      const preferred = await launcherPosition();
      const storedPosition = await js(
        "sessionStorage.getItem('lcr:launcher:'+location.origin)",
      );
      // Browser screenshots can briefly shrink the viewport before restoring it.
      await send("Emulation.setDeviceMetricsOverride", {
        width: 1,
        height: 1,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await until("innerWidth===1 && innerHeight===1");
      await settledLayout();
      expect((await launcherPosition()).y).toBeLessThan(preferred.y);
      await send("Emulation.clearDeviceMetricsOverride", {});
      await until(
        `innerWidth===${launcherViewport.width} && innerHeight===${launcherViewport.height}`,
      );
      await settledLayout();
      expect(await launcherPosition()).toEqual(preferred);
      expect(
        await js("sessionStorage.getItem('lcr:launcher:'+location.origin)"),
      ).toBe(storedPosition);

      // A deliberate drag starts where the clamped control is actually displayed.
      await send("Emulation.setDeviceMetricsOverride", {
        width: 360,
        height: 480,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await until("innerWidth===360 && innerHeight===480");
      await settledLayout();
      const compactLauncher = await launcherPosition();
      const compactTarget = await pinCenter("[data-launcher]");
      const draggedTarget = {
        x: compactTarget.x - 20,
        y: compactTarget.y - 40,
      };
      await mouse("mouseMoved", compactTarget);
      await mouse("mousePressed", compactTarget);
      await mouse("mouseMoved", draggedTarget, { buttons: 1 });
      await mouse("mouseReleased", draggedTarget);
      const draggedPosition = {
        x: compactLauncher.x - 20,
        y: compactLauncher.y - 40,
      };
      expect(await launcherPosition()).toEqual(draggedPosition);
      await send("Emulation.clearDeviceMetricsOverride", {});
      await until(
        `innerWidth===${launcherViewport.width} && innerHeight===${launcherViewport.height}`,
      );
      await settledLayout();
      expect(await launcherPosition()).toEqual(draggedPosition);
      expect(
        await js(
          "JSON.parse(sessionStorage.getItem('lcr:launcher:'+location.origin))",
        ),
      ).toEqual(draggedPosition);

      // A replaced DOM path keeps its pin only while one matching target exists.
      await js(`{
        const work = document.createElement('section');
        work.id = 'remount-test';
        work.style.cssText = 'position:fixed;top:-8px;left:480px';
        work.innerHTML = '<div><button style="height:40px">Remounted target</button></div>';
        document.body.append(work);
        window.savedNotes = [{id:'remount-note',body:'Track the remounted control',web:{before:{
          mode:'element',url:location.href,selector:'#remount-test > div > button',
          element:{tag:'button',attributes:{},text:'Remounted target'}
        },after:[]}}];
      }`);
      await mode("element");
      const remountedPin = `${root}.querySelector('[aria-label="UI note 1: Track the remounted control"]')`;
      await until(`!!${remountedPin}`);
      await js(`{
        const work = document.querySelector('#remount-test');
        work.innerHTML = '<article><button style="height:40px">Remounted target</button></article>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await settledLayout();
      expect(await js(`${remountedPin}?.getBoundingClientRect().y`)).toBe(0);
      await js(`{
        const work = document.querySelector('#remount-test');
        work.append(work.firstElementChild.cloneNode(true));
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${remountedPin} === null`);
      await js(
        "document.querySelector('#remount-test').remove(); window.savedNotes = [];",
      );

      await js(`{
        const work = document.createElement('section');
        work.id = 'generic-label-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button aria-label="Remove" style="height:40px">Remove Alpha</button>';
        document.body.append(work);
        window.savedNotes = [{id:'generic-label-note',body:'Track Remove Alpha',web:{before:{
          mode:'element',url:location.href,selector:'#generic-label-test button[aria-label="Remove"]',
          element:{tag:'button',attributes:{'aria-label':'Remove'},text:'Remove Alpha'}
        },after:[]}}];
      }`);
      const genericLabelPin = `${root}.querySelector('[aria-label="UI note 1: Track Remove Alpha"]')`;
      await until(`!!${genericLabelPin}`);
      await js(`{
        const work = document.querySelector('#generic-label-test');
        work.innerHTML = '<article><button aria-label="Remove" style="height:40px">Remove Beta</button></article>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${genericLabelPin} === null`);
      await js(
        "document.querySelector('#generic-label-test').remove(); window.savedNotes = [];",
      );

      await js(`{
        const work = document.createElement('section');
        work.id = 'generic-title-text-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button aria-label="Remove" title="Remove" style="height:40px">Remove Alpha</button>';
        document.body.append(work);
        window.genericTitleCapture = {mode:'element',url:location.href,selector:'#generic-title-text-test > button[aria-label="Remove"]',element:{tag:'button',attributes:{'aria-label':'Remove',title:'Remove'},text:'Remove Alpha'}};
        window.savedNotes = [{id:'generic-title-text-note',body:'Track the named action',web:{before:window.genericTitleCapture,after:[]}}];
      }`);
      const genericTitlePin = `${root}.querySelector('[aria-label="UI note 1: Track the named action"]')`;
      await until(`!!${genericTitlePin}`);
      expect(
        await js(
          "window.overlay.prepare(window.genericTitleCapture).then(()=>true,()=>false)",
        ),
      ).toBe(true);
      await js(`{
        const work = document.querySelector('#generic-title-text-test');
        work.innerHTML = '<button aria-label="Remove" title="Remove" style="height:40px">Remove Beta</button>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${genericTitlePin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.genericTitleCapture).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(`{
        const work = document.querySelector('#generic-title-text-test');
        work.innerHTML = '<article><button aria-label="Remove" title="Remove" style="height:40px">Remove Beta</button></article>';
      }`);
      expect(
        await js(
          "window.overlay.prepare(window.genericTitleCapture).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#generic-title-text-test').remove(); window.savedNotes = [];",
      );

      await js(`{
        const work = document.createElement('section');
        work.id = 'generic-empty-label-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button aria-label="Remove" title="Remove Alpha" style="height:40px"></button>';
        document.body.append(work);
        window.textlessCapture = {mode:'element',url:location.href,selector:'#generic-empty-label-test > button[aria-label="Remove"]',element:{tag:'button',attributes:{'aria-label':'Remove',title:'Remove Alpha'},text:''}};
        window.savedNotes = [{id:'generic-empty-label-note',body:'Track the icon action',web:{before:window.textlessCapture,after:[]}}];
      }`);
      const genericEmptyLabelPin = `${root}.querySelector('[aria-label="UI note 1: Track the icon action"]')`;
      await until(`!!${genericEmptyLabelPin}`);
      expect(
        await js(
          "window.overlay.prepare(window.textlessCapture).then(()=>true,()=>false)",
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#generic-empty-label-test button').title='Remove Beta';window.dispatchEvent(new Event('scroll'))",
      );
      await until(`${genericEmptyLabelPin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.textlessCapture).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(`{
        const work = document.querySelector('#generic-empty-label-test');
        window.textlessFallbackCapture = {mode:'element',url:location.href,selector:'#generic-empty-label-test > button[aria-label="Remove"]',element:{tag:'button',attributes:{'aria-label':'Remove'},text:''}};
        work.innerHTML = '<article><button aria-label="Remove" style="height:40px"></button></article>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      expect(
        await js(
          "window.overlay.prepare(window.textlessFallbackCapture).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#generic-empty-label-test').remove(); window.savedNotes = [];",
      );

      await js(`{
        const work = document.createElement('section');
        work.id = 'stable-empty-remount-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button id="stable-remove" aria-label="Remove" style="height:40px"></button>';
        document.body.append(work);
        window.stableCapture = {mode:'element',url:location.href,selector:'#stable-empty-remount-test > button#stable-remove',element:{tag:'button',attributes:{id:'stable-remove','aria-label':'Remove'},text:''}};
        window.savedNotes = [{id:'stable-empty-remount-note',body:'Track the stable action',web:{before:window.stableCapture,after:[]}}];
      }`);
      const stableEmptyRemountPin = `${root}.querySelector('[aria-label="UI note 1: Track the stable action"]')`;
      await until(`!!${stableEmptyRemountPin}`);
      await js(`{
        const work = document.querySelector('#stable-empty-remount-test');
        work.innerHTML = '<article style="margin-top:20px"><button id="stable-remove" aria-label="Remove" style="height:40px"></button></article>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await settledLayout();
      const stablePlacement = await js(`(()=>{
        const pin = ${stableEmptyRemountPin};
        const target = document.querySelector('#stable-empty-remount-test button#stable-remove');
        return {pin:pin?.getBoundingClientRect().y,target:target?.getBoundingClientRect().y};
      })()`);
      expect(stablePlacement.pin).toBe(stablePlacement.target);
      await js(
        "document.querySelector('#stable-empty-remount-test button#stable-remove').textContent='Remove Beta'",
      );
      const relocatedCapture = await js(
        "window.overlay.prepare(window.stableCapture)",
      );
      expect(relocatedCapture.element.text).toBe("Remove Beta");
      expect(
        await js(
          `document.querySelector(${JSON.stringify(relocatedCapture.selector)})?.id === 'stable-remove'`,
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#stable-empty-remount-test').remove(); window.savedNotes = [];",
      );

      await js(`{
        const work = document.createElement('section');
        work.id = 'named-control-remount-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button name="remove-alpha" aria-label="Remove Alpha" title="Remove Alpha" style="height:40px"></button>';
        document.body.append(work);
        window.namedControlCapture = {mode:'element',url:location.href,at:new Date().toISOString(),selector:'#named-control-remount-test > button[aria-label="Remove Alpha"]',element:{tag:'button',attributes:{name:'remove-alpha','aria-label':'Remove Alpha',title:'Remove Alpha'},text:'',nameUnique:true}};
        window.savedNotes = [{id:'named-control-remount-note',body:'Track the named action',web:{before:window.namedControlCapture,after:[]}}];
      }`);
      await mode("browse");
      await mode("element");
      const namedControlPin = `${root}.querySelector('[aria-label="UI note 1: Track the named action"]')`;
      await until(`!!${namedControlPin}`);
      const namedOriginal = await js(
        "window.overlay.prepare(window.namedControlCapture)",
      );
      expect(namedOriginal.element.nameUnique).toBe(true);
      await js(`{
        const work = document.querySelector('#named-control-remount-test');
        work.innerHTML = '<article style="margin-top:24px"><button name="remove-alpha" aria-label="Remove Alpha" title="Remove Alpha" style="height:40px"></button></article>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await settledLayout();
      const namedPlacement = await js(`(()=>{
        const pin = ${namedControlPin};
        const target = document.querySelector('#named-control-remount-test button[name="remove-alpha"]');
        return {pin:pin?.getBoundingClientRect().y,target:target?.getBoundingClientRect().y};
      })()`);
      expect(namedPlacement.pin).toBe(namedPlacement.target);
      const namedRelocation = await js(
        "window.overlay.prepare(window.namedControlCapture)",
      );
      expect(namedRelocation.element.attributes.name).toBe("remove-alpha");
      expect(namedRelocation.element.nameUnique).toBe(true);
      expect(
        await js(
          `document.querySelector(${JSON.stringify(namedRelocation.selector)})?.getAttribute('name') === 'remove-alpha'`,
        ),
      ).toBe(true);
      await js(`{
        const work = document.querySelector('#named-control-remount-test');
        work.insertAdjacentHTML('beforeend', '<button name="remove-alpha" aria-label="Remove Alpha" title="Remove Alpha" style="height:40px"></button>');
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${namedControlPin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.namedControlCapture).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#named-control-remount-test').remove(); window.savedNotes = [];",
      );
      await mode("browse");
      await mode("element");

      await js(`{
        const work = document.createElement('section');
        work.id = 'duplicate-name-capture-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button name="action" aria-label="Remove" title="Remove" style="height:40px"></button><button name="action" aria-label="Remove" title="Remove" style="height:40px"></button>';
        document.body.append(work);
      }`);
      const duplicateNameCount = (await captures()).length;
      await click(
        await center("#duplicate-name-capture-test button:first-child"),
      );
      await until(
        `requests.filter(r=>r.action==='capture').length===${duplicateNameCount + 1}`,
      );
      await until(
        `${root}.querySelector('.head b').textContent==='New web note'`,
      );
      const duplicateNameCapture = (await captures()).at(-1);
      expect(duplicateNameCapture.element.nameUnique).toBeUndefined();
      await js(
        `window.savedNotes = [{id:'duplicate-name-note',body:'Track the first action',web:{before:${JSON.stringify(duplicateNameCapture)},after:[]}}]`,
      );
      await mode("browse");
      await mode("element");
      const duplicateNamePin = `${root}.querySelector('[aria-label="UI note 1: Track the first action"]')`;
      await until(`!!${duplicateNamePin}`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>true,()=>false)",
        ),
      ).toBe(true);
      await js(`{
        document.querySelector('#duplicate-name-capture-test button').remove();
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${duplicateNamePin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      const legacyDuplicateNameCapture = {
        ...duplicateNameCapture,
        at: new Date(Date.parse(duplicateNameCapture.at) + 1000).toISOString(),
      };
      expect(
        await js(
          "document.querySelectorAll('#duplicate-name-capture-test button[name=action]').length",
        ),
      ).toBe(1);
      expect(
        await js(
          `window.overlay.prepare(${JSON.stringify(legacyDuplicateNameCapture)}).then(()=>false,()=>true)`,
        ),
      ).toBe(true);
      await control("[data-close]");
      await until(`${root}.querySelector('.dock').hidden`);
      await js(
        "document.querySelector('#duplicate-name-capture-test').remove(); window.savedNotes = [];",
      );
      await mode("browse");
      await mode("element");

      // A saved note must retain the captured instance for pins and prepare().
      await js(`{
        const work = document.createElement('section');
        work.id = 'captured-generic-title-test';
        work.style.cssText = 'position:fixed;top:24px;left:480px';
        work.innerHTML = '<button aria-label="Remove" title="Remove" style="height:40px"></button>';
        document.body.append(work);
      }`);
      await mode("element");
      const capturedGenericTitleCount = (await captures()).length;
      await click(await center("#captured-generic-title-test button"));
      await until(
        `requests.filter(r=>r.action==='capture').length===${capturedGenericTitleCount + 1}`,
      );
      await until(
        `${root}.querySelector('.head b').textContent==='New web note'`,
      );
      const genericTitleCapture = (await captures()).at(-1);
      expect(genericTitleCapture.element).toMatchObject({
        text: "",
        attributes: { "aria-label": "Remove", title: "Remove" },
      });
      await js(
        `window.savedNotes = [{id:'captured-generic-title-note',body:'Track the generic action',web:{before:${JSON.stringify(genericTitleCapture)},after:[]}}]`,
      );
      await mode("browse");
      await mode("element");
      const capturedGenericTitlePin = `${root}.querySelector('[aria-label="UI note 1: Track the generic action"]')`;
      await until(`!!${capturedGenericTitlePin}`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>true,()=>false)",
        ),
      ).toBe(true);
      await js(`{
        const work = document.querySelector('#captured-generic-title-test');
        work.innerHTML = '<button aria-label="Remove" title="Remove" style="height:40px"></button>';
        window.dispatchEvent(new Event('scroll'));
      }`);
      await until(`${capturedGenericTitlePin} === null`);
      expect(
        await js(
          "window.overlay.prepare(window.savedNotes[0].web.before).then(()=>false,()=>true)",
        ),
      ).toBe(true);
      await js(
        "document.querySelector('#captured-generic-title-test').remove(); window.savedNotes = [];",
      );
      await control("[data-close]");
      await mode("browse");
      await mode("element");

      // An existing positional capture still locates its row. A stable identity
      // deep in a wide list must also retain its target layout evidence.
      const wideList = await js(`(async () => {
        const list = document.createElement('ul');
        list.id = 'wide-list';
        list.innerHTML = '<li>Record</li>'.repeat(5000);
        document.body.append(list);
        window.contextSettings = {aiContext:true, contextHtml:false, contextFullPage:false, contextDiagnostics:false};
        const prepareRow = (position) => window.overlay.prepare({
          url:location.href, mode:'element', selector:'#wide-list > li:nth-of-type('+position+')',
          element:{tag:'li', text:'Record', attributes:{}}
        });
        const last = await prepareRow(5000);
        const matches = document.querySelectorAll(last.selector);
        const middle = list.children[2500];
        const anonymous = await prepareRow(2501);
        const middleMatches = document.querySelectorAll(anonymous.selector);
        middle.dataset.testid = 'middle-record';
        const named = await prepareRow(2501);
        const nodes = JSON.parse(named.contextLayout.data).nodes;
        return {
          lastMatched:matches.length === 1 && matches[0] === list.lastElementChild,
          middleMatched:middleMatches.length === 1 && middleMatches[0] === middle,
          namedMatched:document.querySelector(named.selector) === middle,
          hasTarget:nodes.some(node=>node.relation==='target' && node.selector === named.selector)
        };
      })()`);
      expect(wideList).toEqual({
        lastMatched: true,
        middleMatched: true,
        namedMatched: true,
        hasTarget: true,
      });

      const existingCaptures = (await captures()).length;
      const clicksBeforeBrowse = await js("clicks");
      await mode("browse");
      await js("document.querySelector('#target').focus({preventScroll:true})");
      expect(await pressed("[data-launcher]")).toBe("false");
      expect(await js("document.activeElement.id")).toBe("target");
      await activate("Enter", "Enter");
      expect(await js("clicks")).toBe(clicksBeforeBrowse + 1);
      expect((await captures()).length).toBe(existingCaptures);

      await js(
        `${root}.querySelector('[data-launcher]').focus({preventScroll:true})`,
      );
      await press("ArrowDown", "ArrowDown");
      await until(
        `${root}.querySelector('[data-mode="element"]')===${root}.activeElement`,
      );
      await activate("Enter", "Enter");
      expect(await pressed("[data-mode='element']")).toBe("true");
      const focusReviewedButton = async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
          if (
            await js(
              "document.activeElement===document.querySelector('#target')",
            )
          )
            return;
          await press("Tab", "Tab", 8);
        }
        throw new Error(
          "Keyboard navigation did not focus the reviewed button.",
        );
      };
      await focusReviewedButton();
      await activate("Enter", "Enter");
      await until(
        `requests.filter(r=>r.action==='capture').length===${existingCaptures + 1}`,
      );
      expect(await js("clicks")).toBe(clicksBeforeBrowse + 1);
      expect((await captures()).at(-1).element.text).toBe("Updated target");
      await until(
        `${root}.querySelector('iframe')?.contentDocument?.querySelector('#draft')`,
      );
      await js(
        `${root}.querySelector('iframe').contentDocument.querySelector('#draft').focus()`,
      );
      await activate("Enter", "Enter");
      await js("document.querySelector('#target').click()");
      expect((await captures()).length).toBe(existingCaptures + 1);
      await control("[data-close]");

      await js(
        `${root}.querySelector('[data-launcher]').focus({preventScroll:true})`,
      );
      await press("ArrowDown", "ArrowDown");
      await activate("Enter", "Enter");
      await focusReviewedButton();
      await activate(" ", "Space");
      await until(
        `requests.filter(r=>r.action==='capture').length===${existingCaptures + 2}`,
      );
      expect(await js("clicks")).toBe(clicksBeforeBrowse + 1);
      await control("[data-close]");
    } finally {
      await chrome?.close();
      server.stop(true);
      await rm(profile, { recursive: true, force: true });
    }
  },
  60_000,
);
