import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { hasWorkerScope } from "@/lib/agent-scope";
import { waitForInbox, MAX_WAIT_MS, TooManyWaitersError } from "@/lib/inbox-bus";
// Side effect: registers the shared pendingCounter with inbox-bus (one
// definition of "pending", shared with /api/inbox/events - see that module).
import "@/lib/inbox-pending";
import { checkSchedule } from "@/lib/inbox-schedule";

export const runtime = "nodejs";
// Long-poll `wait` is capped at 300s (MAX_WAIT_MS); give the route headroom
// past that so a full-length wait always has time to respond cleanly.
export const maxDuration = 330;

/**
 * GET /api/inbox/check?wait=<seconds>&since=<ISO8601> - long-poll doorbell
 * (design spec S2b). Bearer-authed. Returns immediately if something is
 * already pending; otherwise holds the connection up to `wait` seconds
 * (capped at 300) and returns the moment fireInboxEvent fires for this
 * account, or an empty-doorbell response at timeout.
 *
 * `since` is currently accepted but advisory only (the bus is absolute-count,
 * not a delta feed - see inbox-bus.mjs's `since` doc) - reserved for a future
 * cursor-based long-poll without a response-shape change.
 *
 * Response: { pending_count, since, timestamp, kinds?, waited_seconds, inbox_check: { enabled, minutes, cron, schtasks } }
 */
export async function GET(req: NextRequest) {
  // A full key, or a PC's worker key: the worker's inbox long-poll (packages/worker/src/lists.mjs) calls this (S3).
  const ctx = await getAuthContext(req.headers.get("authorization"));
  const account = ctx && hasWorkerScope(ctx) ? ctx.account : null;
  if (!account) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const waitParam = url.searchParams.get("wait");
  const waitSeconds = waitParam != null ? Number(waitParam) : 0;
  if (waitParam != null && (!Number.isFinite(waitSeconds) || waitSeconds < 0)) {
    return NextResponse.json({ error: "invalid_wait" }, { status: 400 });
  }
  if (waitSeconds * 1000 > MAX_WAIT_MS) {
    return NextResponse.json({ error: "wait_too_large", detail: `max ${MAX_WAIT_MS / 1000}s` }, { status: 400 });
  }
  const waitMs = Math.min(Math.max(waitSeconds, 0) * 1000, MAX_WAIT_MS);

  // L1 (security-pass-2026-07-03.md): waitForInbox caps parked waiters per
  // account (mirrors SSE's 1-connection limit) and throws instead of growing
  // unbounded when a caller opens a second concurrent long-poll for the same
  // account. Map that to a 429 with Retry-After rather than hanging or 500ing
  // - the caller (an agent's inbox-check loop) should back off and retry, not
  // treat this as a server error. Never returned for the immediate-resolve
  // path (already-pending mail resolves before the cap check runs).
  try {
    const result = await waitForInbox(account.id, waitMs);
    // The user's inbox-check schedule rides along (it's on the account row we already read), so a scheduled
    // job's cheap Tier-1 check sees a Settings change at its next run, not only when something arrives.
    const inbox_check = { enabled: account.inboxCheckEnabled, ...checkSchedule(account.inboxCheckMinutes) };
    return NextResponse.json({ ...result, inbox_check });
  } catch (e) {
    if (e instanceof TooManyWaitersError) {
      return NextResponse.json(
        { error: "too_many_waiters", message: "This account already has a long-poll request in flight. Wait for it to resolve (or use SSE) instead of opening another." },
        { status: 429, headers: { "Retry-After": "1" } },
      );
    }
    throw e;
  }
}