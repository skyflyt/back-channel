/**
 * Same-account access S8: the Back Channel Remote sign-in (client_id bc-remote) and its install grant. The REAL
 * consent, token and /api/auth/exchange handlers with the real @/lib/auth and @/lib/step-up, on an in-memory @/lib/db.
 *
 * Pinned here:
 *  - the client is static and public; PKCE S256 and `state` are mandatory; its redirects are 127.0.0.1 on any port at
 *    /callback (never localhost) and the App Link https://back-channel.app/app/callback, nothing else;
 *  - scope is a non-empty subset of appbridge.host appbridge.remote agent.worker, narrowed by device_kind;
 *    device_name is 1 to 80 characters of plain text;
 *  - Allow ALWAYS takes the passkey step-up add_device, even with APPROVAL_STEP_UP=off;
 *  - the token is an install grant, exactly { installationId, hostCode, remoteCode, workerCode, expiresAt }: one
 *    single-use, two-minute code per ticked scope, ABD codes pinned to their role, a worker-scope BCX code, all
 *    carrying the installation; wrong client, redirect or verifier is invalid_grant and burns nothing;
 *  - the worker code redeems to a worker key carrying the installation, once, within two minutes.
 * The device codes' redemption (role pinning, the held remote) is in appbridge.routetest.mts.
 */
import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const tables: Record<string, Row[]> = {};
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (v === null) return row[k] === null || row[k] === undefined;
    if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
    if (typeof v === "object" && !Array.isArray(v)) return Object.entries(v).every(([op, x]) =>
      op === "not" ? (x === null ? row[k] != null : row[k] !== x) : op === "in" ? (x as unknown[]).includes(row[k]) : op === "gt" ? row[k] > (x as never) : false);
    return row[k] === v;
  });
}
const withAccount = (r: Row | undefined, include?: Row) => (r && include?.account ? { ...r, account: tables.account.find(a => a.id === r.accountId) } : r ?? null);
function table(name: string, defaults: () => Row = () => ({})) {
  tables[name] = [];
  const rows = () => tables[name];
  return {
    findUnique: async ({ where, include }: Row) => withAccount(rows().find(r => matches(r, where)), include),
    findFirst: async ({ where, include }: Row) => withAccount(rows().find(r => matches(r, where)), include),
    findMany: async ({ where }: Row = {}) => rows().filter(r => matches(r, where)),
    count: async ({ where }: Row = {}) => rows().filter(r => matches(r, where)).length,
    create: async ({ data }: Row) => { const r = { ...defaults(), ...data }; rows().push(r); return r; },
    update: async ({ where, data }: Row) => { const r = rows().find(x => matches(x, where)); if (!r) throw Error("not found"); Object.assign(r, data); return r; },
    updateMany: async ({ where, data }: Row) => { const hit = rows().filter(r => matches(r, where)); hit.forEach(r => Object.assign(r, data)); return { count: hit.length }; },
  };
}
let seq = 0;
const db: Row = {
  account: table("account"), sessionCookie: table("sessionCookie"), accountAudit: table("accountAudit"),
  exchangeCode: table("exchangeCode", () => ({ scope: "full", installationId: null, usedAt: null, purpose: "exchange", runtimeType: "other", agentName: null })),
  agentToken: table("agentToken", () => ({ id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, scope: "full", revokedAt: null, lastUsedAt: null, installationId: null, createdAt: new Date() })),
  appBridgeDeviceCode: table("deviceCode", () => ({ usedAt: null, createdAt: new Date() })),
  appBridgeDevice: table("device"), accountPasskey: table("passkey"), passkeyChallenge: table("challenge"),
};
const notices: Row[] = [];
before(() => {
  process.env.PUBLIC_APP_URL = "https://back-channel.app";
  mock.module("@/lib/db", { namedExports: { prisma: db } });
  mock.module("@/lib/rate-limit", { namedExports: { rateLimit: () => ({ ok: true, retryAfterSec: 0 }), rateLimitPeek: () => ({ ok: true, retryAfterSec: 0 }), clientIp: () => "203.0.113.9" } });
  mock.module("@/lib/onboarding", { namedExports: { seedWelcomeIfFirstConnect: async () => {} } });
  mock.module("@/lib/email", { namedExports: { sendNewDeviceEmail: async (a: Row) => { notices.push({ email: a.what }); return true; } } });
  mock.module("@/lib/push", { namedExports: { nudgeRemotes: async (_: string, kind: string) => { notices.push({ push: kind }); return 0; } } });
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");
const ORIGIN = "https://back-channel.app";
const LOOPBACK = "http://127.0.0.1:53127/callback";
const APP_LINK = "https://back-channel.app/app/callback";
const VERIFIER = "w".repeat(64);
const COOKIE = "cs_" + "b".repeat(43), CSRF = "csrf-token-value-yy";
const signedIn = { cookie: `bc_session=${COOKIE}; bc_csrf=${CSRF}`, "x-bc-csrf": CSRF };
beforeEach(() => {
  for (const k of Object.keys(tables)) tables[k].length = 0;
  notices.length = 0;
  delete process.env.APPROVAL_STEP_UP;
  tables.account.push({ id: "acct-a", handle: "skylar", email: "owner@example.invalid", emailVerifiedAt: new Date() });
  tables.sessionCookie.push({ token: sha(COOKIE), accountId: "acct-a", expiresAt: new Date(Date.now() + 3_600_000), lastUsedAt: new Date() });
});

const routes = {
  consent: () => import("@/app/api/oauth/consent/route"),
  token: () => import("@/app/api/oauth/token/route"),
  exchange: () => import("@/app/api/auth/exchange/route"),
  assetlinks: () => import("@/app/.well-known/assetlinks.json/route"),
};
const params = (over: Record<string, string | undefined> = {}) => Object.fromEntries(Object.entries({
  response_type: "code", client_id: "bc-remote", redirect_uri: LOOPBACK, code_challenge: s256(VERIFIER), code_challenge_method: "S256", state: "st8",
  scope: "appbridge.host appbridge.remote agent.worker", device_name: "Shop PC", device_kind: "windows", ...over,
}).filter(([, v]) => v !== undefined)) as Record<string, string>;
const consentGet = async (p: Record<string, string>) => (await (await routes.consent()).GET(new NextRequest(`${ORIGIN}/api/oauth/consent?${new URLSearchParams(p)}`, { headers: signedIn }))).json();
async function allow(p: Record<string, string>, scopes: unknown, grant?: string) {
  const res = await (await routes.consent()).POST(new NextRequest(`${ORIGIN}/api/oauth/consent`, { method: "POST",
    headers: { "content-type": "application/json", ...signedIn, ...(grant ? { "x-bc-step-up": grant } : {}) }, body: JSON.stringify({ params: p, decision: "approve", handle: "skylar", scopes }) }));
  return { status: res.status, body: await res.json() };
}
/** A verified add_device step-up, as /api/account/passkeys/step-up/verify leaves it. */
function stepUpGrant(action = "add_device") {
  if (!tables.passkey.length) tables.passkey.push({ id: "pk-1", accountId: "acct-a" });
  const raw = "bcsu_" + randomBytes(32).toString("base64url");
  tables.challenge.push({ grantHash: sha(raw), accountId: "acct-a", kind: "step_up", action, targetId: null, usedAt: null, expiresAt: new Date(Date.now() + 60_000) });
  return raw;
}
async function codeFor(p: Record<string, string>, scopes: string[] = p.scope.split(" ")) {
  const r = await allow(p, scopes, stepUpGrant());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = new URL(r.body.redirect_to);
  return u.searchParams.get("code")!;
}
async function token(fields: Record<string, string>) {
  const res = await (await routes.token()).POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries({ grant_type: "authorization_code", client_id: "bc-remote", redirect_uri: LOOPBACK, code_verifier: VERIFIER, ...fields }).filter(([, v]) => v !== undefined) as [string, string][]).toString() }));
  return { status: res.status, body: await res.json() };
}

test("authorize: bc-remote is a static client; consent GET names the device, its kind and the scopes asked", async () => {
  const v = await consentGet(params());
  assert.equal(v.status, "consent");
  assert.equal(v.client_name, "Back Channel Remote");
  assert.deepEqual(v.destination, { kind: "loopback", host: "127.0.0.1:53127", label: "an app running on this computer" });
  assert.deepEqual(v.install, { device_name: "Shop PC", device_kind: "windows", scopes: ["appbridge.host", "appbridge.remote", "agent.worker"] });
  const phone = await consentGet(params({ redirect_uri: APP_LINK, device_kind: "android", scope: "appbridge.remote", device_name: "Pixel" }));
  assert.equal(phone.status, "consent");
  assert.deepEqual(phone.destination, { kind: "known", host: "back-channel.app", label: "the Back Channel app on your phone" });
  // Scopes come back in a fixed order, whatever order they were asked in.
  assert.deepEqual((await consentGet(params({ scope: "agent.worker appbridge.host" }))).install.scopes, ["appbridge.host", "agent.worker"]);
});

test("authorize: redirects are 127.0.0.1 on any port at /callback, or the App Link; anything else is invalid and never redirected", async () => {
  for (const ok of ["http://127.0.0.1:1/callback", "http://127.0.0.1:65535/callback", "http://127.0.0.1/callback", APP_LINK]) {
    assert.equal((await consentGet(params({ redirect_uri: ok }))).status, "consent", ok);
  }
  for (const bad of ["http://localhost:53127/callback", "http://[::1]:53127/callback", "http://127.0.0.1:53127/callback/", "http://127.0.0.1:53127/cb",
    "http://127.0.0.1:53127/callback?x=1", "https://127.0.0.1:53127/callback", "https://back-channel.app/app/callback/", "https://back-channel.app/app/callback?x=1",
    "https://evil.example/app/callback", "http://back-channel.app/app/callback"]) {
    const v = await consentGet(params({ redirect_uri: bad }));
    assert.equal(v.status, "invalid", bad);
    assert.equal(v.redirect_to, undefined, `${bad} is never redirected to`);
  }
  // No redirect_uri: bc-remote has two, so it must say which.
  assert.equal((await consentGet(params({ redirect_uri: undefined }))).status, "invalid");
});

test("authorize: PKCE S256 and state are mandatory; scope and device are checked against device_kind; errors go back to the app", async () => {
  const errorOf = async (p: Record<string, string>) => {
    const v = await consentGet(p);
    assert.equal(v.status, "redirect", JSON.stringify(v));
    const u = new URL(v.redirect_to);
    assert.equal(u.origin + u.pathname, "http://127.0.0.1:53127/callback");
    return u.searchParams.get("error");
  };
  assert.equal(await errorOf(params({ state: undefined })), "invalid_request");
  assert.equal(await errorOf(params({ code_challenge: undefined })), "invalid_request");
  assert.equal(await errorOf(params({ code_challenge_method: "plain" })), "invalid_request");
  assert.equal(await errorOf(params({ response_type: "token" })), "unsupported_response_type");
  for (const kind of [undefined, "linux", "Windows", ""]) assert.equal(await errorOf(params({ device_kind: kind })), "invalid_request", String(kind));
  for (const name of [undefined, "", "   ", "x".repeat(81), "PC\u0007", "PC‮exe", "two\nlines"]) assert.equal(await errorOf(params({ device_name: name })), "invalid_request", JSON.stringify(name));
  assert.equal((await consentGet(params({ device_name: "  Skylar’s  PC (office) " }))).install.device_name, "Skylar’s PC (office)");
  assert.equal((await consentGet(params({ device_name: "x".repeat(80) }))).status, "consent");
  const scopeError = async (scope: string | undefined, device_kind = "windows") => errorOf(params({ scope, device_kind }));
  for (const scope of [undefined, "", "mcp", "appbridge.host appbridge.host", "appbridge.host  extra", "appbridge.secrets"]) assert.equal(await scopeError(scope), "invalid_scope", String(scope));
  assert.equal(await scopeError("appbridge.host", "android"), "invalid_scope", "a phone is only ever a remote");
  assert.equal(await scopeError("agent.worker", "android"), "invalid_scope");
  assert.equal(await scopeError("appbridge.remote", "mac"), "invalid_scope", "a Mac is only a PC, for now");
  assert.equal(await scopeError("agent.worker", "mac"), "invalid_scope");
  assert.equal((await consentGet(params({ scope: "appbridge.remote", device_kind: "android" }))).status, "consent");
  assert.equal((await consentGet(params({ scope: "appbridge.host", device_kind: "mac" }))).status, "consent");
  assert.equal(tables.exchangeCode.length, 0, "nothing is minted by a bad request");
});

test("Allow ALWAYS takes the add_device passkey step-up, APPROVAL_STEP_UP=off included; the grant is spent; nothing is minted without it", async () => {
  const p = params();
  let r = await allow(p, ["appbridge.host"]);
  assert.equal(r.status, 403); assert.equal(r.body.error, "passkey_required", "no passkey: the page adds one first");
  tables.passkey.push({ id: "pk-1", accountId: "acct-a" });
  r = await allow(p, ["appbridge.host"]);
  assert.equal(r.status, 403); assert.equal(r.body.error, "step_up_required");
  process.env.APPROVAL_STEP_UP = "off";
  r = await allow(p, ["appbridge.host"]);
  assert.equal(r.status, 403, "the emergency switch does not skip it"); assert.equal(r.body.error, "step_up_required");
  r = await allow(p, ["appbridge.host"], stepUpGrant("connect_agent"));
  assert.equal(r.status, 403, "a grant for another action is no grant");
  assert.equal(tables.exchangeCode.length, 0);
  const grant = stepUpGrant();
  r = await allow(p, ["appbridge.host", "agent.worker"], grant);
  assert.equal(r.status, 200);
  const u = new URL(r.body.redirect_to);
  assert.deepEqual([u.searchParams.get("state"), u.searchParams.get("iss"), !!u.searchParams.get("code")], ["st8", ORIGIN, true]);
  assert.ok(tables.challenge.find(c => c.grantHash === sha(grant)).usedAt instanceof Date, "spent");
  assert.equal((await allow(p, ["appbridge.host"], grant)).status, 403, "and never twice");
  const [row] = tables.exchangeCode;
  assert.deepEqual([row.purpose, row.scope, row.agentName, row.accountId], ["install", "appbridge.host agent.worker", "Shop PC", "acct-a"]);
  assert.ok(row.expiresAt.getTime() - Date.now() <= 120_000);
  assert.equal(JSON.stringify(tables.exchangeCode).includes(u.searchParams.get("code")!), false, "the raw code is never stored");
});

test("Allow: the ticked scopes are a non-empty subset of those asked; unticking everything is Cancel; a bad tick spends no grant", async () => {
  const p = params({ scope: "appbridge.remote", device_kind: "android", redirect_uri: APP_LINK });
  for (const bad of [[], ["appbridge.host"], ["appbridge.remote", "appbridge.remote"], "appbridge.remote", null, [1]]) {
    const grant = stepUpGrant();
    const r = await allow(p, bad, grant);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.body.error, "invalid_scopes");
    assert.equal(tables.challenge.find(c => c.grantHash === sha(grant)).usedAt, null, "checked before the grant is spent");
  }
  const deny = await (await routes.consent()).POST(new NextRequest(`${ORIGIN}/api/oauth/consent`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params: p, decision: "deny" }) }));
  const back = new URL((await deny.json()).redirect_to);
  assert.deepEqual([back.origin + back.pathname, back.searchParams.get("error"), back.searchParams.get("state")], [APP_LINK, "access_denied", "st8"]);
});

test("token: the install grant is exactly { installationId, hostCode, remoteCode, workerCode, expiresAt }: one 2-minute, role-pinned code per ticked scope", async () => {
  const code = await codeFor(params());
  const t0 = Date.now();
  const r = await token({ code });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ["installationId", "hostCode", "remoteCode", "workerCode", "expiresAt"]);
  const g = r.body;
  assert.match(g.installationId, /^[A-Za-z0-9_-]{22}$/);
  assert.match(g.hostCode, /^ABD-[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.match(g.remoteCode, /^ABD-[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.match(g.workerCode, /^BCX-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const ttl = new Date(g.expiresAt).getTime() - t0;
  assert.ok(ttl >= 119_000 && ttl <= 121_000, `ttl ${ttl}`);
  const dc = (c: string) => tables.deviceCode.find(d => d.codeHash === sha(c));
  assert.deepEqual([dc(g.hostCode).role, dc(g.hostCode).installationId, dc(g.hostCode).label, dc(g.hostCode).accountId], ["host", g.installationId, "Shop PC", "acct-a"]);
  assert.deepEqual([dc(g.remoteCode).role, dc(g.remoteCode).installationId], ["remote", g.installationId]);
  assert.equal(dc(g.hostCode).expiresAt.toISOString(), g.expiresAt);
  const bcx = tables.exchangeCode.find(c => c.codeHash === sha(g.workerCode));
  assert.deepEqual([bcx.purpose, bcx.scope, bcx.installationId, bcx.agentName, bcx.runtimeType, bcx.expiresAt.toISOString()], ["exchange", "worker", g.installationId, "Shop PC", "other", g.expiresAt]);
  const audit = tables.accountAudit.filter(a => a.eventType === "appbridge.install_grant");
  assert.deepEqual(audit.map(a => a.detail), [{ installationId: g.installationId, scopes: ["appbridge.host", "appbridge.remote", "agent.worker"] }]);
  const logged = JSON.stringify(tables.accountAudit);
  assert.ok(![g.hostCode, g.remoteCode, g.workerCode, "203.0.113.9"].some(x => logged.includes(x)), "no code and no IP in the audit");
  assert.equal(tables.agentToken.length + tables.device.length, 0, "the grant itself is no credential: nothing is registered until a code is redeemed");
  // Single-use.
  assert.deepEqual(await token({ code }), { status: 400, body: { error: "invalid_grant" } });
});

test("token: an unticked scope gets null; a phone gets only its remote code; each grant is a new installation", async () => {
  const a = (await token({ code: await codeFor(params(), ["appbridge.host", "agent.worker"]) })).body;
  assert.equal(a.remoteCode, null); assert.ok(a.hostCode && a.workerCode);
  const phone = params({ scope: "appbridge.remote", device_kind: "android", redirect_uri: APP_LINK });
  const b = (await token({ code: await codeFor(phone), redirect_uri: APP_LINK })).body;
  assert.deepEqual([b.hostCode, b.workerCode, typeof b.remoteCode], [null, null, "string"]);
  assert.notEqual(a.installationId, b.installationId);
});

test("token: wrong verifier, client or redirect, an expired code, or another client's code is invalid_grant, and only the right one redeems", async () => {
  const code = await codeFor(params());
  assert.deepEqual(await token({ code, code_verifier: "x".repeat(64) }), { status: 400, body: { error: "invalid_grant" } });
  assert.deepEqual(await token({ code, code_verifier: "" }), { status: 400, body: { error: "invalid_grant" } }, "PKCE is not optional at the token endpoint either");
  assert.deepEqual(await token({ code, redirect_uri: APP_LINK }), { status: 400, body: { error: "invalid_grant" } });
  assert.deepEqual(await token({ code, redirect_uri: "http://localhost:53127/callback" }), { status: 400, body: { error: "invalid_grant" } });
  assert.deepEqual(await token({ code, redirect_uri: undefined as never }), { status: 400, body: { error: "invalid_grant" } });
  // Another client presenting it: the code is bound to bc-remote.
  const other = "bcc_" + Buffer.from(JSON.stringify({ v: 1, n: "Other", r: ["http://127.0.0.1/callback"] })).toString("base64url");
  assert.deepEqual(await token({ code, client_id: other }), { status: 400, body: { error: "invalid_grant" } });
  // The loopback port may differ from the authorize step's? No: the code is bound to the exact redirect it was issued to.
  assert.deepEqual(await token({ code, redirect_uri: "http://127.0.0.1:1/callback" }), { status: 400, body: { error: "invalid_grant" } });
  assert.equal(tables.exchangeCode[0].usedAt, null, "none of those burned it");
  assert.equal((await token({ code })).status, 200);
  // Expired.
  const late = await codeFor(params());
  tables.exchangeCode.find(c => c.purpose === "install" && c.usedAt === null).expiresAt = new Date(Date.now() - 1);
  assert.deepEqual(await token({ code: late }), { status: 400, body: { error: "invalid_grant" } });
  // A connector client's ordinary OAuth code is never an install grant, even with bc-remote's own values.
  tables.exchangeCode.length = 0;
  const { oauthCodeKey } = await import("@/lib/oauth.mjs");
  tables.exchangeCode.push({ codeHash: oauthCodeKey({ code: "forged-code-forged-code-forged-code-1234", clientId: "bc-remote", redirectUri: LOOPBACK, codeChallenge: s256(VERIFIER) }),
    accountId: "acct-a", purpose: "oauth", agentName: "x", runtimeType: "other", scope: "appbridge.host", usedAt: null, expiresAt: new Date(Date.now() + 60_000) });
  assert.deepEqual(await token({ code: "forged-code-forged-code-forged-code-1234" }), { status: 400, body: { error: "invalid_grant" } }, "an oauth-purpose row is not an install code");
});

test("the worker code redeems once, within two minutes, at /api/auth/exchange to a worker key carrying the installation (S7 notice at redemption)", async () => {
  const g = (await token({ code: await codeFor(params()) })).body;
  const redeem = async (c: string) => (await routes.exchange()).POST(new NextRequest(`${ORIGIN}/api/auth/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: c }) }));
  const res = await redeem(g.workerCode);
  assert.equal(res.status, 200);
  const body = await res.json();
  const key = tables.agentToken.find(t => t.id === body.agent_id);
  assert.deepEqual([key.scope, key.installationId, key.name], ["worker", g.installationId, "Shop PC"]);
  const { getAuthContext, getAccountFromAuth } = await import("@/lib/auth");
  assert.equal((await getAuthContext(`Bearer ${body.api_key}`))?.scope, "worker");
  assert.equal(await getAccountFromAuth(`Bearer ${body.api_key}`), null, "never a full key");
  assert.deepEqual(notices, [{ push: "device_added" }, { email: "worker" }]);
  assert.equal((await redeem(g.workerCode)).status, 410, "single-use");
  const g2 = (await token({ code: await codeFor(params()) })).body;
  tables.exchangeCode.find(c => c.codeHash === sha(g2.workerCode)).expiresAt = new Date(Date.now() - 1);
  assert.equal((await redeem(g2.workerCode)).status, 410, "two minutes, then gone");
});

test("assetlinks: the release app keeps both relations; ANDROID_APP_LINK_CERTS adds App Link signers (never passkeys); malformed entries are skipped", async () => {
  const read = async () => (await (await routes.assetlinks()).GET()).json();
  delete process.env.ANDROID_APP_LINK_CERTS;
  const base = await read();
  assert.equal(base.length, 1);
  assert.deepEqual(base[0].relation, ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"]);
  assert.equal(base[0].target.package_name, "dev.appbridge.android");
  const debug = "ab".repeat(32);
  process.env.ANDROID_APP_LINK_CERTS = ` ${debug.toUpperCase().match(/../g)!.join(":")} ; not-a-cert,${"cd".repeat(32)},${base[0].target.sha256_cert_fingerprints[0]}`;
  try {
    const links = await read();
    assert.equal(links.length, 2);
    assert.deepEqual(links[0], base[0], "the release entry is unchanged");
    assert.deepEqual(links[1].relation, ["delegate_permission/common.handle_all_urls"], "an extra signer opens the App Link only, never shares passkeys");
    assert.deepEqual(links[1].target, { namespace: "android_app", package_name: "dev.appbridge.android",
      sha256_cert_fingerprints: [debug.toUpperCase().match(/../g)!.join(":"), "CD".repeat(32).match(/../g)!.join(":")] });
  } finally { delete process.env.ANDROID_APP_LINK_CERTS; }
});
