-- Same-account access S3: a "worker" scope for the Back Channel worker on a PC, and the exchange code that mints it.
-- A worker key reaches exactly the routes the worker CLI calls (src/lib/agent-scope.ts, hasWorkerScope) and can never
-- mint a dashboard sign-in link, keys or connect codes, view tokens, vault grants or OAuth consent.
--
-- PURELY ADDITIVE: one new NOT NULL column on ExchangeCode with a default, and one nullable column on AgentToken. No
-- existing column, index or row is changed. Every existing exchange code reads as 'full', exactly today's behaviour;
-- existing worker keys stay 'full' until each worker re-runs its connect (ruling 3), which swaps in a worker key and
-- revokes the old one through DELETE /api/agents/self.
--
-- ExchangeCode.scope   'full' (default) or 'worker': the scope of the AgentToken its redemption mints.
-- AgentToken.installationId and ExchangeCode.installationId   the app installation (S4), null for every key and code
--                      today; the install grant (S8) will set it, and a code passes it to the key it mints.
--
-- Order: apply this migration BEFORE deploying the app change (Prisma selects every scalar column). The old code
-- ignores both columns and its inserts take the defaults, so applying it first is safe.
--
-- Rollback: code from before this change refuses a 'worker' key everywhere except the connector routes
-- (hasFullScope is exactly 'full'), so worker keys fail closed under it. To be tidy, before rolling the app back:
--   UPDATE "AgentToken" SET "revokedAt" = now() WHERE "scope" = 'worker' AND "revokedAt" IS NULL;
-- (those workers then need a full key again from the dashboard). Then, if at all, drop the columns.

ALTER TABLE "AgentToken" ADD COLUMN "installationId" TEXT;

ALTER TABLE "ExchangeCode" ADD COLUMN "scope" TEXT NOT NULL DEFAULT 'full',
ADD COLUMN "installationId" TEXT;
