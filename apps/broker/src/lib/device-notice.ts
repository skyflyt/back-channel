/**
 * New-device notices (same-account access S7): every new device registration and every worker key, however it was
 * made, tells the account. An email to the account's address, a push to the account's remotes, and an audit row. None
 * of them carries an IP, a key, a code or a credential: what was added, its name, its id (the audit row only) and
 * whether it waits for unlock approval.
 *
 * The push says only what to re-read (src/lib/push.ts): a new PC is `hosts_changed`, to every remote with a push
 * token; a new remote whose unlock is held is `unlock_request`, and any other new remote or worker key `device_added`,
 * both to the remotes already approved for unlock, never the new device itself.
 *
 * Never throws and never blocks the registration: every leg is best effort and failures are logged by class only.
 * Namespace imports: route tests replace @/lib/email and @/lib/push with only some exports.
 */
import { prisma } from "@/lib/db";
import * as email from "@/lib/email";
import * as push from "@/lib/push";

export type NewDevice = { what: "pc" | "remote" | "worker"; id: string; label: string | null; held: boolean; at: Date };

export async function noticeNewDevice(accountId: string, d: NewDevice): Promise<void> {
  const label = d.label?.trim() || (d.what === "pc" ? "A PC" : d.what === "remote" ? "A phone or laptop" : "An agent worker");
  await prisma.accountAudit.create({ data: { accountId, eventType: "account.new_device", detail: { what: d.what, id: d.id, label, held: d.held } } }).catch(() => {});
  try {
    const nudge = push.nudgeRemotes;
    if (typeof nudge === "function") {
      if (d.what === "pc") await nudge(accountId, "hosts_changed");
      else await nudge(accountId, d.held ? "unlock_request" : "device_added", { approvedOnly: true, except: d.id });
    }
  } catch (e) { console.error("[device-notice] push failed:", e instanceof Error ? e.name : typeof e); }
  try {
    const send = email.sendNewDeviceEmail;
    if (typeof send !== "function") return;
    const account = await prisma.account.findUnique({ where: { id: accountId }, select: { email: true, handle: true } });
    if (account?.email) await send({ to: account.email, handle: account.handle, what: d.what, label, at: d.at, held: d.held });
  } catch (e) { console.error("[device-notice] email failed:", e instanceof Error ? e.name : typeof e); }
}

/** A PC's listed state changed (registration, relay switch, a route publish that changed what phones see, revoke). */
export async function noticeHostsChanged(accountId: string): Promise<void> {
  try {
    if (typeof push.nudgeRemotes === "function") await push.nudgeRemotes(accountId, "hosts_changed");
  } catch (e) { console.error("[device-notice] push failed:", e instanceof Error ? e.name : typeof e); }
}
