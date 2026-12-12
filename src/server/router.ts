import {
  foreignRequest,
  loopbackRequest,
  sameOriginRequest,
} from "./access.ts";

export type Method = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";

export interface Call {
  request: Request;
  url: URL;
}

export type Handler = (call: Call) => Response | Promise<Response>;

/**
 * One API path and everything a request to it must satisfy before its handler runs. The checks are
 * declared rather than written into each handler, so adding a route cannot skip one of them.
 */
export interface Route {
  path: string;
  /** Also answers every path below `path/`, for routes that parse their own sub-paths. */
  prefix?: boolean;
  /**
   * Requires URL, Host, and Origin to name the same loopback host, on top of the loopback gate every
   * route has. The value is the error explaining a refusal.
   */
  sameOrigin?: string;
  /** A response for a feature this run does not have, given before methods are considered. */
  unavailable?: () => Response | undefined;
  /** Hands every method to a nested router once the access checks have passed. */
  all?: Handler;
  methods?: Partial<Record<Method, Handler>>;
  /**
   * Methods whose body must be JSON. Besides naming the format, a JSON body makes any cross-site
   * attempt a preflighted request, which this server never grants.
   */
  json?: readonly Method[];
}

export function isJsonRequest(request: Request): boolean {
  return (
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() === "application/json"
  );
}

export const methodNotAllowed = (allow: readonly string[]) =>
  new Response("method not allowed", {
    status: 405,
    headers: { allow: allow.join(", ") },
  });

/**
 * Dispatches by exact path, then by prefix. Every request passes the loopback gate first, whether or
 * not a route matches, so an unknown path tells a rebinding page nothing either.
 */
export function createRouter(routes: readonly Route[], port: () => number) {
  const exact = new Map<string, Route>();
  const prefixed: Route[] = [];
  for (const route of routes) {
    if (exact.has(route.path))
      throw new Error(`Route ${route.path} is declared twice.`);
    if (!route.all === !route.methods)
      throw new Error(`Route ${route.path} needs either all or methods.`);
    exact.set(route.path, route);
    if (route.prefix) prefixed.push(route);
  }
  return async function dispatch(request: Request): Promise<Response> {
    if (!loopbackRequest(request, port())) return foreignRequest(port());
    const url = new URL(request.url);
    const route =
      exact.get(url.pathname) ??
      prefixed.find((candidate) =>
        url.pathname.startsWith(`${candidate.path}/`),
      );
    if (!route) return new Response("not found", { status: 404 });
    if (route.sameOrigin !== undefined && !sameOriginRequest(request, port()))
      return Response.json({ error: route.sameOrigin }, { status: 403 });
    const unavailable = route.unavailable?.();
    if (unavailable) return unavailable;
    const call = { request, url };
    if (route.all) return route.all(call);
    const methods = route.methods ?? {};
    const handler = methods[request.method as Method];
    if (!handler) return methodNotAllowed(Object.keys(methods));
    if (
      route.json?.includes(request.method as Method) &&
      !isJsonRequest(request)
    )
      return Response.json({ error: "JSON body required." }, { status: 415 });
    return handler(call);
  };
}
