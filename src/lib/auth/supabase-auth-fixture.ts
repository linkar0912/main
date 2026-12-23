/**
 * Test fixture only: accounts behind the parts of Supabase Auth that Linkar's
 * sign-up, confirmation, password and authenticator steps use, for tests that
 * run the real @supabase/ssr client. It follows the rules in Supabase Auth's
 * own source (github.com/supabase/auth): a repeated sign-up keeps the first
 * password and details, confirming clears neither, a new password ends the
 * other sessions, and one with an authenticator needs its code first.
 * Nothing here reaches a real Supabase project, and no application code
 * imports this module.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { nextRequestCookies } from "./session-cookie-fixtures";

type Json = Record<string, unknown>;
type Account = {
  id: string;
  email: string;
  password: string | null;
  createdAt: string;
  confirmedAt: string | null;
  confirmationSentAt: string | null;
  invitedAt: string | null;
  lastSignInAt: string | null;
  metadata: Json;
  /** How the person signs in: "email" (with a password), "google", "facebook". */
  providers: string[];
  confirmationToken: string | null;
  recoveryToken: string | null;
  authenticator: { id: string; code: string; status: "verified" | "unverified" } | null;
};
type Session = { accountId: string; aal: "aal1" | "aal2"; methods: { method: string; timestamp: number }[] };
export type SentEmail = { to: string; type: "signup" | "recovery"; tokenHash: string; redirectTo: string };

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const FAKE_AUTHENTICATOR_CODE = "123456";

export async function startAccountsFixture() {
  const accounts: Account[] = [];
  const sessions = new Map<string, Session>();
  const emails: SentEmail[] = [];
  const requests: { method: string; path: string; headers: http.IncomingHttpHeaders }[] = [];
  /** Refresh tokens and the session each one opens; a used one opens the same session again for 10 seconds. */
  const refreshTokens = new Map<string, { accountId: string; methods: Session["methods"]; aal: Session["aal"]; usedAt: number; next: Json | null }>();
  /** Supabase's default limits, per calling address: 30 at once, then so many per 5 minutes. Null: no limits. */
  let allowances: Map<string, { left: number; at: number }> | null = null;
  const PER_FIVE_MINUTES: Record<string, number> = { "/token": 150, "/verify": 30, "/signup": 30, "/recover": 30, "/resend": 30 };
  const overLimit = (path: string, caller: string) => {
    const refill = PER_FIVE_MINUTES[path];
    if (!allowances || !refill) return false;
    const key = `${path} ${caller}`;
    const now = Date.now();
    const allowance = allowances.get(key) ?? { left: 30, at: now };
    allowance.left = Math.min(30, allowance.left + ((now - allowance.at) / 300_000) * refill);
    allowance.at = now;
    allowances.set(key, allowance);
    if (allowance.left < 1) return true;
    allowance.left -= 1;
    return false;
  };
  /** Answers the next request that fits with this instead. */
  let refusals: { when: (request: { method: string; path: string }) => boolean; status: number; body: Json; times: number }[] = [];

  const now = () => new Date().toISOString();
  const userOf = (account: Account): Json => ({
    id: account.id, aud: "authenticated", role: "authenticated", email: account.email,
    email_confirmed_at: account.confirmedAt ?? undefined, confirmation_sent_at: account.confirmationSentAt ?? undefined,
    invited_at: account.invitedAt ?? undefined, last_sign_in_at: account.lastSignInAt ?? undefined, created_at: account.createdAt,
    app_metadata: { provider: account.providers[0], providers: account.providers }, user_metadata: account.metadata,
    identities: account.providers.map((provider) => ({ id: `${provider}-${account.id}`, provider })),
    factors: account.authenticator ? [{ id: account.authenticator.id, status: account.authenticator.status, factor_type: "totp" }] : undefined,
  });
  const newAccount = (input: Partial<Account> & { email: string }): Account => {
    const account: Account = {
      id: randomUUID(), password: null, createdAt: now(), confirmedAt: null, confirmationSentAt: null, invitedAt: null, lastSignInAt: null,
      metadata: {}, providers: ["email"], confirmationToken: null, recoveryToken: null, authenticator: null, ...input,
    };
    accounts.push(account);
    return account;
  };
  const openSession = (account: Account, methods: Session["methods"], aal: Session["aal"] = "aal1"): Json => {
    const id = randomUUID();
    const issuedAt = Math.floor(Date.now() / 1_000);
    const accessToken = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: account.id, email: account.email, aud: "authenticated", role: "authenticated", aal, amr: methods, session_id: id, iat: issuedAt, exp: issuedAt + 3_600 })}.c2ln`;
    sessions.set(accessToken, { accountId: account.id, aal, methods });
    account.lastSignInAt = now();
    refreshTokens.set(`refresh-${id}`, { accountId: account.id, methods, aal, usedAt: 0, next: null });
    return { access_token: accessToken, token_type: "bearer", expires_in: 3_600, expires_at: issuedAt + 3_600, refresh_token: `refresh-${id}`, user: userOf(account) };
  };
  const endSessions = (accountId: string, except?: string) => {
    for (const [token, session] of sessions) if (session.accountId === accountId && token !== except) sessions.delete(token);
  };
  const byMethod = (method: string) => [{ method, timestamp: Math.floor(Date.now() / 1_000) }];

  function handle(method: string, url: URL, body: Json, bearer: string): [number, Json | null] {
    const path = url.pathname.replace("/auth/v1", "");
    const refuse = (status: number, code: string, msg: string): [number, Json] => [status, { code: status, error_code: code, msg }];
    const refusal = refusals.find((candidate) => candidate.times > 0 && candidate.when({ method, path }));
    if (refusal) {
      refusal.times -= 1;
      return [refusal.status, refusal.body];
    }
    const email = String(body.email ?? "").toLowerCase();
    const found = accounts.find((account) => account.email === email);
    const send = (account: Account, type: SentEmail["type"]) => {
      const tokenHash = randomUUID().replaceAll("-", "");
      if (type === "signup") Object.assign(account, { confirmationToken: tokenHash, confirmationSentAt: now() });
      else account.recoveryToken = tokenHash;
      emails.push({ to: account.email, type, tokenHash, redirectTo: url.searchParams.get("redirect_to") ?? "" });
    };
    const session = sessions.get(bearer);
    const me = session && accounts.find((account) => account.id === session.accountId);

    if (method === "POST" && path === "/signup") {
      const password = String(body.password ?? "");
      if (Buffer.byteLength(password) > 72) return refuse(400, "validation_failed", "Password cannot be longer than 72 characters");
      if (found?.confirmedAt) {
        return [200, { ...userOf(found), id: randomUUID(), identities: [], user_metadata: body.data as Json, created_at: now(), confirmation_sent_at: now() }];
      }
      const account = found ?? newAccount({ email, password, metadata: body.data as Json });
      send(account, "signup");
      return [200, userOf(account)];
    }
    if (method === "POST" && path === "/recover") {
      if (found) send(found, "recovery");
      return [200, {}];
    }
    if (method === "POST" && path === "/resend") {
      if (found && !found.confirmedAt) send(found, "signup");
      return [200, {}];
    }
    if (method === "POST" && path === "/verify") {
      const recovery = body.type === "recovery";
      const account = accounts.find((candidate) => body.token_hash && (recovery ? candidate.recoveryToken : candidate.confirmationToken) === body.token_hash);
      if (!account) return refuse(403, "otp_expired", "Email link is invalid or has expired");
      if (!account.confirmedAt) {
        if (recovery) account.password = null;
        else account.password ??= randomUUID();
        account.confirmedAt = now();
      }
      Object.assign(account, { confirmationToken: null, recoveryToken: null });
      return [200, openSession(account, byMethod("otp"))];
    }
    if (method === "POST" && path === "/token" && url.searchParams.get("grant_type") === "password") {
      if (!found || found.password === null || found.password !== body.password) return refuse(400, "invalid_credentials", "Invalid login credentials");
      if (!found.confirmedAt) return refuse(400, "email_not_confirmed", "Email not confirmed");
      return [200, openSession(found, byMethod("password"))];
    }
    if (method === "POST" && path === "/token" && url.searchParams.get("grant_type") === "refresh_token") {
      const token = refreshTokens.get(String(body.refresh_token));
      const owner = token && accounts.find((account) => account.id === token.accountId);
      if (!token || !owner) return refuse(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
      if (token.next && Date.now() - token.usedAt > 10_000) return refuse(400, "refresh_token_already_used", "Invalid Refresh Token: Already Used");
      if (!token.next) Object.assign(token, { usedAt: Date.now(), next: openSession(owner, token.methods, token.aal) });
      return [200, token.next];
    }
    if (path === "/user") {
      if (!me || !session) return refuse(403, "session_not_found", "Session from session_id claim in JWT does not exist");
      if (method === "PUT" && typeof body.password === "string") {
        if (me.authenticator?.status === "verified" && session.aal !== "aal2") return refuse(401, "insufficient_aal", "AAL2 session is required");
        if (Buffer.byteLength(body.password) > 72) return refuse(400, "validation_failed", "Password cannot be longer than 72 characters");
        if (me.password === body.password) return refuse(422, "same_password", "New password should be different from the old password.");
        me.password = body.password;
        if (!me.providers.includes("email")) me.providers.push("email");
        endSessions(me.id, bearer);
      }
      return [200, userOf(me)];
    }
    if (method === "POST" && path === "/logout") {
      const scope = url.searchParams.get("scope");
      if (scope === "local") sessions.delete(bearer);
      else if (me) endSessions(me.id, scope === "others" ? bearer : undefined);
      return [204, null];
    }
    if (method === "POST" && path === "/factors") {
      if (!me || !session) return refuse(403, "session_not_found", "Session from session_id claim in JWT does not exist");
      if (me.authenticator?.status === "verified" && session.aal !== "aal2") return refuse(403, "insufficient_aal", "AAL2 required to enroll a new factor");
      me.authenticator = { id: randomUUID(), code: FAKE_AUTHENTICATOR_CODE, status: "unverified" };
      return [200, { id: me.authenticator.id, type: "totp", friendly_name: body.friendly_name as string, totp: { qr_code: "<svg/>", secret: "SECRET", uri: "otpauth://totp/Linkar" } }];
    }
    const factor = /^\/factors\/([^/]+)\/(challenge|verify)$/.exec(path);
    if (method === "POST" && factor && me && session && me.authenticator?.id === factor[1]) {
      if (factor[2] === "challenge") return [200, { id: "challenge-1", type: "totp", expires_at: Math.floor(Date.now() / 1_000) + 300 }];
      if (body.code !== me.authenticator.code) return refuse(422, "mfa_verification_failed", "Invalid TOTP code entered");
      me.authenticator.status = "verified";
      sessions.delete(bearer);
      return [200, openSession(me, [...byMethod("totp"), ...session.methods], "aal2")];
    }
    const admin = /^\/admin\/users\/([^/]+)$/.exec(path);
    const target = admin && accounts.find((account) => account.id === admin[1]);
    if (admin && !target) return refuse(404, "user_not_found", "User not found");
    if (target) {
      if (method === "PUT" && typeof body.password === "string") {
        target.password = body.password;
        endSessions(target.id);
      }
      return [200, userOf(target)];
    }
    return [404, {}];
  }

  const server = http.createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: (req.url ?? "").replace("/auth/v1", ""), headers: req.headers });
      const url = new URL(req.url ?? "", "http://127.0.0.1");
      // Only a secret key can say who the call is for.
      const caller = String(req.headers.apikey).startsWith("sb_secret_") ? String(req.headers["sb-forwarded-for"] ?? "server") : "server";
      const [status, json] = overLimit(url.pathname.replace("/auth/v1", ""), caller)
        ? [429, { code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" }]
        : handle(req.method ?? "", url, text ? JSON.parse(text) as Json : {}, String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
      res.writeHead(status, { "content-type": "application/json" });
      res.end(json === null ? "" : JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accounts,
    emails,
    requests,
    newAccount,
    /** The session of someone who signed in with their password a while ago, as Supabase returns it. */
    openSession: (account: Account, { expired = false } = {}) => {
      const session = openSession(account, byMethod("password"));
      return expired ? { ...session, expires_at: Math.floor(Date.now() / 1_000) - 5, expires_in: 0 } : session;
    },
    /** Enforces Supabase's default limits per calling address from now on. */
    limitCalls: () => { allowances = new Map(); },
    /** Whether anybody can sign in with this password right now. */
    opensWith: (email: string, password: string) => accounts.some((account) => account.email === email && account.password === password && account.confirmedAt !== null),
    liveSessions: (accountId: string) => [...sessions.values()].filter((session) => session.accountId === accountId).length,
    refuse(path: string, status: number, code: string, times = 1) {
      this.refuseWhen((request) => request.path.startsWith(path), status, code, times);
    },
    refuseWhen(when: (request: { method: string; path: string }) => boolean, status: number, code: string, times = 1) {
      refusals.push({ when, status, body: { code: status, error_code: code, msg: code }, times });
    },
    reset() {
      accounts.length = 0;
      emails.length = 0;
      requests.length = 0;
      refusals = [];
      sessions.clear();
      refreshTokens.clear();
      allowances = null;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

export type AccountsFixture = Awaited<ReturnType<typeof startAccountsFixture>>;

/**
 * One browser: it keeps the cookies that route handlers set, either on their
 * response or through next/headers, whose `cookies()` and `headers()` a test
 * mocks with `store()` and `headers()` of the browser making the request.
 */
export class FakeBrowser {
  static current: FakeBrowser | null = null;
  readonly jar = new Map<string, { value: string; path: string }>();
  constructor(readonly origin = "http://localhost:3000") {}

  private sent(path: string) {
    return [...this.jar].filter(([, cookie]) => path.startsWith(cookie.path)).map(([name, { value }]) => ({ name, value }));
  }
  private header(path: string) {
    return this.sent(path).map(({ name, value }) => `${name}=${value}`).join("; ");
  }
  private path = "/";
  private keep(name: string, value: string, options: { path?: string; maxAge?: number } = {}) {
    if (options.maxAge === 0 || value === "") this.jar.delete(name);
    else this.jar.set(name, { value, path: options.path ?? "/" });
  }

  store() {
    const all = () => nextRequestCookies(this.sent(this.path));
    return {
      getAll: all,
      get: (name: string) => all().find((cookie) => cookie.name === name),
      set: (name: string, value: string, options?: { path?: string; maxAge?: number }) => this.keep(name, value, options),
    };
  }
  private extra: Record<string, string> = {};
  headers() {
    return new Headers({ ...this.extra, cookie: this.header(this.path), host: new URL(this.origin).host });
  }
  private receive(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split("; ");
      const options = Object.fromEntries(attributes.map((attribute) => attribute.split("=")).map(([name, value]) => [name.toLowerCase(), value]));
      this.keep(pair.slice(0, pair.indexOf("=")), decodeURIComponent(pair.slice(pair.indexOf("=") + 1)), { path: options.path, maxAge: options["max-age"] === undefined ? undefined : Number(options["max-age"]) });
    }
  }

  /** Opens a page or asks an API route, and returns the answer. */
  async open<R extends Request>(handler: (request: R) => Promise<Response>, request: (url: string, init: RequestInit) => R, path: string, headers: Record<string, string> = {}): Promise<Response> {
    FakeBrowser.current = this;
    this.path = path;
    this.extra = headers;
    const response = await handler(request(`${this.origin}${path}`, { headers: { cookie: this.header(path), ...headers } }));
    this.receive(response);
    return response;
  }

  /** Posts a form the way the auth pages do, and returns where the answer sends the browser. */
  async post<R extends Request>(handler: (request: R) => Promise<Response>, request: (url: string, init: RequestInit) => R, path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<URL> {
    FakeBrowser.current = this;
    this.path = path;
    this.extra = headers;
    const response = await handler(request(`${this.origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: this.origin, cookie: this.header(path), ...headers },
      body: new URLSearchParams(fields).toString(),
    }));
    this.receive(response);
    return new URL(response.headers.get("location") ?? "about:blank");
  }
}
