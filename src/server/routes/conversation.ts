import type { Server } from "bun";
import path from "node:path";
import type { ServerOptions } from "../http.ts";
import type { ReviewNote } from "../../review/thread.ts";
import { readJsonRequest } from "../request.ts";
import {
  JSON_LIMITS,
  importRequestSchema,
  noteRequestSchema,
  replyRequestSchema,
  reviewRequestSchema,
  submitRequestSchema,
} from "../request-schemas.ts";
import type { Call, Route } from "../router.ts";
import { agentState, plural, reviewTarget, type RouteDeps } from "./support.ts";

/** The review file and its threads: reading, saving, replying, switching, and the live stream. */
export function conversationRoutes(deps: RouteDeps): Route[] {
  const { options, prefs } = deps;

  // The reviewer's side of a thread: sent or rewritten. A message is named by the stamp in its
  // marker, which is what a rewrite keeps and what a withdrawal is asked for by.
  async function writeReply({ request }: Call) {
    const payload = await readJsonRequest(
      request,
      replyRequestSchema,
      JSON_LIMITS.reply,
    );
    const { id } = payload;
    const at = payload.at ?? "";
    const body = payload.body.trim();
    if (request.method === "PUT" && !at) {
      return Response.json(
        { error: "A message stamp is required." },
        { status: 400 },
      );
    }
    const target = reviewTarget(request, options.session);
    const review = path.basename(target);
    const note =
      request.method === "POST"
        ? await options.session.reply(id, body, review)
        : await options.session.editReply(id, at, body, review);
    if (!note)
      return Response.json({ error: missing(request.method) }, { status: 404 });
    console.log(
      `\n  ${request.method === "POST" ? "replied" : "reworded a reply"} on ${note.key} in ${target}\n`,
    );
    options.hub.emit({ type: "review", file: review });
    const delivery =
      !prefs.settings.aiAnswers || payload.ask === false
        ? undefined
        : await options.agent?.publish(review, [note]);
    return Response.json({
      file: target,
      note,
      ...agentState(options),
      ...(delivery ? { delivery } : {}),
    });
  }

  return [
    {
      path: "/api/events",
      methods: {
        GET: ({ request }) => events(options, request, deps.server()),
      },
    },
    {
      path: "/api/review",
      json: ["PUT"],
      methods: {
        GET: async () => {
          // Statuses ride along: a reply and the verdict it explains are written in the same pass,
          // so the page must not have to ask for the diff again to see one of them.
          const [{ file, doc }, statuses] = await Promise.all([
            options.session.snapshot(),
            options.getStatuses(),
          ]);
          return Response.json({
            file,
            notes: doc.notes,
            statuses,
            ...agentState(options),
          });
        },
        // Starting fresh only forgets which file we were in; the old one stays on disk as history.
        DELETE: async () => {
          const previous = options.session.shownFile;
          // Queued behind any save in flight, so its tail cannot write into the file just left.
          await options.session.run(async () => options.session.startFresh());
          console.log(
            `\n  new review started${previous ? `; ${previous} left as it is` : ""}\n`,
          );
          options.hub.emit({ type: "review", file: "" });
          return Response.json({ file: "", previous });
        },
        // Reopens an earlier review: the conversation moves into that file, notes and threads and all.
        PUT: async ({ request }) => {
          const { file } = await readJsonRequest(
            request,
            reviewRequestSchema,
            JSON_LIMITS.control,
          );
          // Queued behind any save in flight, so its tail cannot write into the file just left.
          const opened = await options.session.run(() =>
            options.session.adoptFile(file),
          );
          if (!opened)
            return Response.json(
              { error: "That review file does not exist." },
              { status: 404 },
            );
          console.log(`\n  reopened ${options.session.shownFile}\n`);
          options.hub.emit({ type: "review", file: options.session.file });
          return Response.json({ file: options.session.shownFile });
        },
      },
    },
    {
      path: "/api/reply",
      json: ["POST", "PUT"],
      methods: {
        POST: writeReply,
        PUT: writeReply,
        DELETE: async ({ request, url }) => {
          const id = url.searchParams.get("id") ?? "";
          const at = url.searchParams.get("at") ?? "";
          if (!id || !at) {
            return Response.json(
              { error: "A note id and a message stamp are required." },
              { status: 400 },
            );
          }
          const target = reviewTarget(request, options.session);
          const review = path.basename(target);
          const note = await options.session.dropReply(id, at, review);
          if (!note)
            return Response.json(
              { error: missing(request.method) },
              { status: 404 },
            );
          await options.agent?.revise?.(review, note);
          console.log(`\n  took a reply back on ${note.key} in ${target}\n`);
          options.hub.emit({ type: "review", file: review });
          return Response.json({ file: target, note });
        },
      },
    },
    {
      path: "/api/note",
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            noteRequestSchema,
            JSON_LIMITS.note,
          );
          const { comment } = payload;
          const { file, changed, removed } = await options.session.save(
            { comments: [comment] },
            payload?.replace === true,
            payload.preserveTriage === true,
            reviewTarget(request, options.session),
          );
          for (const old of removed) await options.agent?.withdraw?.(old);
          const review = path.basename(file);
          const notify = changed.length
            ? changed
            : payload?.retry
              ? [await options.session.readNote(review, comment.id)].filter(
                  (note): note is ReviewNote => !!note,
                )
              : [];
          const delivery =
            !prefs.settings.aiAnswers || payload?.ask === false
              ? undefined
              : await options.agent?.publish(review, notify);
          options.hub.emit({ type: "review", file: review });
          return Response.json({
            file,
            id: comment.id,
            ...agentState(options),
            ...(delivery ? { delivery } : {}),
          });
        },
        DELETE: async ({ request, url }) => {
          // Many ids in one request: clearing the page is one withdrawal, not one per note.
          const ids = url.searchParams.getAll("id").filter((id) => id);
          if (!ids.length)
            return Response.json(
              { error: "A note id is required." },
              { status: 400 },
            );
          const review = path.basename(reviewTarget(request, options.session));
          const removed = await options.session.remove(ids, review);
          if (removed) await options.agent?.withdraw?.(review, ids);
          if (removed) options.hub.emit({ type: "review", file: review });
          return Response.json({ removed });
        },
      },
    },
    {
      path: "/api/submit",
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            submitRequestSchema,
            JSON_LIMITS.submission,
          );
          const submission = { comments: payload.comments };
          const { file, removed, changed } = await options.session.save(
            submission,
            payload.replace === true,
            false,
            reviewTarget(request, options.session),
          );
          console.log(
            `\n  saved ${file}  (${submission.comments.length} notes)`,
          );
          if (removed.length)
            console.log(
              `  replaced ${plural(removed.length, "earlier review file")}`,
            );
          if (!options.agent)
            console.log(
              `  next: ask the agent to "address the notes in ${file}"\n`,
            );
          options.hub.emit({ type: "review", file: options.session.file });
          for (const old of removed) await options.agent?.withdraw?.(old);
          const delivery = prefs.settings.aiAnswers
            ? await options.agent?.publish(path.basename(file), changed)
            : undefined;
          return Response.json({
            file,
            count: submission.comments.length,
            removed,
            ...agentState(options),
            ...(delivery ? { delivery } : {}),
          });
        },
      },
    },
    {
      path: "/api/ghosts",
      methods: {
        GET: async () => Response.json({ ghosts: await options.getGhosts() }),
      },
    },
    {
      path: "/api/import",
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            importRequestSchema,
            JSON_LIMITS.note,
          );
          const {
            from: { file, id },
            comment,
          } = payload;
          const note = await options.importNote(
            { file, id },
            comment,
            reviewTarget(request, options.session),
          );
          if (!note) {
            return Response.json(
              { error: "That note is no longer in its review file." },
              { status: 404 },
            );
          }
          console.log(
            `\n  continued ${note.key} from ${file} in ${options.session.shownFile}\n`,
          );
          options.hub.emit({ type: "review", file: options.session.file });
          return Response.json({ file: options.session.shownFile, note });
        },
      },
    },
    {
      path: "/api/reviews",
      methods: {
        GET: async () =>
          Response.json({
            dir: options.outDir,
            reviews: await options.describeReviews(),
            session: options.session.file,
          }),
        DELETE: async () => {
          // Queued behind any save in flight: deleting mid-save would let its write resurrect
          // the file while the session had already forgotten it.
          const removed = await options.session.run(async () => {
            const names = await options.deleteReviews();
            // The conversation went with them, so the next save opens a new one.
            options.session.startFresh();
            return names;
          });
          for (const old of removed) await options.agent?.withdraw?.(old);
          console.log(
            `\n  deleted ${plural(removed.length, "review file")} from ${options.outDir}/\n`,
          );
          options.hub.emit({ type: "review", file: "" });
          return Response.json({ removed });
        },
      },
    },
  ];
}

/** Why a thread could not be written to: the note is not in the file, or the message is not yours. */
function missing(method: string): string {
  return method === "POST"
    ? "That note is not in the review file yet. Save the review first."
    : "That message is not one of yours in the review file any more.";
}

/**
 * The page's live connection. Events say only that something moved; the page fetches the new state
 * itself, so a dropped or repeated event costs a fetch rather than correctness.
 */
function events(
  options: ServerOptions,
  request: Request,
  server: Server<undefined>,
): Response {
  // A quiet review is the normal case, and a connection that sends nothing reads to the runtime as
  // idle: left at the ten-second default it would be cut and reopened all day, and the heartbeat
  // that is meant to hold it open would never arrive in time. Only this route waits on the reviewer,
  // so only this route drops the limit.
  server.timeout(request, 0);
  const encoder = new TextEncoder();
  let detach: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const send = (chunk: string) => controller.enqueue(encoder.encode(chunk));
      send(
        `data: ${JSON.stringify({ type: "hello", file: options.session.shownFile })}\n\n`,
      );
      detach = options.hub.add(send);
      request.signal.addEventListener("abort", () => {
        detach?.();
        detach = null;
        try {
          controller.close();
        } catch {
          // Already closed by the runtime when the page went away.
        }
      });
    },
    cancel() {
      detach?.();
      detach = null;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    },
  });
}
