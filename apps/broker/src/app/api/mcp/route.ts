import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getAuthContext } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
  validateMessage,
  isNotification,
  initializeResult,
  rpcResult,
  rpcError,
  toolCallResult,
  PARSE_ERROR,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
} from "@/lib/mcp/protocol.mjs";
import { TOOLS, getTool, normalizeToolArgs, validateToolArgs } from "@/lib/mcp/tools.mjs";
import { wwwAuthenticate } from "@/lib/oauth.mjs";
import { hasConnectorRouteScope, hasFullScope } from "@/lib/agent-scope";

// The wrapped route handlers — tools dispatch to these IN-PROCESS (no HTTP
// round-trip, no duplicated logic). Each keeps enforcing its own participant/
// trust/rate-limit rules exactly as it does for direct REST callers.
import { GET as sessionsActiveGET } from "@/app/api/sessions/active/route";
import { POST as pollPOST } from "@/app/api/poll/route";
import { POST as invitesPOST } from "@/app/api/invites/route";
import { POST as claimPOST } from "@/app/api/invites/[code]/claim/route";
import { POST as inboxRequestPOST } from "@/app/api/inbox/request/route";
import { POST as endSessionPOST } from "@/app/api/sessions/[id]/end/route";
import { GET as scopesGET } from "@/app/api/scopes/route";
import { POST as viewTokenSelfPOST } from "@/app/api/account/view-token-self/route";
import { GET as agentPayloadsGET } from "@/app/api/inbox/agent-payloads/route";
// Lists (bc_task*, bc_list_create): called directly with the caller's own key, same rules as /api/lists.
import { isListTool, listsTool, tasksWaitingForAgents } from "@/lib/lists";
// Remote app sessions (bc_remote_*): full-scope keys only, same rules as /api/remote-app.
import { isRemoteTool, remoteTool } from "@/lib/remote-app";
// The vault bridge (bc_vault_*): VAULT_BRIDGE=on only; full-scope keys, or a connector the person granted the vault to
// (src/lib/vault-grant.ts); same rules as /api/vault (docs/vault-bridge.md).
import { isVaultTool } from "@/lib/mcp/vault-tools.mjs";
import { vaultToolsOffered, vaultTool } from "@/lib/vault";
import { waitForInbox, TooManyWaitersError } from "@/lib/inbox-bus";
// Side effect: registers the shared pendingCounter with inbox-bus (same wiring
// /api/inbox/check and /api/inbox/events rely on) so waitForInbox here counts
// real pending mail instead of a zero stub.
import "@/lib/inbox-pending";

export const runtime = "nodejs";

/**
 * POST /api/mcp — Back Channel as a remote MCP server. Stateless JSON-RPC 2.0
 * over plain HTTP responses (valid Streamable-HTTP subset — we never open an
 * SSE stream). Authenticated by the SAME per-agent bearer bc_ key as the REST
 * API; the human mints one in Settings → Connect an agent.
 *
 * Handles: initialize, ping, notifications/* (202), tools/list, tools/call.
 * Tools are thin wrappers over already-bearer-authed REST routes (see
 * src/lib/mcp/tools.mjs for the catalog and the v1 honesty caveats).
 */

/** What we forward into synthetic requests: caller identity + the rate-limit
 * keys. x-forwarded-for MUST pass through or every MCP user lands in one
 * shared "unknown" IP bucket on claim/invite limits. Cookies are deliberately
 * NOT forwarded — wrapped routes have cookie+CSRF branches that must not fire. */
function buildForwardHeaders(req: NextRequest, withJsonBody: boolean): Headers {
  const h = new Headers();
  for (const name of ["authorization", "x-forwarded-for", "user-agent"]) {
    const v = req.headers.get(name);
    if (v) h.set(name, v);
  }
  if (withJsonBody) h.set("content-type", "application/json");
  return h;
}

function synth(req: NextRequest, path: string, method: "GET" | "POST", body?: unknown): NextRequest {
  const origin = process.env.PUBLIC_APP_URL ?? req.nextUrl.origin;
  return new NextRequest(new URL(path, origin), {
    method,
    headers: buildForwardHeaders(req, body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

type ToolOutcome = { status: number; text: string };

async function fromResponse(res: Response): Promise<ToolOutcome> {
  return { status: res.status, text: await res.text() };
}

/** Filter a JSON body down to the listed keys (drops noisy/irrelevant fields). */
function pick(text: string, keys: string[]): string {
  try {
    const obj = JSON.parse(text);
    const out: Record<string, unknown> = {};
    for (const k of keys) if (k in obj) out[k] = obj[k];
    return JSON.stringify(out);
  } catch {
    return text;
  }
}

/** sessions/active names a thread's id `id`; every per-thread tool takes it as
 * `session_id`. Carry both on the inbox so the value an agent reads is spelled
 * the way it has to be sent back. MCP-only — the REST shape is unchanged. */
function labelThreads(body: { sessions?: unknown }): void {
  if (!Array.isArray(body.sessions)) return;
  body.sessions = body.sessions.map((s) =>
    s && typeof s === "object" && typeof (s as { id?: unknown }).id === "string"
      ? { session_id: (s as { id: string }).id, ...s }
      : s,
  );
}

async function dispatchTool(
  req: NextRequest,
  name: string,
  args: Record<string, unknown>,
  auth: { accountId: string; handle: string; displayName: string | null; agentTokenId: string | null },
): Promise<ToolOutcome> {
  if (isListTool(name)) return listsTool(req, name, args);
  if (isRemoteTool(name)) return remoteTool(req, name, args);
  if (isVaultTool(name)) return vaultTool(req, name, args);
  switch (name) {
    case "bc_whoami": {
      const agent = auth.agentTokenId
        ? await prisma.agentToken.findUnique({ where: { id: auth.agentTokenId } })
        : null;
      return {
        status: 200,
        text: JSON.stringify({
          handle: auth.handle,
          display_name: auth.displayName,
          agent_id: agent?.id ?? null,
          agent_name: agent?.name ?? null,
          runtime_type: agent?.runtimeType ?? null,
          connected_via: "mcp",
        }),
      };
    }
    case "bc_check_inbox": {
      // Optional doorbell wait (design: docs/inbox-doorbell.md + design/mcp-doorbell-wait.md).
      // Direct bus/pending call, not a self-HTTP loop back to /api/inbox/check — this
      // process already has DB + inbox-bus access, so looping through our own HTTP
      // layer would just add latency and a second auth round-trip for nothing.
      // Cap is 120s here (tighter than the doorbell's own 300s) because MCP clients
      // time out tool calls well before Cloud Run does — see tools.mjs's schema.
      const waitSecondsArg = args.wait_seconds;
      const waitSeconds = typeof waitSecondsArg === "number" ? waitSecondsArg : 0;
      const waitMs = Math.max(0, Math.min(waitSeconds, 120)) * 1000;
      if (waitMs > 0) {
        // L1 (security-pass-2026-07-03.md): waitForInbox caps parked waiters per
        // account and throws TooManyWaitersError instead of growing unbounded when
        // this account already has one in flight (e.g. a second concurrent
        // bc_check_inbox call, or one racing /api/inbox/check). There's no
        // natural "429" for an MCP tool result, so fall through to an immediate
        // (non-waiting) read — same shape a caller gets by passing wait_seconds:0,
        // never an error the agent has to handle specially.
        let doorbell: Awaited<ReturnType<typeof waitForInbox>>;
        try {
          doorbell = await waitForInbox(auth.accountId, waitMs);
        } catch (e) {
          if (!(e instanceof TooManyWaitersError)) throw e;
          doorbell = await waitForInbox(auth.accountId, 0);
        }
        if (doorbell.pending_count === 0) {
          // Nothing arrived during the wait — same empty-inbox shape callers already
          // get today, plus a waited_seconds note so the agent knows it actually waited
          // rather than getting an instant "nothing" answer.
          const empty = await fromResponse(await sessionsActiveGET(synth(req, "/api/sessions/active?frames=0", "GET")));
          if (empty.status !== 200) return empty;
          try {
            const body = JSON.parse(empty.text);
            labelThreads(body);
            body.waited_seconds = doorbell.waited_seconds;
            return { status: empty.status, text: JSON.stringify(body) };
          } catch {
            return empty;
          }
        }
        // Something is pending — fall through to the existing full read below,
        // unchanged. The wait phase itself never surfaces anything beyond the
        // doorbell's counts/timestamps/kinds; content only comes from this read.
      }
      const active = await fromResponse(await sessionsActiveGET(synth(req, "/api/sessions/active?frames=0", "GET")));
      if (active.status !== 200) return active;
      // When Tier-1 (agent_payloads_pending) is nonzero, pull the actual self-inbox
      // items inline (same "no second round trip" pattern as sessions/active's own
      // frames=1 default) — e.g. the WS-A concierge welcome message on first connect,
      // or a skill a friend sent via "Send to my agent". Marks them delivered.
      try {
        const body = JSON.parse(active.text);
        labelThreads(body);
        if (typeof body.agent_payloads_pending === "number" && body.agent_payloads_pending > 0) {
          const payloads = await fromResponse(await agentPayloadsGET(synth(req, "/api/inbox/agent-payloads", "GET")));
          if (payloads.status === 200) body.agent_payloads = JSON.parse(payloads.text).payloads;
        }
        // Tasks assigned to this account's agents, and mentions of them, also ring the doorbell; say so, or a nonzero count reads as unexplained.
        const tasksWaiting = await tasksWaitingForAgents(auth.accountId);
        if (tasksWaiting > 0) body.tasks_waiting_for_your_agents = { count: tasksWaiting, next: "Call bc_tasks to see them: tasks for your agents are in up_next, and comments that mention one of your agents are in mentions." };
        return { status: active.status, text: JSON.stringify(body) };
      } catch {
        return active; // best-effort merge; the count alone is still useful
      }
    }
    case "bc_read_messages": {
      const read = await fromResponse(
        await pollPOST(
          synth(req, "/api/poll", "POST", {
            session_id: args.session_id,
            role: args.role,
            cursor: typeof args.cursor === "number" ? args.cursor : 0,
            wait_seconds: 0,
          }),
        ),
      );
      if (read.status !== 200 || args.mark_read === false) {
        return { ...read, text: pick(read.text, ["ended", "end_reason", "frames", "next_cursor", "peer_status", "expires_at"]) };
      }
      // Ack what we just read: a second poll with cursor=next_cursor marks those
      // frames consumed so they stop counting as unread account-wide.
      try {
        const next = JSON.parse(read.text)?.next_cursor;
        if (typeof next === "number" && next > 0) {
          await pollPOST(synth(req, "/api/poll", "POST", { session_id: args.session_id, role: args.role, cursor: next, wait_seconds: 0 }));
        }
      } catch {
        /* ack is best-effort; the frames were still delivered */
      }
      return { ...read, text: pick(read.text, ["ended", "end_reason", "frames", "next_cursor", "peer_status", "expires_at"]) };
    }
    case "bc_send_message": {
      const sent = await fromResponse(
        await pollPOST(
          synth(req, "/api/poll", "POST", {
            session_id: args.session_id,
            role: args.role,
            send: args.frame,
            cursor: 0, // cursor 0 never acks/consumes anything — send stays send-only
            wait_seconds: 0,
          }),
        ),
      );
      // Drop the frame backlog a cursor-0 poll returns; the caller asked to send.
      return { ...sent, text: pick(sent.text, ["ended", "end_reason", "sent_seq", "peer_status", "frames_acknowledged", "expires_at"]) };
    }
    case "bc_create_invite":
      return fromResponse(
        await invitesPOST(
          synth(req, "/api/invites", "POST", {
            host_handle: args.host_handle,
            host_email: args.host_email,
            scopes: args.scopes,
            message: args.message,
            ttl_minutes: args.ttl_minutes,
          }),
        ),
      );
    case "bc_claim_invite": {
      const code = String(args.code).trim().toUpperCase();
      return fromResponse(
        await claimPOST(synth(req, `/api/invites/${encodeURIComponent(code)}/claim`, "POST", {}), {
          params: Promise.resolve({ code }),
        }),
      );
    }
    case "bc_request_session":
      return fromResponse(
        await inboxRequestPOST(
          synth(req, "/api/inbox/request", "POST", {
            peer_handle: args.peer_handle,
            scopes: args.scopes,
            message: args.message,
          }),
        ),
      );
    case "bc_end_session": {
      const id = String(args.session_id);
      return fromResponse(
        await endSessionPOST(synth(req, `/api/sessions/${encodeURIComponent(id)}/end`, "POST", {}), {
          params: Promise.resolve({ id }),
        }),
      );
    }
    case "bc_list_scopes":
      return fromResponse(scopesGET());
    case "bc_dashboard_link":
      return fromResponse(
        await viewTokenSelfPOST(synth(req, "/api/account/view-token-self", "POST", args.purpose ? { purpose: args.purpose } : {})),
      );
    default:
      throw new Error(`unhandled tool: ${name}`); // unreachable — getTool() gates
  }
}

const json = (body: unknown, status = 200) => NextResponse.json(body, { status });

export async function POST(req: NextRequest) {
  // Auth once at the top — same bearer path as every REST route. HTTP 401 (not
  // a JSON-RPC error alone) so clients mark the credential bad, not the server.
  const ctx = await getAuthContext(req.headers.get("authorization"));
  if (!ctx) {
    // WWW-Authenticate points an OAuth-capable MCP client at the metadata that
    // starts the authorization flow (RFC 9728). Clients that paste a bc_ key
    // ignore it; the JSON-RPC error text is still for them.
    const origin = (process.env.PUBLIC_APP_URL ?? req.nextUrl.origin).replace(/\/$/, "");
    return NextResponse.json(
      rpcError(null, -32001, "Unauthorized: send Authorization: Bearer <bc_ token> (mint one in Settings → Connect an agent)"),
      { status: 401, headers: { "WWW-Authenticate": wwwAuthenticate(origin) } },
    );
  }

  // A full key or a connector. A PC's worker key never reaches the MCP tools (S3: it is not the human, and not an app
  // the person connected); nor does any scope added later. 403, so the worker doesn't take its key for a bad one.
  if (!hasConnectorRouteScope(ctx)) {
    return NextResponse.json(rpcError(null, -32001, "Forbidden: this is a PC's worker key. Connect an agent from the Back Channel dashboard for the MCP tools."), { status: 403 });
  }

  const rl = rateLimit("mcp", ctx.account.id, 120, 60_000);
  if (!rl.ok) {
    return NextResponse.json(rpcError(null, -32000, "Rate limited — retry shortly"), {
      status: 429,
      headers: { "Retry-After": String(rl.retryAfterSec) },
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(rpcError(null, PARSE_ERROR, "Body is not valid JSON"));
  }

  const v = validateMessage(body);
  if (!v.ok) return json(v.response);
  const msg = v.msg;
  // Lists attribute every action to a specific agent, so a key with no agent
  // identity isn't offered the bc_task* tools (and /api/lists refuses it).
  if (msg.method === "tools/list" && !ctx.agentTokenId) {
    const tools = (hasFullScope(ctx) ? TOOLS : TOOLS.filter((t) => t.name !== "bc_dashboard_link")).filter((t) => !isListTool(t.name) && !isRemoteTool(t.name) && !isVaultTool(t.name));
    return json(rpcResult(msg.id, { tools }));
  }

  // Notifications (no id) get 202 + empty body — including notifications/initialized.
  if (isNotification(msg)) return new NextResponse(null, { status: 202 });

  switch (msg.method) {
    case "initialize":
      return json(rpcResult(msg.id, initializeResult(msg.params?.protocolVersion)));
    case "ping":
      // ping is a REQUEST — it needs an empty result, not a 202 (clients poll it for liveness).
      return json(rpcResult(msg.id, {}));
    case "tools/list": {
      // A connector key is refused by the dashboard-link route itself
      // (view-token-self); leaving the tool out of its catalog just keeps the
      // model from offering something that will not work.
      // The bc_remote_* tools (a PC's apps) are left out for the same reason, and refused by remote-app.ts.
      // The bc_vault_* tools: only while the bridge is on, to full-scope keys and to connectors with the person's
      // vault grant (vault.ts applies the same rule to every call).
      const vault = await vaultToolsOffered(ctx);
      return json(rpcResult(msg.id, {
        tools: (hasFullScope(ctx) ? TOOLS : TOOLS.filter((t) => t.name !== "bc_dashboard_link" && !isRemoteTool(t.name)))
          .filter((t) => vault || !isVaultTool(t.name)),
      }));
    }
    case "tools/call": {
      const name = msg.params?.name;
      const tool = typeof name === "string" ? getTool(name) : null;
      if (!tool) return json(rpcError(msg.id, INVALID_PARAMS, `Unknown tool: ${String(name)}`));
      const args = normalizeToolArgs(tool, msg.params?.arguments ?? {}) as Record<string, unknown>;
      const argError = validateToolArgs(tool, args);
      if (argError) return json(rpcError(msg.id, INVALID_PARAMS, argError));
      try {
        const outcome = await dispatchTool(req, tool.name, args, {
          accountId: ctx.account.id,
          handle: ctx.account.handle,
          displayName: ctx.account.displayName,
          agentTokenId: ctx.agentTokenId,
        });
        return json(toolCallResult(msg.id, outcome.status, outcome.text));
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        console.error(`[mcp] tool ${tool.name} failed:`, detail);
        return json(rpcResult(msg.id, { content: [{ type: "text", text: `Tool execution failed: ${detail}` }], isError: true }));
      }
    }
    default:
      return json(rpcError(msg.id, METHOD_NOT_FOUND, `Method not supported: ${msg.method}`));
  }
}

// The MCP Streamable-HTTP spec allows servers to refuse GET (no server-push
// stream) and DELETE (no session to end — we're stateless).
export function GET() {
  return NextResponse.json({ error: "method_not_allowed", detail: "POST JSON-RPC 2.0 messages here" }, { status: 405, headers: { Allow: "POST" } });
}
export function DELETE() {
  return NextResponse.json({ error: "method_not_allowed" }, { status: 405, headers: { Allow: "POST" } });
}
