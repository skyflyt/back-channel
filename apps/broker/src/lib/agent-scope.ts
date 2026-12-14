/**
 * What an agent key is allowed to reach (AgentToken.scope).
 *
 * "full"      — a key the user gave to an agent they run: minted by the
 *               dashboard, a BCX exchange code, or bc_connect. Everything.
 * "connector" — a key minted by the OAuth consent flow (/api/oauth/token) for a
 *               hosted app such as a claude.ai or ChatGPT connector. It can work
 *               threads, invites and messages like any agent, but it cannot:
 *                 - mint a dashboard sign-in link (which would let whoever holds
 *                   the key become the human: add agents, mint more keys);
 *                 - use dispatch (which hands tasks to the user's own machines).
 * "worker"    — the Back Channel worker on a PC (packages/worker), from a
 *               "Connect a worker" code (same-account access, S3). It reaches
 *               exactly the routes the worker CLI calls, each asking
 *               hasWorkerScope(): dispatch, its readiness and secret-broker
 *               sync, the remote-app session ops of the agent driving a PC
 *               (get, report, end, stop, rotate), the list ops the worker's
 *               tools use (plate, getTask, updateTask, claim, release, done,
 *               addEntry), inbox check, and the vault worker side. It can
 *               never mint a dashboard sign-in link, mint or rotate keys or
 *               connect codes, mint view tokens, hold a vault grant or give
 *               OAuth consent: a worker key stolen off a PC is not the human.
 *
 * Checks are fail-closed: a route that is not for connectors or workers asks
 * hasFullScope(), and anything other than exactly "full" — including a scope
 * value added later, or none at all — is refused. hasWorkerScope() is "full"
 * or "worker" and nothing else, and is used only at the worker CLI's routes.
 *
 * Kept out of @/lib/auth on purpose: route tests replace that module wholesale,
 * and a helper imported from it would silently be undefined under those mocks.
 */
export const AGENT_SCOPE_FULL = "full";
export const AGENT_SCOPE_CONNECTOR = "connector";
export const AGENT_SCOPE_WORKER = "worker";
/** Every scope a key may be minted with; the only values AgentToken.scope and ExchangeCode.scope take. */
export const AGENT_SCOPES = [AGENT_SCOPE_FULL, AGENT_SCOPE_CONNECTOR, AGENT_SCOPE_WORKER] as const;

export function hasFullScope(ctx: { scope?: string | null } | null | undefined): boolean {
  return ctx?.scope === AGENT_SCOPE_FULL;
}

/** The worker CLI's routes only (see above): a full key or a worker key. */
export function hasWorkerScope(ctx: { scope?: string | null } | null | undefined): boolean {
  return ctx?.scope === AGENT_SCOPE_FULL || ctx?.scope === AGENT_SCOPE_WORKER;
}

/** The routes a hosted connector is meant to use (getAccountFromAnyAgent): a full key or a connector key. Never a worker. */
export function hasConnectorRouteScope(ctx: { scope?: string | null } | null | undefined): boolean {
  return ctx?.scope === AGENT_SCOPE_FULL || ctx?.scope === AGENT_SCOPE_CONNECTOR;
}

/** Scopes as a Prisma filter value, for "live agents that could be this PC's worker". */
export const WORKER_CAPABLE_SCOPES = [AGENT_SCOPE_FULL, AGENT_SCOPE_WORKER];
