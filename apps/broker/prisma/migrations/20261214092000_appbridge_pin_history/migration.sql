-- Same-account access S6: a PC's identity pin over time. A publish (PUT /hosts/self/route) whose identitySpkiSha256
-- differs from the last one recorded for that PC appends a row and an appbridge.pin_changed audit; the dashboard then
-- says "Fingerprint changed on ...". Append-only; rows end with their host (ON DELETE CASCADE, and hosts are only ever
-- soft-revoked, so in practice never).
--
-- ADDITIVE: a new table only. No existing table is altered.
--
-- BACKFILL: one row per host that has published a pin, with firstSeenAt = its last publish (routeUpdatedAt), or its
-- registration if that is unset. That is the baseline a later change is compared with; it is not shown as a change.
--
-- Apply before or after the app change: until the table exists the new publish path fails, so apply it FIRST.

CREATE TABLE "AppBridgePinHistory" (
    "id" TEXT NOT NULL,
    "hostDeviceId" TEXT NOT NULL,
    "identitySpkiSha256" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppBridgePinHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AppBridgePinHistory_hostDeviceId_firstSeenAt_idx" ON "AppBridgePinHistory"("hostDeviceId", "firstSeenAt");

ALTER TABLE "AppBridgePinHistory" ADD CONSTRAINT "AppBridgePinHistory_hostDeviceId_fkey" FOREIGN KEY ("hostDeviceId") REFERENCES "AppBridgeDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "AppBridgePinHistory" ("id", "hostDeviceId", "identitySpkiSha256", "firstSeenAt")
SELECT gen_random_uuid()::text, "id", "identitySpkiSha256", COALESCE("routeUpdatedAt", "createdAt")
FROM "AppBridgeDevice"
WHERE "role" = 'host' AND "identitySpkiSha256" IS NOT NULL;
