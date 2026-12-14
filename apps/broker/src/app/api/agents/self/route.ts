import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getAuthContext } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * DELETE /api/agents/self — a key revokes itself (same-account access S3). Any scope: a key can always give itself up,
 * and that is all it can do here. The worker's `rekey` (packages/worker) calls it with its OLD key once the new one is
 * saved and enrolled, so re-running a worker's connect swaps the key and leaves no live full key behind.
 *
 * 204 on success. A key that is already revoked or unknown is 401 like any dead key; there is nothing to repeat.
 * Audited as agent_token.revoked (by: "self"), without the key.
 */
export async function DELETE(req: NextRequest) {
  const ctx = await getAuthContext(req.headers.get("authorization"));
  if (!ctx?.agentTokenId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const now = new Date();
  const done = await prisma.agentToken.updateMany({ where: { id: ctx.agentTokenId, accountId: ctx.account.id, revokedAt: null }, data: { revokedAt: now } });
  if (done.count !== 1) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  await prisma.accountAudit.create({ data: { accountId: ctx.account.id, eventType: "agent_token.revoked", detail: { agent_token_id: ctx.agentTokenId, by: "self" } } }).catch(() => {});
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
