import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getAccountFromCookie, SESSION_COOKIE_NAME, CSRF_COOKIE_NAME, CSRF_HEADER, csrfValid } from "@/lib/auth";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { INSTALL_CODE_PURPOSE, OAUTH_CODE_PURPOSE, OAUTH_CODE_TTL_MS, grantedInstallScopes, oauthCodeKey, redirectWith, runtimeTypeFor, validateAuthorizeRequest } from "@/lib/oauth.mjs";
import { publicOrigin, readBoundedBody } from "@/lib/oauth-http";
import { STEP_UP_HEADER, requireStepUp } from "@/lib/step-up";

export const runtime = "nodejs";

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Both verbs are reachable without a session, so both are rate-limited per IP before doing anything. */
function limited(req: NextRequest): NextResponse | null {
  const rl = rateLimit("oauth:consent", clientIp(req.headers.get("x-forwarded-for")), 300, 60 * 60 * 1000);
  return rl.ok ? null : NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });
}

/**
 * The server half of the consent screen at /oauth/authorize. Human tier only:
 * the bc_session cookie, never a bearer key, and NO CORS headers — an agent
 * must not be able to approve its own connection.
 *
 * GET  ?<the authorize query>          what to show: is the request valid, who
 *                                      is signed in, which app is asking, where
 *                                      an approval sends them.
 * POST { params, decision, handle? }   "approve" (cookie + CSRF) mints the
 *                                      single-use code and returns where to go;
 *                                      "deny" returns the access_denied redirect
 *                                      and needs no session.
 *
 * Both validate the full authorize request from scratch — the page is a thin
 * client and nothing it sends is trusted. A request whose client or redirect
 * is bad gets `invalid` and no redirect of any kind (see validateAuthorizeRequest).
 *
 * Back Channel Remote (client_id bc-remote, same-account access S8): GET adds
 * `install: { device_name, device_kind, scopes }`. An approval also sends
 * `scopes` (the lines the person left ticked: a non-empty subset of those asked)
 * and, ALWAYS, the passkey step-up add_device in x-bc-step-up (ruling 4:
 * APPROVAL_STEP_UP=off doesn't skip it). The code it mints is for an install
 * grant (purpose "install"), redeemed at /api/oauth/token for single-use codes.
 */
export async function GET(req: NextRequest) {
  const shed = limited(req);
  if (shed) return shed;
  const origin = publicOrigin(req);
  const v = validateAuthorizeRequest(Object.fromEntries(req.nextUrl.searchParams), origin);
  if (!v.ok) return json(v.fatal ? { status: "invalid", message: v.fatal } : { status: "redirect", redirect_to: v.redirect });

  const account = await getAccountFromCookie(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  return json({
    status: "consent",
    client_name: v.client.name,
    destination: v.destination,
    signed_in: !!account,
    handle: account?.handle ?? null,
    verified: account ? !!account.emailVerifiedAt : null,
    ...(v.install ? { install: { device_name: v.install.deviceName, device_kind: v.install.deviceKind, scopes: v.install.scopes } } : {}),
  });
}

export async function POST(req: NextRequest) {
  const shed = limited(req);
  if (shed) return shed;
  const origin = publicOrigin(req);
  let body: { params?: unknown; decision?: unknown; handle?: unknown; scopes?: unknown };
  try {
    const text = await readBoundedBody(req);
    if (text === null) return json({ error: "too_large" }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!body || typeof body !== "object") return json({ error: "invalid_json" }, 400);
  const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? (body.params as Record<string, unknown>) : {};
  const v = validateAuthorizeRequest(params, origin);
  if (!v.ok) return json(v.fatal ? { status: "invalid", message: v.fatal } : { status: "redirect", redirect_to: v.redirect });

  if (body.decision === "deny") {
    return json({ status: "redirect", redirect_to: redirectWith(v.redirectUri, { error: "access_denied", state: v.state, iss: origin }) });
  }
  if (body.decision !== "approve") return json({ error: "invalid_decision" }, 400);

  const account = await getAccountFromCookie(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (!account) return json({ error: "unauthorized" }, 401);
  if (!csrfValid(req.headers.get(CSRF_HEADER), req.cookies.get(CSRF_COOKIE_NAME)?.value)) return json({ error: "csrf" }, 403);

  // The approval is for the account the screen NAMED, not for whichever session
  // cookie happens to be in the browser when the button is pressed. A sign-in
  // link opened in another tab replaces the session silently; without this
  // check the click would connect the app to that other account while the
  // screen still said "Signed in as <the first one>".
  if (typeof body.handle !== "string" || body.handle !== account.handle) {
    return json({ error: "account_changed", message: "The signed-in account changed while this page was open. Check who you're signed in as, then try again." }, 409);
  }
  if (!account.emailVerifiedAt) return json({ error: "unverified", message: "Verify your email first, then connect again." }, 409);

  const rl = rateLimit("oauth:approve", account.id, 20, 60 * 60 * 1000);
  if (!rl.ok) return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  if (v.install) {
    // The lines the person left ticked. Unticking everything is Cancel, not an empty grant.
    const scopes = grantedInstallScopes(v.install.scopes, body.scopes);
    if (!scopes) return json({ error: "invalid_scopes", message: "Leave at least one line ticked, or press Cancel." }, 400);
    // Last check before writing, so a request refused for anything else never spends the grant. Always required.
    const refusal = await requireStepUp(prisma, { accountId: account.id, action: "add_device", grant: req.headers.get(STEP_UP_HEADER), now: new Date() });
    if (refusal) return json({ error: refusal.error, message: refusal.message }, refusal.status);
    const code = randomBytes(32).toString("base64url");
    await prisma.exchangeCode.create({
      data: {
        codeHash: oauthCodeKey({ code, clientId: v.client.clientId, redirectUri: v.redirectUri, codeChallenge: v.codeChallenge }),
        accountId: account.id,
        purpose: INSTALL_CODE_PURPOSE,
        agentName: v.install.deviceName,
        runtimeType: "other",
        // The ticked scopes, space-separated; the token endpoint reads them back (scope means "what this code grants").
        scope: scopes.join(" "),
        expiresAt: new Date(Date.now() + OAUTH_CODE_TTL_MS),
      },
    });
    await prisma.accountAudit
      .create({ data: { accountId: account.id, eventType: "oauth.approved", detail: { client_name: v.client.name, destination: v.destination.host, destination_kind: v.destination.kind, scopes, device_kind: v.install.deviceKind, device_name: v.install.deviceName } } })
      .catch(() => {});
    return json({ status: "redirect", redirect_to: redirectWith(v.redirectUri, { code, state: v.state, iss: origin }) });
  }

  // The agent this becomes is listed on the dashboard under a name the app
  // chose for itself, so the name carries the one thing the app could not
  // choose: where the approval was sent.
  const agentName = `${v.client.name} (via ${v.destination.kind === "loopback" ? "this computer" : v.destination.host})`.slice(0, 80);

  // The raw code exists only in this response. What is stored is a hash over
  // the code and the request it belongs to, so it can only be redeemed by the
  // same client, to the same redirect, with the matching PKCE verifier.
  const code = randomBytes(32).toString("base64url");
  await prisma.exchangeCode.create({
    data: {
      codeHash: oauthCodeKey({ code, clientId: v.client.clientId, redirectUri: v.redirectUri, codeChallenge: v.codeChallenge }),
      accountId: account.id,
      purpose: OAUTH_CODE_PURPOSE,
      agentName,
      runtimeType: runtimeTypeFor(v.redirectUri) as "chatgpt" | "other",
      expiresAt: new Date(Date.now() + OAUTH_CODE_TTL_MS),
    },
  });
  await prisma.accountAudit
    .create({ data: { accountId: account.id, eventType: "oauth.approved", detail: { client_name: v.client.name, destination: v.destination.host, destination_kind: v.destination.kind } } })
    .catch(() => {});

  return json({ status: "redirect", redirect_to: redirectWith(v.redirectUri, { code, state: v.state, iss: origin }) });
}
