-- The passkey step-up CHECK constraint was never widened for the last three actions in src/lib/step-up.ts
-- (STEP_UP_ACTIONS): grant_vault (20261125, vault bridge), approve_unlock (same-account S5) and add_device
-- (same-account S8). Every step-up ceremony for them failed at INSERT INTO "PasskeyChallenge" with a check violation,
-- which passkeys.ts reports as 503 "Passkeys are unavailable right now". So Back Channel Remote's sign-in
-- (/oauth/authorize, add_device), the dashboard's unlock approval and the vault grant could never be approved.
-- Found on 2026-12-19, at the first real sign-in from a PC.
--
-- RELAXING ONLY: the same constraint, with the three actions added. grant_vault and approve_unlock take a target and
-- add_device takes none, exactly as actionTakesTarget() says. No row is touched. Safe before or after any app
-- version, because no code writes a row the old constraint allowed and this one refuses.
--
-- Rollback (only after deleting step_up rows with the three actions): restore the seven-action constraint from
-- 20261021090000_secret_broker_phase1.

ALTER TABLE "PasskeyChallenge"
  DROP CONSTRAINT "PasskeyChallenge_kind_check",
  ADD CONSTRAINT "PasskeyChallenge_kind_check" CHECK (
    ("kind" = 'register' AND ("action" IS NULL OR "action" = 'manage_passkeys') AND "targetId" IS NULL AND "grantHash" IS NULL AND "usedAt" IS NULL) OR
    ("kind" = 'step_up' AND "action" IN ('approve_session','resume_session','approve_support','connect_agent','manage_passkeys','approve_secret','secret_broker_admin','grant_vault','approve_unlock','add_device')
      AND ("action" IN ('approve_session','resume_session','approve_support','approve_secret','secret_broker_admin','grant_vault','approve_unlock')) = ("targetId" IS NOT NULL)));
