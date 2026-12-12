import { readJsonRequest } from "../request.ts";
import {
  JSON_LIMITS,
  annotationRequestSchema,
  selectionRequestSchema,
  webDraftRequestSchema,
  webNoteRequestSchema,
  webOpenRequestSchema,
  webReviewRequestSchema,
} from "../request-schemas.ts";
import type { Call, Route } from "../router.ts";
import { reviewTarget, type RouteDeps } from "./support.ts";

/** Live-page capture: the attached browser, drafts in progress, and evidence on saved notes. */
export function webRoutes(deps: RouteDeps): Route[] {
  const { options } = deps;
  const notWeb = () =>
    options.web
      ? undefined
      : Response.json({ error: "This is not a web review." }, { status: 404 });
  /** Only reached through routes whose `unavailable` check has confirmed a web review. */
  const web = () => options.web!;
  /** Browser startup and capture own their bounded timeouts. */
  const unbounded = ({ request }: Call) => deps.server().timeout(request, 0);
  const missingDraft = () =>
    Response.json(
      { error: "That captured selection no longer exists." },
      { status: 404 },
    );

  return [
    // Drawing on a capture, either a draft still in the overlay or evidence on a saved note.
    {
      path: "/api/web/annotation",
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            annotationRequestSchema,
            JSON_LIMITS.annotation,
          );
          const { target, annotation } = payload;
          if (payload.draftId !== undefined) {
            if (
              !options.web ||
              options.web.draft(payload.draftId as string) === undefined
            )
              return missingDraft();
            return Response.json(
              await options.web.annotate({
                draftId: payload.draftId as string,
                target,
                annotation,
              }),
            );
          }
          const note = await options.session.annotateWebCapture(
            payload.id as string,
            target,
            annotation,
            reviewTarget(request, options.session),
          );
          if (!note?.web)
            return Response.json(
              { error: "That UI capture no longer exists." },
              { status: 404 },
            );
          options.hub.emit({ type: "review", file: options.session.file });
          return Response.json({ web: note.web });
        },
      },
    },
    {
      path: "/api/web/selection",
      json: ["POST"],
      methods: {
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            selectionRequestSchema,
            JSON_LIMITS.control,
          );
          if (typeof payload.draftId === "string") {
            if (
              !options.web ||
              options.web.draft(payload.draftId) === undefined
            )
              return missingDraft();
            return Response.json(
              await options.web.removeSelection({
                draftId: payload.draftId,
                index: payload.index,
                key: payload.key,
              }),
            );
          }
          const note = await options.session.removeWebSelection(
            payload.id as string,
            payload.index,
            payload.key,
            reviewTarget(request, options.session),
          );
          if (!note)
            return Response.json(
              { error: "That UI selection no longer exists." },
              { status: 404 },
            );
          options.hub.emit({ type: "review", file: options.session.file });
          return Response.json({ web: note.web ?? null });
        },
      },
    },
    {
      path: "/api/web",
      unavailable: notWeb,
      json: ["POST"],
      methods: {
        GET: () => Response.json(web().status()),
        POST: async (call) => {
          unbounded(call);
          await readJsonRequest(
            call.request,
            webOpenRequestSchema,
            JSON_LIMITS.control,
          );
          await web().open();
          return Response.json(web().status());
        },
      },
    },
    {
      path: "/api/web/draft",
      unavailable: notWeb,
      json: ["DELETE"],
      methods: {
        GET: async ({ url }) => {
          const noteId = url.searchParams.get("note");
          if (noteId !== null) {
            if (
              !(await options.session.read()).notes.some(
                (note) => note.id === noteId,
              )
            )
              return Response.json(
                { error: "That note no longer exists." },
                { status: 404 },
              );
            return Response.json(web().replyDraft(noteId));
          }
          const id = url.searchParams.get("id") ?? "";
          const draft = /^[a-zA-Z0-9_-]{1,128}$/.test(id)
            ? web().draft(id)
            : undefined;
          return draft !== undefined
            ? Response.json({ web: draft })
            : missingDraft();
        },
        DELETE: async (call) => {
          unbounded(call);
          const payload = await readJsonRequest(
            call.request,
            webDraftRequestSchema,
            JSON_LIMITS.control,
          );
          await web().discardDraft(payload.draftId);
          return Response.json({ ok: true });
        },
      },
    },
    {
      path: "/api/web/review",
      unavailable: notWeb,
      json: ["POST"],
      methods: {
        POST: async (call) => {
          unbounded(call);
          const payload = await readJsonRequest(
            call.request,
            webReviewRequestSchema,
            JSON_LIMITS.control,
          );
          await web().review(payload?.id);
          return Response.json({ ok: true });
        },
      },
    },
    {
      path: "/api/web/focus",
      unavailable: notWeb,
      json: ["POST"],
      methods: {
        POST: async (call) => {
          unbounded(call);
          const payload = await readJsonRequest(
            call.request,
            webNoteRequestSchema,
            JSON_LIMITS.control,
          );
          await web().focus(payload.id);
          return Response.json({ ok: true });
        },
      },
    },
    {
      path: "/api/web/capture",
      unavailable: notWeb,
      json: ["POST"],
      methods: {
        POST: async (call) => {
          unbounded(call);
          const payload = await readJsonRequest(
            call.request,
            webNoteRequestSchema,
            JSON_LIMITS.control,
          );
          return Response.json(await web().captureAfter(payload.id));
        },
      },
    },
  ];
}
