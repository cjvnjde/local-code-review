import { expect, test, type Locator, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_UI_SETTINGS } from "../../src/shared/settings.ts";

const FILE = "src/repro.ts";
let root = "";
let directory = "";
let binary = "";
let child: ChildProcess | null = null;
let url = "";

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: directory, encoding: "utf8" });

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Could not reserve a local port.");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function launch() {
  const port = await freePort();
  child = spawn(
    binary,
    ["--port", String(port), "--no-open", "--no-agent", "--context", "3"],
    {
      cwd: directory,
      env: { ...process.env, XDG_CONFIG_HOME: path.join(root, "config") },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(output || "No startup banner")),
      15_000,
    );
    child!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`lcr exited ${code}: ${output}`));
    });
    for (const stream of [child!.stdout, child!.stderr])
      stream!.on("data", (chunk) => {
        output += chunk.toString();
        const found = /http:\/\/localhost:\d+/.exec(output);
        if (found) {
          clearTimeout(timer);
          resolve(found[0]);
        }
      });
  });
}

async function stop() {
  if (!child || child.exitCode != null) return;
  await new Promise<void>((resolve) => {
    child!.once("exit", () => resolve());
    child!.kill("SIGTERM");
  });
  child = null;
}

async function setSettings(
  page: Page,
  settings: Partial<typeof DEFAULT_UI_SETTINGS>,
) {
  const response = await page.request.put(`${url}/api/settings`, {
    data: { ...DEFAULT_UI_SETTINGS, ...settings },
  });
  expect(response.ok()).toBe(true);
}

async function openDiff(page: Page, reviewMode = false) {
  await setSettings(page, { reviewMode });
  await page.goto(url);
  await page.getByRole("navigation").getByTitle(FILE, { exact: true }).click();
  const pane = page.getByRole("region", { name: "Code diff" });
  const cell = (line: number) =>
    pane.locator(
      `[data-file-path="${FILE}"] [data-row-key="n${line}"] [data-code-cell]`,
    );
  await expect(cell(60)).toBeVisible();
  return { pane, cell };
}

async function seedBookmarks(page: Page, lines: number[]) {
  const diff = await (await page.request.get(`${url}/api/diff`)).json();
  const scope = `${diff.repo}:${diff.id ? `#${diff.id}` : diff.range}`;
  const list = lines.map((line) => ({
    key: `${FILE}|n${line}`,
    file: FILE,
    a: `n${line}`,
    side: "new",
    line,
    text: `export const line${line} = ${line};`,
  }));
  await page.evaluate(
    ({ scope, list }) =>
      sessionStorage.setItem(
        "lcr:v2:bookmarks",
        JSON.stringify({ scope, list }),
      ),
    { scope, list },
  );
  await page.reload();
}

async function codePoint(cell: Locator, offset: number) {
  return cell.evaluate((element, start) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let left = start;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent!.length;
      if (left <= length) {
        const range = document.createRange();
        range.setStart(node, left);
        range.collapse(true);
        const rect = range.getBoundingClientRect();
        return { x: rect.x + 0.2, y: rect.y + rect.height / 2 };
      }
      left -= length;
    }
    throw new Error("No character position");
  }, offset);
}

async function selectAddedLine(page: Page, cell: Locator) {
  await cell.scrollIntoViewIfNeeded();
  const start = await codePoint(cell, 13);
  const end = await codePoint(cell, 19);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "lcr-diff-anchors-"));
  directory = path.join(root, "repo");
  await mkdir(path.join(directory, "src"), { recursive: true });
  binary = path.join(root, "lcr");
  execFileSync("bun", ["run", "scripts/build.ts", "--outfile", binary], {
    cwd: process.cwd(),
  });
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  const original = Array.from(
    { length: 25_050 },
    (_, index) => `export const line${index + 1} = ${index + 1};`,
  );
  await writeFile(path.join(directory, FILE), original.join("\n") + "\n");
  git("add", FILE);
  git("commit", "--quiet", "-m", "base");
  original[59] = 'export const line60 = "changed";';
  await writeFile(path.join(directory, FILE), original.join("\n") + "\n");
  await launch();
});

test.afterAll(async () => {
  await stop();
  if (root) await rm(root, { recursive: true, force: true });
});

test("selection follows its modified row after expanding context above it", async ({
  page,
}) => {
  const { pane, cell } = await openDiff(page, true);
  await selectAddedLine(page, cell(60));
  const add = pane
    .locator(`[data-file-path="${FILE}"] [data-row-key="n60"]`)
    .getByRole("button", {
      name: "Add comment on selection at line 60",
      exact: true,
    });
  await expect(add).toBeVisible();
  const before = Number(
    await cell(60).evaluate((element) =>
      Number(
        element.closest<HTMLElement>("[data-row-index]")!.dataset.rowIndex,
      ),
    ),
  );
  await pane.getByRole("button", { name: /Expand .* lines above/ }).click();
  await expect(cell(40)).toBeVisible();
  const after = Number(
    await cell(60).evaluate((element) =>
      Number(
        element.closest<HTMLElement>("[data-row-index]")!.dataset.rowIndex,
      ),
    ),
  );
  expect(after).toBeGreaterThan(before);
  await expect(add).toBeVisible();
  await add.click();

  const editor = page.locator("[data-review-editor]");
  await editor
    .getByRole("textbox", { name: "Note text", exact: true })
    .fill("This note stays on line 60.");
  await editor.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const review = await (await page.request.get(`${url}/api/review`)).json();
  expect(
    review.notes.find(
      (note: { body: string }) => note.body === "This note stays on line 60.",
    ),
  ).toMatchObject({
    file: FILE,
    start: 60,
    end: 60,
    side: "new",
    code: '+export const line60 = "changed";',
  });
});

test("a context conflict keeps the open draft and its displayed rows", async ({
  page,
}) => {
  const { pane, cell } = await openDiff(page, true);
  await selectAddedLine(page, cell(60));
  await pane
    .locator(`[data-file-path="${FILE}"] [data-row-key="n60"]`)
    .getByRole("button", {
      name: "Add comment on selection at line 60",
      exact: true,
    })
    .click();
  const editor = page.locator("[data-review-editor]");
  const input = editor.getByRole("textbox", { name: "Note text", exact: true });
  await input.fill("Keep this draft through a stale context response.");
  const diff = await (await page.request.get(`${url}/api/diff`)).json();
  const hash = diff.files.find(
    (file: { path: string }) => file.path === FILE,
  ).hash;
  let requestedHash = "";
  await page.route("**/api/context**", async (route) => {
    requestedHash =
      new URL(route.request().url()).searchParams.get("hash") ?? "";
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "The displayed diff changed. Retry." }),
    });
  });
  const scrollTop = await pane.evaluate((element) => element.scrollTop);
  await pane.getByRole("button", { name: /Expand .* lines above/ }).click();
  await expect(page.getByRole("alert")).toContainText("displayed diff changed");
  expect(requestedHash).toBe(hash);
  await expect(input).toHaveValue(
    "Keep this draft through a stale context response.",
  );
  await expect(cell(40)).toHaveCount(0);
  expect(await pane.evaluate((element) => element.scrollTop)).toBe(scrollTop);
});

test("bookmarks reveal unchanged leading and trailing context after reload", async ({
  page,
}) => {
  const { pane, cell } = await openDiff(page);
  await pane.getByRole("button", { name: /Expand .* lines above/ }).click();
  await expect(cell(40)).toBeVisible();
  await pane
    .locator(`[data-file-path="${FILE}"] [data-row-key="n40"]`)
    .getByRole("button", { name: "Bookmark line 40", exact: true })
    .click();
  await expect(cell(68)).toHaveCount(0);
  const trailingExpansion = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/context",
  );
  await pane.getByRole("button", { name: /Expand .* lines below/ }).click();
  await trailingExpansion;
  await expect(cell(68)).toBeVisible();
  await pane
    .locator(`[data-file-path="${FILE}"] [data-row-key="n68"]`)
    .getByRole("button", { name: "Bookmark line 68", exact: true })
    .click();

  const sidebar = page.getByRole("complementary", { name: "Review notes" });
  const tab = sidebar.getByRole("tab", { name: "Bookmarks · 2", exact: true });
  await tab.click();
  const bookmarks = sidebar.getByRole("tabpanel", {
    name: "Bookmarks · 2",
    exact: true,
  });
  await expect(
    bookmarks.getByRole("button", { name: "repro.ts:40", exact: true }),
  ).toBeVisible();
  await expect(
    bookmarks.getByRole("button", { name: "repro.ts:68", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await bookmarks
    .getByRole("button", { name: "repro.ts:40", exact: true })
    .click();
  await expect(cell(40)).toBeInViewport();
  await bookmarks
    .getByRole("button", { name: "repro.ts:68", exact: true })
    .click();
  await expect(cell(68)).toBeInViewport();
});

test("latest deep bookmark jump reveals only a bounded target window", async ({
  page,
}) => {
  const { cell } = await openDiff(page);
  await seedBookmarks(page, [21_000, 25_000]);

  const sidebar = page.getByRole("complementary", { name: "Review notes" });
  await sidebar
    .getByRole("tab", { name: "Bookmarks · 2", exact: true })
    .click();
  const bookmarks = sidebar.getByRole("tabpanel", {
    name: "Bookmarks · 2",
    exact: true,
  });
  const first = bookmarks.getByRole("button", {
    name: "repro.ts:21000",
    exact: true,
  });
  const latest = bookmarks.getByRole("button", {
    name: "repro.ts:25000",
    exact: true,
  });

  const requests: { start: number; end: number }[] = [];
  let resolveFirst!: (request: { start: number; end: number }) => void;
  let resolveLatest!: (request: { start: number; end: number }) => void;
  let releaseFirst!: () => void;
  let finishFirst!: () => void;
  const firstRequest = new Promise<{ start: number; end: number }>(
    (resolve) => (resolveFirst = resolve),
  );
  const latestRequest = new Promise<{ start: number; end: number }>(
    (resolve) => (resolveLatest = resolve),
  );
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const firstFinished = new Promise<void>((resolve) => (finishFirst = resolve));
  await page.route("**/api/context**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const request = {
      start: Number(params.get("start")),
      end: Number(params.get("end")),
    };
    const ordinal = requests.push(request);
    if (ordinal === 1) {
      resolveFirst(request);
      await firstGate;
    } else if (ordinal === 2) resolveLatest(request);
    await route.continue();
    if (ordinal === 1) finishFirst();
  });

  await first.click();
  const firstWindow = await firstRequest;
  await latest.click();
  const latestWindow = await latestRequest;
  for (const [window, line] of [
    [firstWindow, 21_000],
    [latestWindow, 25_000],
  ] as const) {
    expect(window.start).toBeGreaterThan(20_000);
    expect(window.start).toBeLessThanOrEqual(line);
    expect(window.end).toBeGreaterThanOrEqual(line);
    expect(window.end - window.start + 1).toBeLessThan(20_000);
  }

  await expect(cell(25_000)).toBeInViewport();
  releaseFirst();
  await firstFinished;
  await expect(cell(25_000)).toBeInViewport();
});

test("a late manual expansion cannot duplicate rows added by a bookmark jump", async ({
  page,
}) => {
  const { pane, cell } = await openDiff(page, true);
  await seedBookmarks(page, [40]);
  await selectAddedLine(page, cell(60));
  await pane
    .locator(`[data-file-path="${FILE}"] [data-row-key="n60"]`)
    .getByRole("button", {
      name: "Add comment on selection at line 60",
      exact: true,
    })
    .click();
  const editor = page.locator("[data-review-editor]");
  const input = editor.getByRole("textbox", { name: "Note text", exact: true });
  await input.fill("Keep this draft while context requests overlap.");

  const requests: { start: number; end: number }[] = [];
  let resolveManual!: (request: { start: number; end: number }) => void;
  let resolveBookmark!: (request: { start: number; end: number }) => void;
  let releaseManual!: () => void;
  let manualFinished!: () => void;
  let bookmarkFinished!: () => void;
  const manualRequest = new Promise<{ start: number; end: number }>(
    (resolve) => (resolveManual = resolve),
  );
  const bookmarkRequest = new Promise<{ start: number; end: number }>(
    (resolve) => (resolveBookmark = resolve),
  );
  const manualGate = new Promise<void>((resolve) => (releaseManual = resolve));
  const manualResponse = new Promise<void>(
    (resolve) => (manualFinished = resolve),
  );
  const bookmarkResponse = new Promise<void>(
    (resolve) => (bookmarkFinished = resolve),
  );
  await page.route("**/api/context**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const range = {
      start: Number(params.get("start")),
      end: Number(params.get("end")),
    };
    const ordinal = requests.push(range);
    if (ordinal === 1) {
      resolveManual(range);
      await manualGate;
    } else if (ordinal === 2) resolveBookmark(range);
    await route.continue();
    if (ordinal === 1) manualFinished();
    if (ordinal === 2) bookmarkFinished();
  });

  await pane.getByRole("button", { name: /Expand .* lines above/ }).click();
  const manualRange = await manualRequest;
  expect(manualRange).toEqual({ start: 37, end: 56 });

  const sidebar = page.getByRole("complementary", { name: "Review notes" });
  await sidebar
    .getByRole("tab", { name: "Bookmarks · 1", exact: true })
    .click();
  await sidebar
    .getByRole("tabpanel", { name: "Bookmarks · 1", exact: true })
    .getByRole("button", { name: "repro.ts:40", exact: true })
    .click();
  const bookmarkRange = await bookmarkRequest;
  expect(bookmarkRange).toEqual({ start: 20, end: 56 });
  expect(manualRange.start).toBeLessThanOrEqual(bookmarkRange.end);
  expect(manualRange.end).toBeGreaterThanOrEqual(bookmarkRange.start);
  await bookmarkResponse;
  await expect(cell(40)).toBeInViewport();
  const bookmarkScrollTop = await pane.evaluate((element) => element.scrollTop);

  releaseManual();
  await manualResponse;
  await expect(input).toHaveValue(
    "Keep this draft while context requests overlap.",
  );
  await expect(cell(40)).toBeInViewport();
  expect(await pane.evaluate((element) => element.scrollTop)).toBe(
    bookmarkScrollTop,
  );

  await pane.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollTop - 26 * 20);
  });
  await expect(cell(37)).toBeVisible();
  await expect(
    pane.locator(`[data-file-path="${FILE}"] [data-row-key="n37"]`),
  ).toHaveCount(1);
});
