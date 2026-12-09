import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { startWebPlayground } from "../../scripts/web-playground.ts";
import { Cdp, type CdpCommand, type CdpParams } from "../browser/cdp.ts";
import { browserEndpoint } from "../browser/existing-browser.ts";
import { runGit } from "../git/commands.ts";
import { readContext, readContextPart } from "../review/context.ts";
import type { WebCapture } from "../shared/web-review.ts";

test.skipIf(process.env.LCR_TEST_BROWSER !== "1")(
  "playground selects floating controls and renders SVG files in the React review",
  async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "lcr-playground-test-"));
    let playground: Awaited<ReturnType<typeof startWebPlayground>> | undefined;
    let cdp: Cdp | undefined;
    try {
      await runGit(["init", "-q"], repoRoot);
      await writeFile(
        path.join(repoRoot, "sample.ts"),
        "export const size = 20;\n",
      );
      await runGit(["add", "."], repoRoot);
      await runGit(
        [
          "-c",
          "user.name=Browser test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-qm",
          "initial",
        ],
        repoRoot,
      );
      await writeFile(
        path.join(repoRoot, "sample.ts"),
        "export const size = 32;\n",
      );
      playground = await startWebPlayground({
        repoRoot,
        browserArgs: ["--headless=new", "--window-size=1280,900"],
      });
      cdp = await Cdp.connect(
        browserEndpoint(
          await readFile(
            path.join(playground.profile, "DevToolsActivePort"),
            "utf8",
          ),
        ),
      );
      const target = (await cdp.send("Target.getTargets")).targetInfos.find(
        (target: { url: string }) => target.url === playground!.url,
      );
      assert(target, "The playground page must exist in the browser");
      let { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      const send = <M extends CdpCommand>(method: M, params: CdpParams<M>) =>
        cdp!.send(method, params, sessionId);
      async function js(expression: string) {
        const result = await send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (result.exceptionDetails)
          throw new Error(
            result.exceptionDetails.exception?.description ||
              result.exceptionDetails.text,
          );
        return result.result.value;
      }
      async function until(expression: string) {
        for (let attempt = 0; attempt < 150; attempt++) {
          if (await js(expression)) return;
          await Bun.sleep(50);
        }
        throw new Error(
          "Timed out: " +
            expression +
            "\n" +
            (await js(
              "document.body.innerText + '\\nTEXT: ' + [...document.querySelectorAll('textarea')].map(t=>t.value).join(' | ')",
            )),
        );
      }
      const example =
        "document.getElementById(window.__lcr_playground_example__)";
      const reviewer = "document.getElementById(window.__lcr_page_review__)";
      const a = example + ".shadowRoot";
      const b = reviewer + ".shadowRoot";
      async function bounds(expression: string) {
        return js(
          `(()=>{const node=(${expression});if(!node)throw new Error(${JSON.stringify("Missing: " + expression)});const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()`,
        );
      }
      const center = (rect: {
        x: number;
        y: number;
        width: number;
        height: number;
      }) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      async function mouse(
        type: CdpParams<"Input.dispatchMouseEvent">["type"],
        point: { x: number; y: number },
      ) {
        await send("Input.dispatchMouseEvent", {
          type,
          ...point,
          button: "left",
          clickCount: 1,
          ...(type === "mousePressed" ? { buttons: 1 } : {}),
        });
      }
      async function click(expression: string) {
        const point = center(await bounds(expression));
        await mouse("mouseMoved", point);
        await mouse("mousePressed", point);
        await mouse("mouseReleased", point);
      }
      const mode = (value: string) =>
        click(`document.querySelector('[data-playground-mode="${value}"]')`);
      async function capture() {
        await until(
          `!!${b}.querySelector('iframe') && !${b}.querySelector('.dock').hidden && getComputedStyle(${b}.querySelector('.dock')).visibility==='visible'`,
        );
        const id = await js(
          `new URL(${b}.querySelector('iframe').src).searchParams.get('ui-draft')`,
        );
        const response = await fetch(
          `${playground!.feedbackUrl}/api/web/draft?id=${id}`,
        );
        expect(response.status).toBe(200);
        return (await response.json()).web.before as WebCapture;
      }
      const closeReviewer = () => click(`${b}.querySelector('[data-close]')`);

      await until(
        "document.querySelector('#playground-controls').dataset.ready==='true'",
      );
      const launcher = `${a}.querySelector('[data-launcher]')`;
      const original = await bounds(launcher);
      await mode("review");
      await mouse("mouseMoved", center(original));
      expect(await bounds(`${b}.querySelector('.outline')`)).toEqual(original);
      await click(launcher);
      const buttonCapture = await capture();
      expect(await bounds(launcher)).toEqual(original);
      expect(buttonCapture.element?.tag).toBe("button");
      expect(buttonCapture.element?.attributes["aria-label"]).toBe(
        await js(`${launcher}.getAttribute('aria-label')`),
      );
      expect(buttonCapture.rect).toEqual(original);
      expect(await js(`${example}.inert`)).toBe(true);
      expect(
        (
          await js(
            `window[window.__lcr_page_review__].prepare(${JSON.stringify(buttonCapture)})`,
          )
        ).rect,
      ).toEqual(original);

      await closeReviewer();
      await mode("example");
      const start = center(original);
      const finish = { x: start.x + 150, y: start.y - 60 };
      await mouse("mouseMoved", start);
      await mouse("mousePressed", start);
      await mouse("mouseMoved", finish);
      await mouse("mouseReleased", finish);
      await mode("review");
      const moved = await bounds(launcher);
      expect(moved.x).toBe(original.x + 150);
      expect(moved.y).toBe(original.y - 60);
      expect(
        (
          await js(
            `window[window.__lcr_page_review__].prepare(${JSON.stringify(buttonCapture)})`,
          )
        ).rect,
      ).toEqual(moved);

      await mode("example");
      await click("document.querySelector('#workspace-card h2')");
      await until(
        `!!${a}.querySelector('iframe') && !${a}.querySelector('.dock').hidden && getComputedStyle(${a}.querySelector('.dock')).visibility==='visible'`,
      );
      const frameUrl = await js(`${a}.querySelector('iframe').src`);
      const card = `${a}.querySelector('.dock')`;
      const cardBounds = await bounds(card);
      await mode("review");
      await mouse("mouseMoved", center(cardBounds));
      expect(await bounds(`${b}.querySelector('.outline')`)).toEqual(
        cardBounds,
      );
      await click(card);
      const cardCapture = await capture();
      expect(cardCapture.rect).toEqual(cardBounds);
      expect(cardCapture.element?.tag).toBe("div");
      expect(await js(`${a}.querySelector('iframe').src`)).toBe(frameUrl);
      expect(await js(`${example}.inert`)).toBe(true);
      await closeReviewer();
      await mode("example");
      expect(await js(`${a}.querySelector('iframe').src`)).toBe(frameUrl);
      expect(await js(`${example}.inert`)).toBe(false);

      await js(`{
        const fixture = document.createElement('section');
        fixture.style.cssText = 'height:2400px;position:relative';
        fixture.innerHTML = '<div id="nested-scroll" style="position:absolute;top:1000px;left:540px;width:180px;height:180px;overflow:auto"><div style="height:900px;position:relative"><button id="scrolled-target" style="position:absolute;top:500px;left:0;width:120px;height:48px;background:rgb(20,140,90);border:0">Scrolled target</button></div></div>';
        document.body.append(fixture);
      }`);
      await mode("review");
      const scrolledTarget = "document.querySelector('#scrolled-target')";
      const selectedScroll = await js(`{
        ${scrolledTarget}.scrollIntoView({block:'center',behavior:'instant'});
        window.captureScrolls = [];
        window.captureResizes = [];
        addEventListener('scroll', () => captureScrolls.push(scrollY));
        addEventListener('resize', () => captureResizes.push([innerWidth,innerHeight]));
        const api = window[window.__lcr_page_review__], resolve = api.resolve;
        api.resolve = (seq, result) => {
          if (result.value?.capture?.element?.attributes?.id !== 'scrolled-target') {
            resolve(seq, result);
            return;
          }
          api.resolve = resolve;
          window.finishScrolledCapture = () => resolve(seq, result);
        };
        scrollY;
      }`);
      expect(selectedScroll).toBeGreaterThan(0);
      const nestedScroll = "document.querySelector('#nested-scroll').scrollTop";
      const selectedNestedScroll = await js(nestedScroll);
      expect(selectedNestedScroll).toBeGreaterThan(0);
      const scrolledBounds = await bounds(scrolledTarget);
      await click(scrolledTarget);
      await until("typeof finishScrolledCapture === 'function'");
      expect(await js(`${b}.querySelector('.dock').hidden`)).toBe(true);
      expect(await js(`${b}.querySelector('iframe') === null`)).toBe(true);
      expect(await js(`${b}.querySelector('.capture-preview')`)).toBeNull();
      await js("finishScrolledCapture()");
      const scrolledCapture = await capture();
      expect(scrolledCapture.rect).toEqual(scrolledBounds);
      expect(scrolledCapture.scroll.y).toBe(selectedScroll);
      expect(await js("scrollY")).toBe(selectedScroll);
      expect(await js(nestedScroll)).toBe(selectedNestedScroll);
      expect(await js("captureScrolls.every(y => y === scrollY)")).toBe(true);
      expect(await js("captureResizes")).toEqual([]);
      const scrolledContext = await readContext(
        repoRoot,
        ".review/playground/feedback",
        scrolledCapture.context!.id,
      );
      expect(
        scrolledContext?.parts.find((part) => part.name === "full-page")
          ?.status,
      ).toBe("unavailable");
      expect(
        scrolledContext?.parts.find((part) => part.name === "full-page-html")
          ?.status,
      ).toBe("available");
      const png = PNG.sync.read(
        await readFile(
          path.join(
            repoRoot,
            ".review/playground/feedback",
            scrolledCapture.area!,
          ),
        ),
      );
      expect([
        ...png.data.subarray((png.width + 4) * 4, (png.width + 5) * 4),
      ]).toEqual([20, 140, 90, 255]);
      await closeReviewer();

      // The playground opens the diff in its own tab; keep the example's unsaved draft intact.
      const showcaseTarget = (
        await cdp.send("Target.getTargets")
      ).targetInfos.find(
        (target) => target.url === playground!.showcaseUrl + "/",
      );
      assert(showcaseTarget, "The showcase tab must exist in the browser");
      await cdp.send("Target.detachFromTarget", { sessionId });
      ({ sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: showcaseTarget.targetId,
        flatten: true,
      }));
      await send("Page.bringToFront", {});
      const fileButton =
        "document.querySelector('button[title=\"assets/review-mark.svg\"]')";
      await until(`!!${fileButton}`);
      await click(fileButton);
      const image =
        "document.querySelector('img[alt=\"After: assets/review-mark.svg\"]')";
      await until(`${image}?.complete && ${image}.naturalWidth > 0`);
      expect(await js(`${image}.naturalWidth > 0`)).toBe(true);
      await js(
        "document.querySelector('[aria-label^=\"Comment on file\"]').click()",
      );
      await until(
        "!!document.querySelector('textarea[aria-label=\"Note text\"]')",
      );
      await click(
        "document.querySelector('textarea[aria-label=\"Note text\"]')",
      );
      await js(
        "document.querySelector('textarea[aria-label=\"Note text\"]').focus()",
      );
      await send("Input.insertText", {
        text: "Keep the green circle centered.",
      });
      await until(
        "document.querySelector('textarea')?.value === 'Keep the green circle centered.'",
      );
      await js(
        "[...document.querySelectorAll('button')].find(b=>b.textContent==='Save note').click()",
      );
      await until(
        "[...document.querySelectorAll('article')].some(n=>n.textContent.includes('Keep the green circle centered.'))",
      );
      await send("Page.navigate", {
        url: playground.showcaseUrl + "?reload=1",
      });
      await until(`location.search === "?reload=1" && !!${fileButton}`);
      await js(`${fileButton}.click()`);
      await until(
        "[...document.querySelectorAll('article')].some(n=>n.textContent.includes('Keep the green circle centered.'))",
      );

      await cdp.send("Target.detachFromTarget", { sessionId });
      ({ sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      }));
      await send("Page.bringToFront", {});
      await until(`location.href===${JSON.stringify(playground.url)}`);
      const settingsResponse = await fetch(
        `${playground.feedbackUrl}/api/settings`,
      );
      const settings = await settingsResponse.json();
      const updatedSettings = await fetch(
        `${playground.feedbackUrl}/api/settings`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            aiContext: true,
            contextHtml: false,
            contextFullPage: true,
            contextDiagnostics: false,
          }),
        },
      );
      expect(updatedSettings.status).toBe(200);
      await js(
        "document.querySelector('#workspace-card h2').scrollIntoView({block:'center',behavior:'instant'})",
      );
      await mode("review");
      await js(`{
        const original = Document.prototype.querySelectorAll;
        window.changeRouteOnSourceRead = true;
        Document.prototype.querySelectorAll = function(selector) {
          const result = original.call(this, selector);
          if (window.changeRouteOnSourceRead && selector === 'style,script:not([src])') {
            window.changeRouteOnSourceRead = false;
            Document.prototype.querySelectorAll = original;
            history.pushState({}, '', '/beta');
          }
          return result;
        };
      }`);
      await click("document.querySelector('#workspace-card h2')");
      await until(
        `${b}.querySelector('.error')?.textContent.includes('The page changed during capture')`,
      );
      expect(await js("location.pathname")).toBe("/beta");
      expect(
        await js(
          `${b}.querySelector('iframe[title="New visual review note"]')`,
        ),
      ).toBeNull();
      expect(
        await js(
          `${b}.querySelector('.content').querySelector('button')?.textContent`,
        ),
      ).toBe("Retry capture");
      await click(`${b}.querySelector('.content button')`);
      await until(
        `!!${b}.querySelector('iframe[title="New visual review note"]')`,
      );
      const retriedDraftId = await js(
        `new URL(${b}.querySelector('iframe').src).searchParams.get('ui-draft')`,
      );
      const retriedDraft = await fetch(
        `${playground.feedbackUrl}/api/web/draft?id=${retriedDraftId}`,
      );
      expect(retriedDraft.status).toBe(200);
      const retriedDraftData = await retriedDraft.json();
      const expectedRoute = `${playground.url}beta`;
      expect(retriedDraftData.web.before.url).toBe(expectedRoute);
      await js(`${b}.querySelector('[data-close]').click()`);

      const afterCaptureNoteId = "|@|@|#after-capture-route";
      const savedAfterCaptureNote = await fetch(
        `${playground.feedbackUrl}/api/note`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lcr-review": "",
          },
          body: JSON.stringify({
            comment: {
              id: afterCaptureNoteId,
              file: "",
              scope: "global",
              start: 0,
              end: 0,
              body: "Keep this target on its original route.",
              web: retriedDraftData.web,
            },
            ask: false,
          }),
        },
      );
      if (savedAfterCaptureNote.status !== 200)
        throw new Error(
          `Could not save the after-capture fixture: ${await savedAfterCaptureNote.text()}`,
        );
      await js(`{
        window.prepareRouteFramePending = false;
        window.originalPrepareScrollIntoView = Element.prototype.scrollIntoView;
        window.originalPrepareAnimationFrame = window.requestAnimationFrame;
        Element.prototype.scrollIntoView = function(...args) {
          const result = window.originalPrepareScrollIntoView.apply(this, args);
          if (this.matches('#workspace-card h2')) window.prepareRouteFramePending = true;
          return result;
        };
        window.requestAnimationFrame = function(callback) {
          if (window.prepareRouteFramePending) {
            window.prepareRouteFramePending = false;
            history.pushState({}, '', '/gamma');
          }
          return window.originalPrepareAnimationFrame.call(window, callback);
        };
      }`);
      const changedDuringPrepare = await fetch(
        `${playground.feedbackUrl}/api/web/capture`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: afterCaptureNoteId }),
        },
      );
      expect(changedDuringPrepare.status).toBe(500);
      expect((await changedDuringPrepare.json()).error).toContain(
        "The page changed during capture",
      );
      await js(`{
        Element.prototype.scrollIntoView = window.originalPrepareScrollIntoView;
        window.requestAnimationFrame = window.originalPrepareAnimationFrame;
        history.pushState({}, '', '/beta');
      }`);
      const retriedAfterCapture = await fetch(
        `${playground.feedbackUrl}/api/web/capture`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: afterCaptureNoteId }),
        },
      );
      expect(retriedAfterCapture.status).toBe(200);
      expect((await retriedAfterCapture.json()).capture.url).toBe(
        expectedRoute,
      );

      const routeContextSettings = await fetch(
        `${playground.feedbackUrl}/api/settings`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            aiContext: true,
            contextHtml: true,
            contextFullPage: false,
            contextDiagnostics: false,
          }),
        },
      );
      expect(routeContextSettings.status).toBe(200);
      await js(`{
        window.routeRacePayload = null;
        const binding = document.getElementById(window.__lcr_page_review__).id + '_send';
        const api = window[window.__lcr_page_review__];
        const originalBinding = window[binding];
        const originalResolve = api.resolve;
        window.routeRaceOriginalBinding = originalBinding;
        window.routeRaceOriginalResolve = originalResolve;
        const heading = document.querySelector('#workspace-card h2');
        heading.textContent = 'From selected Beta';
        window[binding] = function(encoded) {
          const message = JSON.parse(encoded);
          if (message.action === 'context-settings') {
            window.routeRaceSettingsSeq = message.seq;
            history.pushState({}, '', '/interim');
            heading.textContent = 'From interim route';
          }
          if (message.action === 'capture') {
            window.routeRacePayload = message.payload.capture;
            history.pushState({}, '', '/beta');
            heading.textContent = 'From restored Beta';
          }
          return originalBinding(encoded);
        };
        api.resolve = function(seq, result) {
          if (seq === window.routeRaceSettingsSeq) {
            history.pushState({}, '', '/beta');
            heading.textContent = 'From restored Beta';
          }
          return originalResolve(seq, result);
        };
      }`);
      await mode("review");
      await click("document.querySelector('#workspace-card h2')");
      await until(
        `${b}.querySelector('.error')?.textContent.includes('The page changed during capture')`,
      );
      expect(await js("location.href")).toBe(expectedRoute);
      expect(await js("window.routeRacePayload")).toBeNull();
      expect(
        await js(
          `${b}.querySelector('iframe[title="New visual review note"]')`,
        ),
      ).toBeNull();
      expect(
        await js(`${b}.querySelector('.content button')?.textContent`),
      ).toBe("Retry capture");
      await js(`{
        const binding = document.getElementById(window.__lcr_page_review__).id + '_send';
        const api = window[window.__lcr_page_review__];
        if (window.routeRaceOriginalBinding) window[binding] = window.routeRaceOriginalBinding;
        if (window.routeRaceOriginalResolve) api.resolve = window.routeRaceOriginalResolve;
        history.pushState({}, '', '/beta');
      }`);
      await click(`${b}.querySelector('.content button')`);
      const routeRetryCapture = await capture();
      expect(routeRetryCapture.url).toBe(expectedRoute);
      expect(routeRetryCapture.element?.text).toBe("From restored Beta");
      const routeRetryHtml = await readContextPart(
        repoRoot,
        ".review/playground/feedback",
        routeRetryCapture.context!.id,
        "selected-html",
      );
      const selectedHtml = routeRetryHtml
        ? Buffer.from(routeRetryHtml.bytes).toString("utf8")
        : "";
      expect(selectedHtml).toContain("From restored Beta");
      expect(selectedHtml).not.toContain("From interim route");
      await js(`${b}.querySelector('[data-close]').click()`);

      await js(`{
        window.queuedCaptureIdentity = null;
        const binding = document.getElementById(window.__lcr_page_review__).id + '_send';
        const originalBinding = window[binding];
        window[binding] = function(encoded) {
          const message = JSON.parse(encoded);
          if (message.action !== 'capture') return originalBinding(encoded);
          window.queuedCaptureIdentity = message.payload.captureIdentity;
          const heading = document.querySelector('#workspace-card h2');
          history.pushState({}, '', '/interim');
          heading.textContent = 'From queued interim route';
          history.pushState({}, '', '/beta');
          heading.textContent = 'From queued restored route';
          window.setTimeout(() => {
            window[binding] = originalBinding;
            originalBinding(encoded);
          }, 50);
        };
      }`);
      await click("document.querySelector('#workspace-card h2')");
      await until(
        `${b}.querySelector('.error')?.textContent.includes('The page changed during capture')`,
      );
      expect(await js("location.href")).toBe(expectedRoute);
      expect(await js("window.queuedCaptureIdentity.url")).toBe(expectedRoute);
      expect(
        await js("Number.isSafeInteger(window.queuedCaptureIdentity.revision)"),
      ).toBe(true);
      expect(
        await js(
          `${b}.querySelector('iframe[title="New visual review note"]')`,
        ),
      ).toBeNull();

      await fetch(`${playground.feedbackUrl}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings.settings),
      });
    } finally {
      cdp?.close();
      await playground?.close();
      await rm(repoRoot, { recursive: true, force: true });
    }
  },
  60_000,
);
