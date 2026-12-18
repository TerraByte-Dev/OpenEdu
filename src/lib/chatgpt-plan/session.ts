// The ChatGPT plan sign-in and its tokens: the I/O around protocol.ts.
//
// Credentials live in their own store file (chatgpt-plan.json), not settings.json, so a settings export
// (even "with keys") never carries them. The issued client ID and this install's host ID stay after
// sign-out, as OpenAI's guide asks: the next sign-in reauthorizes the same registration.
//
// Refresh tokens rotate, so two refreshes racing would burn each other (refresh_token_reused): every
// caller shares one refresh in flight.

import { invoke } from "@tauri-apps/api/core";
import { fetch } from "@tauri-apps/plugin-http";
import { Store } from "@tauri-apps/plugin-store";
import {
  DYNAMIC_CLIENT, FIRST_PORT, JWKS_URL, MODELS_URL, TOKEN_URL, PlanError,
  applyTokens, authorizeUrl, decodeJwt, exchangeBody, hasPlanScope, idClaimIssues, isTerminalRefreshError,
  needsRefresh, newHostId, parseCallback, parseModels, pkceChallenge, randomToken, redirectUri, refreshBody,
  verifyJwtSignature, type Jwk, type PendingSignIn, type PlanCredentials, type PlanModel, type TokenResponse,
} from "./protocol";

const FILE = "chatgpt-plan.json";
const K = { registration: "registration", credentials: "credentials", welcomed: "welcomed" } as const;

interface Registration { clientId: string; hostId: string; email?: string; idToken?: string }

let storePromise: Promise<Store> | null = null;
const store = () => (storePromise ??= Store.load(FILE));

async function read<T>(key: string): Promise<T | undefined> { return (await (await store()).get<T>(key)) ?? undefined; }
async function write(key: string, value: unknown): Promise<void> { const s = await store(); await s.set(key, value); await s.save(); }

export async function getPlanCredentials(): Promise<PlanCredentials | undefined> { return read<PlanCredentials>(K.credentials); }

/** What Settings shows: signed in or not, as whom, and whether the plan scope was granted. */
export async function planStatus(): Promise<{ signedIn: boolean; email?: string; planEnabled: boolean; welcomed: boolean }> {
  const c = await getPlanCredentials();
  return { signedIn: !!c?.accessToken, email: c?.email, planEnabled: !!c && hasPlanScope(c.scopes), welcomed: !!(await read<boolean>(K.welcomed)) };
}

export async function markPlanWelcomed(): Promise<void> { await write(K.welcomed, true); }

async function postForm(body: string): Promise<{ ok: boolean; status: number; json: TokenResponse & { error?: string; error_description?: string } }> {
  const res = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": "" }, body });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

let jwksCache: Jwk[] | null = null;
async function jwks(): Promise<Jwk[]> {
  if (jwksCache) return jwksCache;
  const res = await fetch(JWKS_URL, { method: "GET", headers: { "Origin": "" } });
  if (!res.ok) throw new Error("Couldn't read ChatGPT's signing keys. Check the internet connection and try again.");
  jwksCache = ((await res.json()) as { keys?: Jwk[] }).keys ?? [];
  return jwksCache;
}

async function checkIdToken(idToken: string, clientId: string, nonce: string | null): Promise<{ sub: string; email: string }> {
  const { claims } = decodeJwt(idToken);
  const issues = idClaimIssues(claims, clientId, nonce, Math.floor(Date.now() / 1000));
  if (issues.length) throw new Error(`The sign-in reply didn't check out (${issues.join(", ")}). Try again.`);
  if (!(await verifyJwtSignature(idToken, await jwks()))) throw new Error("The sign-in reply wasn't signed by OpenAI. Try again.");
  return { sub: claims.sub as string, email: claims.email ?? "" };
}

export interface SignInHooks {
  /** The sign-in address, so Settings can offer it to copy when the browser doesn't open. */
  onUrl?: (url: string) => void;
}

const SIGNIN_ERRORS: Record<string, string> = {
  PORT_IN_USE: "Another app is using the sign-in port (1455), often another tool's ChatGPT sign-in. Close it and try again.",
  TIMEOUT: "The sign-in wasn't finished in time. Try again.",
  CANCELLED: "Sign-in cancelled.",
};

/** Sign in (or back in) with ChatGPT in the system browser. */
export async function signInWithChatGPT(appName: string, hooks: SignInHooks = {}): Promise<PlanCredentials> {
  const reg = await read<Registration>(K.registration);
  const first = !reg?.clientId;
  const clientId = reg?.clientId ?? DYNAMIC_CLIENT;
  const hostId = reg?.hostId ?? newHostId();
  let port: number;
  try {
    port = await invoke<number>("chatgpt_signin_listen", { port: FIRST_PORT });
  } catch (e) {
    // Only the port may change between sign-ins, and only after the first.
    if (String(e) === "PORT_IN_USE" && !first) port = await invoke<number>("chatgpt_signin_listen", { port: 0 });
    else throw new Error(SIGNIN_ERRORS[String(e)] ?? String(e));
  }
  const pending: PendingSignIn = { clientId, verifier: randomToken(), state: randomToken(), nonce: randomToken(), redirectUri: redirectUri(port) };
  const url = authorizeUrl({ pending, challenge: await pkceChallenge(pending.verifier), hostId, appName, idTokenHint: reg?.idToken, loginHint: reg?.email });
  hooks.onUrl?.(url);
  await invoke("chatgpt_signin_open", { url }).catch(() => { /* the copyable link is the fallback */ });
  let query: string;
  try {
    query = await invoke<string>("chatgpt_signin_wait", { timeoutSecs: 600 });
  } catch (e) {
    throw new Error(SIGNIN_ERRORS[String(e)] ?? String(e));
  }
  const cb = parseCallback(query, pending);
  if (!cb.ok) {
    throw new Error(cb.reason === "denied" ? "Sign-in was cancelled in the browser."
      : cb.reason === "state" ? "That sign-in reply wasn't for this request. Try again."
      : cb.reason === "client" ? "ChatGPT sent back a different app registration. Try again."
      : `Sign-in didn't finish${cb.detail ? `: ${cb.detail}` : ""}. Try again.`);
  }
  const tok = await postForm(exchangeBody(cb.code, cb.clientId, pending.verifier, pending.redirectUri));
  if (!tok.ok || !tok.json.access_token || !tok.json.id_token) {
    throw new Error(`ChatGPT didn't complete the sign-in${tok.json.error_description ? `: ${tok.json.error_description}` : ""}. Try again.`);
  }
  const who = await checkIdToken(tok.json.id_token, cb.clientId, pending.nonce);
  const creds = applyTokens({ email: who.email, subject: who.sub, clientId: cb.clientId, hostId, idToken: tok.json.id_token }, tok.json, Date.now());
  if (!tok.json.scope) creds.scopes = cb.scopes;
  await write(K.registration, { clientId: cb.clientId, hostId, email: who.email, idToken: tok.json.id_token } satisfies Registration);
  await write(K.credentials, creds);
  return creds;
}

export async function cancelSignIn(): Promise<void> { await invoke("chatgpt_signin_cancel").catch(() => {}); }

/** Forget the tokens. The registration stays, so signing in again reuses it. */
export async function signOutOfChatGPT(): Promise<void> {
  const s = await store();
  await s.delete(K.credentials);
  await s.save();
}

let refreshing: Promise<PlanCredentials> | null = null;

async function refresh(c: PlanCredentials): Promise<PlanCredentials> {
  const r = await postForm(refreshBody(c.refreshToken, c.clientId));
  if (!r.ok) {
    if (isTerminalRefreshError(r.json.error)) {
      await signOutOfChatGPT();
      throw new PlanError("ChatGPT asked to sign in again. Open Settings and choose Continue with ChatGPT.", r.json.error ?? "refresh", true);
    }
    // A network or server hiccup keeps the credentials (the guide: never erase on a temporary failure).
    throw new PlanError("Couldn't reach ChatGPT to renew the sign-in. Check the internet connection and try again.", r.json.error ?? String(r.status));
  }
  const next = applyTokens(c, r.json, Date.now());
  await write(K.credentials, next);
  return next;
}

/** A live access token for a plan request, renewed when it is about to expire. */
export async function planAccessToken(): Promise<string> {
  const c = await getPlanCredentials();
  if (!c?.accessToken) throw new PlanError("Sign in with ChatGPT in Settings to use your ChatGPT plan.", "signed_out", true);
  if (!hasPlanScope(c.scopes)) throw new PlanError("ChatGPT plan use isn't turned on for this sign-in. Sign in again in Settings and allow it.", "no_plan_scope", true);
  if (!needsRefresh(c, Date.now())) return c.accessToken;
  refreshing ??= refresh(c).finally(() => { refreshing = null; });
  return (await refreshing).accessToken;
}

/** The models this account may use, in OpenAI's order. */
export async function planModels(): Promise<PlanModel[]> {
  const token = await planAccessToken();
  const res = await fetch(MODELS_URL, { method: "GET", headers: { Authorization: `Bearer ${token}`, "Origin": "" } });
  if (!res.ok) throw new Error(`Couldn't list ChatGPT models (${res.status}).`);
  return parseModels(await res.json());
}
