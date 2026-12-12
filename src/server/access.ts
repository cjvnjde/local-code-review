/**
 * The loopback names a review is served under. The server binds 127.0.0.1 only, but a socket on
 * loopback is not proof of a loopback caller: a site whose name rebinds to 127.0.0.1 reaches the same
 * port with its own name in Host and, being same-origin to itself, sends JSON without a preflight.
 * Every request therefore has to name this server as it is reached locally.
 */
export const loopbackHosts = (port: number) => [
  `localhost:${port}`,
  `127.0.0.1:${port}`,
];

/** Origins of the review page itself, under either loopback name. */
export const loopbackOrigins = (port: number) =>
  loopbackHosts(port).map((host) => `http://${host}`);

/**
 * Whether a request was addressed to this server by a loopback name and, when a browser says where
 * it came from, came from a page this server serves. Requests without an Origin (navigation, media,
 * same-origin reads, command-line tools) pass on the Host check alone.
 */
export function loopbackRequest(request: Request, port: number): boolean {
  const host = request.headers.get("host");
  if (host === null || !loopbackHosts(port).includes(host)) return false;
  const origin = request.headers.get("origin");
  return origin === null || loopbackOrigins(port).includes(origin);
}

/**
 * Stricter than {@link loopbackRequest}: the URL, Host, and any Origin must all agree on the exact
 * loopback name. Kept for routes that expose evidence or change persistent settings.
 */
export function sameOriginRequest(request: Request, port: number): boolean {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return (
    url.protocol === "http:" &&
    loopbackHosts(port).includes(url.host) &&
    host === url.host &&
    (!origin || origin === url.origin)
  );
}

export const foreignRequest = (port: number) =>
  Response.json(
    { error: `Open the review from http://localhost:${port}.` },
    {
      status: 403,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
