import { describe, expect, it } from "vitest";
import {
  DYNAMIC_CLIENT, PLAN_SCOPE, applyTokens, authorizeUrl, base64url, exchangeBody, hasPlanScope, idClaimIssues,
  isTerminalRefreshError, needsRefresh, parseCallback, parseModels, pkceChallenge, planError, redirectUri, refreshBody,
  verifyJwtSignature, type PendingSignIn,
} from "./protocol";

const pending = (clientId = DYNAMIC_CLIENT): PendingSignIn => ({ clientId, verifier: "v", state: "st", nonce: "n", redirectUri: redirectUri(1455) });

describe("the authorize request", () => {
  it("registers on the first sign-in, with every documented parameter", () => {
    const url = new URL(authorizeUrl({ pending: pending(), challenge: "ch", hostId: "urn:uuid:1", appName: "OpenEdu" }));
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    const q = url.searchParams;
    expect(q.get("client_id")).toBe("dynamic_agent_client");
    expect(q.get("agent_name_hint")).toBe("OpenEdu");
    expect(q.get("ext_agent_host_id")).toBe("urn:uuid:1");
    expect(q.get("response_type")).toBe("code");
    expect(q.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(q.get("scope")).toBe("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
    expect(q.get("resource")).toBe("https://api.openai.com/v1");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBe("ch");
    expect(q.get("state")).toBe("st");
    expect(q.get("nonce")).toBe("n");
    expect(url.search).not.toContain("+");
    expect(url.search).not.toContain("localhost");
  });
  it("reauthorizes with the issued client ID and hints, and no name hint", () => {
    const q = new URL(authorizeUrl({ pending: pending("oaiapp_1"), challenge: "c", hostId: "h", appName: "OpenEdu", idTokenHint: "idt", loginHint: "a@b.c" })).searchParams;
    expect(q.get("client_id")).toBe("oaiapp_1");
    expect(q.get("agent_name_hint")).toBeNull();
    expect(q.get("id_token_hint")).toBe("idt");
    expect(q.get("login_hint")).toBe("a@b.c");
  });
  it("makes an S256 challenge with no padding", async () => {
    // RFC 7636 appendix B.
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(base64url(new Uint8Array([255, 255]))).toBe("__8");
  });
});

describe("the callback", () => {
  it("takes the issued client ID on a first sign-in", () => {
    expect(parseCallback("code=c&state=st&client_id=oaiapp_9&scope=openid+chatgpt.tokens.use.direct", pending()))
      .toEqual({ ok: true, code: "c", clientId: "oaiapp_9", scopes: ["openid", PLAN_SCOPE] });
  });
  it("checks the state before anything else", () => {
    expect(parseCallback("error=access_denied&state=other", pending())).toEqual({ ok: false, reason: "state" });
    expect(parseCallback("error=access_denied&state=st", pending())).toEqual({ ok: false, reason: "denied" });
  });
  it("refuses a first sign-in with no issued ID, and a different ID on reauthorization", () => {
    expect(parseCallback("code=c&state=st", pending())).toMatchObject({ ok: false, reason: "client" });
    expect(parseCallback("code=c&state=st&client_id=oaiapp_2", pending("oaiapp_1"))).toMatchObject({ ok: false, reason: "client" });
    expect(parseCallback("code=c&state=st", pending("oaiapp_1"))).toMatchObject({ ok: true, clientId: "oaiapp_1" });
  });
});

describe("tokens", () => {
  it("sends the exchange and refresh as forms with the issued ID and the resource", () => {
    const ex = new URLSearchParams(exchangeBody("c", "oaiapp_1", "ver", redirectUri(1455)));
    expect(Object.fromEntries(ex)).toEqual({ grant_type: "authorization_code", client_id: "oaiapp_1", code: "c", code_verifier: "ver", redirect_uri: "http://127.0.0.1:1455/auth/callback", resource: "https://api.openai.com/v1" });
    expect(new URLSearchParams(refreshBody("r", "oaiapp_1")).get("grant_type")).toBe("refresh_token");
  });
  it("replaces the token set together and refreshes a minute early", () => {
    const c = applyTokens({ email: "e", subject: "s", clientId: "oaiapp_1", hostId: "h", idToken: "i", refreshToken: "old" },
      { access_token: "a", refresh_token: "new", expires_in: 3600, scope: "openid chatgpt.tokens.use.direct" }, 1000);
    expect(c).toMatchObject({ accessToken: "a", refreshToken: "new", expiresAt: 3_601_000, scopes: ["openid", PLAN_SCOPE] });
    expect(hasPlanScope(c.scopes)).toBe(true);
    expect(needsRefresh(c, 3_601_000 - 61_000)).toBe(false);
    expect(needsRefresh(c, 3_601_000 - 30_000)).toBe(true);
    expect(isTerminalRefreshError("refresh_token_reused")).toBe(true);
    expect(isTerminalRefreshError("temporarily_unavailable")).toBe(false);
  });
});

describe("the ID token", () => {
  it("checks issuer, audience, expiry, nonce and subject", () => {
    const ok = { iss: "https://auth.openai.com", aud: "oaiapp_1", exp: 2000, nonce: "n", sub: "u" };
    expect(idClaimIssues(ok, "oaiapp_1", "n", 1000)).toEqual([]);
    expect(idClaimIssues({ ...ok, aud: ["x"], nonce: "m", exp: 10 }, "oaiapp_1", "n", 1000)).toEqual(["audience", "expired", "nonce"]);
  });
  it("verifies an RS256 signature against the published keys", async () => {
    const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" } as { kty: string; n: string; e: string; kid: string };
    const enc = (o: unknown) => base64url(new TextEncoder().encode(JSON.stringify(o)));
    const signed = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ sub: "u" })}`;
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed)));
    const jwt = `${signed}.${base64url(sig)}`;
    expect(await verifyJwtSignature(jwt, [jwk])).toBe(true);
    expect(await verifyJwtSignature(`${enc({ alg: "RS256", kid: "k1" })}.${enc({ sub: "evil" })}.${base64url(sig)}`, [jwk])).toBe(false);
    expect(await verifyJwtSignature(jwt, [{ ...jwk, kid: "other" }])).toBe(false);
  });
});

describe("models and errors", () => {
  it("keeps listed models in the server's order", () => {
    expect(parseModels({ models: [{ slug: "b", display_name: "B", visibility: "list" }, { slug: "h", visibility: "hide" }, { slug: "a", visibility: "list" }] }))
      .toEqual([{ slug: "b", displayName: "B" }, { slug: "a", displayName: "a" }]);
  });
  it("names each plan error in plain words and never offers another billing path silently", () => {
    expect(planError(429, { error: { code: "subscription_sharing_usage_limit_exceeded" } }).message).toMatch(/chatgpt\.com\/settings\/usage/);
    expect(planError(403, { error: { code: "subscription_sharing_user_not_eligible" } }).message).toMatch(/Plus or Pro/);
    expect(planError(401, { error: { code: "subscription_sharing_invalid_user" } }).signInAgain).toBe(true);
    expect(planError(400, { error: { code: "subscription_sharing_unsupported_capability", param: "tools" } }).message).toMatch(/\(tools\)/);
    expect(planError(503, null).message).toMatch(/busy/);
  });
});
