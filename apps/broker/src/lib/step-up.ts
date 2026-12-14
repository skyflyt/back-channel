/**
 * The approval step-up: a passkey (WebAuthn: Windows Hello, a phone, a security key) just before a person's most
 * consequential dashboard actions. Vault design agent-desktop-scope.md, "Security decisions after the build" (Skylar,
 * 2026-10-10); docs/remote-app-sessions.md, "Approvals need a passkey".
 *
 * Why: agents may drive the whole PC, and that PC's signed-in browser can reach back-channel.app. Cookie + CSRF stop a
 * tool or a confused agent, not an agent clicking the page itself. A passkey prompt is a credential prompt (on the PC's
 * off-limits list), and a phone passkey needs the phone, so an agent can't complete one.
 *
 * Gated actions (each grant is for exactly one of them, and one target):
 *   approve_session   approving an agent remote-app session (src/lib/remote-app.ts opApprove); target: the session id
 *   resume_session    letting a paused agent session go on (opResume): a pause is when the person should look, and an
 *                     agent driving the PC mustn't un-pause itself; target: the session id
 *   approve_support   approving a support request, which mints and shows the BCS code (src/lib/remote-support.ts)
 *   connect_agent     minting a new agent credential from the dashboard: a connect code (/api/auth/exchange-code), an
 *                     agent token (POST /api/account/agents), a rotated key (/api/account/key/rotate) or the setup
 *                     prompt with a key (/api/account/bootstrap-prompt); no target. ONLY on an account that can be
 *                     driven: one with a live AppBridge PC (accountHasPc). Elsewhere those routes are as they were.
 *   manage_passkeys   adding a passkey when the account already has one, or removing one; no target
 *   approve_secret    approving a secret broker request on a PC (src/lib/secrets.ts, docs/secrets-epic.md §3.1); target:
 *                     the SecretRequest id. Unlike the others the ceremony IS the approval: its WebAuthn challenge is the
 *                     broker's own digest, and the broker on the PC checks the assertion itself. So APPROVAL_STEP_UP=off
 *                     cannot skip it (there is nothing to skip to), and its grant is never spent.
 *   secret_broker_admin  asking a PC's worker to install or update the secret broker, or to trust a passkey for phone
 *                     approvals (§3.4); target: that worker's agent id
 *   grant_vault       letting one hosted connector (claude.ai, ChatGPT over OAuth) read the person's notes vault through
 *                     the bc_vault_* tools (docs/vault-bridge.md, step 4; src/lib/vault-grant.ts); target: that connector's
 *                     agent id. ALWAYS needs a passkey: with APPROVAL_STEP_UP=off the grant is refused, not waved through.
 *   approve_unlock    approving unlock for a held device from the dashboard (same-account access S5,
 *                     POST /api/appbridge/v1/account/devices/{id}/approve-unlock); target: that device's id (22 characters
 *                     of base64url, kept exactly as it is: device ids are case-sensitive). ALWAYS needs a passkey, like
 *                     grant_vault: with APPROVAL_STEP_UP=off the approval is refused (approve from an approved device instead).
 *   add_device        approving a Back Channel Remote sign-in on /oauth/authorize (same-account access S8, ruling 4): the
 *                     install grant that registers this device as a PC, a phone or laptop and an agent worker; no
 *                     target. ALWAYS required, for every account: APPROVAL_STEP_UP=off does not skip it (the grant is
 *                     checked all the same, see ALWAYS_STEP_UP), and an account with no passkey adds one on that page
 *                     first (the first passkey needs no step-up).
 * Denying, stopping and cancelling are never gated: refusing stays one click. Agent (bearer) routes are unchanged.
 *
 * The grant: POST /api/account/passkeys/step-up/verify (src/lib/passkeys.ts) answers a verified ceremony with a random
 * value; the browser sends it back once, in the x-bc-step-up header, on the action it was for. Only its sha256 is kept,
 * on the ceremony's own PasskeyChallenge row, which already names the account, the action and the target. It lives at
 * most 2 minutes and is spent by one atomic update, so it can't be replayed, reused, or carried to another action or
 * another session.
 *
 * APPROVAL_STEP_UP (default "on"): "off" skips every check here, an EMERGENCY switch only (say WebAuthn breaks for
 * everyone). Passkeys can still be added and removed, and step-ups still verify; nothing requires one.
 *
 * MCP route safety: remote-app.ts (loaded by the MCP route) imports this file, so it imports nothing but node:crypto and
 * Prisma's types: no @/lib/auth (route tests replace it with a few named exports) and no WebAuthn library.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";

export const STEP_UP_HEADER = "x-bc-step-up";
export const STEP_UP_ACTIONS = ["approve_session", "resume_session", "approve_support", "connect_agent", "manage_passkeys", "approve_secret", "secret_broker_admin", "grant_vault", "approve_unlock", "add_device"] as const;
export type StepUpAction = (typeof STEP_UP_ACTIONS)[number];
/** A ceremony (the WebAuthn prompt) may take this long; the browser's own timeout is 60 seconds. */
export const CEREMONY_TTL_MS = 5 * 60_000;
/** A verified step-up's grant: at most 2 minutes, then it's gone. */
export const GRANT_TTL_MS = 2 * 60_000;

const GRANT_PREFIX = "bcsu_";
const GRANT_SHAPE = /^bcsu_[A-Za-z0-9_-]{43}$/;
const TARGET_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An AppBridge device id (approve_unlock's target): 22 characters of base64url, case-sensitive. */
const DEVICE_TARGET_SHAPE = /^[A-Za-z0-9_-]{22}$/;

/** Actions APPROVAL_STEP_UP=off never waves through: requireStepUp checks their grant whatever the switch says. */
export const ALWAYS_STEP_UP: ReadonlySet<StepUpAction> = new Set<StepUpAction>(["add_device"]);

/** False only when APPROVAL_STEP_UP is "off" (any case). Unset, or anything else, enforces. */
export function stepUpEnforced(): boolean {
  return (process.env.APPROVAL_STEP_UP ?? "on").trim().toLowerCase() !== "off";
}

export function isStepUpAction(v: unknown): v is StepUpAction {
  return typeof v === "string" && (STEP_UP_ACTIONS as readonly string[]).includes(v);
}

/** The approvals, "go on" and the secret broker actions name what they are for; the other actions name nothing. */
export function actionTakesTarget(action: StepUpAction): boolean {
  return action === "approve_session" || action === "resume_session" || action === "approve_support"
    || action === "approve_secret" || action === "secret_broker_admin" || action === "grant_vault" || action === "approve_unlock";
}

/** A target id as the approvals use them (a UUID, lower-cased; for approve_unlock a device id, as it is), or null. */
export function cleanTarget(action: StepUpAction, v: unknown): string | null | undefined {
  if (!actionTakesTarget(action)) return v === undefined || v === null ? null : undefined;
  if (action === "approve_unlock") return typeof v === "string" && DEVICE_TARGET_SHAPE.test(v) ? v : undefined;
  return typeof v === "string" && TARGET_SHAPE.test(v) ? v.toLowerCase() : undefined;
}

export function grantHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** A fresh grant: the raw value for the browser, once, and the hash to store. */
export function newGrant(): { raw: string; hash: string } {
  const raw = GRANT_PREFIX + randomBytes(32).toString("base64url");
  return { raw, hash: grantHash(raw) };
}

export type StepUpRefusal = { status: 403; error: "passkey_required" | "step_up_required"; message: string };

const PASSKEY_REQUIRED: StepUpRefusal = {
  status: 403, error: "passkey_required",
  message: "This needs a passkey on your account first (Windows Hello on this PC, or your phone). Add one, then try again. Agents can't use a passkey, so this stays yours.",
};
const CONFIRM: StepUpRefusal = {
  status: 403, error: "step_up_required",
  message: "Confirm it's you with your passkey (Windows Hello or your phone) first. Agents can't, so this stays yours.",
};
const STALE: StepUpRefusal = {
  status: 403, error: "step_up_required",
  message: "That confirmation expired, was already used, or was for something else. Confirm with your passkey again.",
};

/** The tables this needs: the Prisma client or a transaction. */
type Db = { accountPasskey: Prisma.TransactionClient["accountPasskey"]; passkeyChallenge: Prisma.TransactionClient["passkeyChallenge"] };

/**
 * The gate. null: go ahead (the grant, if one was needed, is now spent). Otherwise the refusal to return as 403.
 * Called by the gated actions after their own checks, just before they write, so a request that would be refused
 * anyway never spends a grant. Inside a transaction the spend rolls back with it.
 */
export async function requireStepUp(
  db: Db,
  q: { accountId: string; action: StepUpAction; targetId?: string | null; grant: string | null | undefined; now: Date },
): Promise<StepUpRefusal | null> {
  if (!stepUpEnforced() && !ALWAYS_STEP_UP.has(q.action)) return null;
  if ((await db.accountPasskey.count({ where: { accountId: q.accountId } })) === 0) return PASSKEY_REQUIRED;
  const grant = typeof q.grant === "string" ? q.grant.trim() : "";
  if (!grant) return CONFIRM;
  if (!GRANT_SHAPE.test(grant)) return STALE;
  const spent = await db.passkeyChallenge.updateMany({
    where: {
      grantHash: grantHash(grant), accountId: q.accountId, kind: "step_up", action: q.action,
      targetId: actionTakesTarget(q.action) ? (q.action === "approve_unlock" ? (q.targetId ?? "") : (q.targetId ?? "").toLowerCase()) : null,
      usedAt: null, expiresAt: { gt: q.now },
    },
    data: { usedAt: q.now },
  });
  return spent.count === 1 ? null : STALE;
}

type PcDb = { appBridgeDevice: Prisma.TransactionClient["appBridgeDevice"] };

/**
 * Can an agent drive one of this account's desktops? True when it has at least one registered, non-revoked AppBridge
 * PC (an AppBridgeDevice with role "host"). That is the only setting where an agent can use a PC and reach the
 * signed-in dashboard, so it's what decides whether minting an agent credential needs the step-up.
 */
export async function accountHasPc(db: PcDb, accountId: string): Promise<boolean> {
  return (await db.appBridgeDevice.count({ where: { accountId, role: "host", revokedAt: null } })) > 0;
}

/**
 * The connect_agent gate, for every dashboard route that mints an agent credential: the step-up only on an account
 * with a PC (accountHasPc); every other account's routes behave exactly as before, and any grant sent is left unspent.
 */
export async function requireConnectStepUp(
  db: Db & PcDb,
  q: { accountId: string; grant: string | null | undefined; now: Date },
): Promise<StepUpRefusal | null> {
  if (!stepUpEnforced() || !(await accountHasPc(db, q.accountId))) return null;
  return requireStepUp(db, { accountId: q.accountId, action: "connect_agent", grant: q.grant, now: q.now });
}
