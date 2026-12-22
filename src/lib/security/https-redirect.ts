import { resolveHostRedirect, resolveRequestHostname } from "@/src/lib/site-routing";

type HeaderReader = { get(name: string): string | null };
type Visit = { method: string; headers: HeaderReader; nextUrl: { hostname: string; pathname: string; search: string } };
type Origins = { appUrl: string; adminUrl: string; publicSiteUrl: string };

const HEALTH_PATH = "/api/health";

/**
 * Whether the visitor reached Cloudflare over plain HTTP. Cloudflare alone
 * knows, and says so in CF-Visitor ({"scheme":"http"}), replacing any value the
 * visitor sent. X-Forwarded-Proto must not be used instead: Traefik, between
 * Cloudflare and this app, writes "http" there for everyone, so a redirect
 * based on it would never end.
 */
function cameOverHttp(headers: HeaderReader): boolean {
  const value = headers.get("cf-visitor");
  if (!value) return false;
  try {
    const visitor: unknown = JSON.parse(value);
    return typeof visitor === "object" && visitor !== null && "scheme" in visitor && visitor.scheme === "http";
  } catch {
    return false;
  }
}

/**
 * The https address for a page someone asked for over http, or null to carry
 * on. Only GET and HEAD can be repeated safely, and health checks keep
 * answering in place. The address is built from the configured origin with the
 * same host, never from the request, so it cannot point anywhere else, and a
 * site that itself runs on http (local development) is left alone. A page that
 * also has to move to another host is left to the proxy's host redirect, which
 * ends on https too: one hop, not two.
 */
export function httpsAddress(request: Visit, origins: () => Origins): URL | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!cameOverHttp(request.headers)) return null;
  const { hostname, pathname, search } = request.nextUrl;
  if (pathname === HEALTH_PATH || pathname.startsWith(`${HEALTH_PATH}/`)) return null;

  const { appUrl, adminUrl, publicSiteUrl } = origins();
  const host = resolveRequestHostname(request.headers, hostname).toLowerCase().replace(/:\d+$/, "");
  const origin = [publicSiteUrl, appUrl, adminUrl].map((url) => new URL(url)).find((url) => url.protocol === "https:" && url.hostname === host);
  if (!origin || resolveHostRedirect(host, pathname, new URL(adminUrl).host)) return null;

  // Set piece by piece: resolving a path such as "//example.com" against the
  // origin would leave the origin.
  const address = new URL(origin.origin);
  address.pathname = pathname;
  address.search = search;
  return address;
}
