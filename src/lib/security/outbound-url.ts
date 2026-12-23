/**
 * Guard for tenant-supplied URLs the *server* will call (lead webhooks,
 * tracked-link conversion callbacks).
 *
 * Without this a workspace member can point a webhook at the host's own network -
 * cloud metadata (169.254.169.254), the compose-internal `postgres`/`valkey` hosts,
 * or the app's own API - and make the server issue POSTs there on their behalf.
 *
 * `isSafeOutboundUrl` performs the cheap syntax/literal-address check used while
 * saving definitions. `resolveSafeOutboundTarget` is the mandatory send-time
 * check: it resolves every A/AAAA answer and rejects the destination if any answer
 * can reach a non-public network. `postJsonToSafeOutboundTarget` additionally
 * pins the connection to the validated addresses and never follows redirects.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";

const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

function isBlockedIpv4(hostname: string): boolean | undefined {
  const parts = hostname.split(".");
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet))) return undefined;
  // Every label is numeric, so this is an IPv4 literal - possibly an
  // abbreviated one resolvers re-expand ("127.1" style padding). Only a
  // well-formed quad can be classified against the blocklist; reject the
  // rest rather than let them through as DNS hostnames.
  if (parts.length !== 4 || octets.some((octet) => octet > 255)) return true;

  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, includes cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/**
 * Expands an IPv6 literal (optionally ending in a dotted quad) into its eight
 * 16-bit groups, or returns null when the text is not a valid IPv6 literal.
 */
function parseIpv6(address: string): number[] | null {
  let text = address;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const octets = dotted[2]!.split(".").map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    tail.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (value: string) => (value ? value.split(":") : []).map((group) =>
    /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN);
  const head = parseGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  if ([...head, ...rest].some((group) => Number.isNaN(group))) return null;
  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 1) return explicit === 8 ? [...head, ...tail] : null;
  if (explicit > 7) return null;
  return [...head, ...new Array<number>(8 - explicit).fill(0), ...rest, ...tail];
}

function embeddedIpv4(high: number, low: number): string {
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
}

function isBlockedIpv6(hostname: string): boolean | undefined {
  if (!hostname.includes(":")) return undefined;
  const groups = parseIpv6(hostname.toLowerCase());
  // Contains a colon but is not a valid IPv6 literal: never a usable host.
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const leadingZero = (count: number) => groups.slice(0, count).every((group) => group === 0);

  if (leadingZero(8)) return true; // unspecified ::
  if (leadingZero(7) && g7 === 1) return true; // loopback ::1
  // IPv4-mapped ::ffff:a.b.c.d inherits the IPv4 verdict. `new URL()` rewrites
  // the dotted form to hex (::ffff:a9fe:a9fe); both parse to the same groups.
  if (leadingZero(5) && g5 === 0xffff) return isBlockedIpv4(embeddedIpv4(g6, g7)) ?? true;
  // IPv4-compatible ::a.b.c.d (deprecated; URL normalizes ::127.0.0.1 to
  // ::7f00:1) and IPv4-translated ::ffff:0:a.b.c.d. Neither is a legitimate
  // public webhook address and both can reach the embedded IPv4 host.
  if (leadingZero(6)) return true;
  if (leadingZero(4) && g4 === 0xffff && g5 === 0) return true;
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48 reach an
  // embedded IPv4 address through the network's NAT64 gateway.
  if (g0 === 0x64 && g1 === 0xff9b) return true;
  if (g0 === 0x2002) return true; // 6to4 2002::/16 embeds an IPv4 address
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0xdb8) return true; // documentation 2001:db8::/32
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard 100::/64
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

export function isBlockedOutboundAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/%.+$/, "").replace(/^\[|\]$/g, "");
  return isBlockedIpv6(normalized) ?? isBlockedIpv4(normalized) ?? true;
}

export function isSafeOutboundUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false; // credentials in URL are never legitimate here

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) return false;
  if (BLOCKED_HOSTNAMES.has(hostname)) return false;
  if (BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return false;

  const ipv6Verdict = isBlockedIpv6(hostname);
  if (ipv6Verdict !== undefined) return !ipv6Verdict;

  const ipv4Verdict = isBlockedIpv4(hostname);
  if (ipv4Verdict !== undefined) return !ipv4Verdict;

  // Single-label hosts are container/service names on the internal network
  // (`postgres`, `valkey`, `web`), never a real webhook endpoint.
  if (!hostname.includes(".")) return false;

  return true;
}

/**
 * Public link shorteners. A short link hides where a tap really goes, which is
 * what spam filters (Meta's included) look for, and one abusive short link can
 * get the whole shortener domain flagged for everyone using it. Automations
 * must point at the real page instead.
 *
 * Brand shorteners that only ever open their owner's own site (amzn.to,
 * youtu.be, wa.me) are deliberately absent: where they lead is never in doubt.
 *
 * This is checked only when an automation is saved (see `definition.ts`),
 * never at send time, so automations saved earlier keep sending.
 */
const PUBLIC_URL_SHORTENER_HOSTS: readonly string[] = [
  "bit.ly",
  "bitly.com",
  "j.mp",
  "bit.do",
  "tinyurl.com",
  "tiny.cc",
  "tiny.one",
  "t.co",
  "t.ly",
  "goo.gl",
  "ow.ly",
  "is.gd",
  "v.gd",
  "buff.ly",
  "cutt.ly",
  "cutt.us",
  "rebrand.ly",
  "shorturl.at",
  "rb.gy",
  "short.gy",
  "shorte.st",
  "adf.ly",
  "ouo.io",
  "bc.vc",
  "s.id",
  "clck.ru",
  "tr.im",
  "soo.gd",
];

function shortenerForHostname(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return PUBLIC_URL_SHORTENER_HOSTS.find((candidate) => host === candidate || host.endsWith(`.${candidate}`));
}

/** The shortener domain an http(s) link points at ("bit.ly"), or undefined for a full link. */
export function publicUrlShortenerHost(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return shortenerForHostname(url.hostname);
}

export function isPublicUrlShortener(value: string): boolean {
  return publicUrlShortenerHost(value) !== undefined;
}

// A link written inside message text: either with a scheme, or a bare host
// followed by a path ("bit.ly/abc"), which Instagram also makes tappable. A
// bare host with no path ("is.gd") is ordinary prose and is left alone.
const LINK_IN_TEXT = /(https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?::\d+)?([/?#][^\s<>"']*)?/giu;

export type PublicUrlShortenerLink = { link: string; host: string };

/**
 * The first public short link in `text`, which may be a bare URL (a button
 * destination) or a message with links written into it. Undefined when none.
 */
export function findPublicUrlShortenerLink(text: string): PublicUrlShortenerLink | undefined {
  // A value that is one whole URL is judged by its real hostname, so
  // "https://bit.ly@example.com" (host example.com) is not mistaken for one.
  if (/^https?:\/\/\S+$/i.test(text.trim())) {
    const host = publicUrlShortenerHost(text);
    return host ? { link: text.trim(), host } : undefined;
  }
  for (const match of text.matchAll(LINK_IN_TEXT)) {
    const [link, scheme, hostname, path] = match;
    if (!scheme && !path) continue;
    const host = shortenerForHostname(hostname ?? "");
    if (host) return { link, host };
  }
  return undefined;
}

/**
 * Every public short link anywhere in a JSON-like value, each with the path to
 * the string that holds it (the same shape as a zod issue path). Keys listed in
 * `skipKeys` are not searched, for text the customer did not write, such as a
 * post's own caption.
 */
export function findPublicUrlShortenerLinks(
  value: unknown,
  options: { skipKeys?: ReadonlySet<string> } = {},
  path: Array<string | number> = [],
): Array<PublicUrlShortenerLink & { path: Array<string | number> }> {
  if (typeof value === "string") {
    const found = findPublicUrlShortenerLink(value);
    return found ? [{ ...found, path }] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findPublicUrlShortenerLinks(item, options, [...path, index]));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) =>
      options.skipKeys?.has(key) ? [] : findPublicUrlShortenerLinks(item, options, [...path, key]));
  }
  return [];
}

/** The plain sentence shown when a save is refused because of a short link. */
export function publicUrlShortenerMessage(host: string): string {
  return `Short links from ${host} are not allowed. Paste the full link instead, because short links can make messages look like spam.`;
}

export type OutboundLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

type ResolvedAddress = { address: string; family: number };

const defaultLookup: OutboundLookup = async (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

/** The system's own look-up can take half a minute when a name server is silent. */
const LOOKUP_TIMEOUT_MS = 3_000;

/** A destination that must never be called. Any other failure may be gone at the next try. */
export class UnsafeOutboundTargetError extends Error {
  constructor() {
    super("Outbound destination is not publicly routable");
    this.name = "UnsafeOutboundTargetError";
  }
}

/** The connection stood, but no answer came back over it: the server may have acted on the request. */
export class UnansweredRequestError extends Error {}

async function lookupInTime(lookup: OutboundLookup, hostname: string): Promise<ResolvedAddress[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${LOOKUP_TIMEOUT_MS / 1_000} seconds`)), LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([lookup(hostname), tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveSafeOutboundTarget(
  value: string,
  options: { lookup?: OutboundLookup } = {},
): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
  if (!isSafeOutboundUrl(value)) throw new UnsafeOutboundTargetError();
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Literal addresses have already been checked; avoiding DNS here also keeps
  // resolution behavior consistent across Node/platform versions.
  if (isBlockedIpv6(hostname) !== undefined) return { url, addresses: [{ address: hostname, family: 6 }] };
  if (isBlockedIpv4(hostname) !== undefined) return { url, addresses: [{ address: hostname, family: 4 }] };
  let answers: ResolvedAddress[];
  try {
    answers = await lookupInTime(options.lookup ?? defaultLookup, hostname);
  } catch (error) {
    throw new Error(`Outbound destination DNS lookup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (answers.length === 0 || answers.some(({ address }) => isBlockedOutboundAddress(address))) {
    throw new UnsafeOutboundTargetError();
  }
  return { url, addresses: answers };
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | ResolvedAddress[],
  family?: number,
) => void;

/**
 * A `lookup` for node:http(s) that ignores DNS and always answers with the
 * addresses that were already validated. Re-resolving at connect time is
 * exactly what a DNS-rebinding attacker relies on: the check sees a public
 * answer, the connection gets 169.254.169.254. Given several addresses, Node
 * goes on to the next when one can't be reached.
 */
export function createPinnedLookup(pinned: ResolvedAddress | ResolvedAddress[]) {
  const addresses = [pinned].flat().map(({ address, family }) => ({ address, family }));
  return (_hostname: string, options: unknown, callback?: LookupCallback) => {
    const done = (typeof options === "function" ? options : callback) as LookupCallback;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    if (all) done(null, addresses);
    else done(null, addresses[0]!.address, addresses[0]!.family);
  };
}

/**
 * POSTs a JSON body to a tenant-supplied URL with the SSRF guard applied end
 * to end: the URL is validated, every DNS answer is checked, the socket is
 * pinned to the validated addresses (TLS SNI and the Host header still carry
 * the original hostname), and redirects are never followed - a 3xx is returned
 * with its `location`, and a caller that follows it comes back here with it.
 */
export async function postJsonToSafeOutboundTarget(
  value: string,
  body: unknown,
  options: { lookup?: OutboundLookup; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ status: number; location?: string }> {
  const { url, addresses } = await resolveSafeOutboundTarget(value, options);
  const payload = JSON.stringify(body);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const signal = AbortSignal.timeout(timeoutMs);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method: "POST",
      headers: {
        accept: "*/*",
        "user-agent": "Linkar/1.0",
        ...options.headers,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
      lookup: createPinnedLookup(addresses) as never,
      signal,
    }, (response) => {
      // The body is irrelevant; drain it so the socket is released.
      response.resume();
      resolve({ status: response.statusCode ?? 0, location: response.headers.location });
    });
    let connected = false;
    request.on("socket", (socket) => {
      // An open connection may be used again; a new one still has to be made.
      if (!socket.connecting) connected = true;
      else socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => { connected = true; });
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      // With several addresses the message is empty and only the code is left.
      const reason = signal.aborted ? `no answer within ${timeoutMs / 1_000} seconds` : error.message || error.code;
      reject(new (connected ? UnansweredRequestError : Error)(reason, { cause: error }));
    });
    request.end(payload);
  });
}
