/**
 * AppBridge device codes and installation ids, on their own so the OAuth token route (the install grant,
 * src/lib/install-grant.ts) needn't load all of src/lib/appbridge.ts. Imports nothing but node:crypto.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";

/** Unambiguous: no 0/O, 1/I/L. 31^8 codes. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** A new device code, ABD-XXXX-XXXX (one-use; only its sha256 is stored). */
export function newDeviceCode(): string {
  const part = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]).join("");
  return `ABD-${part()}-${part()}`;
}

/** The stored form of a device code. */
export const deviceCodeHash = (code: string) => createHash("sha256").update(code).digest("hex");

/** A new installation id (S4): 22 characters of base64url, the shape of a device id. */
export const newInstallationId = () => randomBytes(16).toString("base64url");
