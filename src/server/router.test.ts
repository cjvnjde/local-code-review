import { describe, expect, test } from "bun:test";
import { createRouter, type Route } from "./router.ts";

const PORT = 7777;
const call = (
  path: string,
  init: RequestInit & { host?: string } = {},
): Request => {
  const headers = new Headers(init.headers);
  headers.set("host", init.host ?? `127.0.0.1:${PORT}`);
  return new Request(`http://${init.host ?? `127.0.0.1:${PORT}`}${path}`, {
    ...init,
    headers,
  });
};
const ok = (label: string) => () => new Response(label);

describe("createRouter", () => {
  const seen: string[] = [];
  const routes: Route[] = [
    {
      path: "/api/items",
      json: ["POST"],
      methods: { GET: ok("list"), POST: ok("create") },
    },
    {
      path: "/api/strict",
      sameOrigin: "Use the review page.",
      unavailable: () => {
        seen.push("unavailable");
        return undefined;
      },
      methods: { GET: ok("strict") },
    },
    {
      path: "/api/off",
      unavailable: () => new Response("off", { status: 503 }),
      methods: { GET: ok("never") },
    },
    {
      path: "/api/tree",
      prefix: true,
      all: ({ url }) => new Response(url.pathname),
    },
  ];
  const dispatch = createRouter(routes, () => PORT);

  test("answers declared methods and lists them when another is used", async () => {
    expect(await (await dispatch(call("/api/items"))).text()).toBe("list");
    const refused = await dispatch(call("/api/items", { method: "DELETE" }));
    expect(refused.status).toBe(405);
    expect(refused.headers.get("allow")).toBe("GET, POST");
  });

  test("requires JSON only on the methods that declare it", async () => {
    const plain = await dispatch(
      call("/api/items", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      }),
    );
    expect(plain.status).toBe(415);
    const json = await dispatch(
      call("/api/items", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: "{}",
      }),
    );
    expect(await json.text()).toBe("create");
  });

  test("checks the loopback gate before matching, so unknown paths are refused too", async () => {
    for (const path of ["/api/items", "/api/nowhere"])
      expect(
        (await dispatch(call(path, { host: `evil.example:${PORT}` }))).status,
      ).toBe(403);
    expect((await dispatch(call("/api/nowhere"))).status).toBe(404);
  });

  test("checks the strict origin before availability", async () => {
    seen.length = 0;
    const refused = await dispatch(
      call("/api/strict", {
        headers: { origin: `http://localhost:${PORT}` },
      }),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Use the review page." });
    expect(seen).toEqual([]);
    expect(await (await dispatch(call("/api/strict"))).text()).toBe("strict");
    expect(seen).toEqual(["unavailable"]);
  });

  test("lets an unavailable feature answer before method checks", async () => {
    const response = await dispatch(call("/api/off", { method: "PUT" }));
    expect(response.status).toBe(503);
  });

  test("hands a prefix route its exact path and sub-paths, but not look-alike paths", async () => {
    expect(await (await dispatch(call("/api/tree"))).text()).toBe("/api/tree");
    expect(await (await dispatch(call("/api/tree/a/b"))).text()).toBe(
      "/api/tree/a/b",
    );
    expect((await dispatch(call("/api/treehouse"))).status).toBe(404);
  });

  test("refuses ambiguous tables when built", () => {
    expect(() =>
      createRouter(
        [
          { path: "/a", methods: { GET: ok("a") } },
          { path: "/a", methods: { GET: ok("b") } },
        ],
        () => PORT,
      ),
    ).toThrow("declared twice");
    expect(() =>
      createRouter([{ path: "/a", all: ok("a"), methods: {} }], () => PORT),
    ).toThrow("either all or methods");
  });
});
