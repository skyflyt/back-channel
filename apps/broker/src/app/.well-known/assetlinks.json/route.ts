import { NextResponse } from "next/server";
import { assetLinks } from "@/lib/android-app";

// Digital Asset Links: lets the BC Remote app use back-channel.app passkeys and open its sign-in App Link
// (src/lib/android-app.ts). Read per request, not at build: ANDROID_APP_LINK_CERTS is a runtime setting.
export const dynamic = "force-dynamic";
export const GET = () => NextResponse.json(assetLinks(), { headers: { "Cache-Control": "public, max-age=3600" } });
