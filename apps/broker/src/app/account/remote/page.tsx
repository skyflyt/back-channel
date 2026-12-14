"use client";

/**
 * Devices — everything connected to the account, on one page (docs/web-ia.md; plan §4.1):
 *
 *   Add                   one button, "What are you adding?": an agent, a PC, a phone or laptop (add-device.tsx)
 *   Agents                the agents connected to the account and the connect flow (agents-section.tsx)
 *   PCs                   registered PCs you reach, with revoke
 *   Phones and laptops    registered devices you reach from, with revoke
 *   Live agent sessions   an agent asking to use, or using, one of your PCs (agent-sessions.tsx)
 *   Secrets on your PCs   secret uses waiting for your OK, and each PC's broker (secrets-card.tsx)
 *   Agents on your PCs    per-PC readiness for agents to use apps there (agents-readiness.tsx)
 *   Help someone          one-time support codes (support-sessions.tsx)
 *   Plan                  the Back Channel Remote subscription (docs/remote-paid-tier.md)
 *   Get the apps          where the PC and phone apps are published
 *   Connection attempts   the 7-day relay log
 *
 * The device parts go through the cookie-authenticated /api/appbridge/v1/account/* routes (mutations echo the
 * bc_csrf cookie). No device credential, pass or key is ever shown here: a code is the only secret, it works once
 * and expires in 10 minutes. The Plan card reads /api/appbridge/v1/billing/status and hands off to Stripe-hosted
 * Checkout or the Billing Portal; it hides when billing isn't configured (the status route answers 503).
 *
 * Deep links: `#agents` scrolls to the Agents section (where /account?tab=agents lands); `?add=agent|pc|phone`
 * opens the Add flow on that path, `?add=1` opens the chooser.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/ui/shell";
import { accountShellTabs, DEVICES_SECTIONS } from "@/components/ui/account-nav";
import { useAccountChrome } from "@/components/ui/use-account-chrome";
import { DEMO_DEVICES } from "@/lib/demo-data";
import AgentSessions, { consumeApprovalLink } from "./agent-sessions";
import SupportSessions from "./support-sessions";
import AgentsReadiness from "./agents-readiness";
import SecretsCard from "./secrets-card";
import AgentsSection from "./agents-section";
import AddDevice, { type AddChoice } from "./add-device";
import { PC_ONLY_NOTE, ROLE_NOUN, UNLOCK_APPROVED, UNLOCK_HELD_NOTE, UNLOCK_NEEDS_PASSKEY, connectionStatus, deviceRoleLine, fingerprintChangedLine, type RemoteRole } from "./remote-copy";
import { sendWithStepUp } from "../passkey-client";

// Where the apps are published (a public repository; the source repository is private). The page
// links to it rather than fetching it: connect-src is 'self', and a download list that is always
// the releases page cannot go stale.
const RELEASES_URL = "https://github.com/skyflyt/appbridge-releases/releases";

// GET /api/appbridge/v1/account/devices?v=2: v1 plus unlockHeld (S5) and fingerprintChangedAt (S6) on every device.
interface RemoteDevice { id: string; role: RemoteRole; label: string | null; relayEnabled: boolean; enabled: boolean; connectorSpkiSha256: string; createdAt: string; revokedAt: string | null; routePublishedAt?: string | null; accountPairing?: boolean;
  unlockHeld?: boolean; fingerprintChangedAt?: string | null; }
interface DevicesReply { rollout: boolean; entitled: boolean; devices: RemoteDevice[]; }
interface Connection { hostDeviceId: string; remoteDeviceId: string; at: string; }
// GET /api/appbridge/v1/billing/status (docs/remote-paid-tier.md). null = billing isn't offered here.
interface BillingStatus { plan: "none" | "remote"; status: string | null; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; source: "admin" | "subscription" | null; }
// A subscription the owner can still manage in Stripe's portal (fix a card, cancel, see invoices).
const MANAGEABLE = new Set(["active", "trialing", "past_due", "unpaid", "paused"]);
const STRIPE_PAGE = /^https:\/\/(checkout|billing)\.stripe\.com\//;

const csrf = () => (typeof document !== "undefined" ? (document.cookie.match(/(?:^|; )bc_csrf=([^;]+)/)?.[1] ?? "") : "");
const mutate = (path: string, method: "POST" | "DELETE", body?: unknown) =>
  fetch(path, { method, credentials: "include", headers: { "content-type": "application/json", "x-bc-csrf": csrf() }, body: body === undefined ? undefined : JSON.stringify(body) });

function ago(iso: string): string {
  const secs = (Date.now() - new Date(iso).getTime()) / 1000;
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return new Date(iso).toLocaleString();
}
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");
const deviceName = (d: RemoteDevice | undefined, fallback: string) => d?.label || (d ? `${ROLE_NOUN[d.role]} ${d.id.slice(0, 6)}` : fallback);

/** `?add=` → the Add flow's path. */
const ADD_PARAM: Record<string, AddChoice> = { agent: "agent", pc: "host", host: "host", phone: "remote", laptop: "remote", remote: "remote" };

/** The plan: what the account has, and the one Stripe action that fits (subscribe or manage). */
function PlanCard({ billing, busy, message, demo, onOpen }: { billing: BillingStatus; busy: string; message: string; demo: boolean; onOpen: (kind: "checkout" | "portal") => void }) {
  const manageable = !!billing.status && MANAGEABLE.has(billing.status);
  const troubled = billing.status === "past_due" || billing.status === "unpaid";
  let line: string;
  if (billing.source === "admin") line = "Remote is included with your account.";
  else if (billing.source === "subscription") {
    line = billing.cancelAtPeriodEnd ? `Back Channel Remote subscription. Cancelled; access ends ${day(billing.currentPeriodEnd)}.`
      : billing.status === "trialing" ? `Back Channel Remote subscription. Trial ends ${day(billing.currentPeriodEnd)}.`
      : `Back Channel Remote subscription. Renews ${day(billing.currentPeriodEnd)}.`;
  } else if (troubled) line = "Your last payment didn't go through, so remote access is paused. Update your payment method to turn it back on.";
  else line = "Subscribe to Back Channel Remote to reach your PCs through the relay when you're away from home. Cancel any time.";
  return (
    <div className="ds-card" id="plan">
      <div className="ds-cardh">Plan</div>
      <p className="ds-cardsub" style={{ margin: 0 }}>{line}</p>
      {billing.source === "subscription" && troubled && (
        <p className="ds-fine" style={{ margin: "8px 0 0" }}>Your last payment didn&apos;t go through. Update your payment method within a few days to keep remote access.</p>
      )}
      {(billing.plan === "none" || manageable) && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
        {billing.plan === "none" && !manageable && (
          <button className="ds-btn" disabled={demo || !!busy} onClick={() => onOpen("checkout")}>Subscribe to Remote</button>
        )}
        {manageable && (
          <button className={billing.plan === "none" ? "ds-btn" : "ds-btn ghost"} disabled={demo || !!busy} onClick={() => onOpen("portal")}>Manage subscription</button>
        )}
      </div>}
      {message && <p className="ds-fine" style={{ marginTop: 12 }} aria-live="polite">{message}</p>}
    </div>
  );
}

/** PCs, or Phones and laptops: the connected devices of one role, each with Revoke. */
function DeviceList({ id, title, sub, devices, revokedCount, empty, busy, demo, onRevoke, onApprove, note, guide, warn }: {
  id: string; title: string; sub: string; devices: RemoteDevice[]; revokedCount: number; empty: string; busy: string; demo: boolean; onRevoke: (d: RemoteDevice) => void; note?: string;
  /** S5: approve unlock for a held device (a passkey step-up). */
  onApprove?: (d: RemoteDevice) => void;
  guide?: (device: RemoteDevice) => { next: string; ready: boolean; lastAttempt?: string };
  /** A plain warning above the rows (D1: PCs nothing is registered to reach). */
  warn?: string;
}) {
  return (
    <div className="ds-card" id={id}>
      <div className="ds-cardh">{title}{devices.length ? ` (${devices.length})` : ""}</div>
      <p className="ds-cardsub">{sub}</p>
      {note && <p className="ds-fine" style={{ margin: "0 0 10px" }}>{note}</p>}
      {warn && <p className="ds-call warn" role="status" style={{ margin: "0 0 10px", padding: "8px 12px", fontSize: 13 }}>{warn}</p>}
      {devices.length === 0 && <p className="ds-cardsub" style={{ margin: 0 }}>{empty}</p>}
      {devices.map((d) => {
        const details = guide?.(d);
        return (
          <div key={d.id} className="ds-item" style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
              <div className="ds-iname">{deviceName(d, "")}</div>
              <div className="ds-imeta">{deviceRoleLine(d.role, d.relayEnabled)} · registered <time dateTime={d.createdAt} title={new Date(d.createdAt).toLocaleString()}>{ago(d.createdAt)}</time></div>
              {d.unlockHeld && <p className="ds-call warn" role="status" style={{ margin: "8px 0 0", padding: "8px 12px", fontSize: 13 }}>{UNLOCK_HELD_NOTE}</p>}
              {d.fingerprintChangedAt && <p className="ds-call warn" role="status" style={{ margin: "8px 0 0", padding: "8px 12px", fontSize: 13 }}>{fingerprintChangedLine(new Date(d.fingerprintChangedAt).toLocaleString())}</p>}
              {/* The PC's "what next" line, always shown (D1): a PC that can't be reached says why, first thing. */}
              {details && <div style={{ marginTop: 8 }} aria-label={`What next for ${deviceName(d, "this PC")}`}>
                <p className={details.ready ? "ds-cardsub" : "ds-call warn"} style={details.ready ? { margin: "6px 0" } : { margin: "6px 0", padding: "8px 12px", fontSize: 13 }}>
                  <strong>{details.ready ? "Ready. " : "Not reachable yet. "}</strong>{details.next}
                </p>
                {details.lastAttempt && <p className="ds-fine">{details.lastAttempt}</p>}
              </div>}
            </div>
            {d.unlockHeld && onApprove && <button className="ds-btn" disabled={demo || !!busy} aria-label={`Approve ${deviceName(d, "device")}`} onClick={() => onApprove(d)}>Approve</button>}
            <button className="ds-btn danger" disabled={demo || !!busy} aria-label={`Revoke ${deviceName(d, "device")}`} onClick={() => onRevoke(d)}>Revoke</button>
          </div>
        );
      })}
      {revokedCount > 0 && <p className="ds-fine" style={{ marginTop: 12 }}>{revokedCount} revoked {revokedCount === 1 ? "device" : "devices"} hidden.</p>}
    </div>
  );
}

export default function DevicesPage() {
  const [state, setState] = useState<"loading" | "unauth" | "ready" | "error">("loading");
  const [demo, setDemo] = useState(false);
  const [data, setData] = useState<DevicesReply | null>(null);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [missingLink, setMissingLink] = useState(false);
  const loadVersion = useRef(0);
  const billingVersion = useRef(0);
  const approval = useRef<Promise<void> | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [billing, setBilling] = useState<BillingStatus | null>(null);
  const [billingMessage, setBillingMessage] = useState("");
  // The Add flow, and the Agents section's connect form it hands off to.
  const [addOpen, setAddOpen] = useState(false);
  const [addChoice, setAddChoice] = useState<AddChoice | null>(null);
  // The shared chrome: who's signed in, the Admin tab for the owner, and the "waiting on you" count.
  const chrome = useAccountChrome({ demo });
  const tabs = accountShellTabs(chrome.owner);
  // The jump list shows only the cards that actually rendered: several hide themselves (no billing, support
  // unavailable, signed out), and a link to a card that isn't there is worse than no link.
  const cardsRef = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState<string[]>([]);
  useEffect(() => {
    const root = cardsRef.current;
    if (!root) return;
    const scan = () => setPresent((prev) => {
      const next = DEVICES_SECTIONS.filter((s) => root.querySelector(`#${s.id}`)).map((s) => s.id);
      return next.join() === prev.join() ? prev : next;
    });
    scan();
    const mo = new MutationObserver(scan);
    mo.observe(root, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [state]);

  // Billing is optional: when it isn't configured the status route answers 503 and the plan card hides.
  const loadBilling = useCallback(async (): Promise<BillingStatus | null> => {
    const version = ++billingVersion.current;
    try {
      const r = await fetch("/api/appbridge/v1/billing/status", { credentials: "include" });
      const b: BillingStatus | null = r.ok ? await r.json() : null;
      if (version === billingVersion.current) setBilling(b);
      return b;
    } catch { if (version === billingVersion.current) setBilling(null); return null; }
  }, []);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      // Remounts and refreshes must wait for the same one-time sign-in exchange.
      approval.current ??= consumeApprovalLink();
      await approval.current;
      if (version !== loadVersion.current) return;
      const r = await fetch("/api/appbridge/v1/account/devices?v=2", { credentials: "include" });
      if (version !== loadVersion.current) return;
      if (r.status === 401) {
        ++billingVersion.current;
        setHistoryError(false);
        // Non-production only: a signed-out visit shows the fixture, like the dashboard's demo mode, so the page
        // can be reviewed without a database. Production always shows the signed-out card.
        if (process.env.NODE_ENV !== "production") { setDemo(true); setData(DEMO_DEVICES.devices); setConnections(DEMO_DEVICES.connections); setBilling(DEMO_DEVICES.billing); setState("ready"); return; }
        setState("unauth"); return;
      }
      if (!r.ok) { setState("error"); return; }
      const devices: DevicesReply = await r.json();
      if (version !== loadVersion.current) return;
      setDemo(false); setData(devices); setState("ready");
      setHistoryError(false); setConnections(null);
      void loadBilling();
      try {
        const c = await fetch("/api/appbridge/v1/account/connections", { credentials: "include" });
        if (!c.ok) throw new Error("Connection history unavailable");
        const history = await c.json();
        if (!Array.isArray(history.connections)) throw new Error("Invalid connection history");
        if (version === loadVersion.current) setConnections(history.connections);
      } catch { if (version === loadVersion.current) setHistoryError(true); }
    } catch { if (version === loadVersion.current) setState("error"); }
  }, [loadBilling]);

  useEffect(() => { void load(); return () => { ++loadVersion.current; ++billingVersion.current; }; }, [load]);

  // Deep links: ?add= opens the Add flow on a path; #agents (and the cards' ids) scroll into view once rendered.
  useEffect(() => {
    const add = new URLSearchParams(window.location.search).get("add");
    if (add) { setAddOpen(true); setAddChoice(ADD_PARAM[add] ?? null); }
  }, []);
  useEffect(() => {
    const root = cardsRef.current;
    if (state !== "ready" || !root) return;
    let observer: MutationObserver | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => { observer?.disconnect(); clearTimeout(timer); };
    const reveal = () => {
      stop(); setMissingLink(false);
      const id = window.location.hash.slice(1);
      if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return;
      const request = /^(agent-session-|secret-request-|support-)/.test(id) && id !== "support-sessions";
      const find = () => {
        const el = document.getElementById(id);
        if (!el || !root.contains(el)) return false;
        stop();
        if (request) { el.tabIndex = -1; el.focus({ preventScroll: true }); }
        el.scrollIntoView({ block: request ? "center" : "start" });
        return true;
      };
      if (find()) return;
      observer = new MutationObserver(find);
      observer.observe(root, { childList: true, subtree: true });
      timer = setTimeout(() => { stop(); if (request) setMissingLink(true); }, 12000);
    };
    reveal(); window.addEventListener("hashchange", reveal);
    return () => { stop(); window.removeEventListener("hashchange", reveal); };
  }, [state]);

  // Back from Stripe Checkout: the subscription arrives by webhook, usually within seconds.
  useEffect(() => {
    const result = new URLSearchParams(window.location.search).get("billing");
    if (!result) return;
    window.history.replaceState(null, "", window.location.pathname);
    if (result === "cancel") { setBillingMessage("Checkout cancelled. You haven't been charged."); return; }
    if (result !== "success") return;
    setBillingMessage("Thanks! Your subscription is being confirmed…");
    let tries = 0; let stopped = false;
    const poll = async () => {
      if (stopped) return;
      const b = await loadBilling();
      if (stopped) return;
      if (b?.source === "subscription") { setBillingMessage("You're subscribed. Remote access is on."); load(); return; }
      if (++tries < 10) setTimeout(poll, 2000);
      else setBillingMessage("Payment received. It can take a minute to show here; refresh if it doesn't.");
    };
    poll();
    return () => { stopped = true; };
  }, [loadBilling, load]);

  async function openStripe(kind: "checkout" | "portal") {
    setBusy(kind); setBillingMessage("");
    try {
      const r = await mutate(`/api/appbridge/v1/billing/${kind}`, "POST");
      const j = await r.json().catch(() => ({}));
      if (r.ok && typeof j.url === "string" && STRIPE_PAGE.test(j.url)) { window.location.assign(j.url); return; }
      setBillingMessage(
        j.error === "already_subscribed" ? "You already have a subscription. Use Manage subscription."
          : j.error === "email_unverified" ? "Verify your email first."
          : j.error === "rate_limited" ? "Too many attempts. Try again later."
          : j.error === "billing_unavailable" ? "Subscriptions aren't available right now."
          : "Couldn't reach the payment page. Try again.");
    } catch { setBillingMessage("Couldn't reach the payment page. Try again."); }
    setBusy("");
  }

  async function revoke(d: RemoteDevice) {
    const effect = d.role === "host" ? "Phones and laptops will lose relay access to this PC." : "This device will lose relay access to your PCs.";
    if (demo || !window.confirm(`Revoke ${deviceName(d, "this device")}? ${effect} Local network pairings still work.`)) return;
    setBusy(d.id);
    try {
      const r = await mutate(`/api/appbridge/v1/account/devices/${encodeURIComponent(d.id)}`, "DELETE");
      if (!r.ok) throw new Error("Revoke failed");
      setMessage(`${deviceName(d, "Device")} revoked.`);
      await load();
    } catch { setMessage("Couldn't confirm revocation. Check the device list and try again."); }
    finally { setBusy(""); }
  }

  // S5: approve a held device here, with the passkey step-up (approve_unlock, for exactly this device).
  async function approveUnlock(d: RemoteDevice) {
    if (demo || !window.confirm(`Approve ${deviceName(d, "this device")}? It can then unlock your PCs. Approve it only if you just added it yourself.`)) return;
    setBusy(d.id);
    try {
      const r = await sendWithStepUp("approve_unlock", d.id, (h) => fetch(`/api/appbridge/v1/account/devices/${encodeURIComponent(d.id)}/approve-unlock`, {
        method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-bc-csrf": csrf(), ...h }, body: "{}",
      }));
      if (r.ok) { setMessage(UNLOCK_APPROVED(deviceName(d, "The device"))); await load(); }
      else setMessage(r.needsPasskey || r.body.error === "step_up_off" ? UNLOCK_NEEDS_PASSKEY : (r.message ?? "Couldn't approve it. Try again."));
    } finally { setBusy(""); }
  }

  const byId = new Map((data?.devices ?? []).map((d) => [d.id, d]));
  const live = (data?.devices ?? []).filter((d) => !d.revokedAt);
  const pcs = live.filter((d) => d.role === "host");
  const phones = live.filter((d) => d.role === "remote");
  const latest = new Map<string, Connection>();
  for (const attempt of connections ?? []) {
    if (!latest.has(attempt.hostDeviceId)) latest.set(attempt.hostDeviceId, attempt);
  }
  const hasRemote = phones.some(d => d.enabled);
  const revokedPcs = (data?.devices ?? []).filter((d) => d.revokedAt && d.role === "host").length;
  const revokedPhones = (data?.devices ?? []).filter((d) => d.revokedAt && d.role === "remote").length;
  const access = !data ? "" : !data.rollout ? "Remote access through the relay is switched off for now."
    : !data.entitled ? (billing
      ? "Reaching a PC away from home needs a Back Channel Remote subscription (see Plan below). Connecting devices works now; the relay opens once you subscribe."
      : "Your account isn't enabled for remote access yet. Connecting devices works; the relay opens once it is enabled.")
    : "Remote access is enabled for your account.";

  return (
    <AppShell tabs={tabs} activeTab="devices" userLabel={chrome.userLabel} owner={chrome.owner} waiting={chrome.waiting} signedOut={state === "unauth"}
      userTitle={chrome.handle ? `${chrome.displayName || chrome.handle} (${chrome.handle})` : undefined} demoBanner={demo ? (
      <div className="ds-demo-banner">Previewing with <strong>demo data</strong> — sign in (needs a local DB) for your real account. Actions are disabled.</div>
    ) : undefined}>
      <div className="ds-wrap">
        <h1 className="ds-h1">Devices</h1>
        <p className="ds-sub">Your agents, the PCs they and your phone can reach, and the phones and laptops you reach from. Everything stays end-to-end encrypted: the relay cannot see your screen or typing.</p>

        {state === "ready" && missingLink && <p className="ds-fine" role="status">Couldn&apos;t locate that request. Check the current requests below or <a href="/account#approvals">return to Home</a>.</p>}
        {state === "loading" && <div className="ds-card"><div className="ds-skel" style={{ width: 260, height: 16 }} /></div>}
        {state === "unauth" && (
          <div className="ds-card">
            <p style={{ margin: "0 0 14px", lineHeight: 1.6 }}>You&apos;re signed out, or your sign-in link expired.</p>
            <a className="ds-btn" style={{ textDecoration: "none", display: "inline-block" }} href="/login">Sign in</a>
          </div>
        )}
        {state === "error" && <div className="ds-card"><p className="ds-fine" role="status">Couldn&apos;t load your devices.</p><button className="ds-btn ghost" onClick={() => { setState("loading"); void load(); }}>Retry</button></div>}

        {state === "ready" && data && present.length > 2 && (
          <nav className="ds-jump" aria-label="On this page">
            {DEVICES_SECTIONS.filter((s) => present.includes(s.id)).map((s) => (
              <a key={s.id} href={`#${s.id}`}>{s.label}</a>
            ))}
          </nav>
        )}

        {state === "ready" && data && (
          <div style={{ display: "grid", gap: 16 }} ref={cardsRef}>
            <AddDevice demo={demo} open={addOpen} choice={addChoice} onOpen={setAddOpen} onChoice={(c) => { setAddChoice(c); if (c === "agent") setTimeout(() => document.getElementById("connect-agent")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }} />

            <AgentsSection demo={demo} connectOpen={addChoice === "agent"} onConnectOpenChange={(open) => { if (open) { setAddOpen(true); setAddChoice("agent"); } else setAddChoice((c) => (c === "agent" ? null : c)); }} />

            <DeviceList id="pcs" title="PCs" devices={pcs} revokedCount={revokedPcs} busy={busy} demo={demo} onRevoke={revoke}
              guide={pc => {
                const attempt = latest.get(pc.id);
                return { ...connectionStatus(pc, data, hasRemote), lastAttempt: attempt &&
                  `Last relay attempt from ${deviceName(byId.get(attempt.remoteDeviceId), "a removed device")} · ${ago(attempt.at)}` };
              }}
              sub="Computers registered to your account. Each one says whether your phones and laptops can reach it, and if not, what to do next."
              warn={pcs.length > 0 && !hasRemote ? PC_ONLY_NOTE : undefined}
              empty="No PCs connected yet. Add → A PC gives you the code to type there."
              note={access} />

            <DeviceList id="phones" title="Phones and laptops" devices={phones} revokedCount={revokedPhones} busy={busy} demo={demo} onRevoke={revoke} onApprove={approveUnlock}
              sub="Devices running Back Channel on your phone, or the client on a laptop, that reach your PCs. Your phone is also where you approve things."
              empty="No phones or laptops connected yet. Add → A phone or laptop gives you the code to type there." />
            {message && <p className="ds-fine" style={{ margin: "-6px 0 0" }} aria-live="polite">{message}</p>}

            <AgentSessions />

            <SecretsCard />

            <AgentsReadiness />

            <SupportSessions />

            {billing && <PlanCard demo={demo} billing={billing} busy={busy} message={billingMessage} onOpen={openStripe} />}

            <div className="ds-card" id="get-apps">
              <div className="ds-cardh">Get the apps</div>
              <p className="ds-cardsub">Install Back Channel on the PC you want to reach, and on the phone or laptop you&apos;ll reach it from. Each release lists what it runs on and how to install it. These are early pilot builds.</p>
              <a className="ds-btn ghost" style={{ textDecoration: "none", display: "inline-block" }} href={RELEASES_URL} target="_blank" rel="noopener noreferrer">Downloads and release notes</a>
              <p className="ds-fine" style={{ margin: "10px 0 0" }}>Opens the releases page on GitHub in a new tab.</p>
            </div>

            <div className="ds-card" id="connections">
              <div className="ds-cardh">Connection attempts in the last 7 days</div>
              <p className="ds-cardsub">Which device was let through the relay to which PC, and when. Each entry is an attempt: it is recorded when the connection is allowed, so one that then failed to connect still appears. Nothing else is recorded, and entries are deleted after 7 days.</p>
              {historyError && <p className="ds-fine" role="status">Connection history is unavailable. <button className="ds-btn ghost" onClick={() => void load()}>Retry</button></p>}
              {!historyError && connections === null && <p className="ds-fine" role="status">Loading connection history…</p>}
              {connections?.length === 0 && <p className="ds-fine" style={{ margin: 0 }}>No relayed connection attempts in the last 7 days.</p>}
              {connections?.map((c, i) => (
                <div key={`${c.at}-${i}`} className="ds-item">
                  <div className="ds-iname">{deviceName(byId.get(c.remoteDeviceId), "A removed device")} → {deviceName(byId.get(c.hostDeviceId), "a removed PC")}</div>
                  <div className="ds-imeta">{ago(c.at)}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
