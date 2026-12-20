# Back Channel Remote: remote access through the relay (broker side)

Back Channel Remote (developed as AppBridge, repo `skyflyt/appbridge`) lets your phone reach your
PC's apps. At home it connects directly. Away from home, both ends connect **out** to a small relay
(`backchannel-relay`, a Cloudflare Worker with one Durable Object per PC), which passes the bytes along. This broker does
not relay anything. It decides whether a phone may reach a PC through the relay right now, and it
issues and renews the passes that say so.

The AppBridge session inside the relay stays end-to-end encrypted between the two devices, with their
own pinned certificates and device grants. The broker and the relay never see screens, keystrokes,
clipboard, app names or commands.

The relay's half of this contract is `docs/REMOTE_ACCESS_BROKER_API.md` in the AppBridge repo
(its `src/relay-cloudflare`). Code: `apps/broker/src/lib/appbridge.ts` and
`src/app/api/appbridge/v1/**`. Tests: `route-tests/appbridge.routetest.mts`.

## Two roles

A registered device is a **host** (a PC you want to reach) or a **remote** (the phone or laptop you reach
it from). Only a host publishes a route and can be reached; a remote only reaches. The role is fixed at the
exchange, and it is the app the person types the code into that claims it: the owner console on a PC
registers as a host, the Back Channel Remote client and the phone register as remotes.

**One code (2026-10-31).** A code minted without a role (`POST /account/device-codes` with no `role`, stored as
`any`) registers whichever role the app claims, so the person adds "a device" and never has to know which of
the two it is. A code minted with a role (`host` or `remote`) still refuses the other with `wrong_role`,
without burning the code; the dashboard's Add flow uses role-less codes, and the pinned ones remain for
agents and scripts that know what they are registering. "Your devices" still shows the role plainly,
"PC · reachable" or "Phone or laptop · reaches your PCs" (`apps/broker/src/app/account/remote/remote-copy.ts`,
tested in `route-tests/remote-page-copy.routetest.mts`), because the role matters after registration even
if it should not matter before. (On 2026-10-23 a laptop meant to be reached was registered through the
client with the phone/laptop code, so it never published a route; the direction wording came from that,
and the role-less code removes the trap entirely.)

## Rules

1. **Separate credentials.** Devices use their own `ab_` bearer credential (only the SHA-256 is
   stored). `deviceContext()` is the only resolver for it, and it refuses a `bc_` agent key, the
   dashboard cookie and anything else. No Back Channel route accepts an `ab_` credential.
   - An agent key can never obtain a pass, register a device or set an entitlement.
   - Registering a device needs the signed-in dashboard: a cookie plus CSRF mints the code.
2. **The gate** is read fresh inside one serializable transaction every time a pass is issued,
   redeemed or renewed. All of these must hold:
   - the rollout flag is on;
   - the account's `appbridge.remote_access` entitlement is active: an admin grant **or** an
     entitling Remote subscription, both read in the same transaction (docs/remote-paid-tier.md);
   - the host exists, is enabled and not revoked, and its relay switch is on;
   - for a session: the remote is enabled and not revoked, and that host attested this enrollment for
     that remote and has not withdrawn it;
   - everything is in one account.
3. **Privacy.**
   - No IP, user agent, URL query or body is stored or logged. Audit rows for these routes carry no
     IP.
   - Passes and leases are deleted within minutes of expiry.
   - The only history is the owner's **7-day log of connection attempts**: which device was let
     through to which PC, and when. A row is written when the broker admits the pair at redemption,
     so an attempt the relay then fails to complete still appears; the dashboard calls these
     "connection attempts". It has no duration, bytes or address, and rows older than 7 days are
     deleted.
4. **Conventions.**
   - JSON bodies with exactly the specified members, at most 4 KiB.
   - `Cache-Control: no-store`, errors as `{ "error": "<code>" }`. The one refusal with more is
     `devices_busy`, which also lists the busy devices (see **Device limit and takeover**).
   - The broker keys its rate limits by device, account, lease, presented connector key or a global
     budget, never by IP, and stores no IP. The relay Worker additionally rate-limits client connects
     by client IP, in memory only, before it signs anything for the broker (see **Rate limits**).
   - Identifiers are `[A-Za-z0-9_-]{1,128}`.
   - Connector keys are P-256, sent as base64 DER SubjectPublicKeyInfo and identified by the
     uppercase hex SHA-256 of that DER.

## Proofs

A device proves it holds its connector key with an ECDSA P-256 / SHA-256 signature in IEEE P1363
form (r‖s, 64 bytes), base64url without padding, over a UTF-8 message:

| When | Message | Signed by |
|---|---|---|
| Registering | `appbridge-device-exchange-v1:<code>` | the new key |
| Rotating the key | `appbridge-connector-rotate-v1:<deviceId>:<new key's fingerprint>` | the old key (`proofOld`) **and** the new key (`proofNew`) |

## Routes

All routes are under `/api/appbridge/v1`.

### Account (dashboard session; mutations need the `x-bc-csrf` header)

| Route | Request | Response |
|---|---|---|
| `POST /account/device-codes` | `{ role?: "host"\|"remote"\|"any", label? }` | `{ code: "ABD-XXXX-XXXX", expiresAt }`, one-use, 10 minutes. Needs a verified email. No `role` (or `"any"`) mints a code any device can redeem; a pinned role refuses the other at the exchange. |
| `GET /account/devices` | — | `{ rollout, entitled, devices: [{ id, role, label, relayEnabled, enabled, connectorSpkiSha256, createdAt, revokedAt }] }` (a PC also has `routePublishedAt` and `accountPairing`). Unchanged by v2. |
| `GET /account/devices?v=2` | — | v1 with exactly two more members on every device, last: `unlockHeld` (a phone or laptop waiting for unlock approval; always `false` for a PC) and `fingerprintChangedAt` (a PC whose identity pin changed: when the current pin was first seen; else `null`). Any other `v` is `400 invalid_request`. The Devices page reads this. See **Unlock held until approved** and **Pin history** below. |
| `POST /account/devices/{id}/approve-unlock` | `{}` | `204`. Approves unlock for a held phone or laptop of this account (`404` for anything else; an approved one stays approved). Needs the passkey step-up `approve_unlock` for exactly that device id (`403 passkey_required` / `step_up_required`), and always needs it: with `APPROVAL_STEP_UP=off` this is `403 step_up_off` (approve from an approved device instead). |
| `DELETE /account/devices/{id}` | — | `204`. In one transaction: revokes the device and its credentials, withdraws its pairings and deletes its live leases (as host or remote), so the relay's next renewal is `404` and a live session ends within about a minute. |
| `GET /account/connections` | — | `{ connections: [{ hostDeviceId, remoteDeviceId, at }] }`, connection attempts in the last 7 days |
| `PUT /admin/entitlements` | `{ handle, active }` | Admin only, dashboard session only. |
| `/billing/*` | — | The paid tier: checkout, portal, status and the Stripe webhook. See docs/remote-paid-tier.md. |

### Device (`Authorization: Bearer ab_…`)

| Route | Scope | Request | Response |
|---|---|---|---|
| `POST /devices/exchange` | none (the code) | `{ code, role, connectorSpki, proof }` | `{ deviceId, credential, expiresAt, scopes }`, valid for a year |
| `GET /devices/self` | `appbridge.device` | — | `{ deviceId, role, label, relayEnabled, connectorSpkiSha256, remoteAccess: "available"\|"rollout_off"\|"not_entitled" }` |
| `DELETE /devices/self` | `appbridge.device` | — | `204`. The device unregisters itself (host or remote): see below. |
| `POST /devices/self/credential` | `appbridge.device` | — | `{ credential, expiresAt }`. The old credential keeps working until the new one is first used, or 24 h at most: see below. |
| `PUT /devices/self/connector` | `appbridge.device` | `{ connectorSpki, proofOld, proofNew }` | `{ connectorSpkiSha256 }` |
| `PUT /devices/self/push` / `DELETE /devices/self/push` | `appbridge.secrets` | `{ token }` / — | `{ push, enabled }`. A phone's push token for the secret request nudge (docs/secrets-epic.md §3.6). Remote devices only. Cleared on revoke and unregister. |
| `GET /devices/self/secret-broker[?wait=N&since=V]` | `appbridge.secrets` | — | The secret broker device view (docs/secrets-epic.md §3.1, §3.6): open requests, the PCs' brokers, `version`. With `wait` (0–25 s) the read holds until the account's requests change past `since`. |
| `POST /devices/self/secret-broker/requests/{id}/{deny\|approve-options\|approve-verify}` | `appbridge.secrets` | see secrets-epic | Deny, or approve with a passkey whose challenge is the broker's digest. |
| `POST /devices/self/secret-broker/machines/{agentId}/{enrol-options\|enrol-verify\|test}` | `appbridge.secrets` | `{}` / `{ ceremonyId, response }` / `{ ref }` | Trust the passkey that answers (the worker's enrol job), or run the broker's own `run` for one named secret so a request is raised to answer from the phone. |
| `PUT /hosts/self/relay` | `appbridge.host.relay` | `{ enabled }` | `{ enabled }`. Off never touches pairings. |
| `PUT /hosts/self/pairings/{enrollmentId}` | `appbridge.host.relay` | `{ remoteDeviceId, enrol? }` (`enrol: true` only from the PC's account path) | `204`. Idempotent; a withdrawn enrollment is never revived (`409`). Host devices only (`403 scope` otherwise, whatever the credential's scopes). |
| `PUT /hosts/self/route` | `appbridge.host.relay` | `{ identitySpkiSha256, descriptor, lanEndpoint?, accountPairing }` | `{ published, accountPairing }`. Account pairing (below): the PC publishes its inner-TLS pin, its signed route descriptor (verified here: the embedded key hashes to the pin, the signature holds, `targetId` is this device; else `400 route_key_mismatch` / `route_signature` / `route_target`) and its owner's switch. Host devices only. |
| `GET /hosts/self/remotes` | `appbridge.host.relay` | — | `{ remotes: [{ deviceId, label, connectorSpki, connectorSpkiSha256, registeredAt }] }`: the account's live phones and the connector key registered for each, for the PC to check an account-pairing challenge against. Host devices only. Unchanged by v2. |
| `GET /hosts/self/remotes?v=2` | `appbridge.host.relay` | — | `{ remotes: [{ deviceId, label, connectorSpki, connectorSpkiSha256, registeredAt, installationId, unlockHeld }] }`: v1 plus, last, the remote's installation (`null` for one registered by a code) and whether its unlock is still held. A PC should not let a held remote unlock it. Any other `v` is `400 invalid_request`. Host devices only. |
| `GET /devices/self/unlock-requests` | `appbridge.relay.pass` | — | `{ requests: [{ deviceId, label, registeredAt }] }`: the account's phones and laptops waiting for unlock approval, oldest first. Remote devices only (`403 scope`); a caller that is itself held gets `403 unlock_held`. |
| `POST /devices/self/unlock-requests/{deviceId}/approve` | `appbridge.relay.pass` | — | `204`. An approved phone or laptop approves a held one of the same account (`404` for any other id; approving an approved one changes nothing). `403 unlock_held` from a held caller, so a held device never approves itself. 30 a minute per approving device. |
| `GET /devices/self/hosts` | `appbridge.relay.pass` | — | `{ hosts: [{ hostDeviceId, label, identitySpkiSha256, descriptor, lanEndpoint, routeUpdatedAt, paired, enrollmentId, canEnrol, revokedThere }] }`: the account's relay-on PCs that published a route. Remote devices only. Unchanged by v2. |
| `GET /devices/self/hosts?v=2[&wait=N&since=V]` | `appbridge.relay.pass` | — | `{ version, hosts: [{ hostDeviceId, label, identitySpkiSha256, descriptor, lanEndpoint, routeUpdatedAt, paired, enrollmentId, canEnrol, revokedThere, online, reachable, reason }] }`: **every** live PC on the account, with why it can't be reached. See **The PC list, v2** below. Remote devices only. |
| `GET /devices/self/hosts?v=3[&wait=N&since=V]` | `appbridge.relay.pass` | — | v2 with exactly one more member, last, on every entry: `installationId` (the PC's app installation; `null` for a PC registered by a code). The version is over this list. See **The PC list, v3** below. Remote devices only. |
| `DELETE /hosts/self/pairings/{enrollmentId}` | `appbridge.host.relay` | — | `204`. Host devices only. |
| `GET /hosts/self/pairings` | `appbridge.host.relay` | — | `{ pairings: [{ enrollmentId, remoteDeviceId, attestedOnEnrolLeg, attestedAt }] }`: this PC's live pairings. `attestedOnEnrolLeg` is `true` only when the PC's attest said `enrol: true` while an enrol leg between exactly that PC and that remote was live; `false` when those did not both hold (no evidence of account pairing, not proof of a pairing on the PC's network); `null` for a pairing attested before 2026-10-24. Host devices only. |
| `POST /relay/presence-passes` | `appbridge.relay.presence` | `{}` | `{ pass, expiresAt, relay }`, or `409 presence_capacity` when this PC holds no live presence lease and the account is at its presence cap (see **Presence cap** under the relay routes). |
| `POST /relay/passes` | `appbridge.relay.pass` | `{ hostDeviceId, enrollmentId, takeover? }` or `{ hostDeviceId, enrol: true, takeover? }` | `{ pass, expiresAt, relay }`, or `409 devices_busy` with the busy devices: see **Device limit and takeover** below. `enrol` (account pairing): a leg to a PC this phone has no pairing with, so the PC can enrol it over the relay; `403 enrol_off` while the PC's switch is off or it published no route, `403 enrol_revoked` for a phone that PC revoked, `409 already_paired` for a phone it still trusts; at most 10 issued an hour per phone and PC (refusals cost nothing). |
| `POST /relay/agent-passes` | `appbridge.relay.presence` | `{ sessionId }` | `{ pass, expiresAt, relay }` for an "agent" lease: a PC's standing to let an agent use an app on it, for one remote app session its owner approved. `403 session_inactive` unless that session is approved, running, not paused and in time; `404` if it is not this PC's. Host devices only. See docs/remote-app-sessions.md. |
| `POST /relay/support-passes` | none: the temporary support client's own `abs_` credential (never a device's) | `{}` | `{ pass, expiresAt, relay }` for a "support" lease: the helper's standing at the relay for the one support session it redeemed, while the helped person has allowed it. `403 session_inactive` before Allow, after Stop or once time is up. See docs/remote-support.md. |
| `POST /relay/support-client-passes` | `appbridge.relay.pass` | `{ sessionId }` | `{ pass, expiresAt, relay, host, executorSecretSha256 }` for a "support-client" lease: the **issuer connector**, one of the account's own devices, reaching the helper of one of its support sessions. The first device to take one is pinned on the session (`409 support_client_pinned` for any other); `host` is the helper's key (the relay target and the inner-TLS server pin) and `executorSecretSha256` the session's executor secret hash. `403 session_inactive` unless the helped person allowed it and it is running; `404` if it is not this account's support session. Remote-role devices only (`403 scope`). See docs/remote-support.md. |
| `GET /hosts/self/agent-sessions` | `appbridge.relay.presence` | — | `{ sessions }`: the running remote app sessions bound to this PC (apps, goal, until when, which agents, which task), for its banner and allow-list. Host devices only. |
| `POST /hosts/self/agent-sessions/{id}/stop` | `appbridge.relay.presence` | — | `204`. Stop on the PC: final, and the session's agent leases are deleted in the same transaction. |

Scopes:
- **host:** `appbridge.device`, `appbridge.host.relay`, `appbridge.relay.presence`.
- **remote:** `appbridge.device`, `appbridge.relay.pass`, `appbridge.secrets`.

Details:
- A pass is 64 uppercase hex characters and lasts 60 seconds.
- **Unregistering** (`DELETE /devices/self`, `Authorization: Bearer ab_…` exactly as the other device
  routes): in one transaction the device is revoked, every credential it holds is revoked, its
  pairings are withdrawn and its live leases are deleted. `204` with no body. Idempotent: a retry with
  the credential that made the call (any credential that was live when the device was revoked) is
  `204` again. Any other credential (unknown, malformed, a `bc_` key, or one that was already dead
  before the device was revoked, such as a rotated-away credential) is `401`, so a stale credential
  can never unregister a live device. The Windows host calls this on Unregister.
- **Credential rotation is crash-safe.** `POST /devices/self/credential` returns a new credential and
  keeps the calling one valid until the new one is first used on any device route (at that moment the
  old one is revoked), or for 24 hours from the first rotation, whichever comes first. A device that
  crashed before saving the reply retries with its old credential: that rotation revokes the unused
  successor and issues another, and never extends the 24 hours. Revoking or unregistering the device
  ends every credential, including one in its grace period.
- A refused gate is `403` with one of `rollout_off`, `not_entitled`, `relay_off`, `device_revoked`,
  `not_paired`, `enrol_off` or `enrol_revoked`, or `409 already_paired`. A PC outside the caller's account is `404`.
  A presence pass can also be `409 presence_capacity`.

#### The PC list, v2 (2026-12-14)

v1 of `GET /devices/self/hosts` hides a PC whose relay is off or that has not published a route, so a phone can't
tell a missing PC from a broken one. Both the Windows client and Android parse that reply strictly: one extra member
on any entry rejects the whole list. So v2 is asked for explicitly, and v1 (no query) stays exactly as it was.

- **Request:** `GET /devices/self/hosts?v=2`, optionally with `&wait=N&since=V`. Remote devices only. Any other `v`
  but `3` (including `v=1`) is `400 invalid_request`, and so is a `wait` outside 0 to 25 or a `since` that is not 16 lowercase
  hex.
- **Reply, exactly:** `{ "version": "<16 lowercase hex>", "hosts": [entry, …] }`, at most 50 entries, oldest PC first.
- **Entry, exactly these members, in this order:** `hostDeviceId`, `label`, `identitySpkiSha256` (or `null`),
  `descriptor` (or `null`), `lanEndpoint` (or `null`), `routeUpdatedAt` (or `null`), `paired`, `enrollmentId` (or
  `null`), `canEnrol`, `revokedThere`, `online`, `reachable`, `reason`.
- **Which PCs:** every host on the account that is not revoked, **including** disabled, relay-off and unpublished
  ones. Never another account's.
- **`reason`** is the first that applies of `"disabled"`, `"rollout_off"`, `"not_entitled"`, `"relay_off"`,
  `"no_route"` (no published route or identity pin), else `null`. **`reachable`** is `reason === null`.
- **`canEnrol`** is: reachable, the PC's *devices on my account connect on first contact* switch is on, and this phone
  has no pairing with it at all (live or withdrawn). `paired`, `enrollmentId` and `revokedThere` mean what they mean in
  v1.
- **`online`** is true while the PC holds a live presence lease at the relay.
- **`version`** is the first 16 hex characters of the SHA-256 of the canonical JSON of `hosts`, so it changes exactly
  when anything a phone would show changes.
- **Long-poll:** with `wait` (0 to 25 seconds) and `since` (the last reply's `version`), the reply is held until the
  version differs from `since`, re-read about every 2 seconds, or the wait runs out; then the current list is returned
  either way. If it already differs, the reply is immediate. Without `since`, `wait` is ignored. At most 20 phones of one
  account wait at once; past that the read is `429 rate_limited`.

**Detecting the shape.** Brokers before 2026-12-14 ignore `?v=2` and answer v1. A client that asks for v2 tells the
two apart from the reply: v2 always has `version`, v1 never does. The same holds for the other v2 replies below
(`/hosts/self/remotes?v=2` entries carry `unlockHeld`, `/account/devices?v=2` devices carry `unlockHeld`).

**The PC list, v3 (2026-12-19).** `?v=3` is the v2 list with exactly one more member, last, on every entry:
`installationId`, the PC's app installation (22 characters of `A-Za-z0-9_-`), or `null` for a PC registered by a code.
Everything else (which PCs, the long-poll, the limits) is v2's; `version` is over the v3 list. It is for the PC console's
Your PCs: a laptop signed in once is a PC and a phone-like remote of one installation, so the console can show "Laptop" and
the device that laptop enrolled at this PC as one thing, and set what it may use there. A broker before v3 answers
`?v=3` with `400 invalid_request`; the console then reads v2 and links nothing. The console only compares the
installation; it never shows or logs it.

#### Installations (same-account access S4, 2026-12-14)

A device can name the **installation** it belongs to (one install of the app on one phone or laptop): a code that
carries an `installationId` passes it to the device it registers. Only the in-app sign-in (S8, not built yet) mints
such codes; every device registered by a code from the dashboard has none, and for those nothing below changes.

A PC's revocation then holds for the whole installation. A remote is **revoked there** at a PC when the PC withdrew a
pairing with some remote of the same installation and no remote of that installation holds a live pairing there. A
pairing withdrawn by the remote's own revocation (the dashboard's Remove, or Unregister) is not the PC's block. So an
app that re-registers after the PC revoked it shows `revokedThere: true` and `canEnrol: false` in both versions of
the PC list, and its enrol pass is `403 enrol_revoked`, exactly as the old device would. Once the PC pairs any remote of
the installation again, the block lifts for all of it.

#### Unlock held until approved (same-account access S5, ruling 2, 2026-12-14)

A phone or laptop added by signing in to the app (a code carrying an installation, above) starts **held**: it is
registered, but it should not unlock a PC until the person approves it, either from a phone or laptop already
approved (`GET /devices/self/unlock-requests`, then `POST …/{deviceId}/approve`) or on the Devices page with a passkey
(`POST /account/devices/{id}/approve-unlock`). Every other device, and every device registered before this, is
approved at registration (`AppBridgeDevice.unlockApprovedAt`; the migration sets it to `createdAt` for existing ones),
so QR and code pairings keep their default. PCs see the hold in `GET /hosts/self/remotes?v=2` (`unlockHeld`); the
broker records each approval as `appbridge.unlock_approved` (`{ deviceId, by: "device", approverDeviceId }` or
`{ deviceId, by: "dashboard" }`).

#### Pin history (same-account access S6, ruling 1, 2026-12-14)

Every identity pin a PC publishes is kept with when it was first seen (`AppBridgePinHistory`). The first is the
baseline; a different one later appends a row and an `appbridge.pin_changed` audit `{ hostDeviceId, from, to }` (pins
are public key hashes). The Devices page shows "Fingerprint changed on …" for that PC, from `fingerprintChangedAt` in
`GET /account/devices?v=2`. Phones keep the fingerprint tap on first contact.

#### New-device notices and push kinds (same-account access S7, 2026-12-14)

Every new device (`POST /devices/exchange`) and every new worker key (a worker code redeemed at
`POST /api/auth/exchange`) tells the account three ways: an email to the account address, a push, and an
`account.new_device` audit `{ what: "pc"|"remote"|"worker", id, label, held }`. None of them carries an IP, a key, a
code or a credential.

Pushes (FCM, to remotes with a push token; nothing when `FCM_PUSH` is off) carry one data member, `kind`, and no ids:

| `kind` | Sent to | When |
|---|---|---|
| `secrets` | the account's remotes | a secret request changed (unchanged) |
| `hosts_changed` | the account's remotes | a PC's listed state changed: a PC registered, its relay switch changed, it published a route with a different pin, descriptor or switch, or it was revoked or unregistered. Re-read the PC list. |
| `unlock_request` | the approved remotes, never the new one | a held phone or laptop was added. Read `GET /devices/self/unlock-requests`. |
| `device_added` | the approved remotes, never the new one | any other new phone, laptop or worker key. Informational. |

#### Sign-in: the install grant (same-account access S8, ruling 4, 2026-12-14)

One sign-in in the app registers the device as everything it should be: a PC, a phone or laptop, and an agent
worker. The sign-in uses the OAuth server Back Channel already runs, with one static first-party client. Its answer
is not a credential. It is a handful of one-use codes, and each process redeems its own code at the exchange it
already uses.

**1. Authorize.** Open `GET https://back-channel.app/oauth/authorize?…` in the system browser (Windows: the default
browser; Android: a Custom Tab). The query is exactly:

| Parameter | Value |
|---|---|
| `response_type` | `code` |
| `client_id` | `bc-remote` |
| `redirect_uri` | `http://127.0.0.1:<port>/callback` (the app's own loopback listener on 127.0.0.1, any port; never `localhost`), or `https://back-channel.app/app/callback` (the Android App Link) |
| `code_challenge`, `code_challenge_method` | PKCE: base64url SHA-256 of the verifier (43 characters), and `S256`. Required. |
| `state` | Required, at most 1024 characters. Check it on the way back. |
| `scope` | Space-separated, one or more of `appbridge.host`, `appbridge.remote`, `agent.worker`, none twice. A `device_kind` of `android` may ask only `appbridge.remote`; a `mac` only `appbridge.host`; `windows` any. |
| `device_name` | The device's name as the person will see it: 1 to 80 characters of plain text (no control or direction-override characters; runs of spaces become one). |
| `device_kind` | `windows`, `android` or `mac` |

The page asks "Set up `<device_name>` with your Back Channel account?" with one tick-box line per scope, all ticked
(the person can untick some). **Allow takes the passkey step-up `add_device` every time**, for every account, and
`APPROVAL_STEP_UP=off` doesn't skip it. An account with no passkey creates one on the page first. A malformed request
goes back to the redirect with `error` (`invalid_request`, `invalid_scope`, `unsupported_response_type`), `state` and
`iss`. A bad client or redirect is shown on the page and never redirected. Cancel comes back with
`error=access_denied`.

**2. The callback.** `<redirect_uri>?code=<code>&state=<state>&iss=https://back-channel.app`. The code is good for two
minutes, once.

**3. Token.** `POST https://back-channel.app/api/oauth/token`, form-encoded (JSON also works), with no client
authentication:

`grant_type=authorization_code&client_id=bc-remote&redirect_uri=<the same redirect_uri>&code=<code>&code_verifier=<verifier>`

The reply is `200` with exactly these members, in this order:

```json
{ "installationId": "<22 characters of base64url>", "hostCode": "ABD-XXXX-XXXX" | null, "remoteCode": "ABD-XXXX-XXXX" | null,
  "workerCode": "BCX-XXXX-XXXX" | null, "expiresAt": "<ISO 8601, two minutes from now>" }
```

There is one code per scope the person left ticked; an unticked or unasked scope is `null`. Every failure is `400`.
An unknown, used, expired or wrongly bound code (another client, another redirect, even another loopback port, or
another verifier) is `{ "error": "invalid_grant" }`, and a failed attempt doesn't burn the code. An unknown client is
`invalid_client`. The grant is not a bearer for anything. It is recorded as `appbridge.install_grant`
`{ installationId, scopes }`, with no code and no IP.

**4. Redeem**, each code by its own process, within two minutes, once:

- **`hostCode`**: the PC's service, at `POST /devices/exchange` with `role: "host"`. The code is pinned to `host`, so
  any other role is `409 wrong_role`.
- **`remoteCode`**: the console on Windows, or the phone app, at `POST /devices/exchange` with `role: "remote"`. The
  remote it registers **starts unlock-held** (see **Unlock held until approved**).
- **`workerCode`**: the worker installer, at `POST /api/auth/exchange`. It reads the code from standard input only:
  `install-dispatch-worker.ps1 -CodeFromStdin`, never from argv, an environment variable or a file. The code mints a
  `worker`-scope key, named after the device.

Every device and key these register carries `installationId` (see **Installations**). The new-device notices fire at
each redemption, as for any code.

**Android App Link.** `/.well-known/assetlinks.json` lists the release app (`dev.appbridge.android`) with both the App
Link and the passkey relations. `ANDROID_APP_LINK_CERTS` (SHA-256 certificate fingerprints, separated by `;` or `,`)
adds signers that may open the App Link only, such as the debug build. They never get passkey access. It is empty
by default. When the link opens in a browser instead of the app, `/app/callback` shows a page saying to finish in
the app.

#### Device limit and takeover (Skylar, 2026-09-25)

An account relays at most 3 remotes (phones or laptops) at once. The relay turns redeem's `409` into
a bare `429`, so the device could never learn why. The limit is therefore answered at pass issue, where
the device talks to the broker directly, and the newest device gets a choice: kick off one of the busy
devices, or cancel.

- **Refusal.** `POST /relay/passes` answers `409` when **both** of these hold (after the gate, in the same
  serializable transaction):
  - the calling remote holds no live session lease (a device already connected always gets its pass);
  - the account's *other* remotes holding live session leases already number 3 or more.

  ```json
  { "error": "devices_busy",
    "devices": [ { "deviceId": "<22-char id>", "label": "Phone", "since": "2026-09-25T17:02:11.000Z" } ] }
  ```

  `devices` lists exactly those other devices, oldest first. `since` is each device's earliest live
  session lease. `label` is the owner's own name for the device (same account only), else `null`. No
  host, lease id, key or anything else is exposed. No pass is issued.
- **Takeover.** The body may carry `"takeover": "<deviceId>"`. It must be a well-formed device id
  (`[A-Za-z0-9_-]{22}`), else `400 { "error": "invalid" }`.
  - When the check above would refuse and `takeover` names one of the devices it would list, then in
    the **same** serializable, retried transaction the broker deletes every live session lease of that
    device in this account and issues the pass as normal. The relay ends those legs at their next
    renewal (`404`, within about a minute).
  - A `takeover` naming a device that is not in that busy set (it already disconnected, it is idle, it
    is the caller, or it is not in this account) is ignored: the request is answered on the normal
    rules. When the check would not refuse at all, `takeover` is ignored too.
  - Only session leases of a device in the caller's account are ever deleted. Presence (PC) leases are
    never read or touched.
  - Under a serializable conflict the whole transaction is re-run and reads the busy set again, so two
    devices taking over the same device at once take it over once: the re-run finds it gone and issues
    the pass without a takeover.
  - **At most 6 takeovers per taking device per hour**, so two devices cannot ping-pong. Only a
    takeover that happens counts; over the budget a takeover is `429 { "error": "rate_limited" }` with
    `Retry-After`, and nothing is displaced.
  - Each takeover writes one `AccountAudit` row, `appbridge.device_takeover`, with
    `{ takerDeviceId, takenDeviceId }` and its time. No IP.
- **Redeem is unchanged.** It still enforces the 3-remote limit, as the backstop for passes issued
  concurrently (two waiting devices each issued a pass while two devices were busy: the second to
  redeem is refused).

### Relay (requests signed with the relay's Ed25519 key only)

The relay runs on Cloudflare, where no Google identity exists, so it signs every request with its
own Ed25519 key. The private half is the Worker secret `RELAY_SIGNING_KEY`. The broker holds only the
public half, `APPBRIDGE_RELAY_PUBLIC_KEY`, as base64 DER SubjectPublicKeyInfo.

```
Authorization: AppBridge-Relay v1.<unix seconds>.<22-char base64url nonce>.<base64url signature>
signed: "appbridge-relay-broker-v1\n" METHOD "\n" PATH "\n" seconds "\n" nonce "\n" hex(SHA-256(raw body))
```

`relayRequest()` verifies the signature over the exact bytes received, then:
- refuses a timestamp more than 60 s from now;
- refuses a nonce already seen in the last 2 minutes. The cache is in memory, because the broker runs
  as exactly one instance.

No device or agent credential is accepted here. A device's `ab_` credential, a `bc_` key or the
dashboard cookie all get `401`.

| Route | Request | Response |
|---|---|---|
| `POST /relay/redeem` | `{ pass, purpose, connectorSpkiSha256 }` | `{ leaseId, accountId, hostDeviceId, clientDeviceId, enrollmentId, hostConnectorSpkiSha256, clientConnectorSpkiSha256 }`. The `client*` and `enrollmentId` members are `null` for presence. |
| `POST /relay/renew` | `{ leaseId }` | `{ hostConnectorSpkiSha256, clientConnectorSpkiSha256 }`; extends the lease by 120 s |
| `POST /relay/release` | `{ leaseId }` | `204`, idempotent. The relay ended the pair or presence, so the lease and the account's slot are freed at once rather than when the lease runs out. |

- **Redeem** always consumes the pass first, whatever follows. It returns its refusals as values
  inside the transaction, so the consumption commits.
- It then checks the purpose, that the presented key is the one registered for the device the pass
  was issued to (the remote for a session, the host for presence), and the gate.
- **Cost guard** (Skylar, 2026-09-24): a session is refused with `409` when
  - the account already has 3 remotes (phones or laptops) relayed, and this is a fourth; or
  - this remote already holds 8 live connections across all PCs, so a laptop can use two PCs at once.

  The pass is still consumed. The relay answers the device `429`. Pass issue answers the 3-remote
  limit first (`devices_busy`, with an optional takeover: see **Device limit and takeover**); this check
  remains as the backstop for passes issued concurrently.
- **Per-PC limit, newest wins** (Skylar, 2026-09-25): one remote holds at most 4 live connections to one PC
  (its workspace socket plus pooled HTTPS connections). A fifth from the *same* remote to the *same* PC is
  admitted, and that remote's oldest leases to that PC are deleted so it still holds 4.
  - Only the presenting device's own connections to that PC are ever displaced. Those are typically legs
    orphaned by a network switch whose leases have not lapsed yet. Another device, another PC, and the
    8-per-remote and 3-remote limits are never superseded; those still refuse.
  - The relay ends a superseded leg at its next renewal (`404`, within a minute).
- All the limits are counted from the account's live leases in the redeem's serializable transaction.
  Racing redeems conflict and are re-run, so they cannot overshoot a limit.
- **Presence cap** (2026-12-14): the account's cap is `max(4, relay-on PCs + 2)`, where a relay-on PC is a host
  that is not revoked, is enabled and has its relay switch on. That is one waiting connection per PC plus two spares
  for PCs that reconnect before the relay has released their old lease. (It was a flat 4, so an account with four
  relay-on PCs could lose one at each hourly lease rotation, and a fifth never got presence.)
  - **At pass issue** (`POST /relay/presence-passes`): a PC that holds no live presence lease, on an account already
    at its cap, gets `409 presence_capacity` and no pass. The relay turns a redeem's `409` into a bare `429`, so this
    is where the PC can learn why. A PC that already holds a live lease always gets its pass.
  - **At redemption:** a presence redemption is refused with `409` when the account's live presence leases have
    reached the same cap. Checked in the same serializable transaction as the other caps; the pass is still
    consumed. This is the backstop for passes issued concurrently.
- **Support leases** (`purpose: "support"`, docs/remote-support.md): the temporary support client is not a device.
  Its pass names its session; the grant's `hostDeviceId` is the session's ephemeral relay identity (`support_` + 22
  characters, never a device id), `hostConnectorSpkiSha256` the key pinned when it redeemed its code, and it adds
  `remoteAppSessionId`; the `client*` and `enrollmentId` members are `null`. It is presented with that pinned key. The
  gate re-reads the rollout switch, the issuer's entitlement and the session (allowed on the helped person's screen,
  running, in time) at redemption and every renewal, and the lease never outlives the session. Its own cap: at most 2
  live support leases per account, never counted with or displacing any other lease. No connection-log row. Every way
  the session ends deletes its lease in the same transaction. The relay must accept `"support"` for this to work.
- **Support-client leases** (`purpose: "support-client"`, docs/remote-support.md and the vault's "Remote support relay
  path, contract v1"): the issuer connector's leg to the helper. The pass names the session and the issuer's device; it is
  presented with **that device's** key, which must be the one pinned on the session. The grant's `hostDeviceId` is the
  helper's relay identity and `hostConnectorSpkiSha256` the helper's pinned key; `clientDeviceId` and
  `clientConnectorSpkiSha256` are the issuer's device and key; `enrollmentId` is `null`; it adds `remoteAppSessionId`.
  The gate re-reads the rollout switch, the entitlement, the device (live, enabled, this account), the pin and the
  session (allowed, running, in time) at redemption and every renewal, and the lease never outlives the session. Its
  own cap: at most 2 live support-client leases per account, never counted with or displacing any other lease, never
  in `devices_busy`. No connection-log row. Every way the session ends deletes it in the same transaction, and so does
  revoking the device. The relay must accept `"support-client"` for this to work.
- **Agent leases** (`purpose: "agent"`, docs/remote-app-sessions.md): presented with the **PC's** key, like
  presence. The grant adds `remoteAppSessionId`. The gate also re-reads the remote app session (approved,
  running, not paused, in time, this PC, live full-scope agents) at redemption and every renewal, and the
  lease is never extended past the session's end. Their own cap: at most 2 live agent leases per account
  (`409` beyond), never counted with, displacing or displaced by session or presence leases or takeover. No
  connection-log row. Stopping, pausing or ending the session deletes its agent leases in the same
  transaction, so the next renewal is `404`. The relay must accept `"agent"` for this to work end to end.
- A session redemption writes one connection-log row: a record that the broker admitted the attempt,
  written even if the relay then fails to complete the pair.
- Any other refusal is `403 { "error": "refused" }`, with no detail.
- **Renew** rechecks the gate. A refusal deletes the lease (`403`); an expired lease is `410`, an
  unknown one `404`.
- The relay compares the keys that renew returns and ends the pair if either changed.

### Account pairing (2026-10-22; ruled by the owner: switch on by default where the relay is on, full grant)

Pairing a phone with a PC on that PC's network gives the phone three things: the PC's inner-TLS key hash (from the
QR, a channel Back Channel is never on), the owner's approval bound by the short code, and a client certificate from
the PC's own enrollment CA. The account path keeps the last two exactly and replaces the first with Back Channel's
word plus a check the person can make:

1. **The PC publishes** (`PUT /hosts/self/route`) what the QR used to carry: its identity pin, its signed route
   descriptor and its LAN origin, with its owner's switch *phones on my Back Channel account can connect without
   pairing here*. Back Channel verifies the descriptor against the pin and this device before serving it.
2. **The phone lists the account's PCs** (`GET /devices/self/hosts`, or `?v=2` for every PC with why it can't be
   reached) and asks for an **enrol pass** to one it has no
   pairing with (`POST /relay/passes { hostDeviceId, enrol: true }`). The gate admits it only while the switch is on,
   the route is published, this PC never revoked this phone, and this phone has no live pairing with it (a trusted phone
   never re-enrols: the PC would issue its default grant over the owner's). The grant names no enrollment: **the relay
   must admit a session grant whose `enrollmentId` is null** (appbridge: both the Cloudflare Worker and the C# reference
   relay refuse it today), so the relay deploy precedes any phone using `enrol`; until then an enrol pass is consumed
   and its lease lingers for its two minutes.
3. **The PC enrols the phone over that leg**, inside its own TLS: an account challenge in which the phone proves,
   with its relay connector key, that it is the device Back Channel registered (the PC reads the account's phones and
   their keys from `GET /hosts/self/remotes`), then the ordinary proof with its enrollment key. The PC approves it
   itself with the owner's default grant, issues the certificate, and attests the pairing here as it would after a
   local one, saying `enrol: true`. From then on the phone is an ordinary paired device. Because that claim arrives while
   the enrol leg is live, Back Channel records the pairing as attested on an enrol leg (`attestedOnEnrolLeg`, read back
   with `GET /hosts/self/pairings`); the PC uses that to know which of its devices the owner's account-device choice
   covers. The leg alone never counts: the phone controls it.
4. **First contact is confirmed on the phone**: before the challenge, the phone shows the PC's name and identity
   fingerprint as Back Channel published it, next to the one the PC itself presents on its Remote page, and asks to
   connect. The pin is fixed from then on, exactly as after a QR.

What changes in trust, plainly: Back Channel could today never impersonate a PC to a phone. On the account path it
could, at first contact only, publish a false pin for a PC or register a phone the PC then enrols. After first
contact every connection has the guarantees it always had. Bounding it: the dashboard session already governs which
devices exist; the fingerprint on the phone's sheet can be compared with the PC's; the PC's owner sees each first
contact and can revoke the phone under Pairing, after which it cannot enrol itself back (`enrol_revoked`); and the
owner's switch turns the path off while leaving every pairing as it is.

### Rate limits

All limits are in memory (one broker instance), per minute unless stated, and answer `429 { "error": "rate_limited" }`
with `Retry-After`. Redeem, renew and release have **separate** budgets: anyone can make the relay
sign a redeem (a client connect with a throwaway key and a junk pass), and when all three shared one
bucket such a flood made renewals fail and tore down every live session.

| Route | Budget |
|---|---|
| `POST /relay/renew`, `POST /relay/release` | 30 per lease. Nothing else spends it; the relay renews each lease about once a minute. |
| `POST /relay/redeem`, every attempt | 60 per presented `connectorSpkiSha256` (pass issuance allows 30 per device). |
| `POST /relay/redeem`, refusals (`403`, malformed `400`) | 10 per presented key and 600 globally, checked before any database work; a success spends neither. Once the global budget is spent, a redemption gets through only if its presented key belongs to a live registered device, or is pinned on a running support session (the helper's or the issuer connector's key: one more indexed read), so a flood is shed while real devices keep connecting. The relay checks that the client holds the presented key, so only its holder can spend a key's budget. |
| `POST /devices/exchange` | Only failed exchanges count: 1000 globally. Registrations are never blocked by others' failures until that whole budget is spent, and a shed request never burns its code. Codes are one of 31^8, one-use and live 10 minutes; minting stays limited to 15 per account per hour. |
| Device routes | 60 per device; passes 30 per device. |
| `POST /relay/passes` with a `takeover` that happens | 6 per taking device per **hour**; only a takeover that happens counts. |

The relay Worker also limits client connects per client IP, in memory, before it signs a redeem. The
broker never sees or stores that IP.

## Configuration

| Variable | Meaning |
|---|---|
| `APPBRIDGE_REMOTE_ACCESS` | `on` enables relay access. Anything else is the relay-wide kill switch (`rollout_off`). |
| `FCM_PUSH` | `on` sends the BC Remote app a push nudge when a secret broker request changes (src/lib/push.ts, docs/secrets-epic.md §3.6), signed with the service's application default credentials: the Firebase project must be the one the Cloud Run service account belongs to. Anything else: no push; the app's long-poll still works. |
| `APPBRIDGE_RELAY_PUBLIC_KEY` | The relay's Ed25519 public key, as base64 DER SubjectPublicKeyInfo. When it is unset or not Ed25519, the relay routes answer `503`, which the relay treats as an outage and a refusal. |
| `APPBRIDGE_RELAY_URL` | Optional; the informational `relay` member; defaults to `wss://relay.back-channel.app/v1/connect`. |
| `ANDROID_APP_LINK_CERTS` | Optional. SHA-256 signing-certificate fingerprints (hex, colons optional), separated by `;` (in `cloudbuild.yaml`, whose list is comma-delimited) or `,`, that may open the sign-in App Link besides the release app, such as the debug build. They get the App Link relation only, never passkeys. Empty: the release app alone. |

`cloudbuild.yaml` uses `--set-env-vars`, which **replaces the whole list**. Add these to that list
when the relay is deployed, not before. Until then the routes stay dark: `rollout_off`, and `503`
on the relay side.

## Data

The migration `20260924030000_appbridge_remote_access` is purely additive: it creates eight new
`AppBridge*` tables with their indexes, foreign keys and enum checks. Before applying it to prod,
read its header: it covers the Cloud SQL backup, checking migration tracking, and applying it by
hand.

`20260924210000_appbridge_credential_rotation_grace` adds one nullable column,
`AppBridgeCredential.replacesKeyHash` (the credential a rotated one replaced; cleared at first use).
Apply it before deploying the code that uses it.

`20261009220000_remote_app_sessions` adds the remote app session tables, a nullable
`remoteAppSessionId` on `AppBridgePass` and `AppBridgeLease`, and widens their purpose check to admit
`'agent'` (docs/remote-app-sessions.md). Apply it before deploying the code that uses it.

`20261011090000_support_relay_path` adds the issuer connector's pin and the executor secret's hash to
`RemoteAppSession`, and widens the pass and lease purpose check and session binding to admit `'support-client'`
(docs/remote-support.md). Apply it before deploying the code that uses it.

`20261031160000_appbridge_device_code_any_role` widens the `AppBridgeDeviceCode.role` check to admit `'any'`
(§ Two roles, "One code"). No row is touched. Apply it before deploying the code that mints role-less codes.

Same-account access, Phase 2 (2026-12-14), three additive migrations; apply them before deploying the code:

- `20261214090000_agent_worker_scope`: `AgentToken.installationId` (nullable), `ExchangeCode.scope` (default `'full'`,
  so every existing code stays what it was) and `ExchangeCode.installationId` (nullable).
- `20261214091000_appbridge_installation_unlock`: `AppBridgeDevice.installationId` and `.unlockApprovedAt`,
  `AppBridgeDeviceCode.installationId`, an index on the installation. Backfill: every existing device gets
  `unlockApprovedAt = createdAt`, so nothing registered before is held.
- `20261214092000_appbridge_pin_history`: the `AppBridgePinHistory` table. Backfill: one row per PC that has a pin,
  first seen at its last route publish (or its registration), so a PC's next publish of the same pin is not a change.
