import { readJsonRequest } from "../request.ts";
import { JSON_LIMITS, queueRequestSchema } from "../request-schemas.ts";
import type { Route } from "../router.ts";
import { agentState, type RouteDeps } from "./support.ts";

/** The optional agent connection and its managed queue. */
export function agentRoutes({ options }: RouteDeps): Route[] {
  return [
    {
      path: "/api/agent",
      methods: {
        GET: async () => {
          await options.agent?.check?.();
          return Response.json(agentState(options));
        },
      },
    },
    {
      path: "/api/agent/queue",
      unavailable: () =>
        options.agent?.control
          ? undefined
          : Response.json(
              { error: "This connection has no managed execution lifecycle." },
              { status: 404 },
            ),
      json: ["POST"],
      methods: {
        GET: () => Response.json(agentState(options)),
        POST: async ({ request }) => {
          const payload = await readJsonRequest(
            request,
            queueRequestSchema,
            JSON_LIMITS.control,
          );
          // `unavailable` has confirmed this connection has a managed lifecycle.
          await options.agent!.control!(
            payload.action,
            payload.id,
            payload.option,
          );
          return Response.json(agentState(options));
        },
      },
    },
  ];
}
