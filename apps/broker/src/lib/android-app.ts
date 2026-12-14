/**
 * The BC Remote Android app that may use back-channel.app passkeys (Digital Asset Links, /.well-known/assetlinks.json)
 * and answer secret requests with them (src/lib/secrets-device.ts). A passkey prompt raised by an Android app carries
 * the origin "android:apk-key-hash:<base64url SHA-256 of its signing certificate>", not https://back-channel.app.
 *
 * Only the release signing identity, ruled 2026-10-20: the development build is debuggable, so anything on a
 * PC with ADB to the phone could drive its approval screen. The PC's secret broker pins the same origin itself
 * (secret-broker webauthn.ANDROID_APP_CERTS); listing an app here alone lets nothing approve.
 */
export const ANDROID_APPS: readonly { packageName: string; certSha256: string }[] = [
  // The regular app, signed with the release key alone. Not through a key-rotation lineage: on the owner's phone a
  // rotated app's passkey origin named the lineage's first (debug) certificate, so its answers failed here
  // (2026-10-22). The pilot app (dev.appbridge.android.pilot) is retired: the regular app does its job.
  { packageName: "dev.appbridge.android", certSha256: "8e8d2d500fa2234e4d71570a4fffc558d6362f4914201093b5b28c31bb721295" },
];

const colonHex = (hex: string) => hex.toUpperCase().match(/../g)!.join(":");

/** The package the App Link opens. The debug build has the same applicationId (appbridge src/android/app/build.gradle.kts). */
export const APP_LINK_PACKAGE = "dev.appbridge.android";

/**
 * More signing certificates that may open https://back-channel.app/app/callback, the Back Channel Remote sign-in's
 * App Link (same-account access S8), from ANDROID_APP_LINK_CERTS: SHA-256 certificate fingerprints, separated by ";"
 * or "," (hex, colons optional). For the debug build's signer. They get the App Link relation only, never
 * get_login_creds: a debuggable build must not use back-channel.app passkeys (ruled 2026-10-20). The release
 * signer above has both already. Unset or empty: none. A malformed entry is skipped, never served.
 */
export function appLinkCerts(env: string | undefined = process.env.ANDROID_APP_LINK_CERTS): string[] {
  const pinned = new Set(ANDROID_APPS.map((a) => a.certSha256));
  const out: string[] = [];
  for (const raw of (env ?? "").split(/[;,]/)) {
    const hex = raw.trim().replace(/:/g, "").toLowerCase();
    if (/^[0-9a-f]{64}$/.test(hex) && !pinned.has(hex) && !out.includes(hex)) out.push(hex);
  }
  return out;
}

/** The origins a WebAuthn assertion from one of these apps carries. */
export function androidOrigins(): string[] {
  return [...new Set(ANDROID_APPS.map((a) => `android:apk-key-hash:${Buffer.from(a.certSha256, "hex").toString("base64url")}`))];
}

/**
 * The Digital Asset Links statement: these apps share back-channel.app's sign-in credentials (passkeys) and open its
 * App Links (the S8 sign-in's https://back-channel.app/app/callback). Extra App Link signers (appLinkCerts) get the
 * App Link relation alone.
 */
export function assetLinks(env: string | undefined = process.env.ANDROID_APP_LINK_CERTS) {
  const extra = appLinkCerts(env);
  return [
    ...ANDROID_APPS.map((a) => ({
      // Both, as Google's passkey guide for Android apps lists: Play Services refused get_login_creds alone on the
      // phone ("[50152] RP ID cannot be validated", 2026-10-20) though the Digital Asset Links API said linked.
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: a.packageName, sha256_cert_fingerprints: [colonHex(a.certSha256)] },
    })),
    ...(extra.length ? [{
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: APP_LINK_PACKAGE, sha256_cert_fingerprints: extra.map(colonHex) },
    }] : []),
  ];
}
