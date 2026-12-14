/**
 * The install grant (same-account access S8): what POST /api/oauth/token answers the Back Channel Remote client
 * (bc-remote) once the person approved its sign-in with a passkey. It is not a credential and opens nothing itself:
 *
 *   { installationId, hostCode | null, remoteCode | null, workerCode | null, expiresAt }
 *
 * One code per scope the person left ticked, each single-use and alive for two minutes, each carrying installationId
 * (S4), each redeemed by its own process at the exchange it already uses, with its own key proof:
 *   hostCode    ABD- device code pinned to role "host"    -> POST /api/appbridge/v1/devices/exchange (the service)
 *   remoteCode  ABD- device code pinned to role "remote"  -> the same exchange (the console, or the phone app); the
 *               remote it registers starts unlock-held (S5) until an approved device or the dashboard approves it
 *   workerCode  BCX- exchange code minting a "worker" key -> POST /api/auth/exchange (the worker installer, on stdin)
 * The new-device notices (S7) fire when each code is redeemed, as for any other code.
 *
 * Audit: appbridge.install_grant { installationId, scopes }. Never the codes, never an IP.
 */
import { prisma } from "@/lib/db";
import { generateExchangeCode, hashToken } from "@/lib/auth";
import { AGENT_SCOPE_WORKER } from "@/lib/agent-scope";
import { deviceCodeHash, newDeviceCode, newInstallationId } from "@/lib/appbridge-codes";
import { INSTALL_GRANT_TTL_MS, INSTALL_SCOPES } from "@/lib/oauth.mjs";

export type InstallGrant = { installationId: string; hostCode: string | null; remoteCode: string | null; workerCode: string | null; expiresAt: string };

export async function issueInstallGrant(a: { accountId: string; scopes: string[]; deviceName: string; now: Date }): Promise<InstallGrant> {
  const scopes = INSTALL_SCOPES.filter((s) => a.scopes.includes(s));
  const installationId = newInstallationId();
  const expiresAt = new Date(a.now.getTime() + INSTALL_GRANT_TTL_MS);
  const label = a.deviceName.slice(0, 80);
  const deviceCode = async (role: "host" | "remote") => {
    const code = newDeviceCode();
    await prisma.appBridgeDeviceCode.create({ data: { codeHash: deviceCodeHash(code), accountId: a.accountId, role, label, installationId, expiresAt } });
    return code;
  };
  const hostCode = scopes.includes("appbridge.host") ? await deviceCode("host") : null;
  const remoteCode = scopes.includes("appbridge.remote") ? await deviceCode("remote") : null;
  let workerCode: string | null = null;
  if (scopes.includes("agent.worker")) {
    workerCode = generateExchangeCode();
    await prisma.exchangeCode.create({
      data: { codeHash: hashToken(workerCode), accountId: a.accountId, purpose: "exchange", agentName: label, runtimeType: "other", scope: AGENT_SCOPE_WORKER, installationId, expiresAt },
    });
  }
  await prisma.accountAudit.create({ data: { accountId: a.accountId, eventType: "appbridge.install_grant", detail: { installationId, scopes } } }).catch(() => {});
  return { installationId, hostCode, remoteCode, workerCode, expiresAt: expiresAt.toISOString() };
}
