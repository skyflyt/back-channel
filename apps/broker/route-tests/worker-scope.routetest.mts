/**
 * Same-account access S3 and S7, with the real @/lib/auth: the "worker" agent scope end to end. A "Connect a worker"
 * code mints a worker key; the key reaches the worker CLI's routes and is refused, fail-closed, at the human's: the
 * dashboard sign-in link, view tokens and the connector routes. A key revokes itself at DELETE /api/agents/self. A new
 * worker key tells the account (audit, email, push) with no IP and no key.
 */
import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    delete: async ({ where }: Row) => { const i = rows().findIndex(r => matches(r, where)); return rows().splice(i, 1)[0]; },
  };
}
let seq = 0;
const db: Row = {
  account: table("account"), sessionCookie: table("sessionCookie"), exchangeCode: table("exchangeCode", () => ({ scope: "full", installationId: null, usedAt: null, purpose: "exchange", runtimeType: "other" })),
  agentToken: table("agentToken", () => ({ id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, scope: "full", revokedAt: null, lastUsedAt: null, installationId: null, createdAt: new Date() })),
  accountAudit: table("accountAudit"), appBridgeDevice: table("appBridgeDevice"), viewToken: table("viewToken"),
};
const emails: Row[] = [], pushes: Row[] = [];
before(() => {
  mock.module("@/lib/db", { namedExports: { prisma: db } });
  mock.module("@/lib/rate-limit", { namedExports: { rateLimit: () => ({ ok: true, retryAfterSec: 0 }), clientIp: () => "203.0.113.9" } });
  mock.module("@/lib/onboarding", { namedExports: { seedWelcomeIfFirstConnect: async () => {} } });
  mock.module("@/lib/email", { namedExports: { sendNewDeviceEmail: async (a: Row) => { emails.push(a); return true; } } });
  mock.module("@/lib/push", { namedExports: { nudgeRemotes: async (accountId: string, kind: string, opts: Row = {}) => { pushes.push({ accountId, kind, ...opts }); return 1; } } });
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const COOKIE = "cs_" + "a".repeat(43), CSRF = "csrf-token-value-xx";
const FULL = "bc_" + "f".repeat(43), CONNECTOR = "bco_" + "c".repeat(43);
beforeEach(() => {
  for (const k of Object.keys(tables)) tables[k].length = 0;
  emails.length = 0; pushes.length = 0;
  tables.account.push({ id: "acct-a", handle: "skylar", email: "owner@example.invalid", emailVerifiedAt: new Date() });
  tables.sessionCookie.push({ token: sha(COOKIE), accountId: "acct-a", expiresAt: new Date(Date.now() + 3_600_000), lastUsedAt: new Date() });
  tables.agentToken.push({ id: "agent-full", accountId: "acct-a", keyHash: sha(FULL), name: "Claude Code", scope: "full", revokedAt: null, lastUsedAt: new Date() },
    { id: "agent-conn", accountId: "acct-a", keyHash: sha(CONNECTOR), name: "claude.ai", scope: "connector", revokedAt: null, lastUsedAt: new Date() });
});

const cookieReq = (url: string, body?: unknown) => new NextRequest(url, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body),
  headers: { cookie: `bc_session=${COOKIE}; bc_csrf=${CSRF}`, "x-bc-csrf": CSRF, "content-type": "application/json" } });
async function mintCode(body: unknown) {
  const { POST } = await import("@/app/api/auth/exchange-code/route");
  const r = await POST(cookieReq("https://back-channel.app/api/auth/exchange-code", body));
  return { status: r.status, body: await r.json() };
}
async function redeem(code: string) {
  const { POST } = await import("@/app/api/auth/exchange/route");
  const r = await POST(new NextRequest("https://back-channel.app/api/auth/exchange", { method: "POST", body: JSON.stringify({ code }), headers: { "content-type": "application/json" } }));
  return { status: r.status, body: await r.json() };
}
async function workerKey(): Promise<{ key: string; id: string }> {
  const code = await mintCode({ agent_name: "Shop PC worker", scope: "worker" });
  assert.equal(code.status, 200, JSON.stringify(code.body));
  const got = await redeem(code.body.code);
  assert.equal(got.status, 200);
  return { key: got.body.api_key, id: got.body.agent_id };
}

test("a worker code mints a worker key; the reply shapes are unchanged; no scope means full, as before; any other scope is 400", async () => {
  const worker = await mintCode({ agent_name: "Shop PC worker", scope: "worker" });
  assert.equal(worker.status, 200);
  assert.deepEqual(Object.keys(worker.body), ["code", "expires_at", "expires_in_seconds", "agent_name", "paste_prompt"], "the mint reply is unchanged");
  assert.equal(tables.exchangeCode[0].scope, "worker");
  const got = await redeem(worker.body.code);
  assert.deepEqual(Object.keys(got.body), ["api_key", "handle", "agent_id", "agent_name"], "the exchange reply is unchanged");
  const minted = tables.agentToken.find(a => a.id === got.body.agent_id)!;
  assert.equal(minted.scope, "worker"); assert.equal(minted.installationId, null);
  const plain = await mintCode({ agent_name: "Laptop" });
  assert.equal(tables.exchangeCode.find(c => c.agentName === "Laptop")!.scope, "full");
  const plainId = (await redeem(plain.body.code)).body.agent_id;
  assert.equal(tables.agentToken.find(a => a.id === plainId)!.scope, "full");
  for (const scope of ["connector", "admin", "", 1, null]) {
    const r = await mintCode({ agent_name: "X", scope });
    assert.equal(r.status, 400, JSON.stringify(scope)); assert.equal(r.body.error, "invalid_scope");
  }
  // A code whose stored scope isn't one a code may carry mints nothing (fail-closed).
  tables.exchangeCode.push({ codeHash: sha("BCX-ODDS-ODDS"), accountId: "acct-a", purpose: "exchange", agentName: "x", runtimeType: "other", scope: "connector", expiresAt: new Date(Date.now() + 60_000), usedAt: null });
  assert.equal((await redeem("BCX-ODDS-ODDS")).status, 410);
  // A code carrying an installation passes it to the key (S4).
  tables.exchangeCode.push({ codeHash: sha("BCX-INST-ALLX"), accountId: "acct-a", purpose: "exchange", agentName: "x", runtimeType: "other", scope: "worker", installationId: "I".repeat(22), expiresAt: new Date(Date.now() + 60_000), usedAt: null });
  const inst = await redeem("BCX-INST-ALLX");
  assert.equal(tables.agentToken.find(a => a.id === inst.body.agent_id)!.installationId, "I".repeat(22));
});

test("S7: a new worker key tells the account by email, push and audit, with no IP and no key; a full key from a code is as before", async () => {
  const w = await workerKey();
  const notice = tables.accountAudit.filter(a => a.eventType === "account.new_device");
  assert.deepEqual(notice, [{ accountId: "acct-a", eventType: "account.new_device", detail: { what: "worker", id: w.id, label: "Shop PC worker", held: false } }]);
  assert.equal(emails.length, 1);
  assert.deepEqual({ ...emails[0], at: undefined }, { to: "owner@example.invalid", handle: "skylar", what: "worker", label: "Shop PC worker", at: undefined, held: false });
  assert.deepEqual(pushes, [{ accountId: "acct-a", kind: "device_added", approvedOnly: true, except: w.id }]);
  const told = JSON.stringify([notice, emails, pushes]);
  assert.ok(!told.includes("203.0.113.9") && !told.includes(w.key), "no IP and no key in anything the notice sends or records");
  emails.length = 0; pushes.length = 0;
  await redeem((await mintCode({ agent_name: "Laptop" })).body.code);
  assert.equal(emails.length + pushes.length, 0, "a full key from a code sends nothing new");
});

test("a worker key is refused fail-closed at the human's routes: the dashboard sign-in link, the connector routes; full and connector keys are unchanged", async () => {
  const w = await workerKey();
  const auth = await import("@/lib/auth");
  const ctx = await auth.getAuthContext(`Bearer ${w.key}`);
  assert.equal(ctx?.scope, "worker");
  assert.equal(await auth.getAccountFromAuth(`Bearer ${w.key}`), null, "full-only routes");
  assert.equal(await auth.getAccountFromAnyAgent(`Bearer ${w.key}`), null, "the connector routes (threads, invites, poll, sessions)");
  assert.equal(await auth.getAccountDualAnyAgent(`Bearer ${w.key}`, null), null);
  assert.equal((await auth.getAccountFromAnyAgent(`Bearer ${FULL}`))?.id, "acct-a");
  assert.equal((await auth.getAccountFromAnyAgent(`Bearer ${CONNECTOR}`))?.id, "acct-a");
  tables.agentToken.find(a => a.id === "agent-full")!.scope = "something-new";
  assert.equal(await auth.getAccountFromAnyAgent(`Bearer ${FULL}`), null, "a scope added later reaches no connector route");
  // The dashboard sign-in link (bc_dashboard_link's REST twin).
  const { POST } = await import("@/app/api/account/view-token-self/route");
  const link = await POST(new NextRequest("https://back-channel.app/api/account/view-token-self", { method: "POST", headers: { authorization: `Bearer ${w.key}` } }));
  assert.equal(link.status, 403);
  assert.equal(tables.viewToken.length, 0, "no sign-in link was minted");
  // Minting codes or keys needs the dashboard cookie: a worker key is not one.
  const { POST: mint } = await import("@/app/api/auth/exchange-code/route");
  assert.equal((await mint(new NextRequest("https://back-channel.app/api/auth/exchange-code", { method: "POST", headers: { authorization: `Bearer ${w.key}` } }))).status, 401);
});

test("DELETE /api/agents/self: any key revokes itself and only itself; then it is dead (401), and so is a repeat", async () => {
  const w = await workerKey();
  const { DELETE } = await import("@/app/api/agents/self/route");
  const del = (key: string | null) => DELETE(new NextRequest("https://back-channel.app/api/agents/self", { method: "DELETE", headers: key ? { authorization: `Bearer ${key}` } : {} }));
  assert.equal((await del(null)).status, 401);
  const r = await del(w.key);
  assert.equal(r.status, 204); assert.equal(r.headers.get("cache-control"), "no-store");
  assert.ok(tables.agentToken.find(a => a.id === w.id)!.revokedAt instanceof Date);
  assert.equal(tables.agentToken.find(a => a.id === "agent-full")!.revokedAt, null, "the account's other keys are untouched");
  assert.equal((await del(w.key)).status, 401, "a dead key is dead");
  assert.equal(await (await import("@/lib/auth")).getAuthContext(`Bearer ${w.key}`), null);
  assert.deepEqual(tables.accountAudit.filter(a => a.eventType === "agent_token.revoked"), [{ accountId: "acct-a", eventType: "agent_token.revoked", detail: { agent_token_id: w.id, by: "self" } }]);
  // A connector key may give itself up too.
  assert.equal((await del(CONNECTOR)).status, 204);
});
