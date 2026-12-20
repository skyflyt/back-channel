import { test, before, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { NextRequest } from "next/server";
import { PrismaClientKnownRequestError, PrismaClientUnknownRequestError } from "@prisma/client/runtime/library";

// ── In-memory Prisma: enough of the query surface for src/lib/appbridge.ts ──
// $transaction snapshots every table and restores it if the callback throws,
// like a real rollback, so "refusals are values, consumption commits" is tested.
type Row = Record<string, any>;
function matches(row: Row | undefined, where: Row | undefined): boolean {
  if (!row) return false;
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === "OR") return (v as Row[]).some(w => matches(row, w));
    if (k === "hostDeviceId_enrollmentId" || k === "accountId_feature") return matches(row, v);
    if (v instanceof Date) return row[k]?.getTime() === v.getTime();
    if (v && typeof v === "object") return Object.entries(v).every(([op, x]: [string, any]) =>
      op === "gt" ? row[k] > x : op === "gte" ? row[k] >= x : op === "lt" ? row[k] < x : op === "not" ? row[k] !== x : op === "in" ? (x as unknown[]).includes(row[k]) : false);
    return row[k] === v;
  });
}
const tables: Record<string, Row[]> = {};
function table(name: string, defaults: () => Row = () => ({})) {
  tables[name] = [];
  const rows = () => tables[name];
  return {
    findUnique: async ({ where }: any) => rows().find(r => matches(r, where)) ?? null,
    findFirst: async ({ where }: any) => rows().find(r => matches(r, where)) ?? null,
    findMany: async ({ where, take, orderBy }: any) => {
      let hit = rows().filter(r => matches(r, where));
      // One-key orderBy (a stable sort); the list orderings of the other queries keep insertion order, as before.
      if (orderBy && !Array.isArray(orderBy)) {
        const [[k, dir]] = Object.entries(orderBy) as [string, unknown][];
        if (dir === "asc" || dir === "desc") hit = [...hit].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (dir === "desc" ? -1 : 1));
      }
      return hit.slice(0, take ?? Infinity);
    },
    create: async ({ data }: any) => { const r = { ...defaults(), ...data }; rows().push(r); return r; },
    update: async ({ where, data }: any) => { const r = rows().find(x => matches(x, where)); if (!r) throw new Error("not found"); return Object.assign(r, data); },
    updateMany: async ({ where, data }: any) => { const hit = rows().filter(r => matches(r, where)); hit.forEach(r => Object.assign(r, data)); return { count: hit.length }; },
    deleteMany: async ({ where }: any) => { const keep = rows().filter(r => !matches(r, where)); const count = rows().length - keep.length; tables[name] = keep; return { count }; },
    upsert: async ({ where, create, update }: any) => { const r = rows().find(x => matches(x, where)); if (r) return Object.assign(r, update); const n = { ...defaults(), ...create }; rows().push(n); return n; },
  };
}
const db: any = {
  account: table("account"),
  accountAudit: table("accountAudit", () => ({ createdAt: new Date() })),
  appBridgeDevice: table("device", () => ({ label: null, enabled: true, relayEnabled: false, routeDescriptor: null, identitySpkiSha256: null, accountPairing: false, routeUpdatedAt: null, createdAt: new Date(), revokedAt: null, pushToken: null, installationId: null })),
  appBridgeCredential: table("credential", () => ({ createdAt: new Date(), revokedAt: null })),
  appBridgeDeviceCode: table("code", () => ({ createdAt: new Date(), usedAt: null })),
  appBridgePairing: table("pairing", () => ({ attestedAt: new Date(), withdrawnAt: null })),
  appBridgeEntitlement: table("entitlement", () => ({ updatedAt: new Date() })),
  appBridgePass: table("pass", () => ({ createdAt: new Date(), consumedAt: null, remoteDeviceId: null, enrollmentId: null })),
  appBridgeLease: table("lease", () => ({ createdAt: new Date() })),
  appBridgeConnectionEvent: table("connection", () => ({ id: crypto.randomUUID(), at: new Date() })),
  // The gate also reads Remote subscriptions (remote-entitlement.ts); billing.routetest.mts covers them.
  remoteSubscription: table("remoteSubscription"),
  // Remote app sessions (docs/remote-app-sessions.md): the gate reads one, and its agents, for an "agent"
  // lease, and revoking a PC ends the sessions bound to it. remote-app.routetest.mts covers the sessions.
  remoteAppSession: table("remoteAppSession", () => ({ kind: "agent", executorAgentId: null, listTaskId: null, createdAt: new Date(), endedAt: null, endReason: null })),
  agentToken: table("agentToken", () => ({ revokedAt: null, scope: "full" })),
  // S6: a PC's pin history; S5: the dashboard's approve-unlock spends a passkey step-up grant.
  appBridgePinHistory: table("pinHistory", () => ({ id: crypto.randomUUID(), firstSeenAt: new Date() })),
  accountPasskey: table("passkey"),
  passkeyChallenge: table("challenge"),
};
db.accountPasskey.count = async ({ where }: any) => (await db.accountPasskey.findMany({ where })).length;
const credentialFind = db.appBridgeCredential.findUnique;
db.appBridgeCredential.findUnique = async (args: any) => {
  const c = await credentialFind(args);
  return c && args.include?.device ? { ...c, device: tables.device.find(d => d.id === c.deviceId) } : c;
};
// transactionFaults: one per attempt, raised at COMMIT after the callback ran, with its writes
// rolled back, the way Postgres aborts a serializable transaction. A fault's `winner` then runs as
// the concurrent transaction that won the conflict and committed.
let transactionFaults: unknown[] = []; let transactionCalls = 0;
db.$transaction = async (fn: any, options: any) => {
  transactionCalls++;
  assert.equal(options?.isolationLevel, "Serializable");
  const snapshot = structuredClone(tables);
  let result: unknown;
  try { result = await fn(db); } catch (e) { Object.assign(tables, snapshot); throw e; }
  const fault = transactionFaults.shift();
  if (!fault) return result;
  Object.assign(tables, snapshot);
  if (typeof fault === "object" && "winner" in fault) { (fault as { winner: () => void }).winner(); throw (fault as { abort: unknown }).abort; }
  throw fault;
};

// A real counter (one window per test), so budgets and their separation are exercised, not assumed.
// `limited` still forces every bucket shut.
let limited = false;
const hits = new Map<string, number>();
before(() => {
  mock.module("@/lib/db", { namedExports: { prisma: db } });
  mock.module("@/lib/rate-limit", { namedExports: {
    rateLimit: (bucket: string, key: string, max: number) => { const k = `${bucket}:${key}`; const n = (hits.get(k) ?? 0) + 1; hits.set(k, n); return { ok: !limited && n <= max, retryAfterSec: 7 }; },
    rateLimitPeek: (bucket: string, key: string, max: number) => ({ ok: !limited && (hits.get(`${bucket}:${key}`) ?? 0) < max, retryAfterSec: 7 }),
  } });
  mock.module("@/lib/auth", { namedExports: {
    SESSION_COOKIE_NAME: "bc_session", CSRF_COOKIE_NAME: "bc_csrf", CSRF_HEADER: "x-bc-csrf",
    csrfValid: (h: string | null, c: string | null) => !!h && !!c && h === c,
    getAccountFromCookie: async (v: string | undefined) => tables.account.find(a => a.cookie === v) ?? null,
    // The install grant (S8) mints its worker code with these; only its device codes are redeemed here.
    generateExchangeCode: () => `BCX-${randomBytes(4).toString("hex").toUpperCase()}`,
    hashToken: (raw: string) => createHash("sha256").update(raw).digest("hex"),
  } });
});
function reset() {
  for (const k of Object.keys(tables)) tables[k] = [];
  limited = false; hits.clear(); transactionFaults = []; transactionCalls = 0;
  process.env.APPBRIDGE_REMOTE_ACCESS = "on";
  process.env.APPBRIDGE_RELAY_PUBLIC_KEY = RELAY_PUBLIC_KEY;
  delete process.env.APPBRIDGE_RELAY_URL;
  process.env.ADMIN_EMAILS = "owner@example.com";
  tables.account.push(
    { id: "acct-a", handle: "skylar", email: "owner@example.com", admin: false, emailVerifiedAt: new Date(), cookie: "cs_a" },
    { id: "acct-b", handle: "other", email: "other@example.com", admin: true, emailVerifiedAt: new Date(), cookie: "cs_b" },
  );
}
beforeEach(reset);

// ── Helpers ──
const routes = {
  exchange: () => import("@/app/api/appbridge/v1/devices/exchange/route"),
  self: () => import("@/app/api/appbridge/v1/devices/self/route"),
  credential: () => import("@/app/api/appbridge/v1/devices/self/credential/route"),
  connector: () => import("@/app/api/appbridge/v1/devices/self/connector/route"),
  relaySwitch: () => import("@/app/api/appbridge/v1/hosts/self/relay/route"),
  pairing: () => import("@/app/api/appbridge/v1/hosts/self/pairings/[enrollmentId]/route"),
  pairings: () => import("@/app/api/appbridge/v1/hosts/self/pairings/route"),
  presence: () => import("@/app/api/appbridge/v1/relay/presence-passes/route"),
  passes: () => import("@/app/api/appbridge/v1/relay/passes/route"),
  agentPasses: () => import("@/app/api/appbridge/v1/relay/agent-passes/route"),
  supportPasses: () => import("@/app/api/appbridge/v1/relay/support-passes/route"),
  supportClientPasses: () => import("@/app/api/appbridge/v1/relay/support-client-passes/route"),
  redeem: () => import("@/app/api/appbridge/v1/relay/redeem/route"),
  renew: () => import("@/app/api/appbridge/v1/relay/renew/route"),
  release: () => import("@/app/api/appbridge/v1/relay/release/route"),
  codes: () => import("@/app/api/appbridge/v1/account/device-codes/route"),
  devices: () => import("@/app/api/appbridge/v1/account/devices/route"),
  device: () => import("@/app/api/appbridge/v1/account/devices/[id]/route"),
  connections: () => import("@/app/api/appbridge/v1/account/connections/route"),
  entitlements: () => import("@/app/api/appbridge/v1/admin/entitlements/route"),
};
function req(method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("https://back-channel.app/api/appbridge/v1/x", { method, headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
const bearer = (credential: string) => ({ authorization: `Bearer ${credential}` });
// The relay's Ed25519 identity: it signs, the broker verifies with the public half.
const relayKeys = generateKeyPairSync("ed25519");
const RELAY_PUBLIC_KEY = relayKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const relayMarkers = { "x-forwarded-for": "203.0.113.77", "user-agent": "relay-ua-marker" };
type SignOpts = { seconds?: number; nonce?: string; key?: KeyObject; signedBody?: string };
function relaySignature(path: string, raw: string, o: SignOpts = {}) {
  const seconds = String(o.seconds ?? Math.floor(Date.now() / 1000));
  const nonce = o.nonce ?? randomBytes(16).toString("base64url");
  const hash = createHash("sha256").update(o.signedBody ?? raw).digest("hex");
  const sig = sign(null, Buffer.from(`appbridge-relay-broker-v1\nPOST\n${path}\n${seconds}\n${nonce}\n${hash}`), o.key ?? relayKeys.privateKey).toString("base64url");
  return `AppBridge-Relay v1.${seconds}.${nonce}.${sig}`;
}
function relayReq(route: "redeem" | "renew" | "release", body: unknown, o: SignOpts = {}, headers?: Record<string, string>) {
  const path = `/api/appbridge/v1/relay/${route}`;
  const raw = JSON.stringify(body);
  return new NextRequest(`https://back-channel.app${path}`, { method: "POST", body: raw,
    headers: { "content-type": "application/json", ...relayMarkers, ...(headers ?? { authorization: relaySignature(path, raw, o) }) } });
}
const cookie = (acct = "a", csrf = true) => ({ cookie: `bc_session=cs_${acct}; bc_csrf=tok`, ...(csrf ? { "x-bc-csrf": "tok" } : {}) });
const params = <T,>(p: T) => ({ params: Promise.resolve(p) });
function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = publicKey.export({ type: "spki", format: "der" });
  return { spki: der.toString("base64"), fp: createHash("sha256").update(der).digest("hex").toUpperCase(),
    sign: (m: string) => sign("sha256", Buffer.from(m), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
}
async function mint(role: "host" | "remote", acct = "a", label?: string) {
  const r = await (await routes.codes()).POST(req("POST", { role, ...(label ? { label } : {}) }, cookie(acct)));
  assert.equal(r.status, 200); return (await r.json()).code as string;
}
async function register(role: "host" | "remote", acct = "a", label?: string) {
  const key = newKey(); const code = await mint(role, acct, label);
  const r = await (await routes.exchange()).POST(req("POST", { code, role, connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) }));
  assert.equal(r.status, 200);
  const body = await r.json();
  return { ...body, key } as { deviceId: string; credential: string; scopes: string[]; expiresAt: string; key: ReturnType<typeof newKey> };
}
async function entitle(handle = "skylar", active = true) {
  const r = await (await routes.entitlements()).PUT(req("PUT", { handle, active }, cookie("a"))); assert.equal(r.status, 200);
}
async function setRelay(host: { credential: string }, enabled: boolean) {
  const r = await (await routes.relaySwitch()).PUT(req("PUT", { enabled }, bearer(host.credential))); assert.equal(r.status, 200);
}
async function attest(host: { credential: string }, remoteDeviceId: string, enrollmentId = "enr-1", extra: Record<string, unknown> = {}) {
  return (await routes.pairing()).PUT(req("PUT", { remoteDeviceId, ...extra }, bearer(host.credential)), params({ enrollmentId }));
}
async function ready() {
  const host = await register("host"); const remote = await register("remote");
  await entitle(); await setRelay(host, true);
  assert.equal((await attest(host, remote.deviceId)).status, 204);
  return { host, remote };
}
async function sessionPass(remote: { credential: string }, hostDeviceId: string, enrollmentId = "enr-1") {
  return (await routes.passes()).POST(req("POST", { hostDeviceId, enrollmentId }, bearer(remote.credential)));
}
async function redeem(pass: string, purpose: string, connectorSpkiSha256: string, headers?: Record<string, string>) {
  return (await routes.redeem()).POST(relayReq("redeem", { pass, purpose, connectorSpkiSha256 }, {}, headers));
}
async function renew(leaseId: string, o: SignOpts = {}) { return (await routes.renew()).POST(relayReq("renew", { leaseId }, o)); }
async function release(leaseId: string) { return (await routes.release()).POST(relayReq("release", { leaseId })); }
/** An approved, running remote app session bound to this PC (the dashboard approval itself is remote-app.routetest.mts's). */
function agentSession(host: { deviceId: string }, over: Record<string, unknown> = {}) {
  for (const id of ["agent-1", "agent-2"]) if (!tables.agentToken.some(a => a.id === id)) tables.agentToken.push({ id, accountId: "acct-a", revokedAt: null, scope: "full" });
  const s = { id: crypto.randomUUID(), accountId: "acct-a", kind: "agent", hostDeviceId: host.deviceId, agentTokenId: "agent-1", executorAgentId: null, listTaskId: null,
    goal: "Enter this week's invoices", appAllowList: ["QuickBooks"], status: "active", minutes: 30, createdAt: new Date(), startedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60_000), endedAt: null, endReason: null, ...over };
  tables.remoteAppSession.push(s); return s;
}
async function agentPass(host: { credential: string }, sessionId: string, extra: Record<string, unknown> = {}) {
  return (await routes.agentPasses()).POST(req("POST", { sessionId, ...extra }, bearer(host.credential)));
}

// ── Tests ──
test("device routes accept only an ab_ credential: bc_ keys, cookies, garbage and revoked credentials are 401", async () => {
  const host = await register("host");
  const self = await routes.self();
  for (const headers of [{}, bearer("bc_" + "x".repeat(32)), cookie("a"), bearer("ab_short"), { authorization: `Basic ${host.credential}` }]) {
    const r = await self.GET(req("GET", undefined, headers));
    assert.equal(r.status, 401); assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.equal((await self.GET(req("GET", undefined, bearer(host.credential)))).status, 200);
  // Even a credential row whose raw value is not ab_-shaped is refused: the prefix is enforced, not incidental.
  const agentKey = "bc_" + "A".repeat(43);
  tables.credential.push({ ...tables.credential[0], keyHash: createHash("sha256").update(agentKey).digest("hex") });
  assert.equal((await self.GET(req("GET", undefined, bearer(agentKey)))).status, 401);
  tables.credential[0].revokedAt = new Date();
  assert.equal((await self.GET(req("GET", undefined, bearer(host.credential)))).status, 401);
});

test("scopes follow the role: a remote cannot ask for presence passes or flip a relay switch; a host cannot ask for session passes", async () => {
  const { host, remote } = await ready();
  assert.deepEqual(host.scopes, ["appbridge.device", "appbridge.host.relay", "appbridge.relay.presence"]);
  assert.deepEqual(remote.scopes, ["appbridge.device", "appbridge.relay.pass", "appbridge.secrets"]);
  assert.equal((await (await routes.presence()).POST(req("POST", {}, bearer(remote.credential)))).status, 403);
  assert.equal((await (await routes.relaySwitch()).PUT(req("PUT", { enabled: true }, bearer(remote.credential)))).status, 403);
  assert.equal((await sessionPass(host, host.deviceId)).status, 403);
});

test("exchange: the code is one-use, role-bound, 10 minutes, and needs a P-256 proof over the code", async () => {
  const key = newKey(); const code = await mint("host");
  const exchange = (await routes.exchange()).POST;
  const bodyFor = (over: Record<string, unknown> = {}) => ({ code, role: "host", connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`), ...over });
  assert.equal((await exchange(req("POST", bodyFor({ proof: newKey().sign(`appbridge-device-exchange-v1:${code}`) })))).status, 400, "proof by another key");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  assert.equal((await exchange(req("POST", bodyFor({ connectorSpki: rsa })))).status, 400, "not P-256");
  const wrongRole = await exchange(req("POST", bodyFor({ role: "remote" })));
  assert.equal(wrongRole.status, 409); assert.equal(tables.code[0].usedAt, null, "a role mismatch does not burn the code");
  assert.equal((await exchange(req("POST", bodyFor({ extra: 1 })))).status, 400, "exact members");
  const ok = await exchange(req("POST", bodyFor()));
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.match(body.credential, /^ab_[A-Za-z0-9_-]{43}$/); assert.match(body.deviceId, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(tables.credential[0].keyHash, createHash("sha256").update(body.credential).digest("hex"), "only the hash is stored");
  assert.ok(!JSON.stringify(tables).includes(body.credential) && !JSON.stringify(tables).includes(code), "raw credential and code never stored");
  assert.equal((await exchange(req("POST", bodyFor()))).status, 410, "one use");
  const late = await mint("remote"); tables.code.find(c => c.role === "remote")!.expiresAt = new Date(Date.now() - 1);
  const k2 = newKey();
  assert.equal((await exchange(req("POST", { code: late, role: "remote", connectorSpki: k2.spki, proof: k2.sign(`appbridge-device-exchange-v1:${late}`) }))).status, 410, "expired");
  const again = await mint("remote");
  assert.equal((await exchange(req("POST", { code: again, role: "remote", connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${again}`) }))).status, 409, "a live device's key cannot be registered twice");
});

test("one device code: minted without a role it registers a host or a remote; a role-pinned code still refuses the other", async () => {
  const codes = (await routes.codes()).POST;
  const exchange = (await routes.exchange()).POST;
  const bodyFor = (code: string, role: string, key = newKey()) => ({ code, role, connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) });
  // Omitting role mints an "any" code; "any" is also accepted spelled out.
  const r1 = await codes(req("POST", {}, cookie("a"))); assert.equal(r1.status, 200);
  const anyCode = (await r1.json()).code as string;
  assert.equal(tables.code.find(c => c.codeHash === createHash("sha256").update(anyCode).digest("hex"))!.role, "any");
  assert.equal((await codes(req("POST", { role: "any", label: "Laptop" }, cookie("a")))).status, 200);
  // The app that redeems it decides the role: here the owner console, so it becomes a host.
  const asHost = await exchange(req("POST", bodyFor(anyCode, "host")));
  assert.equal(asHost.status, 200);
  const host = await asHost.json();
  assert.equal(tables.device.find(d => d.id === host.deviceId)!.role, "host");
  assert.deepEqual(host.scopes, ["appbridge.device", "appbridge.host.relay", "appbridge.relay.presence"], "a host's scopes, not a remote's");
  // The second "any" code, redeemed by the client, becomes a remote.
  const anyCode2 = tables.code.filter(c => c.role === "any" && !c.usedAt).map(c => c.codeHash);
  assert.equal(anyCode2.length, 1);
  const r3 = await codes(req("POST", {}, cookie("a"))); const anyCode3 = (await r3.json()).code as string;
  const asRemote = await exchange(req("POST", bodyFor(anyCode3, "remote")));
  assert.equal(asRemote.status, 200);
  const remote = await asRemote.json();
  assert.equal(tables.device.find(d => d.id === remote.deviceId)!.role, "remote");
  // A pinned code keeps its contract: a host code refuses a remote claim and the code is not burned.
  const pinned = await mint("host");
  assert.equal((await exchange(req("POST", bodyFor(pinned, "remote")))).status, 409);
  assert.equal(tables.code.find(c => c.codeHash === createHash("sha256").update(pinned).digest("hex"))!.usedAt, null);
  // The exchange itself still needs a real role: "any" is a minting word, not a claim.
  assert.equal((await exchange(req("POST", bodyFor(anyCode, "any")))).status, 400);
});

test("account routes: dashboard cookie only, CSRF on mutations, verified email to mint codes", async () => {
  const codes = (await routes.codes()).POST;
  assert.equal((await codes(req("POST", { role: "host" }))).status, 401);
  assert.equal((await codes(req("POST", { role: "host" }, bearer("bc_" + "x".repeat(32))))).status, 401, "an agent key cannot mint device codes");
  assert.equal((await codes(req("POST", { role: "host" }, cookie("a", false)))).status, 403, "csrf");
  assert.equal((await codes(req("POST", { role: "admin" }, cookie("a")))).status, 400);
  tables.account[0].emailVerifiedAt = null;
  assert.equal((await codes(req("POST", { role: "host" }, cookie("a")))).status, 409);
  tables.account[0].emailVerifiedAt = new Date();
  const r = await codes(req("POST", { role: "host", label: "  Workstation  " }, cookie("a")));
  assert.equal(r.status, 200); assert.match((await r.json()).code, /^ABD-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(tables.code[0].label, "Workstation");
  limited = true;
  const rl = await codes(req("POST", { role: "host" }, cookie("a")));
  assert.equal(rl.status, 429); assert.equal(rl.headers.get("retry-after"), "7");
});

test("entitlements: owner only (ADMIN_EMAILS, verified), cookie only", async () => {
  const put = (await routes.entitlements()).PUT;
  assert.equal((await put(req("PUT", { handle: "other", active: true }, cookie("b")))).status, 403, "admin=true but not the owner");
  assert.equal((await put(req("PUT", { handle: "other", active: true }, cookie("a", false)))).status, 403, "csrf");
  assert.equal((await put(req("PUT", { handle: "other", active: true }, { ...cookie("a"), ...bearer("bc_anything") }))).status, 403, "a bearer key is refused");
  assert.equal((await put(req("PUT", { handle: "other", active: true }, bearer("bc_anything")))).status, 403, "bearer alone");
  delete process.env.ADMIN_EMAILS;
  assert.equal((await put(req("PUT", { handle: "other", active: true }, cookie("a")))).status, 403, "ADMIN_EMAILS unset: closed");
  process.env.ADMIN_EMAILS = "owner@example.com";
  tables.account[0].emailVerifiedAt = null;
  assert.equal((await put(req("PUT", { handle: "other", active: true }, cookie("a")))).status, 403, "owner email not verified");
  tables.account[0].emailVerifiedAt = new Date();
  assert.equal(tables.entitlement.length, 0);
  assert.equal((await put(req("PUT", { handle: "nobody", active: true }, cookie("a")))).status, 404);
  assert.equal((await put(req("PUT", { handle: "other", active: true }, cookie("a")))).status, 200);
  assert.deepEqual(tables.entitlement.map(e => [e.accountId, e.feature, e.active]), [["acct-b", "appbridge.remote_access", true]]);
});

test("the whole path: pass, redeem, 7-day log, renew; every refusal is read fresh", async () => {
  const { host, remote } = await ready();
  const issued = await sessionPass(remote, host.deviceId);
  assert.equal(issued.status, 200);
  const { pass, expiresAt, relay: relayUrl } = await issued.json();
  assert.match(pass, /^[0-9A-F]{64}$/); assert.equal(relayUrl, "wss://relay.back-channel.app/v1/connect");
  assert.ok(Math.abs(new Date(expiresAt).getTime() - Date.now() - 60_000) < 2000);
  const r = await redeem(pass, "session", remote.key.fp);
  assert.equal(r.status, 200);
  const grant = await r.json();
  assert.deepEqual(Object.keys(grant).sort(), ["accountId", "clientConnectorSpkiSha256", "clientDeviceId", "enrollmentId", "hostConnectorSpkiSha256", "hostDeviceId", "leaseId"]);
  assert.deepEqual({ ...grant, leaseId: undefined }, { leaseId: undefined, accountId: "acct-a", hostDeviceId: host.deviceId, clientDeviceId: remote.deviceId, enrollmentId: "enr-1",
    hostConnectorSpkiSha256: host.key.fp, clientConnectorSpkiSha256: remote.key.fp });
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 403, "a pass is redeemable once");
  const log = await (await (await routes.connections()).GET(req("GET", undefined, cookie("a")))).json();
  assert.deepEqual(log.connections.map((c: any) => [c.hostDeviceId, c.remoteDeviceId]), [[host.deviceId, remote.deviceId]]);
  const renewed = await renew(grant.leaseId);
  assert.equal(renewed.status, 200);
  assert.deepEqual(await renewed.json(), { hostConnectorSpkiSha256: host.key.fp, clientConnectorSpkiSha256: remote.key.fp });
  // Turning the host's relay switch off ends the lease at its next renewal; pairings survive.
  await setRelay(host, false);
  assert.equal((await renew(grant.leaseId)).status, 403);
  assert.equal(tables.lease.length, 0, "a refused renewal deletes the lease");
  assert.equal(tables.pairing[0].withdrawnAt, null);
  assert.deepEqual(await (await sessionPass(remote, host.deviceId)).json(), { error: "relay_off" });
});

test("gate refusals, each read fresh", async () => {
  const { host, remote } = await ready();
  process.env.APPBRIDGE_REMOTE_ACCESS = "off";
  assert.deepEqual(await (await sessionPass(remote, host.deviceId)).json(), { error: "rollout_off" });
  process.env.APPBRIDGE_REMOTE_ACCESS = "on";
  await entitle("skylar", false);
  assert.deepEqual(await (await sessionPass(remote, host.deviceId)).json(), { error: "not_entitled" });
  await entitle("skylar", true);
  assert.deepEqual(await (await sessionPass(remote, host.deviceId, "enr-other")).json(), { error: "not_paired" });
  const foreign = await register("host", "b");
  const r = await sessionPass(remote, foreign.deviceId);
  assert.equal(r.status, 404, "a PC in another account does not exist to this remote");
  // The pass was issued while allowed; the gate is checked again at redemption.
  const { pass } = await (await sessionPass(remote, host.deviceId)).json();
  const del = await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-1" }));
  assert.equal(del.status, 204);
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 403);
  assert.deepEqual(await (await sessionPass(remote, host.deviceId)).json(), { error: "not_paired" });
  assert.equal((await attest(host, remote.deviceId)).status, 409, "a withdrawn enrollment is never revived");
});

test("redeem consumes the pass even when it is refused, and checks purpose and the presenter's key", async () => {
  const { host, remote } = await ready();
  const { pass } = await (await sessionPass(remote, host.deviceId)).json();
  assert.equal((await redeem(pass, "session", host.key.fp)).status, 403, "the host's key presented for a session pass");
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 403, "already consumed by the refused attempt");
  assert.equal(tables.lease.length, 0);
  const second = (await (await sessionPass(remote, host.deviceId)).json()).pass;
  assert.equal((await redeem(second, "presence", remote.key.fp)).status, 403, "purpose mismatch");
  const third = (await (await sessionPass(remote, host.deviceId)).json()).pass;
  tables.pass.find(p => p.consumedAt === null)!.expiresAt = new Date(Date.now() - 1);
  assert.equal((await redeem(third, "session", remote.key.fp)).status, 403, "expired");
  assert.equal(tables.connection.length, 0, "no connection is logged for a refusal");
});

test("presence: a host's pass redeems with the host key, and the client members are null", async () => {
  const { host } = await ready();
  const r = await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)));
  assert.equal(r.status, 200);
  const grant = await (await redeem((await r.json()).pass, "presence", host.key.fp)).json();
  assert.equal(grant.clientDeviceId, null); assert.equal(grant.enrollmentId, null); assert.equal(grant.clientConnectorSpkiSha256, null);
  assert.equal(grant.hostConnectorSpkiSha256, host.key.fp);
  assert.deepEqual(await (await renew(grant.leaseId)).json(), { hostConnectorSpkiSha256: host.key.fp, clientConnectorSpkiSha256: null });
  assert.equal(tables.connection.length, 0, "presence is not a connection");
});

test("relay routes accept only a request signed with the relay's Ed25519 key", async () => {
  const { host, remote } = await ready();
  const { pass } = await (await sessionPass(remote, host.deviceId)).json();
  for (const headers of [{}, bearer(remote.credential), bearer("bc_" + "x".repeat(32)), cookie("a"), { authorization: "Bearer someone-elses-token" }]) {
    assert.equal((await redeem(pass, "session", remote.key.fp, headers)).status, 401);
  }
  const body = { pass, purpose: "session", connectorSpkiSha256: remote.key.fp };
  const redeemWith = async (o: SignOpts) => (await routes.redeem()).POST(relayReq("redeem", body, o));
  assert.equal((await redeemWith({ key: generateKeyPairSync("ed25519").privateKey })).status, 401, "another key");
  assert.equal((await redeemWith({ signedBody: JSON.stringify({ ...body, pass: "0".repeat(64) }) })).status, 401, "a signature over a different body");
  assert.equal((await redeemWith({ seconds: Math.floor(Date.now() / 1000) - 120 })).status, 401, "stale");
  assert.equal((await redeemWith({ seconds: Math.floor(Date.now() / 1000) + 120 })).status, 401, "future");
  assert.equal(tables.pass[0].consumedAt, null, "an unauthenticated call never touches a pass");
  delete process.env.APPBRIDGE_RELAY_PUBLIC_KEY;
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 503, "unconfigured is an outage, never an open door");
  process.env.APPBRIDGE_RELAY_PUBLIC_KEY = generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 503, "a non-Ed25519 key is refused as configuration");
  process.env.APPBRIDGE_RELAY_PUBLIC_KEY = RELAY_PUBLIC_KEY;
  assert.equal((await (await routes.redeem()).POST(relayReq("redeem", { ...body, extra: true }))).status, 400, "exact members");
  assert.equal((await redeem(pass, "session", remote.key.fp.toLowerCase())).status, 400, "uppercase hex only");
});

test("a replayed relay request is refused", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  const nonce = randomBytes(16).toString("base64url");
  assert.equal((await renew(grant.leaseId, { nonce })).status, 200);
  assert.equal((await renew(grant.leaseId, { nonce })).status, 401, "same nonce");
  assert.equal((await renew(grant.leaseId)).status, 200, "a fresh nonce works");
});

test("release frees a lease at once and is idempotent", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  assert.equal((await release(grant.leaseId)).status, 204);
  assert.equal(tables.lease.length, 0);
  assert.equal((await release(grant.leaseId)).status, 204);
  assert.equal((await renew(grant.leaseId)).status, 404);
  assert.equal((await (await routes.release()).POST(relayReq("release", { leaseId: grant.leaseId }, {}, bearer(remote.credential)))).status, 401, "devices cannot release");
});

test("cost guard: at most 3 remotes per account relayed at once, each with at most 4 connections to one PC", async () => {
  const { host } = await ready();
  const remotes = [];
  for (let i = 0; i < 4; i++) {
    const r = await register("remote");
    assert.equal((await attest(host, r.deviceId, `enr-cap-${i}`)).status, 204);
    remotes.push(r);
  }
  const connect = async (r: typeof remotes[number], i: number) => {
    const { pass } = await (await sessionPass(r, host.deviceId, `enr-cap-${i}`)).json();
    return { pass, res: await redeem(pass, "session", r.key.fp) };
  };
  const leases: string[] = [];
  // The fourth phone's pass is issued before the cap fills (pass issue answers devices_busy once it
  // has: see the takeover tests), so its redemption meets redeem's own 3-remote check, the backstop.
  const early = (await (await sessionPass(remotes[3], host.deviceId, "enr-cap-3")).json()).pass as string;
  for (let i = 0; i < 3; i++) { const { res } = await connect(remotes[i], i); assert.equal(res.status, 200); leases.push((await res.json()).leaseId); }
  const fourth = { pass: early, res: await redeem(early, "session", remotes[3].key.fp) };
  assert.equal(fourth.res.status, 409, "a fourth phone is over the cap");
  assert.equal((await redeem(fourth.pass, "session", remotes[3].key.fp)).status, 403, "the refused pass was still consumed");
  for (let k = 0; k < 3; k++) assert.equal((await connect(remotes[0], 0)).res.status, 200, "one remote may hold up to 4 connections to one PC");
  const toHost = () => tables.lease.filter(l => l.purpose === "session" && l.remoteDeviceId === remotes[0].deviceId && l.hostDeviceId === host.deviceId);
  assert.equal(toHost().length, 4);
  assert.equal((await connect(remotes[0], 0)).res.status, 200, "a fifth connection from the same remote to the same PC is admitted: the newest wins its own slots");
  assert.equal(toHost().length, 4, "still at most 4 to one PC");
  assert.ok(!tables.lease.some(l => l.id === leases[0]), "its oldest lease to that PC was superseded");
  assert.equal(tables.lease.filter(l => l.purpose === "session" && l.remoteDeviceId !== remotes[0].deviceId).length, 2, "no other phone's slots were touched");
  assert.equal((await release(leases[1])).status, 204);
  assert.equal((await connect(remotes[3], 3)).res.status, 200, "a released slot is free at once");
});

test("revoking a device from the dashboard ends its credentials, pairings and live leases", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  const revoke = (await routes.device()).DELETE;
  assert.equal((await revoke(req("DELETE", undefined, cookie("b")), params({ id: remote.deviceId }))).status, 404, "another account's device");
  assert.equal((await revoke(req("DELETE", undefined, cookie("a", false)), params({ id: remote.deviceId }))).status, 403, "csrf");
  tables.device.find((d: any) => d.id === remote.deviceId).pushToken = "a:token-the-phone-gave-us";
  assert.equal((await revoke(req("DELETE", undefined, cookie("a")), params({ id: remote.deviceId }))).status, 204);
  assert.equal(tables.lease.length, 0, "its live leases are deleted in the revoking transaction");
  assert.equal(tables.device.find((d: any) => d.id === remote.deviceId).pushToken, null, "a revoked phone is never nudged again");
  assert.equal((await renew(grant.leaseId)).status, 404, "so the relay's next renewal fails");
  assert.equal((await (await routes.self()).GET(req("GET", undefined, bearer(remote.credential)))).status, 401);
  assert.ok(tables.pairing[0].withdrawnAt);
  const list = await (await (await routes.devices()).GET(req("GET", undefined, cookie("a")))).json();
  assert.equal(list.rollout, true); assert.equal(list.entitled, true);
  assert.deepEqual(list.devices.map((d: any) => [d.role, !!d.revokedAt]), [["host", false], ["remote", true]]);
});

test("connector rotation needs proofs from both keys; the relay sees the new key at the next renewal", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  const next = newKey();
  const msg = `appbridge-connector-rotate-v1:${remote.deviceId}:${next.fp}`;
  const put = (await routes.connector()).PUT;
  assert.equal((await put(req("PUT", { connectorSpki: next.spki, proofOld: next.sign(msg), proofNew: next.sign(msg) }, bearer(remote.credential)))).status, 400, "the old key must sign");
  assert.equal((await put(req("PUT", { connectorSpki: next.spki, proofOld: remote.key.sign(msg), proofNew: remote.key.sign(msg) }, bearer(remote.credential)))).status, 400, "the new key must sign");
  const ok = await put(req("PUT", { connectorSpki: next.spki, proofOld: remote.key.sign(msg), proofNew: next.sign(msg) }, bearer(remote.credential)));
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { connectorSpkiSha256: next.fp });
  assert.equal((await (await renew(grant.leaseId)).json()).clientConnectorSpkiSha256, next.fp);
});

test("credential rotation replaces the calling credential once the new one is used", async () => {
  const host = await register("host");
  const r = await (await routes.credential()).POST(req("POST", undefined, bearer(host.credential)));
  assert.equal(r.status, 200);
  const { credential } = await r.json();
  const self = await (await (await routes.self()).GET(req("GET", undefined, bearer(credential)))).json();
  assert.equal(self.deviceId, host.deviceId); assert.equal(self.remoteAccess, "not_entitled");
  assert.equal((await (await routes.self()).GET(req("GET", undefined, bearer(host.credential)))).status, 401);
});

test("leases expire; the connection log shows only the last 7 days", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  tables.lease[0].expiresAt = new Date(Date.now() - 1);
  assert.equal((await renew(grant.leaseId)).status, 410);
  assert.equal((await renew("no-such-lease")).status, 404);
  tables.connection.push({ id: "old", accountId: "acct-a", hostDeviceId: host.deviceId, remoteDeviceId: remote.deviceId, at: new Date(Date.now() - 8 * 86_400_000) });
  const log = await (await (await routes.connections()).GET(req("GET", undefined, cookie("a")))).json();
  assert.equal(log.connections.length, 1);
  const other = await (await (await routes.connections()).GET(req("GET", undefined, cookie("b")))).json();
  assert.equal(other.connections.length, 0, "another account sees none");
});

test("privacy: nothing stored carries the caller's IP or user agent", async () => {
  const { host, remote } = await ready();
  const headers = { ...bearer(remote.credential), "x-forwarded-for": "198.51.100.23", "user-agent": "phone-ua-marker" };
  const { pass } = await (await (await routes.passes()).POST(req("POST", { hostDeviceId: host.deviceId, enrollmentId: "enr-1" }, headers))).json();
  await redeem(pass, "session", remote.key.fp);
  const everything = JSON.stringify(tables);
  for (const marker of ["198.51.100.23", "203.0.113.77", "phone-ua-marker", "relay-ua-marker", pass]) assert.ok(!everything.includes(marker), marker);
});

test("bodies are bounded and must be JSON objects", async () => {
  const host = await register("host");
  const put = (await routes.relaySwitch()).PUT;
  assert.equal((await put(req("PUT", JSON.stringify({ enabled: true, pad: "x".repeat(5000) }), bearer(host.credential)))).status, 413);
  assert.equal((await put(req("PUT", "[true]", bearer(host.credential)))).status, 400);
  assert.equal((await put(req("PUT", "{not json", bearer(host.credential)))).status, 400);
  assert.equal((await put(req("PUT", { enabled: "yes" }, bearer(host.credential)))).status, 400);
});

// ── Hardening (security review, 2026-09-24) ──
const junkHex = () => randomBytes(32).toString("hex").toUpperCase();
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");
const noContent = (r: Response) => { assert.equal(r.status, 204); assert.equal(r.headers.get("cache-control"), "no-store"); };

test("H1: a flood of fake client connects never starves renew or release, and registered devices still redeem", async () => {
  const { host, remote } = await ready();
  const grant = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  // The flood: junk passes under throwaway keys, each redeem signed by the relay as a fake connect would be.
  for (let i = 0; i < 600; i++) assert.equal((await redeem(junkHex(), "session", junkHex())).status, 403);
  assert.equal(hits.get("appbridge:redeem-failed:all"), 600);
  const shed = await redeem(junkHex(), "session", junkHex());
  assert.equal(shed.status, 429, "the global failure budget is spent: unknown keys are shed before the transaction");
  assert.equal(shed.headers.get("retry-after"), "7");
  // Renewals and releases have their own per-lease budget, which the flood never touched.
  assert.equal((await renew(grant.leaseId)).status, 200);
  assert.equal(hits.get("appbridge:redeem-failed:all"), 600, "a shed request spends nothing more");
  // A key registered to a live device gets through the shed and redeems.
  const again = await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp);
  assert.equal(again.status, 200);
  assert.equal(hits.get("appbridge:redeem-failed:all"), 600, "a successful redemption spends no failure budget");
  noContent(await release(grant.leaseId));
  // Even with every redeem bucket shut for this key, the other lease still renews.
  hits.set(`appbridge:redeem:${remote.key.fp}`, 60); hits.set(`appbridge:redeem-failed:${remote.key.fp}`, 10);
  assert.equal((await renew((await again.json()).leaseId)).status, 200);
  assert.ok(![...hits.keys()].some(k => k.startsWith("appbridge:relay:")), "no shared relay bucket remains");
});

test("H1: redeem budgets per presented key; renew and release are bounded per lease only", async () => {
  const { host, remote } = await ready();
  // Refusals under one key spend that key's failure budget (only its holder can present it: the relay checks a proof).
  for (let i = 0; i < 10; i++) assert.equal((await redeem(junkHex(), "session", remote.key.fp)).status, 403);
  const { pass } = await (await sessionPass(remote, host.deviceId)).json();
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 429, "that key is paused");
  assert.equal(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt, null, "checked before any database work");
  const presence = await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)));
  const hostGrant = await redeem((await presence.json()).pass, "presence", host.key.fp);
  assert.equal(hostGrant.status, 200, "another key is unaffected");
  // Every attempt, refused or not, counts against the key's own ceiling.
  hits.delete(`appbridge:redeem-failed:${remote.key.fp}`); hits.set(`appbridge:redeem:${remote.key.fp}`, 60);
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 429);
  // A malformed body spends the global failure budget.
  const before = hits.get("appbridge:redeem-failed:all") ?? 0;
  assert.equal((await (await routes.redeem()).POST(relayReq("redeem", { pass, purpose: "session" }))).status, 400);
  assert.equal(hits.get("appbridge:redeem-failed:all"), before + 1);
  // The lease ceiling is per lease.
  const leaseId = (await hostGrant.json()).leaseId;
  hits.set(`appbridge:lease:${leaseId}`, 30);
  assert.equal((await renew(leaseId)).status, 429);
  assert.equal((await renew("another-lease")).status, 404, "other leases are unaffected");
});

test("presence cap: at most 4 live presence leases per account, refused with 409 like the other caps", async () => {
  const { host, remote } = await ready();
  const presencePass = async (h: { credential: string }) => (await (await (await routes.presence()).POST(req("POST", {}, bearer(h.credential)))).json()).pass as string;
  const leases: string[] = [];
  for (let i = 0; i < 4; i++) { const r = await redeem(await presencePass(host), "presence", host.key.fp); assert.equal(r.status, 200); leases.push((await r.json()).leaseId); }
  const fifth = await presencePass(host);
  const over = await redeem(fifth, "presence", host.key.fp);
  assert.equal(over.status, 409); assert.deepEqual(await over.json(), { error: "refused" });
  assert.equal((await redeem(fifth, "presence", host.key.fp)).status, 403, "the refused pass was still consumed");
  const host2 = await register("host"); await setRelay(host2, true);
  // S2: a PC with no lease on an account at its cap is told at pass issue, with a reason it can show.
  const refusedAtIssue = await (await routes.presence()).POST(req("POST", {}, bearer(host2.credential)));
  assert.equal(refusedAtIssue.status, 409); assert.deepEqual(await refusedAtIssue.json(), { error: "presence_capacity" }, "the cap is per account, not per PC");
  assert.equal((await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).status, 200, "sessions have their own caps");
  noContent(await release(leases[0]));
  assert.equal((await redeem(await presencePass(host2), "presence", host2.key.fp)).status, 200, "a released slot is free at once");
  tables.lease.find(l => l.id === leases[1])!.expiresAt = new Date(Date.now() - 1);
  assert.equal((await redeem(await presencePass(host), "presence", host.key.fp)).status, 200, "an expired lease does not count");
  const other = await register("host", "b"); await entitle("other"); await setRelay(other, true);
  assert.equal((await redeem(await presencePass(other), "presence", other.key.fp)).status, 200, "another account has its own cap");
});

test("M1: only failed exchanges spend the registration budget; successes are never blocked short of it", async () => {
  const exchange = (await routes.exchange()).POST;
  for (let i = 0; i < 40; i++) assert.equal((await exchange(req("POST", { junk: i }))).status, 400);
  const key = newKey(); const wrong = await mint("host");
  assert.equal((await exchange(req("POST", { code: "ABD-2222-2222", role: "host", connectorSpki: key.spki, proof: key.sign("appbridge-device-exchange-v1:ABD-2222-2222") }))).status, 410);
  assert.equal((await exchange(req("POST", { code: wrong, role: "remote", connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${wrong}`) }))).status, 409);
  assert.equal(hits.get("appbridge:exchange-failed:all"), 42, "every refusal counts");
  await register("remote"); // 42 failures would have closed the old 30/min global bucket
  assert.equal(hits.get("appbridge:exchange-failed:all"), 42, "a success spends nothing");
  assert.ok(![...hits.keys()].some(k => k.startsWith("appbridge:exchange:")), "no all-requests bucket remains");
  hits.set("appbridge:exchange-failed:all", 1000);
  const code = await mint("remote"); const k2 = newKey();
  const shut = await exchange(req("POST", { code, role: "remote", connectorSpki: k2.spki, proof: k2.sign(`appbridge-device-exchange-v1:${code}`) }));
  assert.equal(shut.status, 429); assert.equal(shut.headers.get("retry-after"), "7");
  assert.equal(tables.code.find(c => c.codeHash === sha(code))!.usedAt, null, "a shed exchange never burns the code");
  assert.equal(hits.get("appbridge:exchange-failed:all"), 1000, "and does not spend more");
});

test("revoking a PC ends its presence lease and every session lease to it in the same transaction", async () => {
  const { host, remote } = await ready();
  const p = await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)));
  const presence = await (await redeem((await p.json()).pass, "presence", host.key.fp)).json();
  const session = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  const other = await register("host"); await setRelay(other, true);
  assert.equal((await attest(other, remote.deviceId, "enr-2")).status, 204);
  const unrelated = await (await redeem((await (await sessionPass(remote, other.deviceId, "enr-2")).json()).pass, "session", remote.key.fp)).json();
  noContent(await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: host.deviceId })));
  assert.deepEqual(tables.lease.map(l => l.id), [unrelated.leaseId], "only the revoked PC's leases are gone");
  assert.equal((await renew(presence.leaseId)).status, 404);
  assert.equal((await renew(session.leaseId)).status, 404);
  assert.equal((await renew(unrelated.leaseId)).status, 200);
});

test("pairing attest and withdraw require a host device, whatever scopes a credential carries", async () => {
  const { host, remote } = await ready();
  // A remote's credential row that somehow carries the host scope (a bad row, a future bug): the role still decides.
  tables.credential.find(c => c.deviceId === remote.deviceId)!.scopes.push("appbridge.host.relay");
  const put = await attest(remote, remote.deviceId, "enr-by-remote");
  assert.equal(put.status, 403); assert.deepEqual(await put.json(), { error: "scope" });
  const del = await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(remote.credential)), params({ enrollmentId: "enr-1" }));
  assert.equal(del.status, 403); assert.equal(del.headers.get("cache-control"), "no-store");
  assert.deepEqual(tables.pairing.map(x => [x.enrollmentId, x.withdrawnAt]), [["enr-1", null]], "nothing created or withdrawn");
  assert.equal((await attest(host, remote.deviceId, "enr-by-host")).status, 204, "the host still can");
});

test("DELETE /devices/self: a device unregisters itself — device, credentials, pairings and leases — idempotently", async () => {
  const { host, remote } = await ready();
  const p = await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)));
  const presence = await (await redeem((await p.json()).pass, "presence", host.key.fp)).json();
  const session = await (await redeem((await (await sessionPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  const del = (await routes.self()).DELETE;
  for (const headers of [{}, bearer("bc_" + "x".repeat(32)), cookie("a"), bearer("ab_" + "A".repeat(43)), { authorization: `Basic ${host.credential}` }]) {
    const r = await del(req("DELETE", undefined, headers));
    assert.equal(r.status, 401); assert.equal(r.headers.get("cache-control"), "no-store"); assert.deepEqual(await r.json(), { error: "unauthorized" });
  }
  const r = await del(req("DELETE", undefined, bearer(host.credential)));
  noContent(r); assert.equal(await r.text(), "");
  const device = tables.device.find(d => d.id === host.deviceId)!;
  assert.ok(device.revokedAt); assert.equal(device.enabled, false); assert.equal(device.relayEnabled, false);
  assert.ok(tables.credential.filter(c => c.deviceId === host.deviceId).every(c => c.revokedAt));
  assert.ok(tables.pairing[0].withdrawnAt);
  assert.equal(tables.lease.length, 0);
  assert.equal((await renew(presence.leaseId)).status, 404); assert.equal((await renew(session.leaseId)).status, 404);
  noContent(await del(req("DELETE", undefined, bearer(host.credential)))); // a retry after a lost reply
  assert.equal((await (await routes.self()).GET(req("GET", undefined, bearer(host.credential)))).status, 401, "the credential is dead for everything else");
  assert.equal(tables.device.find(d => d.id === remote.deviceId)!.revokedAt, null, "the other device is untouched");
  const audit = tables.accountAudit.filter(a => a.eventType === "appbridge.device_unregistered");
  assert.deepEqual(audit.map(a => a.detail), [{ deviceId: host.deviceId, role: "host" }]);
  assert.ok(!JSON.stringify(tables.accountAudit).includes(host.credential));
  noContent(await del(req("DELETE", undefined, bearer(remote.credential))));
  assert.ok(tables.device.find(d => d.id === remote.deviceId)!.revokedAt, "a phone may unregister too");
});

test("DELETE /devices/self: a rotated-away credential can never unregister a live device", async () => {
  const host = await register("host");
  const next = (await (await (await routes.credential()).POST(req("POST", undefined, bearer(host.credential)))).json()).credential as string;
  assert.equal((await (await routes.self()).GET(req("GET", undefined, bearer(next)))).status, 200); // first use ends the old one
  const old = tables.credential.find(k => k.keyHash === sha(host.credential))!;
  assert.ok(old.revokedAt); old.revokedAt = new Date(old.revokedAt.getTime() - 1000); // (keep the two revocations apart in time)
  const del = (await routes.self()).DELETE;
  assert.equal((await del(req("DELETE", undefined, bearer(host.credential)))).status, 401);
  assert.equal(tables.device[0].revokedAt, null);
  noContent(await del(req("DELETE", undefined, bearer(next))));
  assert.equal((await del(req("DELETE", undefined, bearer(host.credential)))).status, 401, "revoked before the device was: still 401");
  noContent(await del(req("DELETE", undefined, bearer(next))));
});

test("credential rotation is crash-safe: the old credential lives until the new one is used, 24 h at most", async () => {
  const host = await register("host");
  const rotate = async (c: string) => { const r = await (await routes.credential()).POST(req("POST", undefined, bearer(c))); assert.equal(r.status, 200); return (await r.json()).credential as string; };
  const self = async (c: string) => (await (await routes.self()).GET(req("GET", undefined, bearer(c)))).status;
  const row = (c: string) => tables.credential.find(k => k.keyHash === sha(c))!;
  const b = await rotate(host.credential);
  assert.ok(row(host.credential).expiresAt.getTime() <= Date.now() + 86_400_000, "the old credential's grace is at most 24 h");
  assert.equal(row(b).replacesKeyHash, sha(host.credential));
  assert.equal(await self(host.credential), 200, "the PC crashed before saving the new one: the old one still works");
  const graceEnd = row(host.credential).expiresAt.getTime();
  const c = await rotate(host.credential); // a second try with the old credential
  assert.equal(row(host.credential).expiresAt.getTime(), graceEnd, "a repeat never extends the grace");
  assert.equal(await self(b), 401, "the successor whose reply was lost ends");
  assert.equal(await self(host.credential), 200);
  assert.equal(await self(c), 200);
  assert.equal(row(c).replacesKeyHash, null, "first use recorded once");
  assert.equal(await self(host.credential), 401, "the old one ends at the new one's first use");
  const d = await rotate(c);
  row(c).expiresAt = new Date(Date.now() - 1); // 24 h later, the new one never used
  assert.equal(await self(c), 401, "the grace is bounded");
  assert.equal(await self(d), 200);
  const stored = JSON.stringify(tables);
  for (const raw of [host.credential, b, c, d]) assert.ok(!stored.includes(raw), "only hashes are stored");
  noContent(await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: host.deviceId })));
  assert.ok(tables.credential.every(k => k.revokedAt), "revoking the device ends every credential, grace or not");
});

// ── Serializable retry (the dispatch fix of #47, applied to every AppBridge transaction) ──
// Every shape Prisma 5 uses for a Postgres serialization abort (40001) or deadlock victim (40P01),
// plus a unique race (P2002). Same fixtures as dispatch.routetest.mts.
const clientVersion = "5.22.0";
const commitAbort = "Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: \"40001\", message: \"could not serialize access due to read/write dependencies among transactions\", severity: \"ERROR\", detail: Some(\"Reason code: Canceled on identification as a pivot, during commit attempt.\"), column: None, hint: Some(\"The transaction might succeed if retried.\") }), transient: false })";
const aborts: [string, () => unknown][] = [
  ["P2034 write conflict", () => new PrismaClientKnownRequestError("Transaction failed due to a write conflict or a deadlock. Please retry your transaction", { code: "P2034", clientVersion })],
  ["P2010 raw 40001", () => new PrismaClientKnownRequestError("Raw query failed. Code: 40001. Message: could not serialize access due to concurrent update", { code: "P2010", clientVersion, meta: { code: "40001", message: "could not serialize access due to concurrent update" } })],
  ["unknown commit-time 40001", () => new PrismaClientUnknownRequestError(commitAbort, { clientVersion })],
  ["P2028 deadlock", () => new PrismaClientKnownRequestError("Transaction API error: deadlock detected", { code: "P2028", clientVersion })],
  ["driver 40P01", () => Object.assign(new Error("deadlock detected"), { code: "40P01" })],
  ["P2002 unique race", () => new PrismaClientKnownRequestError("Unique constraint failed on the fields: (id)", { code: "P2002", clientVersion })],
];
const audits = (eventType: string) => tables.accountAudit.filter(a => a.eventType === eventType).length;
const failureBudgets = () => [...hits].filter(([k]) => k.includes("-failed:"));

// One entry per serializable transaction in src/lib/appbridge.ts: arrange (outside any fault), the one
// request under test, its status once committed, and what exactly-once commit looks like.
type Ctx = Record<string, any>;
type Case = { name: string; arrange: () => Promise<Ctx>; act: (c: Ctx) => Promise<Response>; status: number; committed: (c: Ctx, r: Response) => Promise<void> };
const cases: Case[] = [
  { name: "device exchange", status: 200,
    arrange: async () => { const key = newKey(); return { key, code: await mint("host") }; },
    act: async ({ key, code }) => (await routes.exchange()).POST(req("POST", { code, role: "host", connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) })),
    committed: async (_, r) => {
      const { credential } = await r.json();
      assert.ok(tables.code[0].usedAt, "the code is consumed"); assert.equal(tables.device.length, 1); assert.equal(tables.credential.length, 1);
      assert.equal(tables.credential[0].keyHash, sha(credential), "the stored credential is the one returned");
      assert.equal(audits("appbridge.device_registered"), 1);
    } },
  { name: "session pass issue", status: 200, arrange: ready,
    act: ({ host, remote }) => sessionPass(remote, host.deviceId),
    committed: async (_, r) => { assert.deepEqual(tables.pass.map(p => [p.passHash, p.purpose]), [[sha((await r.json()).pass), "session"]]); } },
  { name: "session pass issue with a device takeover", status: 200, arrange: busyAccount,
    act: ({ host, remotes, taker }) => takeoverPass(taker, host.deviceId, remotes[1].deviceId),
    committed: async ({ remotes, taker, leases }, r) => {
      assert.deepEqual(tables.pass.filter(p => !p.consumedAt).map(p => [p.passHash, p.remoteDeviceId]), [[sha((await r.json()).pass), taker.deviceId]], "exactly one pass");
      assert.deepEqual(tables.lease.map(l => l.id), [leases[0], leases[2]], "exactly the taken device's lease is gone");
      assert.equal(tables.lease.some(l => l.remoteDeviceId === remotes[1].deviceId), false);
      assert.equal(audits("appbridge.device_takeover"), 1, "one audit row");
    } },
  { name: "presence pass issue", status: 200, arrange: ready,
    act: async ({ host }) => (await routes.presence()).POST(req("POST", {}, bearer(host.credential))),
    committed: async (_, r) => { assert.deepEqual(tables.pass.map(p => [p.passHash, p.purpose]), [[sha((await r.json()).pass), "presence"]]); } },
  { name: "session redeem", status: 200,
    arrange: async () => { const c = await ready(); return { ...c, pass: (await (await sessionPass(c.remote, c.host.deviceId)).json()).pass }; },
    act: ({ remote, pass }) => redeem(pass, "session", remote.key.fp),
    committed: async ({ pass }, r) => {
      assert.ok(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt, "consumed");
      assert.deepEqual(tables.lease.map(l => l.id), [(await r.json()).leaseId], "exactly one lease");
      assert.equal(tables.connection.length, 1, "exactly one connection logged");
    } },
  { name: "presence redeem", status: 200,
    arrange: async () => { const c = await ready(); return { ...c, pass: (await (await (await routes.presence()).POST(req("POST", {}, bearer(c.host.credential)))).json()).pass }; },
    act: ({ host, pass }) => redeem(pass, "presence", host.key.fp),
    committed: async ({ pass }, r) => {
      assert.ok(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt);
      assert.deepEqual(tables.lease.map(l => l.id), [(await r.json()).leaseId]); assert.equal(tables.connection.length, 0);
    } },
  { name: "lease renewal", status: 200,
    arrange: async () => {
      const c = await ready();
      const { leaseId } = await (await redeem((await (await sessionPass(c.remote, c.host.deviceId)).json()).pass, "session", c.remote.key.fp)).json();
      tables.lease[0].expiresAt = new Date(Date.now() + 5_000); return { ...c, leaseId };
    },
    act: ({ leaseId }) => renew(leaseId),
    committed: async () => { assert.equal(tables.lease.length, 1); assert.ok(tables.lease[0].expiresAt.getTime() > Date.now() + 100_000, "extended"); } },
  { name: "credential rotation", status: 200, arrange: () => register("host"),
    act: async ({ credential }) => (await routes.credential()).POST(req("POST", undefined, bearer(credential))),
    committed: async ({ credential }, r) => {
      const next = (await r.json()).credential;
      assert.deepEqual(tables.credential.filter(k => k.replacesKeyHash).map(k => [k.keyHash, k.replacesKeyHash]), [[sha(next), sha(credential)]], "exactly one successor");
      assert.equal(tables.credential.length, 2);
    } },
  { name: "rotated credential's first use", status: 200,
    arrange: async () => { const host = await register("host"); return { host, next: (await (await (await routes.credential()).POST(req("POST", undefined, bearer(host.credential)))).json()).credential }; },
    act: async ({ next }) => (await routes.self()).GET(req("GET", undefined, bearer(next))),
    committed: async ({ host, next }) => {
      assert.ok(tables.credential.find(k => k.keyHash === sha(host.credential))!.revokedAt, "the predecessor ends");
      assert.equal(tables.credential.find(k => k.keyHash === sha(next))!.replacesKeyHash, null);
    } },
  { name: "connector rotation", status: 200,
    arrange: async () => ({ ...(await ready()), next: newKey() }),
    act: async ({ remote, next }) => { const msg = `appbridge-connector-rotate-v1:${remote.deviceId}:${next.fp}`;
      return (await routes.connector()).PUT(req("PUT", { connectorSpki: next.spki, proofOld: remote.key.sign(msg), proofNew: next.sign(msg) }, bearer(remote.credential))); },
    committed: async ({ remote, next }) => { assert.equal(tables.device.find(d => d.id === remote.deviceId)!.connectorSpkiSha256, next.fp); } },
  { name: "pairing attestation", status: 204,
    arrange: async () => ({ host: await register("host"), remote: await register("remote") }),
    act: ({ host, remote }) => attest(host, remote.deviceId),
    committed: async ({ remote }) => { assert.deepEqual(tables.pairing.map(p => [p.enrollmentId, p.remoteDeviceId]), [["enr-1", remote.deviceId]]); } },
  { name: "self-unregister", status: 204,
    arrange: async () => { const c = await ready(); await redeem((await (await (await routes.presence()).POST(req("POST", {}, bearer(c.host.credential)))).json()).pass, "presence", c.host.key.fp); return c; },
    act: async ({ host }) => (await routes.self()).DELETE(req("DELETE", undefined, bearer(host.credential))),
    committed: async ({ host }) => {
      assert.ok(tables.device.find(d => d.id === host.deviceId)!.revokedAt); assert.equal(tables.lease.length, 0);
      assert.equal(audits("appbridge.device_unregistered"), 1);
    } },
  { name: "dashboard revoke", status: 204, arrange: ready,
    act: async ({ remote }) => (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: remote.deviceId })),
    committed: async ({ remote }) => { assert.ok(tables.device.find(d => d.id === remote.deviceId)!.revokedAt); assert.equal(audits("appbridge.device_revoked"), 1); } },
  { name: "agent pass issue", status: 200,
    arrange: async () => { const c = await ready(); return { ...c, session: agentSession(c.host) }; },
    act: ({ host, session }) => agentPass(host, session.id),
    committed: async ({ session }, r) => { assert.deepEqual(tables.pass.map(p => [p.passHash, p.purpose, p.remoteAppSessionId]), [[sha((await r.json()).pass), "agent", session.id]]); } },
  { name: "agent redeem", status: 200,
    arrange: async () => { const c = await ready(); const session = agentSession(c.host); return { ...c, session, pass: (await (await agentPass(c.host, session.id)).json()).pass }; },
    act: ({ host, pass }) => redeem(pass, "agent", host.key.fp),
    committed: async ({ pass, session }, r) => {
      assert.ok(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt);
      assert.deepEqual(tables.lease.map(l => [l.id, l.purpose, l.remoteAppSessionId]), [[(await r.json()).leaseId, "agent", session.id]], "exactly one agent lease");
      assert.equal(tables.connection.length, 0, "an agent lease is not a device connection");
    } },
  { name: "agent lease renewal", status: 200,
    arrange: async () => {
      const c = await ready(); const session = agentSession(c.host);
      const { leaseId } = await (await redeem((await (await agentPass(c.host, session.id)).json()).pass, "agent", c.host.key.fp)).json();
      tables.lease[0].expiresAt = new Date(Date.now() + 5_000); return { ...c, leaseId };
    },
    act: ({ leaseId }) => renew(leaseId),
    committed: async () => { assert.equal(tables.lease.length, 1); assert.ok(tables.lease[0].expiresAt.getTime() > Date.now() + 100_000, "extended"); } },
  { name: "dashboard revoke of a PC with a running agent session", status: 204,
    arrange: async () => { const c = await ready(); const session = agentSession(c.host); await redeem((await (await agentPass(c.host, session.id)).json()).pass, "agent", c.host.key.fp); return { ...c, session }; },
    act: async ({ host }) => (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: host.deviceId })),
    committed: async ({ session }) => {
      assert.deepEqual(tables.remoteAppSession.filter(s => s.id === session.id).map(s => [s.status, s.endReason]), [["ended", "revoked"]]);
      assert.equal(tables.lease.length, 0);
    } },
];

test("every AppBridge transaction re-runs whole on a conflict, in every abort shape, and commits exactly once", async () => {
  for (const c of cases) for (const [shape, abort] of aborts) {
    const name = `${c.name} / ${shape}`;
    reset(); const ctx = await c.arrange();
    const before = new Map(hits);
    transactionFaults = [abort(), abort()]; transactionCalls = 0;
    const r = await c.act(ctx);
    assert.equal(r.status, c.status, name); assert.equal(transactionCalls, 3, `${name}: two rolled-back attempts, then the commit`);
    assert.equal(r.headers.get("cache-control"), "no-store", name);
    await c.committed(ctx, r);
    // Rate limits are counted per request, outside the retried transaction: never once per attempt.
    for (const [k, n] of hits) assert.ok(n - (before.get(k) ?? 0) <= 1, `${name}: ${k} counted once`);
    assert.deepEqual(failureBudgets(), [...before].filter(([k]) => k.includes("-failed:")), `${name}: a success spends no failure budget`);
  }
});

test("retry budget exhausted: the fixed retryable 503 after exactly five attempts, with nothing written", async () => {
  for (const c of cases) for (const [shape, abort] of aborts) {
    const name = `${c.name} / ${shape}`;
    reset(); const ctx = await c.arrange();
    const tablesBefore = structuredClone(tables); const before = new Map(hits);
    transactionFaults = Array.from({ length: 5 }, abort); transactionCalls = 0;
    const started = Date.now();
    const r = await c.act(ctx);
    assert.equal(r.status, 503, name); assert.equal(transactionCalls, 5, `${name}: bounded`);
    assert.deepEqual(await r.json(), { error: "retry" }, name);
    assert.equal(r.headers.get("retry-after"), "1", name); assert.equal(r.headers.get("cache-control"), "no-store", name);
    assert.ok(Date.now() - started < 1000, `${name}: bounded latency`);
    assert.deepEqual(tables, tablesBefore, `${name}: every attempt rolled back, no audit row, no consumed pass or code`);
    for (const [k, n] of hits) assert.ok(n - (before.get(k) ?? 0) <= 1, `${name}: ${k} counted once`);
    assert.deepEqual(failureBudgets(), [...before].filter(([k]) => k.includes("-failed:")), `${name}: an outage is not a refusal`);
  }
});

test("one-use pass: consumed by exactly the attempt that commits, never twice, never by a rolled-back attempt", async () => {
  const { host, remote } = await ready();
  const issue = async () => (await (await sessionPass(remote, host.deviceId)).json()).pass as string;
  const pass = await issue();
  // Aborted at commit twice: each attempt's consumption rolled back with it; the third commits it.
  transactionFaults = [aborts[0][1](), aborts[2][1]()]; transactionCalls = 0;
  const ok = await redeem(pass, "session", remote.key.fp);
  assert.equal(ok.status, 200); assert.equal(transactionCalls, 3);
  assert.equal(tables.lease.length, 1); assert.equal(tables.connection.length, 1);
  assert.equal((await redeem(pass, "session", remote.key.fp)).status, 403, "and it is spent");
  assert.equal(tables.lease.length, 1); assert.equal(tables.connection.length, 1);
  // A concurrent redeem of the same pass wins the conflict: the loser's re-run finds it consumed and is
  // refused, once: no second lease, and the failure budgets are spent once, after the commit.
  hits.clear();
  const raced = await issue(); const leasesBefore = tables.lease.length;
  transactionFaults = [{ abort: aborts[0][1](), winner: () => {
    tables.pass.find(p => p.passHash === sha(raced))!.consumedAt = new Date();
    tables.lease.push({ id: "winner", purpose: "session", accountId: "acct-a", hostDeviceId: host.deviceId, remoteDeviceId: remote.deviceId, enrollmentId: "enr-1", createdAt: new Date(), expiresAt: new Date(Date.now() + 120_000) });
  } }]; transactionCalls = 0;
  const lost = await redeem(raced, "session", remote.key.fp);
  assert.equal(lost.status, 403); assert.deepEqual(await lost.json(), { error: "refused" }); assert.equal(transactionCalls, 2);
  assert.equal(tables.lease.length, leasesBefore + 1, "only the winner's lease");
  assert.equal(hits.get("appbridge:redeem-failed:all"), 1); assert.equal(hits.get(`appbridge:redeem-failed:${remote.key.fp}`), 1);
  assert.equal(hits.get(`appbridge:redeem:${remote.key.fp}`), 1);
  // Retries exhausted: nothing committed, so the pass is still unconsumed and the relay's retry redeems it once.
  const outage = await issue();
  transactionFaults = Array.from({ length: 5 }, aborts[0][1]);
  assert.equal((await redeem(outage, "session", remote.key.fp)).status, 503);
  assert.equal(tables.pass.find(p => p.passHash === sha(outage))!.consumedAt, null);
  assert.equal((await redeem(outage, "session", remote.key.fp)).status, 200);
  assert.equal((await redeem(outage, "session", remote.key.fp)).status, 403);
});

test("caps are counted again by every attempt: a slot the conflict's winner took is refused 409 on the re-run", async () => {
  const { host } = await ready();
  const presencePass = async () => (await (await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)))).json()).pass as string;
  for (let i = 0; i < 3; i++) assert.equal((await redeem(await presencePass(), "presence", host.key.fp)).status, 200);
  const pass = await presencePass();
  // The first attempt saw 3 of 4 slots used and admitted; it aborts because a PC reconnecting took the 4th.
  transactionFaults = [{ abort: aborts[0][1](), winner: () => {
    tables.lease.push({ id: "winner", purpose: "presence", accountId: "acct-a", hostDeviceId: host.deviceId, remoteDeviceId: null, enrollmentId: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 120_000) });
  } }]; transactionCalls = 0;
  const r = await redeem(pass, "presence", host.key.fp);
  assert.equal(r.status, 409); assert.deepEqual(await r.json(), { error: "refused" }); assert.equal(transactionCalls, 2);
  assert.equal(tables.lease.length, 4, "the cap holds: the rolled-back admission left nothing behind");
  assert.ok(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt, "the refusal consumed the pass");
});

test("non-conflict failures are never retried", async () => {
  const { host, remote } = await ready();
  const pass = (await (await sessionPass(remote, host.deviceId)).json()).pass;
  for (const e of [new Error("connection refused"), new PrismaClientKnownRequestError("Record not found", { code: "P2025", clientVersion }), { message: "listening on port 40001" }]) {
    transactionFaults = [e]; transactionCalls = 0;
    const r = await redeem(pass, "session", remote.key.fp);
    assert.equal(r.status, 503); assert.deepEqual(await r.json(), { error: "unavailable" }); assert.equal(r.headers.get("retry-after"), null);
    assert.equal(transactionCalls, 1); assert.equal(tables.pass.find(p => p.passHash === sha(pass))!.consumedAt, null);
  }
  // A refusal thrown inside the transaction is an answer, not a conflict.
  const other = await register("host"); const next = newKey();
  tables.device.find(d => d.id === other.deviceId)!.connectorSpkiSha256 = next.fp;
  const msg = `appbridge-connector-rotate-v1:${remote.deviceId}:${next.fp}`;
  transactionCalls = 0;
  const inUse = await (await routes.connector()).PUT(req("PUT", { connectorSpki: next.spki, proofOld: remote.key.sign(msg), proofNew: next.sign(msg) }, bearer(remote.credential)));
  assert.equal(inUse.status, 409); assert.equal(transactionCalls, 1);
  // Refusals returned from a transaction that conflicted first spend each failure budget once.
  hits.clear(); transactionFaults = [aborts[1][1](), aborts[4][1]()]; transactionCalls = 0;
  const junk = randomBytes(32).toString("hex").toUpperCase();
  assert.equal((await redeem(junk, "session", remote.key.fp)).status, 403); assert.equal(transactionCalls, 3);
  assert.equal(hits.get("appbridge:redeem-failed:all"), 1); assert.equal(hits.get(`appbridge:redeem-failed:${remote.key.fp}`), 1);
  const code = await mint("host"); const key = newKey();
  hits.clear(); transactionFaults = [aborts[3][1]()]; transactionCalls = 0;
  assert.equal((await (await routes.exchange()).POST(req("POST", { code, role: "remote", connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) }))).status, 409);
  assert.equal(transactionCalls, 2); assert.equal(hits.get("appbridge:exchange-failed:all"), 1);
  assert.equal(tables.code.find(c => c.codeHash === sha(code))!.usedAt, null, "a wrong role still never burns the code");
});
// ── Per-PC connection caps (2026-09-24): 4 per (remote, PC), 8 per remote across PCs ──
/** One remote (a laptop) paired with three PCs, each with its relay switch on. */
async function laptopAndPcs() {
  const laptop = await register("remote"); const pcs = [];
  for (let i = 0; i < 3; i++) {
    const pc = await register("host"); await setRelay(pc, true);
    assert.equal((await attest(pc, laptop.deviceId, `enr-pc-${i}`)).status, 204);
    pcs.push(pc);
  }
  await entitle();
  const connect = async (pc: number) => {
    const { pass } = await (await sessionPass(laptop, pcs[pc].deviceId, `enr-pc-${pc}`)).json();
    return { pass, res: await redeem(pass, "session", laptop.key.fp) };
  };
  return { laptop, pcs, connect };
}
const leaseTo = (remoteDeviceId: string, hostDeviceId: string, id = randomBytes(8).toString("hex")) =>
  ({ id, purpose: "session", accountId: "acct-a", hostDeviceId, remoteDeviceId, enrollmentId: "enr-x", createdAt: new Date(), expiresAt: new Date(Date.now() + 120_000) });

test("connection caps: 4 to one PC (the newest supersedes the oldest), 8 across PCs; a released lease frees its slot at once", async () => {
  const { laptop, pcs, connect } = await laptopAndPcs();
  const leases: string[][] = [[], [], []];
  for (let k = 0; k < 4; k++) { const { res } = await connect(0); assert.equal(res.status, 200); leases[0].push((await res.json()).leaseId); }
  const fifth = await connect(0);
  assert.equal(fifth.res.status, 200, "a 5th connection to the same PC supersedes this device's oldest one to it");
  const fifthLease = (await fifth.res.json()).leaseId;
  assert.ok(!tables.lease.some(l => l.id === leases[0][0]), "the oldest lease to that PC is gone");
  assert.equal(tables.lease.filter(l => l.hostDeviceId === pcs[0].deviceId).length, 4, "still 4 to that PC");
  assert.equal((await renew(leases[0][0])).status, 404, "the relay's next renewal of the superseded leg ends it");
  leases[0] = [...leases[0].slice(1), fifthLease];
  for (let k = 0; k < 4; k++) { const { res } = await connect(1); assert.equal(res.status, 200, "4 + 4 across two PCs"); leases[1].push((await res.json()).leaseId); }
  const ninth = await connect(2);
  assert.equal(ninth.res.status, 409, "a 9th connection, to a third PC, is over the 8 per remote: never superseded across PCs");
  assert.deepEqual(await ninth.res.json(), { error: "refused" });
  assert.equal((await redeem(ninth.pass, "session", laptop.key.fp)).status, 403, "the refused pass was still consumed");
  assert.equal(tables.lease.length, 8);
  assert.equal(tables.connection.length, 9, "admissions are logged, refusals are not");
  noContent(await release(leases[1][0]));
  assert.equal((await connect(2)).res.status, 200, "a released lease frees a slot at once, for any PC");
  assert.equal((await connect(2)).res.status, 409, "and only that one");
  noContent(await release(leases[0][0]));
  assert.equal((await connect(0)).res.status, 200, "a slot freed on the PC at its own limit is usable there");
  // Expired leases hold no slot; other remotes of the account are unaffected (up to 3 remotes).
  for (const l of tables.lease) if (l.remoteDeviceId === laptop.deviceId && l.hostDeviceId === pcs[1].deviceId) l.expiresAt = new Date(Date.now() - 1);
  assert.equal((await connect(1)).res.status, 200, "an expired lease does not count");
  const phone = await register("remote");
  assert.equal((await attest(pcs[0], phone.deviceId, "enr-phone")).status, 204);
  const { pass } = await (await sessionPass(phone, pcs[0].deviceId, "enr-phone")).json();
  assert.equal((await redeem(pass, "session", phone.key.fp)).status, 200, "another remote has its own limits, even on a PC this laptop has filled");
});

test("connection caps under contention: a slot taken by the conflict's winner is refused on the re-run", async () => {
  const { laptop, pcs } = await laptopAndPcs();
  // Issue the pass first, then inject the conflict into the redeem's transaction alone.
  const passFor = async (pc: number) => (await (await sessionPass(laptop, pcs[pc].deviceId, `enr-pc-${pc}`)).json()).pass as string;
  const connect = async (pc: number) => { const pass = await passFor(pc); transactionFaults = pending; transactionCalls = 0; return { res: await redeem(pass, "session", laptop.key.fp) }; };
  let pending: unknown[] = [];
  // Per PC: 3 live to PC 0; this attempt would be the 4th, but the winner of the conflict took it. The
  // re-run counts again, finds 4, and supersedes this device's oldest to that PC: still never 5.
  for (let k = 0; k < 3; k++) tables.lease.push({ ...leaseTo(laptop.deviceId, pcs[0].deviceId, `old-${k}`), createdAt: new Date(Date.now() - 60_000 + k) });
  pending = [{ abort: aborts[0][1](), winner: () => { tables.lease.push(leaseTo(laptop.deviceId, pcs[0].deviceId, "winner-0")); } }];
  const perPc = await connect(0);
  assert.equal(perPc.res.status, 200); assert.equal(transactionCalls, 2);
  assert.equal(tables.lease.filter(l => l.hostDeviceId === pcs[0].deviceId).length, 4, "never 5 to one PC");
  assert.ok(!tables.lease.some(l => l.id === "old-0") && tables.lease.some(l => l.id === "winner-0"), "the oldest was superseded, the winner kept");
  // Across PCs: 4 + 3 live; an attempt to PC 2 would be the 8th, but the winner took it on PC 1.
  for (let k = 0; k < 3; k++) tables.lease.push(leaseTo(laptop.deviceId, pcs[1].deviceId));
  pending = [{ abort: aborts[4][1](), winner: () => { tables.lease.push(leaseTo(laptop.deviceId, pcs[1].deviceId, "winner-1")); } }];
  const total = await connect(2);
  assert.equal(total.res.status, 409); assert.equal(transactionCalls, 2);
  assert.equal(tables.lease.length, 8, "never 9 across PCs");
  assert.equal(tables.lease.filter(l => l.hostDeviceId === pcs[2].deviceId).length, 0, "the rolled-back admission left nothing");
  // And a conflict without a winner taking the slot still admits once, on the re-run.
  tables.lease = tables.lease.filter(l => l.id !== "winner-1");
  pending = [aborts[2][1](), aborts[3][1]()];
  const admitted = await connect(2);
  assert.equal(admitted.res.status, 200); assert.equal(transactionCalls, 3); assert.equal(tables.lease.length, 8);
});

// ── Device takeover at pass issue (Skylar, 2026-09-25): the newest device may kick off a busy one ──
/** One PC; remotes A ("Phone A"), B (no label) and C ("Laptop C") relayed at once, in that order; D ("Tablet D", the taker) paired and idle. */
async function busyAccount() {
  const host = await register("host"); await entitle(); await setRelay(host, true);
  const all = [];
  for (const [i, label] of ["Phone A", undefined, "Laptop C", "Tablet D"].entries()) {
    const r = await register("remote", "a", label);
    assert.equal((await attest(host, r.deviceId, `enr-busy-${i}`)).status, 204);
    all.push(r);
  }
  const leases: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { pass } = await (await sessionPass(all[i], host.deviceId, `enr-busy-${i}`)).json();
    const res = await redeem(pass, "session", all[i].key.fp); assert.equal(res.status, 200);
    leases.push((await res.json()).leaseId);
  }
  return { host, remotes: all.slice(0, 3), taker: all[3], leases };
}
async function takeoverPass(remote: { credential: string }, hostDeviceId: string, takeover: unknown, enrollmentId = "enr-busy-3", headers: Record<string, string> = {}) {
  return (await routes.passes()).POST(req("POST", { hostDeviceId, enrollmentId, takeover }, { ...bearer(remote.credential), ...headers }));
}
function sessionLease(remoteDeviceId: string, hostDeviceId: string, minutesAgo = 0, accountId = "acct-a") {
  return { id: randomBytes(8).toString("hex"), purpose: "session", accountId, hostDeviceId, remoteDeviceId, enrollmentId: "enr-x",
    createdAt: new Date(Date.now() - minutesAgo * 60_000), expiresAt: new Date(Date.now() + 120_000) };
}
const takeoverHits = () => [...hits.keys()].filter(k => k.startsWith("appbridge:takeover:"));
const unconsumedPasses = (deviceId: string) => tables.pass.filter(p => p.remoteDeviceId === deviceId && !p.consumedAt).length;

test("takeover: devices_busy lists exactly the account's other busy remotes, oldest first, labels only", async () => {
  const { host, remotes: [a, b, c], taker, leases } = await busyAccount();
  const set = (leaseId: string, minutesAgo: number) => { const l = tables.lease.find(x => x.id === leaseId)!; l.createdAt = new Date(Date.now() - minutesAgo * 60_000); return l.createdAt as Date; };
  set(leases[0], 1); const bSince = set(leases[1], 5); const cSince = set(leases[2], 3);
  // A also holds an older connection to another PC: `since` is a device's earliest LIVE session lease.
  const aOlder = sessionLease(a.deviceId, "pc-elsewhere", 4); tables.lease.push(aOlder);
  tables.lease.push({ ...sessionLease(a.deviceId, host.deviceId, 30), expiresAt: new Date(Date.now() - 1) });
  // None of these count: a live presence lease, a remote holding only an expired lease, another account's busy remote.
  tables.lease.push({ ...sessionLease("", host.deviceId, 60), purpose: "presence", remoteDeviceId: null, enrollmentId: null });
  const idle = await register("remote", "a", "Idle");
  tables.lease.push({ ...sessionLease(idle.deviceId, host.deviceId, 50), expiresAt: new Date(Date.now() - 1) });
  const foreign = await register("remote", "b", "Foreign");
  tables.lease.push(sessionLease(foreign.deviceId, "pc-b", 90, "acct-b"));
  const leasesBefore = structuredClone(tables.lease);

  const r = await sessionPass(taker, host.deviceId, "enr-busy-3");
  assert.equal(r.status, 409); assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), { error: "devices_busy", devices: [
    { deviceId: b.deviceId, label: null, since: bSince.toISOString() },
    { deviceId: a.deviceId, label: "Phone A", since: aOlder.createdAt.toISOString() },
    { deviceId: c.deviceId, label: "Laptop C", since: cSince.toISOString() },
  ] }, "exactly the other busy devices, oldest first: no hosts, lease ids or keys");
  assert.equal(unconsumedPasses(taker.deviceId), 0, "no pass issued");
  assert.deepEqual(tables.lease, leasesBefore, "nothing displaced");
  assert.equal(audits("appbridge.device_takeover"), 0);

  // A label is only ever the owner's own: a (forged) lease row naming another account's device lists it without one.
  tables.lease.push(sessionLease(foreign.deviceId, host.deviceId, 0));
  const forged = await (await sessionPass(taker, host.deviceId, "enr-busy-3")).json();
  assert.deepEqual(forged.devices.map((d: any) => [d.deviceId, d.label]), [[b.deviceId, null], [a.deviceId, "Phone A"], [c.deviceId, "Laptop C"], [foreign.deviceId, null]]);
  tables.lease.pop();

  // Two busy devices is under the limit: the pass is issued.
  tables.lease.find(l => l.id === leases[2])!.expiresAt = new Date(Date.now() - 1);
  assert.equal((await sessionPass(taker, host.deviceId, "enr-busy-3")).status, 200);
});

test("takeover: a device already holding a live session lease never gets devices_busy, and its takeover is ignored", async () => {
  const { host, remotes: [a, b], taker } = await busyAccount();
  // Past the limit from A's point of view (B, C and D), the way a redeem race could leave it.
  tables.lease.push(sessionLease(taker.deviceId, host.deviceId));
  const before = structuredClone(tables.lease);
  assert.equal((await sessionPass(a, host.deviceId, "enr-busy-0")).status, 200, "A holds a lease: its own reconnects always get a pass");
  assert.equal((await takeoverPass(a, host.deviceId, b.deviceId, "enr-busy-0")).status, 200);
  assert.deepEqual(tables.lease, before, "nothing displaced");
  assert.equal(audits("appbridge.device_takeover"), 0); assert.deepEqual(takeoverHits(), []);
  // Once its lease has lapsed, A is a waiting device like any other.
  for (const l of tables.lease) if (l.remoteDeviceId === a.deviceId) l.expiresAt = new Date(Date.now() - 1);
  assert.equal((await (await sessionPass(a, host.deviceId, "enr-busy-0")).json()).error, "devices_busy");
});

test("takeover: deletes every live session lease of exactly the named device, in this account only, and the pass redeems", async () => {
  const { host, remotes: [a, b, c], taker, leases } = await busyAccount();
  const bElsewhere = sessionLease(b.deviceId, "pc-elsewhere"); tables.lease.push(bElsewhere);
  const bLapsed = { ...sessionLease(b.deviceId, host.deviceId, 10), expiresAt: new Date(Date.now() - 1) }; tables.lease.push(bLapsed);
  const p = await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)));
  const presence = await (await redeem((await p.json()).pass, "presence", host.key.fp)).json();
  // A forged row in another account naming B: a takeover never reaches outside the caller's account.
  const foreignRow = sessionLease(b.deviceId, "pc-b", 0, "acct-b"); tables.lease.push(foreignRow);

  const r = await takeoverPass(taker, host.deviceId, b.deviceId, "enr-busy-3", { "x-forwarded-for": "198.51.100.99", "user-agent": "taker-ua-marker" });
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
  const { pass } = await r.json();
  assert.deepEqual(tables.lease.filter(l => l.remoteDeviceId === b.deviceId).map(l => l.id).sort(), [bLapsed.id, foreignRow.id].sort(),
    "B's live session leases here are gone; a lapsed one is left to the sweep and another account's row is untouched");
  assert.ok([leases[0], leases[2], presence.leaseId].every(id => tables.lease.some(l => l.id === id)), "A, C and the PC's presence are untouched");
  assert.equal((await renew(leases[1])).status, 404, "the relay's next renewal ends B's leg");
  assert.equal((await renew(bElsewhere.id)).status, 404, "on every PC");
  assert.equal((await renew(leases[0])).status, 200);
  assert.equal((await renew(presence.leaseId)).status, 200);
  const grant = await redeem(pass, "session", taker.key.fp);
  assert.equal(grant.status, 200, "the taker's pass redeems under the 3-remote limit");
  assert.equal(new Set(tables.lease.filter(l => l.purpose === "session" && l.accountId === "acct-a" && l.expiresAt > new Date()).map(l => l.remoteDeviceId)).size, 3);

  const rows = tables.accountAudit.filter(x => x.eventType === "appbridge.device_takeover");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].accountId, "acct-a"); assert.ok(rows[0].createdAt instanceof Date);
  assert.deepEqual(rows[0].detail, { takerDeviceId: taker.deviceId, takenDeviceId: b.deviceId });
  const stored = JSON.stringify(tables);
  for (const marker of ["198.51.100.99", "taker-ua-marker", pass]) assert.ok(!stored.includes(marker), marker);
  // B, now the one waiting, sees the taker among the busy devices.
  const back = await (await sessionPass(b, host.deviceId, "enr-busy-1")).json();
  assert.deepEqual(back.devices.map((d: any) => d.deviceId), [a.deviceId, c.deviceId, taker.deviceId]);
});

test("takeover: naming a device that is not busy, or not in this account, is ignored; so is any takeover under the limit", async () => {
  const { host, remotes: [a], taker, leases } = await busyAccount();
  const idle = await register("remote", "a", "Idle");
  const foreign = await register("remote", "b", "Foreign");
  tables.lease.push(sessionLease(foreign.deviceId, "pc-b", 0, "acct-b"));
  const before = structuredClone(tables.lease);
  for (const target of [idle.deviceId, foreign.deviceId, taker.deviceId, "A".repeat(22)]) {
    const r = await takeoverPass(taker, host.deviceId, target);
    assert.equal(r.status, 409, target); assert.equal((await r.json()).error, "devices_busy", target);
  }
  assert.deepEqual(tables.lease, before, "nothing displaced, in either account");
  assert.equal(unconsumedPasses(taker.deviceId), 0);
  assert.equal(audits("appbridge.device_takeover"), 0); assert.deepEqual(takeoverHits(), [], "an ignored takeover spends no budget");
  // Under the limit the check does not refuse, so the takeover is ignored and the pass issued.
  noContent(await release(leases[2]));
  const r = await takeoverPass(taker, host.deviceId, a.deviceId);
  assert.equal(r.status, 200);
  assert.ok(tables.lease.some(l => l.id === leases[0]), "A keeps its connection");
  assert.equal(audits("appbridge.device_takeover"), 0); assert.deepEqual(takeoverHits(), []);
});

test("takeover: a malformed takeover is 400 invalid; the rest of the body is still exact", async () => {
  const { host, remotes: [a], taker } = await busyAccount();
  for (const bad of ["", "short", "A".repeat(21), "A".repeat(23), "A".repeat(21) + "!", "A".repeat(21) + "=", 12345, null, true, {}, [a.deviceId], { deviceId: a.deviceId }]) {
    const r = await takeoverPass(taker, host.deviceId, bad);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(await r.json(), { error: "invalid" }, JSON.stringify(bad));
  }
  const passes = (await routes.passes()).POST;
  const extra = await passes(req("POST", { hostDeviceId: host.deviceId, enrollmentId: "enr-busy-3", takeover: a.deviceId, extra: 1 }, bearer(taker.credential)));
  assert.equal(extra.status, 400); assert.deepEqual(await extra.json(), { error: "invalid_request" }, "unknown members keep their existing refusal");
  const presence = await (await routes.presence()).POST(req("POST", { takeover: a.deviceId }, bearer(host.credential)));
  assert.equal(presence.status, 400); assert.deepEqual(await presence.json(), { error: "invalid_request" }, "presence passes are unchanged");
  assert.equal(unconsumedPasses(taker.deviceId), 0); assert.equal(tables.lease.length, 3);
});

test("takeover: at most 6 per device per hour, then 429 rate_limited with Retry-After", async () => {
  const { host, remotes: [a, b], taker } = await busyAccount();
  for (let i = 0; i < 6; i++) {
    if (!tables.lease.some(l => l.remoteDeviceId === b.deviceId)) tables.lease.push(sessionLease(b.deviceId, host.deviceId)); // B reconnects
    assert.equal((await takeoverPass(taker, host.deviceId, b.deviceId)).status, 200, `takeover ${i + 1}`);
  }
  assert.equal(hits.get(`appbridge:takeover:${taker.deviceId}`), 6);
  tables.lease.push(sessionLease(b.deviceId, host.deviceId));
  const leasesBefore = structuredClone(tables.lease); const passesBefore = tables.pass.length;
  const over = await takeoverPass(taker, host.deviceId, b.deviceId);
  assert.equal(over.status, 429); assert.equal(over.headers.get("retry-after"), "7"); assert.equal(over.headers.get("cache-control"), "no-store");
  assert.deepEqual(await over.json(), { error: "rate_limited" });
  assert.deepEqual(tables.lease, leasesBefore, "B is not displaced a seventh time");
  assert.equal(tables.pass.length, passesBefore, "and no pass is issued");
  assert.equal(audits("appbridge.device_takeover"), 6);
  assert.equal((await (await sessionPass(taker, host.deviceId, "enr-busy-3")).json()).error, "devices_busy", "without a takeover it is told who is busy");
  // The budget is the taking device's own: B, displaced in turn, may still take over.
  tables.lease = tables.lease.filter(l => l.remoteDeviceId !== b.deviceId);
  tables.lease.push(sessionLease(taker.deviceId, host.deviceId));
  assert.equal((await takeoverPass(b, host.deviceId, a.deviceId, "enr-busy-1")).status, 200);
  assert.equal(hits.get(`appbridge:takeover:${b.deviceId}`), 1);
});

test("takeover under contention: the re-run reads the busy set again and never displaces twice", async () => {
  const { host, remotes: [, b], taker, leases } = await busyAccount();
  // The first attempt takes B over and aborts: a concurrent takeover of B by another device committed first.
  transactionFaults = [{ abort: aborts[0][1](), winner: () => { tables.lease = tables.lease.filter(l => l.remoteDeviceId !== b.deviceId); } }]; transactionCalls = 0;
  const r = await takeoverPass(taker, host.deviceId, b.deviceId);
  assert.equal(r.status, 200); assert.equal(transactionCalls, 2);
  assert.deepEqual(tables.lease.map(l => l.id), [leases[0], leases[2]], "only the winner's displacement");
  assert.equal(unconsumedPasses(taker.deviceId), 1, "one pass");
  assert.equal(audits("appbridge.device_takeover"), 0, "the re-run found B no longer busy: this request took nothing over");
  assert.deepEqual(takeoverHits(), [], "so it spends no takeover budget");
});

test("redeem's 3-remote limit still holds as the backstop for passes issued concurrently", async () => {
  const { host, remotes: [a], taker, leases } = await busyAccount();
  const fifth = await register("remote"); assert.equal((await attest(host, fifth.deviceId, "enr-busy-4")).status, 204);
  noContent(await release(leases[2]));
  // Two waiting devices are each issued a pass while only two are busy; the first to redeem takes the slot.
  const d = (await (await sessionPass(taker, host.deviceId, "enr-busy-3")).json()).pass as string;
  const e = (await (await sessionPass(fifth, host.deviceId, "enr-busy-4")).json()).pass as string;
  assert.equal((await redeem(d, "session", taker.key.fp)).status, 200);
  const over = await redeem(e, "session", fifth.key.fp);
  assert.equal(over.status, 409); assert.deepEqual(await over.json(), { error: "refused" });
  assert.equal((await (await sessionPass(fifth, host.deviceId, "enr-busy-4")).json()).error, "devices_busy");
  // A taken device that reconnects before the taker redeems: whichever redeems second meets the backstop.
  const taken = await takeoverPass(fifth, host.deviceId, a.deviceId, "enr-busy-4");
  assert.equal(taken.status, 200);
  const back = await sessionPass(a, host.deviceId, "enr-busy-0");
  assert.equal(back.status, 200, "only two devices are busy while the taker has not redeemed: A gets a pass");
  assert.equal((await redeem((await back.json()).pass, "session", a.key.fp)).status, 200);
  assert.equal((await redeem((await taken.json()).pass, "session", fifth.key.fp)).status, 409, "never a fourth remote");
  assert.equal(new Set(tables.lease.filter(l => l.purpose === "session").map(l => l.remoteDeviceId)).size, 3);
});

// ── The "agent" purpose (docs/remote-app-sessions.md): a PC's lease for one approved remote app session ──

test("agent purpose: a PC's pass for its approved, running session redeems with the PC's key; the lease never outlives the session", async () => {
  const { host } = await ready();
  const s = agentSession(host);
  const issued = await agentPass(host, s.id);
  assert.equal(issued.status, 200); assert.equal(issued.headers.get("cache-control"), "no-store");
  const { pass } = await issued.json();
  assert.equal(tables.pass[0].purpose, "agent"); assert.equal(tables.pass[0].remoteAppSessionId, s.id); assert.equal(tables.pass[0].remoteDeviceId, null);
  const r = await redeem(pass, "agent", host.key.fp);
  assert.equal(r.status, 200);
  const grant = await r.json();
  assert.deepEqual({ ...grant, leaseId: undefined }, { leaseId: undefined, accountId: "acct-a", hostDeviceId: host.deviceId, clientDeviceId: null, enrollmentId: null,
    hostConnectorSpkiSha256: host.key.fp, clientConnectorSpkiSha256: null, remoteAppSessionId: s.id });
  assert.equal(tables.connection.length, 0, "an agent lease is not a device connection: the 7-day log is unchanged");
  assert.deepEqual(await (await renew(grant.leaseId)).json(), { hostConnectorSpkiSha256: host.key.fp, clientConnectorSpkiSha256: null });
  // Thirty seconds left on the session: the renewal stops there, not 120 s on.
  s.expiresAt = new Date(Date.now() + 30_000);
  assert.equal((await renew(grant.leaseId)).status, 200);
  assert.ok(tables.lease[0].expiresAt.getTime() <= s.expiresAt.getTime(), "never past the session's end");
  // A fresh lease for a session ending soon is capped the same way at redemption.
  const second = await redeem((await (await agentPass(host, s.id)).json()).pass, "agent", host.key.fp);
  assert.equal(second.status, 200);
  assert.ok(tables.lease.every(l => l.expiresAt.getTime() <= s.expiresAt.getTime()));
});

test("agent purpose: refused unless the session is approved, running, unpaused, in time and this PC's, with live full-scope agents", async () => {
  const { host, remote } = await ready();
  const refusal = async (sessionId: string) => { const r = await agentPass(host, sessionId); return [r.status, (await r.json()).error]; };
  for (const status of ["awaiting_consent", "blocked", "ended", "denied", "lapsed"]) {
    assert.deepEqual(await refusal(agentSession(host, { status, ...(status === "ended" ? { endReason: "user_stop" } : {}) }).id), [403, "session_inactive"], status);
  }
  assert.deepEqual(await refusal(agentSession(host, { expiresAt: new Date(Date.now() - 1) }).id), [403, "session_inactive"], "out of time");
  assert.deepEqual(await refusal(agentSession(host, { kind: "support" }).id), [403, "session_inactive"], "Phase B sessions never ride this path");
  const otherPc = await register("host"); await setRelay(otherPc, true);
  assert.deepEqual(await refusal(agentSession(otherPc).id), [404, "not_found"], "another PC's session");
  assert.deepEqual(await refusal(agentSession(host, { accountId: "acct-b" }).id), [404, "not_found"], "another account's session");
  assert.deepEqual(await refusal(crypto.randomUUID()), [404, "not_found"], "no such session");
  // The agents behind it: revoked, or a connector key, or the driving agent gone, all refuse.
  const s = agentSession(host, { executorAgentId: "agent-2" });
  assert.equal((await agentPass(host, s.id)).status, 200);
  tables.agentToken.find(a => a.id === "agent-2")!.revokedAt = new Date();
  assert.deepEqual(await refusal(s.id), [403, "session_inactive"], "the driving agent was revoked");
  tables.agentToken.find(a => a.id === "agent-2")!.revokedAt = null;
  tables.agentToken.find(a => a.id === "agent-1")!.scope = "connector";
  assert.deepEqual(await refusal(s.id), [403, "session_inactive"], "the agent that asked is not full scope");
  tables.agentToken.find(a => a.id === "agent-1")!.scope = "full";
  // The usual gate still comes first.
  await setRelay(host, false);
  assert.deepEqual(await refusal(s.id), [403, "relay_off"]);
  await setRelay(host, true);
  await entitle("skylar", false);
  assert.deepEqual(await refusal(s.id), [403, "not_entitled"]);
  await entitle("skylar", true);
  // Only the PC asks, with exactly { sessionId }.
  const asRemote = await (await routes.agentPasses()).POST(req("POST", { sessionId: s.id }, bearer(remote.credential)));
  assert.equal(asRemote.status, 403, "a phone's credential has no host relay scope");
  for (const body of [{}, { sessionId: s.id, extra: 1 }, { sessionId: "bad id!" }, { sessionId: 7 }]) {
    assert.equal((await (await routes.agentPasses()).POST(req("POST", body, bearer(host.credential)))).status, 400, JSON.stringify(body));
  }
  for (const headers of [{}, bearer("bc_" + "x".repeat(32)), cookie("a")]) {
    assert.equal((await (await routes.agentPasses()).POST(req("POST", { sessionId: s.id }, headers))).status, 401, "an agent key or the dashboard can never get a pass");
  }
});

test("agent purpose: the session is read again at redemption and every renewal; a pause, a stop or the end of time ends the lease", async () => {
  const { host, remote } = await ready();
  const s = agentSession(host);
  const pass = async () => (await (await agentPass(host, s.id)).json()).pass as string;
  // A pass issued while allowed is refused at redemption once the session stopped (and is still consumed).
  const early = await pass();
  s.status = "ended"; s.endReason = "user_stop";
  assert.equal((await redeem(early, "agent", host.key.fp)).status, 403);
  assert.equal((await redeem(early, "agent", host.key.fp)).status, 403, "consumed by the refusal");
  Object.assign(s, { status: "active", endReason: null });
  // Purpose and presenter are checked like any pass.
  assert.equal((await redeem(await pass(), "presence", host.key.fp)).status, 403, "an agent pass is not a presence pass");
  const presence = (await (await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)))).json()).pass;
  assert.equal((await redeem(presence, "agent", host.key.fp)).status, 403, "nor a presence pass an agent pass");
  assert.equal((await redeem(await pass(), "agent", remote.key.fp)).status, 403, "only the PC's own key");
  // Paused (it stopped to ask): the next renewal refuses and deletes the lease.
  const paused = await (await redeem(await pass(), "agent", host.key.fp)).json();
  s.status = "blocked";
  assert.equal((await renew(paused.leaseId)).status, 403);
  assert.ok(!tables.lease.some(l => l.id === paused.leaseId));
  s.status = "active";
  // Out of time: refused, deleted.
  const timed = await (await redeem(await pass(), "agent", host.key.fp)).json();
  s.expiresAt = new Date(Date.now() - 1);
  assert.ok([403, 410].includes((await renew(timed.leaseId)).status));
  assert.ok(!tables.lease.some(l => l.id === timed.leaseId));
});

test("agent budget: its own cap of 2 per account, apart from the device cap, takeover and presence", async () => {
  const { host, remotes: [a, b, c], taker, leases } = await busyAccount();
  const s = agentSession(host);
  const agentLease = async () => redeem((await (await agentPass(host, s.id)).json()).pass, "agent", host.key.fp);
  // Three phones relayed at once (the device cap is full): agent leases are admitted anyway.
  const one = await agentLease(); const two = await agentLease();
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  const third = await agentLease();
  assert.equal(third.status, 409, "a third agent lease is over the agent budget"); assert.deepEqual(await third.json(), { error: "refused" });
  const agentIds = [(await one.json()).leaseId, (await two.json()).leaseId];
  // A waiting phone is told about the three busy phones only: agent leases are never listed, never taken over.
  const busy = await (await sessionPass(taker, host.deviceId, "enr-busy-3")).json();
  assert.deepEqual(busy.devices.map((d: any) => d.deviceId).sort(), [a.deviceId, b.deviceId, c.deviceId].sort());
  assert.equal((await takeoverPass(taker, host.deviceId, b.deviceId)).status, 200);
  assert.ok(agentIds.every(id => tables.lease.some(l => l.id === id)), "a takeover never touches an agent lease");
  assert.ok(leases.filter((_, i) => i !== 1).every(id => tables.lease.some(l => l.id === id)), "nor any other phone's");
  // Presence keeps its own 4.
  for (let i = 0; i < 4; i++) {
    const p = (await (await (await routes.presence()).POST(req("POST", {}, bearer(host.credential)))).json()).pass;
    assert.equal((await redeem(p, "presence", host.key.fp)).status, 200, `presence ${i + 1}`);
  }
  assert.equal(tables.lease.filter(l => l.purpose === "agent").length, 2, "and agent leases are still there");
  // A released agent lease frees its slot at once.
  noContent(await release(agentIds[0]));
  assert.equal((await agentLease()).status, 200);
});

test("revoking or unregistering a PC ends its agent sessions and their leases in the same transaction", async () => {
  const { host } = await ready();
  const s = agentSession(host);
  const waiting = agentSession(host, { status: "awaiting_consent", startedAt: null, expiresAt: null });
  const done = agentSession(host, { status: "ended", endReason: "done", endedAt: new Date(Date.now() - 1000) });
  const grant = await (await redeem((await (await agentPass(host, s.id)).json()).pass, "agent", host.key.fp)).json();
  noContent(await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: host.deviceId })));
  assert.deepEqual([s, waiting].map(x => [x.status, x.endReason, x.endedAt instanceof Date]), [["ended", "revoked", true], ["ended", "revoked", true]]);
  assert.equal(done.endReason, "done", "an ended session keeps its own ending");
  assert.equal((await renew(grant.leaseId)).status, 404);
  // The PC unregistering itself does the same.
  const pc = await register("host"); await setRelay(pc, true);
  const t = agentSession(pc);
  await redeem((await (await agentPass(pc, t.id)).json()).pass, "agent", pc.key.fp);
  noContent(await (await routes.self()).DELETE(req("DELETE", undefined, bearer(pc.credential))));
  assert.deepEqual([t.status, t.endReason], ["ended", "revoked"]);
  assert.equal(tables.lease.length, 0);
});

// ── The "support-client" purpose (vault design/support-relay-contract.md §2): the issuer connector's leg to the helper ──

/**
 * A support session (remote-support.routetest.mts covers how one comes to be), allowed and running unless `over` says
 * otherwise: the helper's relay identity, its pinned key, its abs_ credential, and the executor secret's hash.
 */
function supportSession(over: Record<string, unknown> = {}) {
  const helper = newKey();
  const credential = "abs_" + randomBytes(32).toString("base64url");
  const s = { id: crypto.randomUUID(), accountId: "acct-a", kind: "support", hostDeviceId: "support_" + randomBytes(16).toString("base64url"), agentTokenId: "agent-1",
    executorAgentId: null, listTaskId: null, goal: "Get the printer working again", appAllowList: [], status: "active", minutes: 30, createdAt: new Date(),
    startedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 60_000), endedAt: null, endReason: null, supportKeySha256: helper.fp, supportKeySpki: helper.spki,
    supportCredentialHash: sha(credential), supportCredentialExpiresAt: new Date(Date.now() + 3 * 3_600_000), supportClientDeviceId: null, supportClientKeySha256: null,
    executorSecretHash: sha("abx_" + randomBytes(32).toString("base64url")), executorSecretIssuedAt: null, ...over };
  tables.remoteAppSession.push(s);
  // The row as the table holds it now: a rolled-back transaction restores the table from a copy, so never keep `s` itself.
  const row = () => tables.remoteAppSession.find(x => x.id === s.id)!;
  return { id: s.id, relayId: s.hostDeviceId, helper, credential, row };
}
async function supportClientPass(device: { credential: string }, sessionId: string, extra: Record<string, unknown> = {}, headers?: Record<string, string>) {
  return (await routes.supportClientPasses()).POST(req("POST", { sessionId, ...extra }, headers ?? bearer(device.credential)));
}
async function supportClientLease(device: { credential: string; key: { fp: string } }, sessionId: string) {
  const issued = await supportClientPass(device, sessionId);
  assert.equal(issued.status, 200, JSON.stringify(await issued.clone().json()));
  return redeem((await issued.json()).pass, "support-client", device.key.fp);
}
const refusalOf = async (r: Response) => [r.status, (await r.json()).error];

test("support-client: the issuer device's pass pins the session at first use and names the helper's key and the executor secret's hash; it redeems with the device's own key", async () => {
  const { host, remote: issuer } = await ready();
  const s = supportSession();
  const issued = await supportClientPass(issuer, s.id);
  assert.equal(issued.status, 200); assert.equal(issued.headers.get("cache-control"), "no-store");
  const body = await issued.json();
  assert.deepEqual(Object.keys(body).sort(), ["executorSecretSha256", "expiresAt", "host", "pass", "relay"]);
  assert.match(body.pass, /^[0-9A-F]{64}$/); assert.equal(body.relay, "wss://relay.back-channel.app/v1/connect");
  assert.ok(Math.abs(new Date(body.expiresAt).getTime() - Date.now() - 60_000) < 2000);
  assert.equal(body.host, s.helper.fp, "the helper's key: the relay target and the inner-TLS server pin");
  assert.equal(body.executorSecretSha256, s.row().executorSecretHash, "the connector checks the worker's hello against it");
  assert.deepEqual([s.row().supportClientDeviceId, s.row().supportClientKeySha256], [issuer.deviceId, issuer.key.fp], "pinned at first use");
  const passRow = tables.pass.find(p => p.passHash === sha(body.pass))!;
  assert.deepEqual([passRow.purpose, passRow.accountId, passRow.hostDeviceId, passRow.remoteDeviceId, passRow.enrollmentId, passRow.remoteAppSessionId],
    ["support-client", "acct-a", s.relayId, issuer.deviceId, null, s.id]);
  // The relay redeems it presenting the issuer's own key: the grant joins it to the helper's relay identity.
  const r = await redeem(body.pass, "support-client", issuer.key.fp);
  assert.equal(r.status, 200);
  const grant = await r.json();
  assert.deepEqual({ ...grant, leaseId: undefined }, { leaseId: undefined, accountId: "acct-a", hostDeviceId: s.relayId, clientDeviceId: issuer.deviceId, enrollmentId: null,
    hostConnectorSpkiSha256: s.helper.fp, clientConnectorSpkiSha256: issuer.key.fp, remoteAppSessionId: s.id });
  assert.equal(tables.connection.length, 0, "not a phone reaching a PC: no connection-log row");
  assert.equal((await redeem(body.pass, "support-client", issuer.key.fp)).status, 403, "a pass is redeemable once");
  assert.deepEqual(await (await renew(grant.leaseId)).json(), { hostConnectorSpkiSha256: s.helper.fp, clientConnectorSpkiSha256: issuer.key.fp });
  // A lease never outlives its session, at redemption or renewal.
  s.row().expiresAt = new Date(Date.now() + 30_000);
  assert.equal((await renew(grant.leaseId)).status, 200);
  const second = await supportClientLease(issuer, s.id);
  assert.equal(second.status, 200, "the same device again: the pin holds, a second leg is admitted");
  assert.ok(tables.lease.every(l => l.expiresAt.getTime() <= s.row().expiresAt.getTime()), "never past the session's end");
  // Presenter and purpose are checked like any pass.
  const pass = async () => (await (await supportClientPass(issuer, s.id)).json()).pass as string;
  assert.equal((await redeem(await pass(), "support-client", s.helper.fp)).status, 403, "the helper's key is the host side, never the client");
  assert.equal((await redeem(await pass(), "support-client", host.key.fp)).status, 403, "nor another device's");
  assert.equal((await redeem(await pass(), "support", s.helper.fp)).status, 403, "a support-client pass is never a support pass");
  assert.equal((await redeem(await pass(), "session", issuer.key.fp)).status, 403, "nor a session pass");
  const helperPass = (await (await (await routes.supportPasses()).POST(req("POST", {}, bearer(s.credential)))).json()).pass;
  assert.equal((await redeem(helperPass, "support-client", issuer.key.fp)).status, 403, "nor the other way round");
});

test("support-client: pinned to the first device that takes a pass; another device is 409 support_client_pinned, and a refused request pins nobody", async () => {
  const { remote: issuer } = await ready();
  const other = await register("remote");
  const s = supportSession({ status: "awaiting_consent", startedAt: null, expiresAt: null });
  // Before the helped person's Allow: refused, and nobody is pinned (the pin rolls back with the refusal).
  assert.deepEqual(await refusalOf(await supportClientPass(other, s.id)), [403, "session_inactive"]);
  assert.deepEqual([s.row().supportClientDeviceId, s.row().supportClientKeySha256], [null, null]);
  Object.assign(s.row(), { status: "active", consentVia: "helper", startedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 60_000) });
  assert.equal((await supportClientPass(issuer, s.id)).status, 200);
  const pinned = await supportClientPass(other, s.id);
  assert.equal(pinned.status, 409); assert.deepEqual(await pinned.json(), { error: "support_client_pinned" });
  assert.deepEqual([s.row().supportClientDeviceId, s.row().supportClientKeySha256], [issuer.deviceId, issuer.key.fp], "the pin never moves");
  assert.equal(unconsumedPasses(other.deviceId), 0, "no pass for the other device");
  // A pass of the pinned device presented with the other device's key: refused.
  assert.equal((await redeem((await (await supportClientPass(issuer, s.id)).json()).pass, "support-client", other.key.fp)).status, 403);
  // The pin is the key: a device that rotates its connector key is no longer the one the helper pins, and its live leg ends.
  const lease = await (await supportClientLease(issuer, s.id)).json();
  const next = newKey();
  const message = `appbridge-connector-rotate-v1:${issuer.deviceId}:${next.fp}`;
  const rotated = await (await routes.connector()).PUT(req("PUT", { connectorSpki: next.spki, proofOld: issuer.key.sign(message), proofNew: next.sign(message) }, bearer(issuer.credential)));
  assert.equal(rotated.status, 200);
  assert.equal((await renew(lease.leaseId)).status, 403, "the next renewal refuses and deletes it");
  assert.ok(!tables.lease.some(l => l.id === lease.leaseId));
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, s.id)), [409, "support_client_pinned"]);
  // Each session has its own pin: another support session may pin the other device.
  const t = supportSession();
  assert.equal((await supportClientPass(other, t.id)).status, 200);
  assert.equal(t.row().supportClientDeviceId, other.deviceId);
});

test("support-client refusals, each read fresh: not this account's, not a support session, rollout off, not entitled, not running; device credentials only", async () => {
  const { host, remote: issuer } = await ready();
  const s = supportSession();
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, supportSession({ accountId: "acct-b" }).id)), [404, "not_found"], "another account's support session");
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, agentSession(host).id)), [404, "not_found"], "a remote app session is not a support session");
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, crypto.randomUUID())), [404, "not_found"], "no such session");
  process.env.APPBRIDGE_REMOTE_ACCESS = "off";
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, s.id)), [403, "rollout_off"]);
  process.env.APPBRIDGE_REMOTE_ACCESS = "on";
  await entitle("skylar", false);
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, s.id)), [403, "not_entitled"]);
  await entitle("skylar", true);
  const inactive: Array<[string, Record<string, unknown>]> = [
    ["ended", { status: "ended", endReason: "user_stop", endedAt: new Date() }], ["out of time", { expiresAt: new Date(Date.now() - 1) }],
    ["lapsed", { status: "lapsed", startedAt: null, expiresAt: null }], ["denied", { status: "denied", startedAt: null, expiresAt: null }],
  ];
  for (const [why, over] of inactive) assert.deepEqual(await refusalOf(await supportClientPass(issuer, supportSession(over).id)), [403, "session_inactive"], why);
  assert.equal(tables.remoteAppSession.filter(x => x.supportClientKeySha256).length, 0, "no refusal pinned anything");
  // A device's ab_ credential with the relay pass scope only: a PC's is 403 scope; an agent key, the cookie, a helper's abs_ credential are 401.
  assert.deepEqual(await refusalOf(await supportClientPass(host, s.id)), [403, "scope"]);
  for (const headers of [{}, bearer("bc_" + "x".repeat(32)), cookie("a"), bearer(s.credential)]) {
    assert.equal((await supportClientPass(issuer, s.id, {}, headers)).status, 401, JSON.stringify(headers));
  }
  for (const body of [{}, { sessionId: s.id, extra: 1 }, { sessionId: "bad id!" }, { sessionId: 7 }]) {
    assert.equal((await (await routes.supportClientPasses()).POST(req("POST", body, bearer(issuer.credential)))).status, 400, JSON.stringify(body));
  }
  // A revoked device's credential is dead.
  noContent(await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: issuer.deviceId })));
  assert.equal((await supportClientPass(issuer, s.id)).status, 401);
  assert.equal(s.row().supportClientKeySha256, null);
});

test("support-client budget: its own 2 per account, never counted with or displacing support, agent, session or presence leases", async () => {
  const { host, remotes: [a, b, c], taker, leases } = await busyAccount();
  const issuer = taker;
  const s = supportSession();
  const agent = agentSession(host);
  const one = await supportClientLease(issuer, s.id); const two = await supportClientLease(issuer, s.id);
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  const third = await supportClientLease(issuer, s.id);
  assert.equal(third.status, 409, "a third issuer leg is over its budget"); assert.deepEqual(await third.json(), { error: "refused" });
  // The helper's own support leases and the PC's agent leases keep their own budgets beside it.
  const helperLease = async () => redeem((await (await (await routes.supportPasses()).POST(req("POST", {}, bearer(s.credential)))).json()).pass, "support", s.helper.fp);
  assert.equal((await helperLease()).status, 200); assert.equal((await helperLease()).status, 200); assert.equal((await helperLease()).status, 409);
  assert.equal((await redeem((await (await agentPass(host, agent.id)).json()).pass, "agent", host.key.fp)).status, 200);
  assert.equal(tables.lease.filter(l => l.purpose === "support-client").length, 2);
  assert.ok(leases.every(id => tables.lease.some(l => l.id === id)), "three phones relayed, never touched");
  // The issuer device is not a relayed phone: the waiting device still sees exactly the three busy phones.
  const busy = await (await sessionPass(taker, host.deviceId, "enr-busy-3")).json();
  assert.deepEqual(busy.devices.map((d: any) => d.deviceId).sort(), [a.deviceId, b.deviceId, c.deviceId].sort());
  // A released leg frees its slot at once.
  noContent(await release((await one.json()).leaseId));
  assert.equal((await supportClientLease(issuer, s.id)).status, 200);
});

test("support-client: the lease never outlives its session or its device; ending, time, the switch and the device's revocation all end it", async () => {
  const { remote: issuer } = await ready();
  // The session ends (remote-support.routetest.mts drives each real ending): the next renewal refuses and deletes it.
  const s = supportSession();
  const ended = await (await supportClientLease(issuer, s.id)).json();
  Object.assign(s.row(), { status: "ended", endReason: "host_stop", endedAt: new Date() });
  assert.equal((await renew(ended.leaseId)).status, 403); assert.ok(!tables.lease.some(l => l.id === ended.leaseId));
  assert.deepEqual(await refusalOf(await supportClientPass(issuer, s.id)), [403, "session_inactive"], "a stopped session never reopens");
  // Out of time.
  const t = supportSession();
  const timed = await (await supportClientLease(issuer, t.id)).json();
  t.row().expiresAt = new Date(Date.now() - 1);
  assert.ok([403, 410].includes((await renew(timed.leaseId)).status)); assert.ok(!tables.lease.some(l => l.id === timed.leaseId));
  // The relay-wide switch and the issuer's entitlement.
  const u = supportSession();
  const switched = await (await supportClientLease(issuer, u.id)).json();
  process.env.APPBRIDGE_REMOTE_ACCESS = "off";
  assert.equal((await renew(switched.leaseId)).status, 403);
  process.env.APPBRIDGE_REMOTE_ACCESS = "on";
  const unentitled = await (await supportClientLease(issuer, u.id)).json();
  await entitle("skylar", false);
  assert.equal((await renew(unentitled.leaseId)).status, 403);
  await entitle("skylar", true);
  // The device switched off (not revoked): refused at the next renewal.
  const disabled = await (await supportClientLease(issuer, u.id)).json();
  tables.device.find(d => d.id === issuer.deviceId)!.enabled = false;
  assert.equal((await renew(disabled.leaseId)).status, 403);
  tables.device.find(d => d.id === issuer.deviceId)!.enabled = true;
  // The device revoked from the dashboard: its legs are deleted in the revoking transaction (404 at the next renewal).
  const revoked = await (await supportClientLease(issuer, u.id)).json();
  noContent(await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: issuer.deviceId })));
  assert.equal((await renew(revoked.leaseId)).status, 404);
  assert.equal(tables.lease.filter(l => l.purpose === "support-client").length, 0);
  assert.equal(u.row().status, "active", "revoking the issuer's device ends its legs, not the helped person's session");
});

test("H1 and the support relay path: under a redeem flood, the keys pinned on a running support session still reach the gate", async () => {
  const { remote: issuer } = await ready();
  const s = supportSession();
  assert.equal((await supportClientPass(issuer, s.id)).status, 200);
  hits.set("appbridge:redeem-failed:all", 600);
  assert.equal((await redeem(junkHex(), "support-client", junkHex())).status, 429, "an unknown key is shed");
  // The issuer's key is a live device's anyway; with that device gone, its pin on a RUNNING session still lets it
  // through to the transaction (one indexed read covers both pinned keys), where the gate refuses it.
  tables.device.find(d => d.id === issuer.deviceId)!.revokedAt = new Date();
  assert.equal((await redeem(junkHex(), "support-client", issuer.key.fp)).status, 403, "the pinned issuer key reaches the gate");
  assert.equal((await redeem(junkHex(), "support", s.helper.fp)).status, 403, "and so does the helper's");
  Object.assign(s.row(), { status: "ended", endReason: "user_stop", endedAt: new Date() });
  hits.set("appbridge:redeem-failed:all", 600);
  assert.equal((await redeem(junkHex(), "support-client", issuer.key.fp)).status, 429, "once the session is over, it is shed like any key");
  assert.equal((await redeem(junkHex(), "support", s.helper.fp)).status, 429);
});

// ── Account pairing (docs/appbridge-remote-access.md § Account pairing) ──

/** A PC's inner-TLS identity and the route descriptor it signs with it, as the Windows host builds them. */
function identityKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = publicKey.export({ type: "spki", format: "der" });
  const pinHex = createHash("sha256").update(der).digest("hex").toUpperCase();
  const serverId = crypto.randomUUID();
  const descriptor = (targetId: string, over: Record<string, unknown> = {}, signer: KeyObject = privateKey, spki: Buffer = der) => {
    const payload = Buffer.from(JSON.stringify({ version: 1, serverId, spkiSha256: Buffer.from(pinHex, "hex").toString("base64url"), tlsName: `${serverId}.host.appbridge.invalid`,
      tlsPort: 443, relay: "wss://relay.back-channel.app/v1/connect", relaySpkiSha256: [], targetId, issuedUnixSeconds: Math.floor(Date.now() / 1000), ...over }));
    const sig = sign("sha256", Buffer.concat([Buffer.from("AppBridge-Route-v1\u0000", "latin1"), payload]), { key: signer, dsaEncoding: "der" });
    return `appbridge-route:v1:${payload.toString("base64url")}.${spki.toString("base64url")}.${sig.toString("base64url")}`;
  };
  return { pinHex, serverId, descriptor, privateKey, der };
}
const routeRoutes = {
  publish: () => import("@/app/api/appbridge/v1/hosts/self/route/route"),
  remotes: () => import("@/app/api/appbridge/v1/hosts/self/remotes/route"),
  hosts: () => import("@/app/api/appbridge/v1/devices/self/hosts/route"),
};
async function publish(host: { credential: string }, body: unknown) { return (await routeRoutes.publish()).PUT(req("PUT", body, bearer(host.credential))); }
async function hostsFor(remote: { credential: string }) { return (await routeRoutes.hosts()).GET(req("GET", undefined, bearer(remote.credential))); }
async function enrolPass(remote: { credential: string }, hostDeviceId: string, extra: Record<string, unknown> = {}) {
  return (await routes.passes()).POST(req("POST", { hostDeviceId, enrol: true, ...extra }, bearer(remote.credential)));
}

test("account pairing: a PC publishes its identity pin, its signed route and its switch; the route must be its own, signed with the pinned key", async () => {
  const host = await register("host"); const remote = await register("remote");
  const id = identityKey();
  const good = { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), lanEndpoint: "https://192.168.1.20:47641", accountPairing: true };
  assert.equal((await publish(remote, good)).status, 403, "hosts only");
  assert.equal((await publish(host, { ...good, identitySpkiSha256: id.pinHex.toLowerCase() })).status, 400, "the pin is uppercase hex");
  assert.equal((await publish(host, { ...good, extra: 1 })).status, 400);
  assert.equal((await publish(host, { ...good, lanEndpoint: "http://192.168.1.20" })).status, 400, "https only");
  assert.equal((await publish(host, { ...good, lanEndpoint: "https://192.168.1.20/path" })).status, 400);
  const other = identityKey();
  let r = await publish(host, { ...good, descriptor: other.descriptor(host.deviceId) });
  assert.equal(r.status, 400); assert.equal((await r.json()).error, "route_key_mismatch", "a descriptor under another key than the published pin");
  r = await publish(host, { ...good, descriptor: id.descriptor(host.deviceId, {}, other.privateKey) });
  assert.equal((await r.json()).error, "route_signature", "the right key, the wrong signer");
  r = await publish(host, { ...good, descriptor: id.descriptor(remote.deviceId) });
  assert.equal((await r.json()).error, "route_target", "a route naming another device as the relay target");
  const payloadTampered = good.descriptor.replace(/^appbridge-route:v1:[^.]+/, (m) => m.slice(0, -2) + "AA");
  assert.equal((await publish(host, { ...good, descriptor: payloadTampered })).status, 400);
  r = await publish(host, good);
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  assert.deepEqual(await r.json(), { published: true, accountPairing: true });
  const row = tables.device.find((d: any) => d.id === host.deviceId);
  assert.deepEqual([row.identitySpkiSha256, row.routeDescriptor, row.lanEndpoint, row.accountPairing], [id.pinHex, good.descriptor, "https://192.168.1.20:47641", true]);
  assert.equal((await publish(host, { ...good, lanEndpoint: null, accountPairing: false })).status, 200);
  assert.deepEqual([tables.device.find((d: any) => d.id === host.deviceId).lanEndpoint, tables.device.find((d: any) => d.id === host.deviceId).accountPairing], [null, false]);
});

test("account pairing: a phone sees the account's relay-on PCs with their pins and routes, and whether it is paired, may enrol, or was revoked there", async () => {
  const host = await register("host", "a", "Office PC"); const remote = await register("remote");
  const otherAccountHost = await register("host", "b");
  await entitle();
  const id = identityKey();
  assert.equal((await hostsFor(host)).status, 403, "phones only");
  assert.deepEqual((await (await hostsFor(remote)).json()).hosts, [], "relay off, nothing published: nothing to show");
  await setRelay(host, true);
  assert.deepEqual((await (await hostsFor(remote)).json()).hosts, [], "relay on but no route published yet");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), lanEndpoint: "https://192.168.1.20:47641", accountPairing: true })).status, 200);
  // These registered PCs sort before the eligible one and must not consume its discovery budget.
  const inactive = Array.from({ length: 50 }, (_, i) => ({ ...tables.device.find(d => d.id === host.deviceId),
    id: "offline-" + i, relayEnabled: false, createdAt: new Date(0) }));
  tables.device.unshift(...inactive);
  const dashboard = await (await (await routes.devices()).GET(req("GET", undefined, cookie("a")))).json();
  const pc = dashboard.devices.find((d: Row) => d.id === host.deviceId);
  assert.equal(pc.accountPairing, true);
  assert.ok(Date.parse(pc.routePublishedAt) > 0);
  assert.ok(!("routeDescriptor" in pc) && !("lanEndpoint" in pc) && !("pushToken" in pc));
  assert.ok(!("accountPairing" in dashboard.devices.find((d: Row) => d.id === remote.deviceId)));
  let list = (await (await hostsFor(remote)).json()).hosts;
  assert.equal(list.length, 1, "never another account's PC");
  assert.deepEqual([list[0].hostDeviceId, list[0].label, list[0].identitySpkiSha256, list[0].lanEndpoint, list[0].paired, list[0].canEnrol, list[0].revokedThere, list[0].enrollmentId],
    [host.deviceId, "Office PC", id.pinHex, "https://192.168.1.20:47641", false, true, false, null]);
  assert.ok(list[0].descriptor.startsWith("appbridge-route:v1:"));
  assert.ok(!JSON.stringify(list).includes(otherAccountHost.deviceId));
  // Paired (the PC attested the enrollment): paired, with the enrollment id the phone uses for session passes.
  assert.equal((await attest(host, remote.deviceId, "enr-7")).status, 204);
  list = (await (await hostsFor(remote)).json()).hosts;
  assert.deepEqual([list[0].paired, list[0].enrollmentId, list[0].canEnrol, list[0].revokedThere], [true, "enr-7", false, false]);
  // The owner revoked this phone at the PC: not paired, and not allowed to enrol itself back.
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-7" }))).status, 204);
  list = (await (await hostsFor(remote)).json()).hosts;
  assert.deepEqual([list[0].paired, list[0].canEnrol, list[0].revokedThere], [false, false, true]);
  // The switch off hides nothing (paired phones keep their route) but ends enrolling.
  const remote2 = await register("remote");
  assert.equal((await (await hostsFor(remote2)).json()).hosts[0].canEnrol, true);
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: false })).status, 200);
  assert.equal((await (await hostsFor(remote2)).json()).hosts[0].canEnrol, false);
});

test("account pairing: the PC reads the account's phones and their connector keys (Back Channel's vouch), hosts only", async () => {
  const host = await register("host"); const remote = await register("remote", "a", "Skylar's Fold"); await register("remote", "b");
  assert.equal((await (await routeRoutes.remotes()).GET(req("GET", undefined, bearer(remote.credential)))).status, 403);
  const r = await (await routeRoutes.remotes()).GET(req("GET", undefined, bearer(host.credential)));
  assert.equal(r.status, 200);
  const { remotes } = await r.json();
  assert.deepEqual(remotes.map((x: any) => [x.deviceId, x.label, x.connectorSpki, x.connectorSpkiSha256]), [[remote.deviceId, "Skylar's Fold", remote.key.spki, remote.key.fp]], "this account's live phones only, with the key as registered");
  // A revoked phone is not vouched for.
  assert.equal((await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: remote.deviceId }))).status, 204);
  assert.deepEqual((await (await (await routeRoutes.remotes()).GET(req("GET", undefined, bearer(host.credential)))).json()).remotes, []);
});

test("account pairing: a pairing is recorded as attested on an enrol leg only when the PC says so while that leg is live; the PC lists its live pairings with the flag", async () => {
  const host = await register("host"); const remote = await register("remote"); await entitle(); await setRelay(host, true);
  const id = identityKey();
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  const list = async (who: { credential: string }) => (await routes.pairings()).GET(req("GET", undefined, bearer(who.credential)));
  const flagOf = (enrollmentId: string) => tables.pairing.find((p: any) => p.enrollmentId === enrollmentId)?.attestedOnEnrolLeg;
  // Through the account: the PC attests, saying so, while the phone's enrol leg is live.
  const leg = await (await redeem((await (await enrolPass(remote, host.deviceId)).json()).pass, "session", remote.key.fp)).json();
  assert.equal(leg.enrol, true);
  // The phone holds an enrol leg while its owner pairs it on the PC's network: the PC's plain attest is never taken for one.
  assert.equal((await attest(host, remote.deviceId, "enr-qr")).status, 204);
  assert.equal(flagOf("enr-qr"), false, "a LAN attest while the phone holds an enrol leg stays false");
  assert.equal((await attest(host, remote.deviceId, "enr-acct", { enrol: true })).status, 204);
  assert.equal(flagOf("enr-acct"), true, "the PC's claim and a live enrol leg");
  assert.equal((await attest(host, remote.deviceId, "enr-acct", { enrol: true })).status, 204, "idempotent");
  assert.equal((await attest(host, remote.deviceId, "enr-bad", { enrol: false })).status, 400, "enrol is only ever true");
  assert.equal((await attest(host, remote.deviceId, "enr-bad", { enrol: true, more: 1 })).status, 400, "nothing else in the body");
  assert.equal(tables.pairing.filter((p: any) => p.enrollmentId === "enr-acct").length, 1);
  // On the PC's network: no enrol leg at all.
  const lan = await register("remote");
  assert.equal((await attest(host, lan.deviceId, "enr-lan", { enrol: true })).status, 204);
  assert.equal(flagOf("enr-lan"), false, "the PC's claim without a live enrol leg is not enough");
  // Only an enrol leg counts, only a live one, and only between this PC and this remote.
  const other = await register("remote"); const otherHost = await register("host");
  const lease = (o: Record<string, unknown>) => tables.lease.push({ id: randomBytes(8).toString("hex"), purpose: "session", accountId: "acct-a", hostDeviceId: host.deviceId,
    remoteDeviceId: other.deviceId, enrollmentId: null, enrol: true, createdAt: new Date(), expiresAt: new Date(Date.now() + 120_000), ...o });
  lease({ expiresAt: new Date(Date.now() - 1_000) });
  lease({ enrol: false, enrollmentId: "enr-x" });
  lease({ hostDeviceId: otherHost.deviceId });
  lease({ remoteDeviceId: lan.deviceId });
  lease({ purpose: "presence", remoteDeviceId: null });
  assert.equal((await attest(host, other.deviceId, "enr-other", { enrol: true })).status, 204);
  assert.equal(flagOf("enr-other"), false, "an expired, ordinary, other-PC or other-phone leg never marks a pairing");
  // A pairing from before this was recorded reads null: unknown here.
  tables.pairing.push({ hostDeviceId: host.deviceId, enrollmentId: "enr-old", remoteDeviceId: other.deviceId, attestedAt: new Date(Date.now() - 86_400_000), withdrawnAt: null });
  // The list: this PC's live pairings only, with the flag; withdrawn ones and other PCs' are not in it.
  assert.equal((await attest(otherHost, other.deviceId, "enr-elsewhere")).status, 204);
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-lan" }))).status, 204);
  const r = await list(host);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const { pairings } = await r.json();
  const byId = Object.fromEntries(pairings.map((p: any) => [p.enrollmentId, p]));
  assert.deepEqual(Object.keys(byId).sort(), ["enr-acct", "enr-old", "enr-other", "enr-qr"]);
  assert.deepEqual([byId["enr-acct"].attestedOnEnrolLeg, byId["enr-other"].attestedOnEnrolLeg, byId["enr-old"].attestedOnEnrolLeg, byId["enr-qr"].attestedOnEnrolLeg], [true, false, null, false]);
  assert.deepEqual(Object.keys(byId["enr-acct"]).sort(), ["attestedAt", "attestedOnEnrolLeg", "enrollmentId", "remoteDeviceId"]);
  assert.equal(byId["enr-acct"].remoteDeviceId, remote.deviceId);
  // Hosts only.
  assert.equal((await list(remote)).status, 403);
  assert.equal((await (await routes.pairings()).GET(req("GET"))).status, 401);
});

test("account pairing: an enrol pass needs the owner's switch and a published route, is refused to a phone the PC revoked, redeems to a lease with no enrollment, and renews under the same gate", async () => {
  const host = await register("host"); const remote = await register("remote"); await entitle(); await setRelay(host, true);
  const id = identityKey();
  const code = async (res: Response) => (await res.json()).error;
  assert.equal((await enrolPass(remote, host.deviceId, { enrollmentId: "enr-1" })).status, 400, "enrol and an enrollment id never go together");
  assert.equal((await (await routes.passes()).POST(req("POST", { hostDeviceId: host.deviceId, enrol: false }, bearer(remote.credential)))).status, 400);
  assert.equal((await (await routes.passes()).POST(req("POST", { hostDeviceId: host.deviceId }, bearer(remote.credential)))).status, 400, "one or the other");
  assert.equal((await enrolPass(host, host.deviceId)).status, 403, "phones only (a PC has no pass scope)");
  let r = await enrolPass(remote, host.deviceId);
  assert.equal(r.status, 403); assert.equal(await code(r), "enrol_off", "nothing published yet");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: false })).status, 200);
  r = await enrolPass(remote, host.deviceId);
  assert.equal(await code(r), "enrol_off", "published, switch off");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  // A plain session pass still needs a pairing: enrolling is the only way in without one.
  r = await sessionPass(remote, host.deviceId); assert.equal(r.status, 403); assert.equal(await code(r), "not_paired");
  r = await enrolPass(remote, host.deviceId);
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  const { pass } = await r.json();
  assert.equal(tables.pass.find((p: any) => p.enrol).enrollmentId, null);
  // The relay redeems it with the phone's key; the grant names no enrollment, like the PC's side of the join.
  assert.equal((await redeem(pass, "session", host.key.fp)).status, 403, "the PC's key cannot present a phone's pass");
  const r2 = await enrolPass(remote, host.deviceId);
  const grant = await (await redeem((await r2.json()).pass, "session", remote.key.fp)).json();
  assert.deepEqual([grant.hostDeviceId, grant.clientDeviceId, grant.enrollmentId, grant.clientConnectorSpkiSha256, grant.enrol], [host.deviceId, remote.deviceId, null, remote.key.fp, true], "the grant says it is an enrol leg");
  assert.equal(tables.lease.find((l: any) => l.id === grant.leaseId).enrol, true);
  assert.equal((await renew(grant.leaseId)).status, 200);
  // Issued, then the switch goes off before the relay redeems: the gate is read again at redemption and refuses.
  const stale = (await (await enrolPass(remote, host.deviceId)).json()).pass;
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: false })).status, 200);
  assert.equal((await redeem(stale, "session", remote.key.fp)).status, 403, "redeem re-checks the switch");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  // Once the PC enrolled the phone and attested it, the ordinary path is open; the enrol lease keeps renewing too.
  assert.equal((await attest(host, remote.deviceId, "enr-new")).status, 204);
  const ordinary = await (await redeem((await (await sessionPass(remote, host.deviceId, "enr-new")).json()).pass, "session", remote.key.fp)).json();
  assert.deepEqual([ordinary.enrollmentId, "enrol" in ordinary], ["enr-new", false], "an ordinary session grant is exactly as before");
  // A phone the PC trusts never re-enrols (its grant there is the owner's, not the default).
  r = await enrolPass(remote, host.deviceId); assert.equal(r.status, 409); assert.equal(await code(r), "already_paired");
  // The owner turns the switch off: the enrol leg ends at its next renewal; paired sessions are untouched.
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: false })).status, 200);
  assert.equal((await renew(grant.leaseId)).status, 403);
  assert.equal((await sessionPass(remote, host.deviceId, "enr-new")).status, 200);
  // Revoked at the PC: never enrols itself back, even with the switch on.
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-new" }))).status, 204);
  r = await enrolPass(remote, host.deviceId); assert.equal(r.status, 403); assert.equal(await code(r), "enrol_revoked");
  // The owner revoking the phone at the PC (withdrawing its pairing) ends a live enrol lease at its next renewal, switch or no switch.
  const remote3 = await register("remote");
  const leg = await (await redeem((await (await enrolPass(remote3, host.deviceId)).json()).pass, "session", remote3.key.fp)).json();
  assert.equal((await renew(leg.leaseId)).status, 200);
  assert.equal((await attest(host, remote3.deviceId, "enr-3")).status, 204);
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-3" }))).status, 204);
  assert.equal((await renew(leg.leaseId)).status, 403, "revoked at the PC: the enrol leg ends");
  // A PC of another account is 404, never a refusal that says anything about it.
  const foreign = await register("host", "b");
  assert.equal((await enrolPass(remote3, foreign.deviceId)).status, 404);
  // Another phone of the account is not affected by that history; refusals cost it nothing, issued passes are bounded at ten an hour.
  const remote2 = await register("remote");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: false })).status, 200);
  for (let i = 0; i < 12; i++) assert.equal((await enrolPass(remote2, host.deviceId)).status, 403, "refused while off");
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await enrolPass(remote2, host.deviceId)).status, 200, `pass ${i + 1}`);
  assert.equal((await enrolPass(remote2, host.deviceId)).status, 429);
});

test("account pairing: the route publish body is read under the streaming cap, so a chunked body cannot outgrow it", async () => {
  const host = await register("host");
  const id = identityKey();
  const big = JSON.stringify({ identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true, lanEndpoint: "https://" + "a".repeat(9000) + ".example" });
  const chunked = new NextRequest("https://back-channel.app/api/appbridge/v1/x", { method: "PUT", headers: { "content-type": "application/json", ...bearer(host.credential) },
    body: new ReadableStream({ start(c) { for (let i = 0; i < big.length; i += 1024) c.enqueue(new TextEncoder().encode(big.slice(i, i + 1024))); c.close(); } }), duplex: "half" } as RequestInit);
  assert.equal((await (await routeRoutes.publish()).PUT(chunked)).status, 413);
  assert.equal(tables.device.find((d: any) => d.id === host.deviceId).routeDescriptor, null, "nothing stored");
});

// ── Same-account access, Phase 1 (build contract S1, S2) ──

/** A remote's GET on the PC list with a query string (v2, wait, since). */
async function hostsQuery(remote: { credential: string }, query: string) {
  return (await routeRoutes.hosts()).GET(new NextRequest(`https://back-channel.app/api/appbridge/v1/devices/self/hosts${query}`, { method: "GET", headers: bearer(remote.credential) }));
}
const V2_MEMBERS = ["hostDeviceId", "label", "identitySpkiSha256", "descriptor", "lanEndpoint", "routeUpdatedAt", "paired", "enrollmentId", "canEnrol", "revokedThere", "online", "reachable", "reason"];
const V1_MEMBERS = ["hostDeviceId", "label", "identitySpkiSha256", "descriptor", "lanEndpoint", "routeUpdatedAt", "paired", "enrollmentId", "canEnrol", "revokedThere"];

test("S1: v2 lists every live PC on the account with exactly its members, reachable and the first reason that applies; v1 is unchanged", async () => {
  const ready1 = await register("host", "a", "Office PC"); const relayOff = await register("host", "a", "Den");
  const unpublished = await register("host", "a", "Garage"); const disabled = await register("host", "a", "Old PC");
  const gone = await register("host", "a", "Gone"); const foreign = await register("host", "b", "Theirs");
  const remote = await register("remote");
  await entitle();
  for (const h of [ready1, unpublished, disabled, gone]) await setRelay(h, true);
  const id = identityKey(), id2 = identityKey();
  assert.equal((await publish(ready1, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(ready1.deviceId), lanEndpoint: "https://192.168.1.20:47641", accountPairing: true })).status, 200);
  assert.equal((await publish(disabled, { identitySpkiSha256: id2.pinHex, descriptor: id2.descriptor(disabled.deviceId), accountPairing: true })).status, 200);
  tables.device.find(d => d.id === disabled.deviceId)!.enabled = false;
  assert.equal((await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: gone.deviceId }))).status, 204);
  // Online: a live presence lease. An expired one is not.
  tables.lease.push({ id: "pres-1", purpose: "presence", accountId: "acct-a", hostDeviceId: ready1.deviceId, remoteDeviceId: null, enrollmentId: null, enrol: false, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) });
  tables.lease.push({ id: "pres-2", purpose: "presence", accountId: "acct-a", hostDeviceId: relayOff.deviceId, remoteDeviceId: null, enrollmentId: null, enrol: false, createdAt: new Date(), expiresAt: new Date(Date.now() - 1) });

  const r = await hostsQuery(remote, "?v=2");
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
  const body = await r.json();
  assert.deepEqual(Object.keys(body), ["version", "hosts"], "the reply has exactly version and hosts");
  assert.match(body.version, /^[0-9a-f]{16}$/);
  assert.equal(body.version, createHash("sha256").update(JSON.stringify(body.hosts)).digest("hex").slice(0, 16), "version is the first 16 hex of the SHA-256 of the canonical hosts JSON");
  for (const h of body.hosts) assert.deepEqual(Object.keys(h), V2_MEMBERS, "every entry has exactly the v2 members, in order");
  const by = Object.fromEntries(body.hosts.map((h: Row) => [h.label, h]));
  assert.deepEqual(Object.keys(by).sort(), ["Den", "Garage", "Office PC", "Old PC"], "disabled, relay-off and unpublished PCs are listed; revoked and other accounts' are not");
  assert.ok(!JSON.stringify(body).includes(foreign.deviceId) && !JSON.stringify(body).includes(gone.deviceId));
  assert.deepEqual([by["Office PC"].reachable, by["Office PC"].reason, by["Office PC"].online, by["Office PC"].canEnrol, by["Office PC"].lanEndpoint], [true, null, true, true, "https://192.168.1.20:47641"]);
  assert.ok(by["Office PC"].descriptor.startsWith("appbridge-route:v1:"));
  assert.deepEqual([by.Den.reachable, by.Den.reason, by.Den.online, by.Den.canEnrol, by.Den.descriptor, by.Den.identitySpkiSha256], [false, "relay_off", false, false, null, null]);
  assert.deepEqual([by.Garage.reason, by.Garage.canEnrol, by.Garage.routeUpdatedAt], ["no_route", false, null]);
  assert.deepEqual([by["Old PC"].reason, by["Old PC"].canEnrol], ["disabled", false], "disabled comes first, ahead of everything else");
  // The order of reasons: disabled, rollout_off, not_entitled, relay_off, no_route.
  await entitle("skylar", false);
  let hosts = (await (await hostsQuery(remote, "?v=2")).json()).hosts as Row[];
  assert.deepEqual(hosts.map(h => [h.label, h.reason]), [["Office PC", "not_entitled"], ["Den", "not_entitled"], ["Garage", "not_entitled"], ["Old PC", "disabled"]]);
  process.env.APPBRIDGE_REMOTE_ACCESS = "off";
  hosts = (await (await hostsQuery(remote, "?v=2")).json()).hosts as Row[];
  assert.deepEqual(hosts.map(h => h.reason), ["rollout_off", "rollout_off", "rollout_off", "disabled"]);
  assert.ok(hosts.every(h => h.canEnrol === false && h.reachable === false));
  process.env.APPBRIDGE_REMOTE_ACCESS = "on"; await entitle();

  // v1 (no query) is exactly what it was: only the relay-on, published, enabled PC, with its ten members.
  const v1 = await (await hostsFor(remote)).json();
  assert.deepEqual(Object.keys(v1), ["hosts"]);
  assert.equal(v1.hosts.length, 1);
  assert.deepEqual(Object.keys(v1.hosts[0]), V1_MEMBERS);
  assert.equal(v1.hosts[0].hostDeviceId, ready1.deviceId);

  // paired / revokedThere / canEnrol as in v1; canEnrol needs the PC reachable and the switch on, and no pairing at all.
  assert.equal((await attest(ready1, remote.deviceId, "enr-9")).status, 204);
  let office = ((await (await hostsQuery(remote, "?v=2")).json()).hosts as Row[]).find(h => h.label === "Office PC")!;
  assert.deepEqual([office.paired, office.enrollmentId, office.canEnrol, office.revokedThere], [true, "enr-9", false, false]);
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(ready1.credential)), params({ enrollmentId: "enr-9" }))).status, 204);
  office = ((await (await hostsQuery(remote, "?v=2")).json()).hosts as Row[]).find(h => h.label === "Office PC")!;
  assert.deepEqual([office.paired, office.enrollmentId, office.canEnrol, office.revokedThere], [false, null, false, true]);
  const remote2 = await register("remote");
  assert.equal(((await (await hostsQuery(remote2, "?v=2")).json()).hosts as Row[]).find(h => h.label === "Office PC")!.canEnrol, true);
  assert.equal((await publish(ready1, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(ready1.deviceId), accountPairing: false })).status, 200);
  assert.equal(((await (await hostsQuery(remote2, "?v=2")).json()).hosts as Row[]).find(h => h.label === "Office PC")!.canEnrol, false, "the PC's switch off");
});

test("S1: v2 refuses any other v, a malformed wait or since, a PC's credential, and anything but an ab_ bearer", async () => {
  const host = await register("host"); const remote = await register("remote");
  for (const q of ["?v=1", "?v=4", "?v=", "?v=2&wait=26", "?v=2&wait=-1", "?v=2&wait=1.5", "?v=2&since=ABCDEF0123456789", "?v=2&since=abc", "?v=2&wait=5&since=0123456789abcdef0"]) {
    const r = await hostsQuery(remote, q);
    assert.equal(r.status, 400, q); assert.deepEqual(await r.json(), { error: "invalid_request" });
  }
  assert.equal((await hostsQuery(host, "?v=2")).status, 403, "remotes only");
  assert.equal((await (await routeRoutes.hosts()).GET(new NextRequest("https://back-channel.app/api/appbridge/v1/devices/self/hosts?v=2", { headers: cookie("a") }))).status, 401);
  // v1 ignores a query it never read, as before.
  assert.equal((await hostsQuery(remote, "?wait=5")).status, 200);
  assert.deepEqual(Object.keys(await (await hostsQuery(remote, "?wait=5")).json()), ["hosts"]);
});

test("v3: the v2 list plus, last on every entry, the PC's installation; v2 never carries it; the version is over the v3 list", async () => {
  const INSTALLED = "Inst_v3_abcdefghijklmn";
  const signedIn = await registerInstalled("host", INSTALLED, "Laptop");
  const byCode = await register("host", "a", "Desk");
  const remote = await register("remote");
  await entitle();
  const r = await hostsQuery(remote, "?v=3");
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
  const body = await r.json();
  assert.deepEqual(Object.keys(body), ["version", "hosts"]);
  for (const h of body.hosts) assert.deepEqual(Object.keys(h), [...V2_MEMBERS, "installationId"], "exactly the v2 members, then installationId");
  const by = Object.fromEntries(body.hosts.map((h: Row) => [h.hostDeviceId, h]));
  assert.equal(by[signedIn.deviceId].installationId, INSTALLED, "a PC registered by the sign-in carries its installation");
  assert.equal(by[byCode.deviceId].installationId, null, "a PC registered by a code has none");
  assert.equal(body.version, createHash("sha256").update(JSON.stringify(body.hosts)).digest("hex").slice(0, 16));
  const v2 = await (await hostsQuery(remote, "?v=2")).json();
  for (const h of v2.hosts) assert.deepEqual(Object.keys(h), V2_MEMBERS, "v2 is unchanged");
  assert.ok(!JSON.stringify(v2).includes(INSTALLED));
  // The long-poll works on v3 too: an unchanged list answers at the end of the wait with the same version.
  assert.equal((await (await hostsQuery(remote, `?v=3&wait=0&since=${body.version}`)).json()).version, body.version);
  assert.equal((await hostsQuery(signedIn, "?v=3")).status, 403, "remotes only");
});

test("S1: long-poll holds until the version differs from since, re-reading the list, and returns at once when it already differs", async () => {
  const lib = await import("@/lib/appbridge");
  lib._setHostsPollMs(20);
  try {
    const host = await register("host", "a", "Office PC"); const remote = await register("remote");
    await entitle(); await setRelay(host, true);
    const first = await (await hostsQuery(remote, "?v=2")).json();
    // Already different: no wait at all.
    let t = Date.now();
    const at = await (await hostsQuery(remote, "?v=2&wait=25&since=0000000000000000")).json();
    assert.equal(at.version, first.version); assert.ok(Date.now() - t < 1000, "answered at once");
    // Unchanged for the whole wait: the same list after the wait runs out.
    t = Date.now();
    const same = await (await hostsQuery(remote, `?v=2&wait=1&since=${first.version}`)).json();
    assert.equal(same.version, first.version); assert.ok(Date.now() - t >= 900, "held for the wait");
    // A change during the wait: answered with the new list well before the wait ends.
    t = Date.now();
    const pending = hostsQuery(remote, `?v=2&wait=10&since=${first.version}`);
    await new Promise(r => setTimeout(r, 60));
    tables.lease.push({ id: "pres-x", purpose: "presence", accountId: "acct-a", hostDeviceId: host.deviceId, remoteDeviceId: null, enrollmentId: null, enrol: false, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) });
    const changed = await (await pending).json();
    assert.notEqual(changed.version, first.version);
    assert.equal(changed.hosts[0].online, true, "the PC came online");
    assert.ok(Date.now() - t < 5000, "returned on the change, not at the deadline");
    // Without since, wait is a plain read.
    t = Date.now();
    assert.equal((await hostsQuery(remote, "?v=2&wait=5")).status, 200); assert.ok(Date.now() - t < 1000);
  } finally { lib._setHostsPollMs(2000); }
});

test("S2: the presence cap is max(4, relay-on PCs + 2), answered at pass issue with 409 presence_capacity; redeem keeps it as the backstop", async () => {
  await entitle();
  const presence = async (h: { credential: string }) => (await routes.presence()).POST(req("POST", {}, bearer(h.credential)));
  const takePresence = async (h: { credential: string; key: { fp: string } }) => {
    const p = await presence(h); assert.equal(p.status, 200);
    return redeem((await p.json()).pass, "presence", h.key.fp);
  };
  const hosts = [] as Awaited<ReturnType<typeof register>>[];
  for (let i = 0; i < 5; i++) { const h = await register("host"); await setRelay(h, true); hosts.push(h); }
  // A PC whose relay is off, a disabled one and a revoked one never raise the cap.
  const off = await register("host"); const dis = await register("host"); await setRelay(dis, true); tables.device.find(d => d.id === dis.deviceId)!.enabled = false;
  const rev = await register("host"); await setRelay(rev, true);
  assert.equal((await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: rev.deviceId }))).status, 204);
  void off;
  // Five relay-on PCs: cap 7. Each takes its lease, and two reconnect while their old lease is still live.
  for (const h of hosts) assert.equal((await takePresence(h)).status, 200);
  assert.equal((await takePresence(hosts[0])).status, 200);
  assert.equal((await takePresence(hosts[1])).status, 200);
  assert.equal(tables.lease.filter(l => l.purpose === "presence").length, 7);
  // At the cap, a PC that holds a lease still gets its pass (a reconnect), but redeem refuses it: the backstop.
  const backstop = await presence(hosts[2]);
  assert.equal(backstop.status, 200, "a PC holding a live lease always gets its pass");
  const refused = await redeem((await backstop.json()).pass, "presence", hosts[2].key.fp);
  assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { error: "refused" });
  // A sixth relay-on PC raises the cap to 8, so it gets its lease; a seventh then finds the account full at issue.
  const sixth = await register("host"); await setRelay(sixth, true);
  assert.equal((await takePresence(sixth)).status, 200);
  const seventh = await register("host"); await setRelay(seventh, true);
  // Cap is now 9 (7 relay-on + 2), 8 live: the seventh fits too; one more PC with relay off does not raise it.
  assert.equal((await takePresence(seventh)).status, 200);
  const eighth = await register("host"); await setRelay(eighth, true);
  // 8 relay-on: cap 10, 9 live: fits.
  assert.equal((await takePresence(eighth)).status, 200);
  await setRelay(eighth, false); await setRelay(eighth, true); // switching does not change the count
  const ninth = await register("host"); await setRelay(ninth, true);
  // 9 relay-on: cap 11, 10 live: fits; then the account is at 11 = cap.
  assert.equal((await takePresence(ninth)).status, 200);
  assert.equal((await takePresence(hosts[3])).status, 409, "the reconnect spare is used up: redeem refuses");
  // Turning a PC's relay off lowers the cap: a PC without a lease is now told at issue.
  await setRelay(hosts[4], false);
  const tenth = await register("host"); await setRelay(tenth, true);
  const told = await presence(tenth);
  assert.equal(told.status, 409); assert.deepEqual(await told.json(), { error: "presence_capacity" });
  assert.equal(tables.pass.filter(p => p.purpose === "presence" && p.hostDeviceId === tenth.deviceId).length, 0, "no pass is issued");
  // A released lease frees its slot at once.
  const leaseOf = tables.lease.find(l => l.purpose === "presence" && l.hostDeviceId === hosts[0].deviceId)!;
  noContent(await release(leaseOf.id));
  assert.equal((await takePresence(tenth)).status, 200);
});

// ── Same-account access, Phase 2: S4 installations, S5 unlock held until approved, S6 pin history, S7 notices ──
const p2Routes = {
  unlockRequests: () => import("@/app/api/appbridge/v1/devices/self/unlock-requests/route"),
  approveFromDevice: () => import("@/app/api/appbridge/v1/devices/self/unlock-requests/[deviceId]/approve/route"),
  approveFromDashboard: () => import("@/app/api/appbridge/v1/account/devices/[id]/approve-unlock/route"),
};
const errorOf = async (res: Response) => (await res.json()).error;
/** Register through a code that carries an installation (only the S8 install grant mints these). */
async function registerInstalled(role: "host" | "remote", installationId: string, label?: string) {
  const key = newKey(); const code = await mint(role, "a", label);
  tables.code.find((c: any) => c.codeHash === createHash("sha256").update(code).digest("hex")).installationId = installationId;
  const r = await (await routes.exchange()).POST(req("POST", { code, role, connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) }));
  assert.equal(r.status, 200);
  return { ...(await r.json()), key } as { deviceId: string; credential: string; key: ReturnType<typeof newKey> };
}
/** Capture the push nudges: kind and the tokens they went to. */
async function capturePushes() {
  const sent: { kind: string | undefined; tokens: string[] }[] = [];
  (await import("@/lib/push"))._setSender(async (tokens, kind) => { sent.push({ kind, tokens: [...tokens] }); return tokens.map(token => ({ token, ok: true, gone: false })); });
  return sent;
}
const withPush = (deviceId: string, token: string) => { tables.device.find((d: any) => d.id === deviceId).pushToken = token; };
const INSTALL = "InstallationAAAAAAAAAA";

test("S5: a device is approved at registration unless its code carries an installation and it is a remote; held ones wait", async () => {
  const plain = await register("remote");
  assert.ok(tables.device.find((d: any) => d.id === plain.deviceId).unlockApprovedAt instanceof Date, "QR and code pairings keep their default");
  const pc = await registerInstalled("host", INSTALL);
  assert.ok(tables.device.find((d: any) => d.id === pc.deviceId).unlockApprovedAt instanceof Date, "a PC is never held");
  const held = await registerInstalled("remote", INSTALL, "New phone");
  const row = tables.device.find((d: any) => d.id === held.deviceId);
  assert.equal(row.unlockApprovedAt, null); assert.equal(row.installationId, INSTALL);
  assert.equal(tables.device.find((d: any) => d.id === pc.deviceId).installationId, INSTALL);
});

test("S5: unlock requests: a held caller is 403 unlock_held, a PC 403 scope; an approved one lists exactly { deviceId, label, registeredAt } and approves", async () => {
  const sent = await capturePushes();
  const approved = await register("remote"); withPush(approved.deviceId, "approved-token-aaaaaaaaaa");
  const pc = await register("host");
  const held = await registerInstalled("remote", INSTALL, "New phone");
  assert.deepEqual(sent.filter(s => s.kind === "unlock_request"), [{ kind: "unlock_request", tokens: ["approved-token-aaaaaaaaaa"] }], "approved remotes hear of the held device");
  const list = (cred: string) => p2Routes.unlockRequests().then(m => m.GET(req("GET", undefined, bearer(cred))));
  const approve = (cred: string, deviceId: string) => p2Routes.approveFromDevice().then(m => m.POST(req("POST", undefined, bearer(cred)), params({ deviceId })));
  let r = await list(held.credential); assert.equal(r.status, 403); assert.equal(await errorOf(r), "unlock_held");
  r = await approve(held.credential, held.deviceId); assert.equal(r.status, 403); assert.equal(await errorOf(r), "unlock_held", "a held device never approves itself");
  r = await list(pc.credential); assert.equal(r.status, 403);
  r = await list(approved.credential); assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(Object.keys(body), ["requests"]);
  assert.deepEqual(body.requests, [{ deviceId: held.deviceId, label: "New phone", registeredAt: tables.device.find((d: any) => d.id === held.deviceId).createdAt.toISOString() }]);
  assert.equal((await approve(approved.credential, "AAAAAAAAAAAAAAAAAAAAAA")).status, 404);
  assert.equal((await approve(approved.credential, pc.deviceId)).status, 404, "a PC is not a held remote");
  tables.device.push({ id: "OtherAccountRemoteAAAAA", accountId: "acct-b", role: "remote", unlockApprovedAt: null, revokedAt: null, enabled: true });
  assert.equal((await approve(approved.credential, "OtherAccountRemoteAAAAA")).status, 404, "another account's device");
  r = await approve(approved.credential, held.deviceId); assert.equal(r.status, 204);
  assert.ok(tables.device.find((d: any) => d.id === held.deviceId).unlockApprovedAt instanceof Date);
  assert.equal((await approve(approved.credential, held.deviceId)).status, 204, "approving an approved device changes nothing");
  assert.deepEqual(tables.accountAudit.filter(a => a.eventType === "appbridge.unlock_approved").map(a => a.detail),
    [{ deviceId: held.deviceId, by: "device", approverDeviceId: approved.deviceId }]);
  assert.deepEqual((await (await list(held.credential)).json()).requests, [], "once approved it may list (and approve) too");
});

test("S5: the dashboard approves a held device only with CSRF and a passkey step-up for that device; with the step-up off it is refused", async () => {
  const held = await registerInstalled("remote", INSTALL, "New phone");
  const other = await registerInstalled("remote", INSTALL, "Other phone");
  const post = (headers: Record<string, string>, id = held.deviceId) => p2Routes.approveFromDashboard().then(m => m.POST(req("POST", undefined, headers), params({ id })));
  const grantFor = (targetId: string) => {
    const raw = "bcsu_" + randomBytes(32).toString("base64url");
    tables.challenge.push({ grantHash: createHash("sha256").update(raw).digest("hex"), accountId: "acct-a", kind: "step_up", action: "approve_unlock", targetId, usedAt: null, expiresAt: new Date(Date.now() + 60_000) });
    return raw;
  };
  assert.equal((await post(cookie("a", false))).status, 403, "csrf");
  assert.equal((await post(cookie("b"))).status, 404, "another account's device");
  let r = await post(cookie("a")); assert.equal(r.status, 403); assert.equal(await errorOf(r), "passkey_required");
  tables.passkey.push({ id: "pk-1", accountId: "acct-a" });
  r = await post(cookie("a")); assert.equal(r.status, 403); assert.equal(await errorOf(r), "step_up_required");
  r = await post({ ...cookie("a"), "x-bc-step-up": grantFor(other.deviceId) }); assert.equal(r.status, 403, "a grant for another device");
  assert.equal(tables.device.find((d: any) => d.id === held.deviceId).unlockApprovedAt, null);
  const good = grantFor(held.deviceId);
  r = await post({ ...cookie("a"), "x-bc-step-up": good }); assert.equal(r.status, 204);
  assert.ok(tables.device.find((d: any) => d.id === held.deviceId).unlockApprovedAt instanceof Date);
  assert.ok(tables.challenge.find((c: any) => c.targetId === held.deviceId).usedAt instanceof Date, "the grant is spent");
  assert.equal((await post({ ...cookie("a"), "x-bc-step-up": grantFor(other.deviceId) }, other.deviceId)).status, 204);
  assert.deepEqual(tables.accountAudit.filter(a => a.eventType === "appbridge.unlock_approved").map(a => a.detail.by), ["dashboard", "dashboard"]);
  process.env.APPROVAL_STEP_UP = "off";
  try {
    const third = await registerInstalled("remote", INSTALL);
    r = await post(cookie("a"), third.deviceId); assert.equal(r.status, 403); assert.equal(await errorOf(r), "step_up_off");
    assert.equal(tables.device.find((d: any) => d.id === third.deviceId).unlockApprovedAt, null);
  } finally { delete process.env.APPROVAL_STEP_UP; }
});

test("S4/S5: GET /hosts/self/remotes?v=2 adds exactly installationId and unlockHeld; v1 is unchanged; any other v is 400", async () => {
  const pc = await register("host");
  const plain = await register("remote", "a", "Laptop");
  const held = await registerInstalled("remote", INSTALL, "New phone");
  const get = (q: string) => routeRoutes.remotes().then(m => m.GET(new NextRequest(`https://back-channel.app/api/appbridge/v1/hosts/self/remotes${q}`, { headers: bearer(pc.credential) })));
  const v1 = await (await get("")).json();
  for (const r of v1.remotes) assert.deepEqual(Object.keys(r), ["deviceId", "label", "connectorSpki", "connectorSpkiSha256", "registeredAt"]);
  const v2 = await (await get("?v=2")).json();
  assert.deepEqual(Object.keys(v2), ["remotes"]);
  for (const r of v2.remotes) assert.deepEqual(Object.keys(r), ["deviceId", "label", "connectorSpki", "connectorSpkiSha256", "registeredAt", "installationId", "unlockHeld"]);
  assert.deepEqual(v2.remotes.map((r: any) => [r.deviceId, r.installationId, r.unlockHeld]), [[plain.deviceId, null, false], [held.deviceId, INSTALL, true]]);
  for (const q of ["?v=1", "?v=3", "?v="]) assert.equal((await get(q)).status, 400, q);
});

test("S4: a PC's revocation holds for the whole installation: a re-registered sibling is revokedThere and refused enrol_revoked; a removed device or another install is not", async () => {
  const host = await register("host"); await entitle(); await setRelay(host, true);
  const id = identityKey();
  assert.equal((await publish(host, { identitySpkiSha256: id.pinHex, descriptor: id.descriptor(host.deviceId), accountPairing: true })).status, 200);
  const first = await registerInstalled("remote", INSTALL);
  assert.equal((await attest(host, first.deviceId, "enr-first")).status, 204);
  // The PC revokes the phone there; the app then re-registers (a new device id, the same installation).
  assert.equal((await (await routes.pairing()).DELETE(req("DELETE", undefined, bearer(host.credential)), params({ enrollmentId: "enr-first" }))).status, 204);
  const again = await registerInstalled("remote", INSTALL);
  const hostsOf = async (cred: string, q = "") => (await (await routeRoutes.hosts()).GET(new NextRequest(`https://back-channel.app/api/appbridge/v1/devices/self/hosts${q}`, { headers: bearer(cred) }))).json();
  const v1 = (await hostsOf(again.credential)).hosts.find((h: any) => h.hostDeviceId === host.deviceId);
  assert.deepEqual([v1.paired, v1.canEnrol, v1.revokedThere], [false, false, true]);
  const v2 = (await hostsOf(again.credential, "?v=2")).hosts.find((h: any) => h.hostDeviceId === host.deviceId);
  assert.deepEqual([v2.paired, v2.canEnrol, v2.revokedThere], [false, false, true]);
  let r = await enrolPass(again, host.deviceId); assert.equal(r.status, 403); assert.equal(await errorOf(r), "enrol_revoked");
  // A different installation, and a phone with none, are untouched.
  const elsewhere = await registerInstalled("remote", "InstallationBBBBBBBBBB");
  const none = await register("remote");
  for (const d of [elsewhere, none]) {
    const h = (await hostsOf(d.credential)).hosts.find((x: any) => x.hostDeviceId === host.deviceId);
    assert.deepEqual([h.canEnrol, h.revokedThere], [true, false]);
  }
  // Once the PC pairs any remote of the installation again, the block lifts for all of it.
  assert.equal((await attest(host, again.deviceId, "enr-again")).status, 204);
  const third = await registerInstalled("remote", INSTALL);
  const h3 = (await hostsOf(third.credential)).hosts.find((x: any) => x.hostDeviceId === host.deviceId);
  assert.deepEqual([h3.canEnrol, h3.revokedThere], [true, false]);
  // The owner removing a device from the dashboard is not the PC's block: its pairing was withdrawn by the revocation.
  const c = "InstallationCCCCCCCCCC";
  const gone = await registerInstalled("remote", c);
  assert.equal((await attest(host, gone.deviceId, "enr-gone")).status, 204);
  assert.equal((await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: gone.deviceId }))).status, 204);
  const back = await registerInstalled("remote", c);
  const hb = (await hostsOf(back.credential)).hosts.find((x: any) => x.hostDeviceId === host.deviceId);
  assert.deepEqual([hb.canEnrol, hb.revokedThere], [true, false]);
  r = await enrolPass(back, host.deviceId); assert.equal(r.status, 200);
});

test("S6: a PC's pin history: the first pin is the baseline, a different one appends a row and an appbridge.pin_changed audit; the dashboard's ?v=2 shows when", async () => {
  const host = await register("host");
  const a = identityKey(), b = identityKey();
  const pub = (k: ReturnType<typeof identityKey>) => publish(host, { identitySpkiSha256: k.pinHex, descriptor: k.descriptor(host.deviceId), accountPairing: true });
  const devices = async (q = "") => (await (await routes.devices()).GET(new NextRequest(`https://back-channel.app/api/appbridge/v1/account/devices${q}`, { headers: cookie("a") }))).json();
  assert.equal((await pub(a)).status, 200);
  assert.equal((await pub(a)).status, 200);
  assert.deepEqual(tables.pinHistory.map((p: any) => p.identitySpkiSha256), [a.pinHex], "a republished pin is not a change");
  assert.equal(tables.accountAudit.filter(x => x.eventType === "appbridge.pin_changed").length, 0);
  let pc = (await devices("?v=2")).devices.find((d: any) => d.id === host.deviceId);
  assert.equal(pc.fingerprintChangedAt, null);
  await new Promise(res => setTimeout(res, 5));
  assert.equal((await pub(b)).status, 200);
  assert.deepEqual(tables.pinHistory.map((p: any) => p.identitySpkiSha256), [a.pinHex, b.pinHex]);
  assert.deepEqual(tables.accountAudit.filter(x => x.eventType === "appbridge.pin_changed").map(x => x.detail), [{ hostDeviceId: host.deviceId, from: a.pinHex, to: b.pinHex }]);
  pc = (await devices("?v=2")).devices.find((d: any) => d.id === host.deviceId);
  assert.equal(pc.fingerprintChangedAt, tables.pinHistory[1].firstSeenAt.toISOString());
  // v1 is exactly as it was; v2 adds exactly unlockHeld and fingerprintChangedAt on every device.
  const remote = await registerInstalled("remote", INSTALL);
  const v1 = await devices();
  for (const d of v1.devices) assert.ok(!("unlockHeld" in d) && !("fingerprintChangedAt" in d));
  const v2 = await devices("?v=2");
  assert.deepEqual(Object.keys(v2), ["rollout", "entitled", "devices"]);
  for (const [d1, d2] of v1.devices.map((d: any, i: number) => [d, v2.devices[i]])) assert.deepEqual(Object.keys(d2), [...Object.keys(d1), "unlockHeld", "fingerprintChangedAt"]);
  assert.equal(v2.devices.find((d: any) => d.id === remote.deviceId).unlockHeld, true);
  assert.equal((await (await routes.devices()).GET(new NextRequest("https://back-channel.app/api/appbridge/v1/account/devices?v=3", { headers: cookie("a") }))).status, 400);
});

test("S7: every new device writes account.new_device (no IP, no key) and nudges; PC changes nudge hosts_changed; nothing changed, no nudge", async () => {
  const sent = await capturePushes();
  const phone = await register("remote", "a", "Phone"); withPush(phone.deviceId, "phone-token-aaaaaaaaaaaa");
  const host = await register("host", "a", "Desk PC");
  const audit = tables.accountAudit.filter(a => a.eventType === "account.new_device");
  assert.deepEqual(audit.map(a => a.detail), [{ what: "remote", id: phone.deviceId, label: "Phone", held: false }, { what: "pc", id: host.deviceId, label: "Desk PC", held: false }]);
  const recorded = JSON.stringify(audit);
  assert.ok(!recorded.includes("203.0.113") && !recorded.includes(host.credential) && !recorded.includes(phone.key.spki), "no IP, no credential, no key");
  assert.deepEqual(sent, [{ kind: "hosts_changed", tokens: ["phone-token-aaaaaaaaaaaa"] }], "a new phone nudges approved others (none yet); a new PC nudges the phones");
  sent.length = 0;
  await setRelay(host, true); await setRelay(host, true);
  assert.deepEqual(sent.map(s => s.kind), ["hosts_changed"], "the switch nudges once: setting it to what it was changes nothing");
  sent.length = 0;
  const k = identityKey(), d = k.descriptor(host.deviceId);
  await publish(host, { identitySpkiSha256: k.pinHex, descriptor: d, accountPairing: true });
  await publish(host, { identitySpkiSha256: k.pinHex, descriptor: d, accountPairing: true });
  await publish(host, { identitySpkiSha256: k.pinHex, descriptor: d, accountPairing: false });
  assert.deepEqual(sent.map(s => s.kind), ["hosts_changed", "hosts_changed"], "a publish nudges only when the pin, route or switch changed");
  sent.length = 0;
  const laptop = await register("remote", "a", "Laptop");
  assert.deepEqual(sent, [{ kind: "device_added", tokens: ["phone-token-aaaaaaaaaaaa"] }], "a new remote tells the approved remotes, never itself");
  void laptop; sent.length = 0;
  assert.equal((await (await routes.device()).DELETE(req("DELETE", undefined, cookie("a")), params({ id: host.deviceId }))).status, 204);
  assert.deepEqual(sent.map(s => s.kind), ["hosts_changed"], "a PC removed nudges the phones");
  (await import("@/lib/push"))._setSender(null);
});

// ── S8: an install grant's device codes, redeemed at the unchanged exchange ──
test("S8: install grant codes are role-pinned, single-use and live two minutes; both carry the installation; the remote starts held", async () => {
  const { issueInstallGrant } = await import("@/lib/install-grant");
  const g = await issueInstallGrant({ accountId: "acct-a", scopes: ["appbridge.host", "appbridge.remote"], deviceName: "Shop PC", now: new Date() });
  assert.equal(g.workerCode, null);
  const ex = async (code: string, role: "host" | "remote") => {
    const key = newKey();
    return (await routes.exchange()).POST(req("POST", { code, role, connectorSpki: key.spki, proof: key.sign(`appbridge-device-exchange-v1:${code}`) }));
  };
  let r = await ex(g.hostCode!, "remote"); assert.equal(r.status, 409); assert.equal((await r.json()).error, "wrong_role");
  r = await ex(g.remoteCode!, "host"); assert.equal(r.status, 409); assert.equal((await r.json()).error, "wrong_role");
  r = await ex(g.hostCode!, "host"); assert.equal(r.status, 200);
  const hostId = (await r.json()).deviceId; const host = tables.device.find((d: any) => d.id === hostId);
  assert.deepEqual([host.role, host.label, host.installationId, host.unlockApprovedAt instanceof Date], ["host", "Shop PC", g.installationId, true]);
  assert.equal((await ex(g.hostCode!, "host")).status, 410, "single-use");
  r = await ex(g.remoteCode!, "remote"); assert.equal(r.status, 200);
  const remoteId = (await r.json()).deviceId; const remote = tables.device.find((d: any) => d.id === remoteId);
  assert.deepEqual([remote.role, remote.installationId, remote.unlockApprovedAt], ["remote", g.installationId, null], "held until approved (S5)");
  assert.deepEqual(tables.accountAudit.filter((a: any) => a.eventType === "account.new_device").map((a: any) => a.detail.held), [false, true]);
  // Two minutes, then gone.
  const late = await issueInstallGrant({ accountId: "acct-a", scopes: ["appbridge.remote"], deviceName: "Laptop", now: new Date(Date.now() - 121_000) });
  assert.equal((await ex(late.remoteCode!, "remote")).status, 410);
});
