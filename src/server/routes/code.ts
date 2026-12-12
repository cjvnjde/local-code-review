import { mediaType } from "../../git/blob.ts";
import { currentBranch } from "../../git/commands.ts";
import { ATTACH_MAX_BYTES, attachRef } from "../../review/attach.ts";
import type { ServerOptions } from "../http.ts";
import { readJsonRequest } from "../request.ts";
import { JSON_LIMITS, openFileRequestSchema } from "../request-schemas.ts";
import { responseBytes } from "../response-bytes.ts";
import type { Call, Route } from "../router.ts";
import { agentState, repoId, type RouteDeps } from "./support.ts";

/** The diff and what hangs off it: context rows, media sides, attachments, and opening a file. */
export function codeRoutes(deps: RouteDeps): Route[] {
  const { options } = deps;
  return [
    {
      path: "/api/diff",
      methods: {
        GET: async ({ request }) => {
          // Git and per-file syntax highlighting can outlast Bun's idle timeout.
          deps.server().timeout(request, 0);
          const [files, statuses, branch] = await Promise.all([
            options.getDiff(),
            options.getStatuses(),
            currentBranch(options.repoRoot),
          ]);
          return Response.json({
            repo: repoId(options.repoRoot),
            range: options.range,
            branch,
            id: options.reviewId,
            context: options.context,
            treeSitterEnabled: options.treeSitter?.enabled ?? false,
            ...(options.web ? { web: options.web.status() } : {}),
            files,
            statuses,
            ...agentState(options),
          });
        },
      },
    },
    {
      path: "/api/context",
      methods: {
        GET: async ({ url }) => {
          const path = url.searchParams.get("path") ?? "";
          const start = Number(url.searchParams.get("start"));
          const end = Number(url.searchParams.get("end"));
          if (
            !path ||
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < 1 ||
            end < start
          ) {
            return Response.json(
              { error: "A path and an ascending line range are required." },
              { status: 400 },
            );
          }
          return Response.json({
            rows: await options.getContext(path, start, end),
          });
        },
      },
    },
    {
      path: "/api/blob",
      methods: {
        GET: (call) => blob(options, call),
        HEAD: (call) => blob(options, call),
      },
    },
    {
      path: "/api/attach",
      sameOrigin: "Attach files from the review origin.",
      methods: { POST: ({ request }) => attach(options, request) },
    },
    {
      path: "/api/attachment",
      methods: {
        GET: (call) => attachment(options, call),
        HEAD: (call) => attachment(options, call),
      },
    },
    {
      path: "/api/open-file",
      // A JSON body makes this a preflighted cross-origin request: another page cannot turn the
      // configurable executable into a local launcher, while this loopback page needs no CORS.
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            openFileRequestSchema,
            JSON_LIMITS.control,
          );
          const path = payload.path;
          const editor = payload.editor?.trim() ?? "";
          const file = (await options.getDiff()).find(
            (entry) => entry.path === path,
          );
          if (!file)
            return Response.json(
              { error: "That file is not in this diff." },
              { status: 404 },
            );
          if (!(await options.openFile(path, editor))) {
            return Response.json(
              { error: "The configured editor could not open that file." },
              { status: 500 },
            );
          }
          console.log(
            `\n  opened ${path} with ${editor || "the system default"}\n`,
          );
          return Response.json({ opened: path });
        },
      },
    },
  ];
}

/**
 * One side of one image or recording, straight out of the repository. The diff is what says which
 * files exist to be asked for — a path it does not list is not served, whatever it points at — and
 * file status says which of its two sides exists. A side before an addition or after a deletion
 * answers 404 rather than an empty media file.
 *
 * A diff refresh redraws every file, so the same media is asked for again and again; the file's own
 * hash is its ETag, which turns all but the first of those into a 304 and keeps media from reloading
 * on every repaint.
 */
async function blob(
  options: ServerOptions,
  { request, url }: Call,
): Promise<Response> {
  const wanted = url.searchParams.get("path") ?? "";
  const side = url.searchParams.get("side") === "old" ? "old" : "new";
  const file = (await options.getDiff()).find((entry) => entry.path === wanted);
  if (!file)
    return Response.json(
      { error: "That file is not in this diff." },
      { status: 404 },
    );
  // A rename moved the file, so its old side is still under the name it had then.
  const from = side === "old" ? (file.from ?? file.path) : file.path;
  const type = mediaType(from);
  if (!type)
    return Response.json(
      { error: "That file is not supported media." },
      { status: 415 },
    );
  if (side === "old" ? file.status === "added" : file.status === "deleted") {
    return Response.json(
      { error: `The ${side} side has no such file.` },
      { status: 404 },
    );
  }
  const tag = `"${file.hash}-${side}"`;
  if (request.headers.get("if-none-match") === tag) {
    return new Response(null, {
      status: 304,
      headers: { etag: tag, "cache-control": "no-cache" },
    });
  }
  const bytes = await options.readBlob(side, from);
  if (!bytes)
    return Response.json(
      { error: "That file could not be read." },
      { status: 404 },
    );
  return new Response(request.method === "HEAD" ? null : responseBytes(bytes), {
    headers: {
      "content-type": type,
      "content-length": String(bytes.byteLength),
      etag: tag,
      "cache-control": "no-cache",
      // Only ever rendered as inert media; this policy also protects a file opened in its own tab.
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Uploads raw attachment bytes before the note itself is saved. */
async function attach(
  options: ServerOptions,
  request: Request,
): Promise<Response> {
  const type = request.headers.get("content-type") ?? "";
  let filename: string;
  try {
    filename = decodeURIComponent(
      request.headers.get("x-attachment-name") ?? "attachment",
    );
  } catch {
    return Response.json(
      { error: "Invalid attachment filename." },
      { status: 400 },
    );
  }
  if (Number(request.headers.get("content-length")) > ATTACH_MAX_BYTES)
    return Response.json(
      { error: "That file exceeds the 12 MiB attachment limit." },
      { status: 413 },
    );
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ATTACH_MAX_BYTES) {
          await reader.cancel();
          return Response.json(
            { error: "That file exceeds the 12 MiB attachment limit." },
            { status: 413 },
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const name = await options.saveAttachment(bytes, type, filename);
  if (!name)
    return Response.json(
      { error: "That file could not be kept." },
      { status: 415 },
    );
  console.log(`\n  attached ${attachRef(name)} in ${options.outDir}/\n`);
  return Response.json({ name, ref: attachRef(name) });
}

/**
 * Uploaded hash names are immutable. Agent pictures have descriptive names and may change, so their
 * ETags come from their bytes and each request revalidates rather than keeping stale pixels forever.
 */
async function attachment(
  options: ServerOptions,
  { request, url }: Call,
): Promise<Response> {
  const ref = url.searchParams.get("ref");
  const name =
    ref == null
      ? (url.searchParams.get("name") ?? "")
      : /^(?:images\/|assets\/)/.test(ref)
        ? ref
        : `./${ref}`;
  const immutable =
    ref == null &&
    /^[a-f0-9]{16}\.(?:png|jpg|gif|webp|avif|bmp|svg|apng)$/.test(name);
  let tag = `"${name}"`;
  // Only uploaded, content-addressed pictures can answer without re-reading their bytes.
  if (immutable && request.headers.get("if-none-match") === tag) {
    return new Response(null, { status: 304, headers: { etag: tag } });
  }
  const found = await options.readAttachment(name);
  if (!found)
    return Response.json({ error: "No such attachment." }, { status: 404 });
  if (!immutable)
    tag = `"${new Bun.CryptoHasher("sha256").update(found.bytes).digest("hex")}"`;
  if (request.headers.get("if-none-match") === tag) {
    return new Response(null, {
      status: 304,
      headers: { etag: tag, "cache-control": "no-cache" },
    });
  }
  const download =
    url.searchParams.has("download") ||
    !/^image\/(?:png|jpeg|gif|webp|avif|bmp|apng|x-icon|vnd\.microsoft\.icon)$/i.test(
      found.type,
    );
  const filename =
    name
      .split("/")
      .pop()!
      .replace(/^[a-f0-9]{16}-/, "")
      .replace(/[^A-Za-z0-9._-]/g, "_") || "attachment";
  return new Response(
    request.method === "HEAD" ? null : responseBytes(found.bytes),
    {
      headers: {
        // SVG decoding needs its image MIME; attachment disposition still prevents active navigation.
        "content-type":
          found.type === "image/svg+xml"
            ? found.type
            : download
              ? "application/octet-stream"
              : found.type,
        ...(download
          ? { "content-disposition": `attachment; filename="${filename}"` }
          : {}),
        "content-length": String(found.bytes.byteLength),
        etag: tag,
        "cache-control": immutable
          ? "public, max-age=31536000, immutable"
          : "no-cache",
        // Uploads never receive script execution, including SVG images opened directly.
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
