/**
 * The Devices page's role words (src/app/account/remote/remote-copy.ts): a PC you want to reach versus a
 * phone or laptop you reach from. On 2026-10-23 "Get a code for a PC" / "Get a code for a phone or laptop"
 * led a laptop that was meant to be reached to be registered as a remote, so the copy now states the
 * direction, and these tests keep it that way. Pure strings, no DB or auth mocking; run via test:routes
 * like lessons-page.routetest.mts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ADD_CHOICE, ADD_DEVICE_HINT, ANY_CODE_NOTE, CODE_BUTTON, CODE_FOR, ROLE_NOUN, WHERE_TO_ENTER, connectionGuide, deviceRoleLine } from "@/app/account/remote/remote-copy";
import { HOW_TO } from "@/lib/remote-app/readiness.mjs";

test("the Add flow asks what is being added: an agent, a PC, a phone or laptop", () => {
  assert.deepEqual(Object.keys(ADD_CHOICE), ["agent", "host", "remote"]);
  assert.deepEqual(ADD_CHOICE, { agent: "An agent", host: "A PC", remote: "A phone or laptop" });
});

test("one code for any device: both paths' buttons just get a code, the note says the app decides, and the For line still names the path", () => {
  assert.equal(CODE_BUTTON.host, "Get a code");
  assert.equal(CODE_BUTTON.remote, "Get a code");
  assert.match(ANY_CODE_NOTE, /^The same code works on any device: the app you type it into decides/);
  assert.equal(CODE_FOR.host, "PC you want to reach");
  assert.equal(CODE_FOR.remote, "phone or laptop you reach from");
});

test("the add-device hint says where each role's code is typed, PC first, and never sends a PC to the client's dialog", () => {
  assert.ok(ADD_DEVICE_HINT.startsWith("Get a one-time code, then enter it on the device. "));
  assert.ok(ADD_DEVICE_HINT.indexOf(WHERE_TO_ENTER.host) < ADD_DEVICE_HINT.indexOf(WHERE_TO_ENTER.remote));
  assert.match(WHERE_TO_ENTER.host, /On Windows, open Back Channel on your PC → Account → Connect this PC\. On a Mac, choose Register this Mac\./);
  // Every direction is app → page → control, with the label each app shows (docs/vocabulary.md).
  assert.match(WHERE_TO_ENTER.remote, /^On a phone: Back Channel Remote → Settings → Back Channel account → Register this phone\. /);
  assert.match(WHERE_TO_ENTER.remote, /On a laptop you reach from: Back Channel Remote client → Internet access… → Register as a remote\.$/);
  assert.match(ADD_DEVICE_HINT, /Codes work once and expire after 10 minutes\.$/);
});

test("Your devices distinguishes a configured relay from live reachability", () => {
  assert.equal(deviceRoleLine("host", true), "PC · relay on");
  assert.equal(deviceRoleLine("host", false), "PC · relay off");
  assert.equal(deviceRoleLine("remote", true), "Phone or laptop · reaches your PCs");
  assert.equal(deviceRoleLine("remote", false), "Phone or laptop · reaches your PCs");
  assert.deepEqual(ROLE_NOUN, { host: "PC", remote: "Phone or laptop" });
});

test("the connection guide gives the first actionable step using only known account and host settings", () => {
  const pc = { enabled: true, relayEnabled: true, routePublishedAt: "2026-12-01T00:00:00Z", accountPairing: true };
  const account = { rollout: true, entitled: true };
  assert.match(connectionGuide({ ...pc, enabled: false }, account, true), /disabled/);
  assert.match(connectionGuide(pc, { ...account, rollout: false }, true), /switched off/);
  assert.match(connectionGuide(pc, { ...account, entitled: false }, true), /account plan/);
  assert.match(connectionGuide({ ...pc, relayEnabled: false }, account, true), /Reachable from anywhere/);
  assert.match(connectionGuide({ ...pc, routePublishedAt: undefined }, account, true), /check its connection settings/);
  assert.match(connectionGuide({ ...pc, routePublishedAt: null }, account, true), /has not published/);
  assert.match(connectionGuide(pc, account, false), /Add → A phone or laptop/);
  assert.match(connectionGuide({ ...pc, accountPairing: false }, account, true), /pairing code from this PC/);
  assert.match(connectionGuide(pc, account, true), /compare its fingerprint/);
});

test("the agent-readiness how-to for an unregistered PC points at Devices → Add → A PC on the website", () => {
  assert.equal(HOW_TO.registered, `On Windows, open Back Channel on your PC → Account → Connect this PC, with a code from the website: Back Channel → Devices → Add → ${ADD_CHOICE.host}.`);
});
