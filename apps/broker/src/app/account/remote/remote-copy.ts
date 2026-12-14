/**
 * The words the Devices page uses for a device's role (docs/appbridge-remote-access.md § Two roles).
 *
 * A registered device is one of two things, and the two are easy to mix up: a `host` is a PC you want to
 * reach, and a `remote` is the phone or laptop you reach it from. On 2026-10-23 a laptop that was meant
 * to be reached was registered with the "phone or laptop" code, so it became a remote and never
 * published a route. Since 2026-10-31 the code itself has no role (the app it is typed into decides), so
 * that trap is gone; the role words stay for the where-to-type lines and for "Your devices", phrased by
 * direction ("you want to reach" / "you reach from"). Pure strings, no React: the route tests import this
 * directly.
 */

export type RemoteRole = "host" | "remote";

/**
 * The three answers to "What are you adding?" on the Devices page (docs/web-ia.md), in the order shown: the agent
 * first, then the PC, since that is the device people set up first.
 */
export const ADD_CHOICE: Readonly<Record<"agent" | RemoteRole, string>> = Object.freeze({
  agent: "An agent",
  host: "A PC",
  remote: "A phone or laptop",
});

/** The code button on each device path. One code serves any device, so the button says just that. */
export const CODE_BUTTON: Readonly<Record<RemoteRole, string>> = Object.freeze({
  host: "Get a code",
  remote: "Get a code",
});

/** What the person said they are adding, read with "For a …" on the page (the code itself has no role). */
export const CODE_FOR: Readonly<Record<RemoteRole, string>> = Object.freeze({
  host: "PC you want to reach",
  remote: "phone or laptop you reach from",
});

/** The sentence that makes the role-less code plain, shown under every minted code. */
export const ANY_CODE_NOTE = "The same code works on any device: the app you type it into decides whether the device is reached or reaches.";

/**
 * Where to type the code, per role: the PC's owner console, or the phone's and the Windows client's own
 * dialog. Each direction is app → page → control, with the labels those apps show in their current
 * releases (docs/vocabulary.md § Cross-app directions). The phone line names Android 1.1.10.0's Settings.
 */
export const WHERE_TO_ENTER: Readonly<Record<RemoteRole, string>> = Object.freeze({
  host: "On Windows, open Back Channel on your PC → Account → Connect this PC. On a Mac, choose Register this Mac.",
  remote: "On a phone: Back Channel Remote → Settings → Back Channel account → Register this phone. On a laptop you reach from: Back Channel Remote client → Internet access… → Register as a remote.",
});

/** The one line under "What are you adding?", built from the two role lines so they cannot drift apart. */
export const ADD_DEVICE_HINT = `Get a one-time code, then enter it on the device. ${WHERE_TO_ENTER.host} ${WHERE_TO_ENTER.remote} Codes work once and expire after 10 minutes.`;

/**
 * The role line in "Your devices": the role, then what it does, plainly. A PC is reachable only while its
 * owner has Internet access switched on there, so that is said in the same breath.
 */
export function deviceRoleLine(role: RemoteRole, relayEnabled: boolean): string {
  if (role === "host") return relayEnabled ? "PC · relay on" : "PC · relay off";
  return "Phone or laptop · reaches your PCs";
}

/**
 * Said plainly when the account has PCs but nothing registered to reach them (D1). A PC's own registration only makes
 * it reachable: the owner console on a laptop never lists other PCs, and the Back Channel Remote client on that laptop
 * needs its own registration as a phone or laptop before it can see any. On 2026-12-14 that is why a healthy PC looked
 * invisible from the owner's other devices.
 */
export const PC_ONLY_NOTE = "None of your devices can see these PCs yet: every device on your account is registered as a PC, and a PC's registration only lets other devices reach it. To reach your PCs, register the phone or laptop you connect from: Add → A phone or laptop. On a laptop that is also one of your PCs, that is a second registration, in the Back Channel Remote client (Internet access… → Register as a remote).";

/** What the owner can check from here. Registration and a published route are configuration, not a live probe. */
export function connectionGuide(pc: { enabled: boolean; relayEnabled: boolean; routePublishedAt?: string | null; accountPairing?: boolean },
  account: { rollout: boolean; entitled: boolean }, hasRemote: boolean): string {
  return connectionStatus(pc, account, hasRemote).next;
}

/**
 * The PC's "what next" line, and whether nothing on the account side stands in the way (ready). Shown on every PC row,
 * not folded away (D1): a PC that can't be reached says why, first thing, in the order the checks apply.
 */
export function connectionStatus(pc: { enabled: boolean; relayEnabled: boolean; routePublishedAt?: string | null; accountPairing?: boolean },
  account: { rollout: boolean; entitled: boolean }, hasRemote: boolean): { ready: boolean; next: string } {
  const step = (next: string) => ({ ready: false, next });
  if (!pc.enabled) return step("This registration is disabled. Check the account connection on the PC.");
  if (!account.rollout) return step("The relay is switched off for this service. You can still use a local pairing on the same network.");
  if (!account.entitled) return step("Remote access is not enabled for this account. Check the account plan before trying away from home.");
  if (!pc.relayEnabled) return step("To use this PC away from home, turn on Reachable from anywhere on its Account page. On a Mac, turn on Allow internet access through the relay.");
  if (pc.routePublishedAt === undefined) return step("Open the host app on the PC to check its connection settings.");
  if (!pc.routePublishedAt) return step("The PC has not published a connection route yet. Open its host app and check the listener and relay status.");
  if (!hasRemote) return step("No device can see this PC yet: your account has no phone or laptop registered to reach it. Use Add → A phone or laptop on the device you want to connect from.");
  if (pc.accountPairing === false) return { ready: true, next: "New devices need a pairing code from this PC. Already paired devices can open it from their PC list." };
  return { ready: true, next: "On your phone or laptop, open the PC list and choose this computer. On first contact, compare its fingerprint with the one shown on the PC." };
}

/** The fallback name of an unlabelled device, by role. */
export const ROLE_NOUN: Readonly<Record<RemoteRole, string>> = Object.freeze({ host: "PC", remote: "Phone or laptop" });

// ── Unlock held until approved (S5) and pin history (S6) ────────────────────

/** A phone or laptop that signed in through the app and can't unlock PCs until approved. */
export const UNLOCK_HELD_NOTE = "Waiting for approval: this device was added by signing in, and it can't unlock your PCs until you approve it here (with your passkey) or from a phone or laptop you already use.";
/** What the approve button says it did, or why it couldn't. */
export const UNLOCK_APPROVED = (name: string) => `${name} can unlock your PCs now.`;
export const UNLOCK_NEEDS_PASSKEY = "Approving a device here needs a passkey on your account. Add one under Passkeys in your settings, or approve it from a phone or laptop you already use.";
/** A PC whose identity fingerprint changed: phones that pinned the old one will ask before trusting it again. */
export const fingerprintChangedLine = (when: string) =>
  `Fingerprint changed on ${when}. If you didn't reinstall Back Channel on this PC or reset its identity then, revoke it and check the PC.`;

// ── Worker keys (same-account access S3) ─────────────────────────────────────

/** The name a worker code gives the key it mints, until the person renames it. */
export const WORKER_DEFAULT_NAME = "PC worker";
/** Why an older worker shows "Re-issue needed": its key is a full key, which could sign in to the dashboard as you. */
export const REISSUE_NOTE = "This PC's worker has a full key, which could sign in to your dashboard as you. Re-issue it as a worker key: get a code with Re-issue, then run install-dispatch-worker.ps1 again on that PC and enter the code. The old key is revoked once the new one works.";
/** The steps that go with a new worker code. The code is typed into the installer on the PC, never into a chat. */
export const WORKER_CONNECT_STEPS = (code: string) =>
  `On the PC: run install-dispatch-worker.ps1 from the worker bundle in PowerShell, and when it asks, enter ${code}\nThe worker gets a worker key: it runs your agents' work on that PC and can't sign in to your dashboard.`;
/** The steps that go with a re-issue code. */
export const WORKER_REISSUE_STEPS = (code: string) =>
  `On that PC: run install-dispatch-worker.ps1 again in PowerShell, and when it asks for a worker code, enter ${code}\nThe worker swaps in a worker key and revokes its old full key. Its agent id changes, so a PC that pinned the old id trusts it again.`;
/** A worker on a PC (it reports readiness or is enrolled for Dispatch) whose key is still full. */
export function needsReissue(agent: { id: string; scope?: string | null }, workerIds: ReadonlySet<string>): boolean {
  return agent.scope === "full" && workerIds.has(agent.id);
}
