import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { hashToken, generateApiKey } from "@/lib/auth";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { seedWelcomeIfFirstConnect } from "@/lib/onboarding";
import { AGENT_SCOPE_FULL, AGENT_SCOPE_WORKER } from "@/lib/agent-scope";
import { noticeNewDevice } from "@/lib/device-notice";

export const runtime = "nodejs";

/**
 * POST /api/auth/exchange { code } — NO auth header. Trades a single-use
 * exchange code (minted at /api/auth/exchange-code) for the account's real bc_
 * API key, then burns the code. This is how an agent gets connected without the
 * user ever pasting their raw key into chat.
 *
 * Uniform opaque failure: no such code, already used, OR expired all return the
 * SAME 410 { error: "invalid_or_expired_code" } — the caller can't tell which,
 * so a code's prior existence is never confirmed. The raw code/key are NEVER logged.
 */
export async function POST(req: NextRequest) {
  // Per-IP brute-force guard: 20 attempts/hour.
  const ip = clientIp(req.headers.get("x-forwarded-for"));
  const rl = rateLimit("exchange:ip", ip, 20, 60 * 60 * 1000);
  if (!rl.ok) return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  let code: string | undefined;
  try { code = (await req.json())?.code; } catch { return NextResponse.json({ error: "invalid_json" }, { status: 400 }); }
  if (!code || typeof code !== "string") return NextResponse.json({ error: "code_required" }, { status: 400 });

  // Uniform opaque failure for every code-validity reason (unknown / used / expired):
  // same 410, same body — never reveal which, never confirm a code existed.
  const gone = () => NextResponse.json({ error: "invalid_or_expired_code" }, { status: 410 });

  const row = await prisma.exchangeCode.findUnique({ where: { codeHash: hashToken(code.trim().toUpperCase()) }, include: { account: true } });
  if (!row) return gone();                                  // no such code
  // OAuth authorization codes share this table (purpose "oauth") and are only
  // redeemable at /api/oauth/token, with PKCE. Their keys cannot be produced
  // from a BCX code, so this never fires — it is here so that stays true by
  // construction rather than by arithmetic.
  if (row.purpose !== "exchange") return gone();
  if (row.usedAt) return gone();                            // already spent
  if (row.expiresAt.getTime() < Date.now()) return gone();  // expired
  // The key's scope is the code's (S3): "full", or "worker" for a "Connect a worker" code. Anything else mints nothing.
  const scope = row.scope ?? AGENT_SCOPE_FULL;
  if (scope !== AGENT_SCOPE_FULL && scope !== AGENT_SCOPE_WORKER) return gone();

  // Atomic single-use claim — first POST to flip usedAt wins (guards a race).
  const claim = await prisma.exchangeCode.updateMany({ where: { codeHash: row.codeHash, usedAt: null }, data: { usedAt: new Date() } });
  if (claim.count === 0) return gone();

  // Per-agent-tokens: mint a FRESH key unique to this agent now (raw exists only
  // here; only the hash persists), as its own revocable AgentToken.
  const priorAgentCount = await prisma.agentToken.count({ where: { accountId: row.accountId } });
  const apiKey = generateApiKey();
  const agent = await prisma.agentToken.create({
    data: { accountId: row.accountId, keyHash: hashToken(apiKey), name: row.agentName ?? "New agent", runtimeType: row.runtimeType, scope, installationId: row.installationId ?? null },
  });
  // A worker key is a new credential on a PC (S7): email, push and an audit row, without the IP or the key.
  if (scope === AGENT_SCOPE_WORKER) await noticeNewDevice(row.accountId, { what: "worker", id: agent.id, label: agent.name, held: false, at: new Date() });

  // Audit the consumption with the requesting IP + the agent it provisioned — never the key.
  await prisma.accountAudit.create({ data: { accountId: row.accountId, eventType: "key.exchange_consumed", detail: { ip, agent_token_id: agent.id, agent_name: agent.name } } }).catch(() => {});

  // Onboarding epic WS-A: first-ever agent connect for this account seeds the
  // concierge welcome thread into the self-inbox. Never fires again after this.
  await seedWelcomeIfFirstConnect(row.accountId, priorAgentCount).catch(() => {});

  return NextResponse.json({ api_key: apiKey, handle: row.account.handle, agent_id: agent.id, agent_name: agent.name });
}
