// "Use your ChatGPT plan": OpenAI's Sign in with ChatGPT for open-source tools, which lets a learner's
// family run the tutor on the ChatGPT Plus or Pro plan they already pay for, instead of an API key.
//
// Everything here follows OpenAI's open-source guide (developers.openai.com/siwc/token-sharing-open-source,
// read 2026-12-18): sign-in, models-and-inference, errors-and-recovery, ui-ux-guidelines.
// - First sign-in registers the app: client_id "dynamic_agent_client", and the callback carries the
//   issued client ID (oaiapp_...). That ID is kept and used for every later sign-in and token call.
// - Authorization code + PKCE (S256), state and nonce fresh per attempt, redirect to a listener on
//   127.0.0.1 (never "localhost"), path /auth/callback, port 1455 on the first sign-in.
// - Plan usage needs the granted scope chatgpt.tokens.use.direct; a valid ID token alone is not enough.
// - Inference is the public Responses API, POST https://api.openai.com/v1/responses, with store false and
//   stream true on every request; success is the response.completed event and nothing else.
// - Plan errors stop the request: OpenAI never switches billing silently, and neither does this app.
//
// Pure: no Tauri, no fetch, no storage. session.ts does the I/O; llm.ts calls responses.ts.

export const AUTH_ISSUER = "https://auth.openai.com";
export const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export const RESOURCE = "https://api.openai.com/v1";
export const RESPONSES_URL = "https://api.openai.com/v1/responses";
export const MODELS_URL = "https://api.openai.com/v1/models";
export const MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";
/** The first-registration entry point. Never saved and never used for a token call. */
export const DYNAMIC_CLIENT = "dynamic_agent_client";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const SCOPES = ["openid", "profile", "email", "offline_access", "resource.invoke", PLAN_SCOPE];
export const FIRST_PORT = 1455;
export const CALLBACK_PATH = "/auth/callback";

export const redirectUri = (port: number) => `http://127.0.0.1:${port}${CALLBACK_PATH}`;

// ─── Randomness and PKCE ────────────────────────────────────────────────────────

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(s: string): Uint8Array {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "=".repeat((4 - (b.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** 32 random bytes, base64url: a PKCE verifier, a state or a nonce. */
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** base64url(SHA-256(verifier)) with no padding. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** An opaque per-install host ID (urn:uuid), never an email or account ID. */
export function newHostId(): string {
  return `urn:uuid:${crypto.randomUUID()}`;
}

// ─── The authorize request ──────────────────────────────────────────────────────

export interface PendingSignIn {
  /** The issued client ID being reauthorized, or DYNAMIC_CLIENT on the first sign-in. */
  clientId: string;
  verifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
}

export interface AuthorizeInput {
  pending: PendingSignIn;
  challenge: string;
  hostId: string;
  /** The app's real name, sent on the first registration only. */
  appName: string;
  idTokenHint?: string;
  loginHint?: string;
}

export function authorizeUrl(a: AuthorizeInput): string {
  const first = a.pending.clientId === DYNAMIC_CLIENT;
  const q = new URLSearchParams();
  q.set("client_id", a.pending.clientId);
  if (first) q.set("agent_name_hint", a.appName);
  q.set("ext_agent_host_id", a.hostId);
  if (!first && a.idTokenHint) q.set("id_token_hint", a.idTokenHint);
  if (!first && a.loginHint) q.set("login_hint", a.loginHint);
  q.set("response_type", "code");
  q.set("redirect_uri", a.pending.redirectUri);
  q.set("scope", SCOPES.join(" "));
  q.set("resource", RESOURCE);
  q.set("state", a.pending.state);
  q.set("nonce", a.pending.nonce);
  q.set("code_challenge_method", "S256");
  q.set("code_challenge", a.challenge);
  // URLSearchParams writes a space as "+"; the guide asks for each value URL-encoded, so use %20.
  return `${AUTHORIZE_URL}?${q.toString().replace(/\+/g, "%20")}`;
}

// ─── The callback ───────────────────────────────────────────────────────────────

export type CallbackResult =
  | { ok: true; code: string; clientId: string; scopes: string[] }
  | { ok: false; reason: "denied" | "state" | "client" | "missing" | "error"; detail?: string };

/**
 * What the browser brought back to the listener (the query string after "?"). The state must match
 * before anything else is read. A first sign-in must carry the issued client ID; a reauthorization may
 * leave it out, and must not carry a different one.
 */
export function parseCallback(query: string, pending: PendingSignIn): CallbackResult {
  const q = new URLSearchParams(query.replace(/^\?/, ""));
  if (q.get("state") !== pending.state) return { ok: false, reason: "state" };
  const error = q.get("error");
  if (error === "access_denied") return { ok: false, reason: "denied" };
  if (error) return { ok: false, reason: "error", detail: q.get("error_description") ?? error };
  const code = q.get("code");
  if (!code) return { ok: false, reason: "missing" };
  const sent = q.get("client_id");
  let clientId: string;
  if (pending.clientId === DYNAMIC_CLIENT) {
    if (!sent || sent === DYNAMIC_CLIENT) return { ok: false, reason: "client" };
    clientId = sent;
  } else {
    if (sent && sent !== pending.clientId) return { ok: false, reason: "client" };
    clientId = pending.clientId;
  }
  return { ok: true, code, clientId, scopes: splitScopes(q.get("scope")) };
}

export const splitScopes = (s: string | null | undefined): string[] => (s ?? "").split(/[\s+]+/).filter(Boolean);

// ─── Token requests (form-encoded, no client secret) ─────────────────────────────

export function exchangeBody(code: string, clientId: string, verifier: string, redirect: string): string {
  return new URLSearchParams({
    grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE,
  }).toString();
}

export function refreshBody(refreshToken: string, clientId: string): string {
  return new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, resource: RESOURCE }).toString();
}

/** The credentials kept for one ChatGPT account (in the app's plugin store, never exported). */
export interface PlanCredentials {
  email: string;
  subject: string;
  clientId: string;
  hostId: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  scopes: string[];
  savedAt: number;
}

export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

/** Merge a token response into credentials. Access token, expiry, scopes and refresh token change together. */
export function applyTokens(prev: Omit<PlanCredentials, "accessToken" | "refreshToken" | "expiresAt" | "scopes" | "savedAt">
  & Partial<PlanCredentials>, t: TokenResponse, now: number): PlanCredentials {
  if (!t.access_token) throw new Error("The sign-in reply had no access token.");
  return {
    ...prev,
    idToken: t.id_token ?? prev.idToken,
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? prev.refreshToken ?? "",
    expiresAt: now + (t.expires_in ?? 3600) * 1000,
    scopes: t.scope ? splitScopes(t.scope) : prev.scopes ?? [],
    savedAt: now,
  } as PlanCredentials;
}

export const hasPlanScope = (scopes: string[]) => scopes.includes(PLAN_SCOPE);

/** Refresh a minute before expiry, so a request never goes out with a token that dies in flight. */
export const needsRefresh = (c: Pick<PlanCredentials, "expiresAt">, now: number) => c.expiresAt - now < 60_000;

/** Refresh errors that mean the grant is gone: clear the tokens and sign in again with the saved client ID. */
const TERMINAL_REFRESH = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);
export const isTerminalRefreshError = (code: string | undefined) => !!code && TERMINAL_REFRESH.has(code);

// ─── The ID token ───────────────────────────────────────────────────────────────

export interface IdClaims { iss?: string; aud?: string | string[]; exp?: number; nonce?: string; sub?: string; email?: string }

export function decodeJwt(jwt: string): { header: { alg?: string; kid?: string }; claims: IdClaims; signed: string; signature: Uint8Array } {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("not a JWT");
  const dec = (p: string) => JSON.parse(new TextDecoder().decode(base64urlDecode(p)));
  return { header: dec(parts[0]), claims: dec(parts[1]), signed: `${parts[0]}.${parts[1]}`, signature: base64urlDecode(parts[2]) };
}

/** Claim checks: issuer, audience = the issued client ID, not expired, the nonce this attempt sent, a subject. */
export function idClaimIssues(c: IdClaims, clientId: string, nonce: string | null, nowSec: number): string[] {
  const issues: string[] = [];
  if (c.iss !== AUTH_ISSUER) issues.push("issuer");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(clientId)) issues.push("audience");
  if (typeof c.exp !== "number" || c.exp < nowSec - 60) issues.push("expired");
  if (nonce !== null && c.nonce !== nonce) issues.push("nonce");
  if (!c.sub) issues.push("subject");
  return issues;
}

export interface Jwk { kty: string; kid?: string; n?: string; e?: string; alg?: string }

/** RS256 signature check against OpenAI's published keys. */
export async function verifyJwtSignature(jwt: string, keys: Jwk[]): Promise<boolean> {
  const { header, signed, signature } = decodeJwt(jwt);
  if (header.alg !== "RS256") return false;
  const jwk = keys.find((k) => k.kty === "RSA" && (!header.kid || k.kid === header.kid));
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature as BufferSource, new TextEncoder().encode(signed));
}

// ─── Models ─────────────────────────────────────────────────────────────────────

export interface PlanModel { slug: string; displayName: string }

/** The models list: keep visibility "list", in the server's order. */
export function parseModels(json: unknown): PlanModel[] {
  const models = (json as { models?: Array<{ slug?: string; display_name?: string; visibility?: string }> })?.models ?? [];
  return models
    .filter((m) => m.visibility === "list" && typeof m.slug === "string" && m.slug)
    .map((m) => ({ slug: m.slug as string, displayName: m.display_name || (m.slug as string) }));
}

// ─── Errors, in words a parent can act on ───────────────────────────────────────

export class PlanError extends Error {
  constructor(message: string, readonly code: string, readonly signInAgain = false) { super(message); this.name = "PlanError"; }
}

/** One message per documented code. None of them retries on another billing path. */
export function planError(status: number, body: unknown): PlanError {
  const err = (body as { error?: { code?: string; message?: string; param?: string } })?.error;
  const code = err?.code ?? "";
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return new PlanError(`Your ChatGPT plan's limit for this app is used up for now. A grown-up can check it at ${MANAGE_USAGE_URL}.`, code);
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return new PlanError("ChatGPT is busy right now. Try again in a minute.", code);
    case "subscription_sharing_user_not_eligible":
      return new PlanError("This ChatGPT account can't be used here. Plan use needs ChatGPT Plus or Pro. Pick another model in Settings.", code);
    case "subscription_sharing_unsupported_capability":
      return new PlanError(`ChatGPT's plan doesn't support part of this request${err?.param ? ` (${err.param})` : ""}. Try another model in Settings.`, code);
    case "subscription_sharing_invalid_user":
      return new PlanError("ChatGPT asked to sign in again. Open Settings and choose Continue with ChatGPT.", code, true);
    case "subscription_sharing_route_not_supported":
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return new PlanError("ChatGPT refused this app's request. Sign in again from Settings; if it keeps happening, use an API key instead.", code, true);
  }
  if (status === 401) return new PlanError("ChatGPT didn't accept the sign-in. Open Settings and choose Continue with ChatGPT.", code || "401", true);
  if (status === 403) return new PlanError("ChatGPT plan use isn't available for this account or region.", code || "403");
  if (status === 429) return new PlanError(`Your ChatGPT plan's limit for this app is used up for now. A grown-up can check it at ${MANAGE_USAGE_URL}.`, code || "429");
  if (status >= 500) return new PlanError("ChatGPT is busy right now. Try again in a minute.", code || String(status));
  return new PlanError(`ChatGPT error ${status}${err?.message ? `: ${err.message}` : ""}`, code || String(status));
}
