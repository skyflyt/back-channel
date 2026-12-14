-- Same-account access S4 and S5: the app installation a device belongs to, and unlock held until approved.
--
-- AppBridgeDevice.installationId and AppBridgeDeviceCode.installationId: a nullable 22-char id. A device code that
-- carries one passes it to the device it registers. A PC's block (a withdrawn pairing) on any remote of an
-- installation then holds for every remote of that installation at that PC (revokedThere / enrol_revoked), so a
-- re-registered revoked installation stays revoked there. Null for every row today: nothing mints a code with one
-- until the install grant (S8) does.
--
-- AppBridgeDevice.unlockApprovedAt: when unlock was approved for this device (ruling 2). Null is held: a remote
-- registered by an install grant is everything but unlock at an account-enrolled PC until a device already approved,
-- or the dashboard with a passkey, approves it.
--
-- BACKFILL: every existing device gets unlockApprovedAt = createdAt, so remotes registered by code before this keep
-- their 2026-10-23 default (unlock with the confirmed grant) and nothing anyone uses today becomes held. New code
-- sets it at registration for every device not registered by an install grant.
--
-- ADDITIVE: three nullable columns and one index; the only rows touched are the backfill's. Apply BEFORE deploying the
-- app change (Prisma selects every scalar column); the old code ignores the columns. Rollback: drop the columns after
-- rolling the app back; a held device under old code is simply not held.

ALTER TABLE "AppBridgeDevice" ADD COLUMN "installationId" TEXT,
ADD COLUMN "unlockApprovedAt" TIMESTAMP(3);

ALTER TABLE "AppBridgeDeviceCode" ADD COLUMN "installationId" TEXT;

UPDATE "AppBridgeDevice" SET "unlockApprovedAt" = "createdAt" WHERE "unlockApprovedAt" IS NULL;

CREATE INDEX "AppBridgeDevice_installationId_idx" ON "AppBridgeDevice"("installationId");
