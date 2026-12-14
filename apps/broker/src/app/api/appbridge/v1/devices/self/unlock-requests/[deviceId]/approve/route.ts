import { NextRequest } from "next/server";
import { approveUnlockFromDevice } from "@/lib/appbridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/appbridge/v1/devices/self/unlock-requests/{deviceId}/approve: an approved device approves a held one (S5).
export async function POST(req: NextRequest, context: { params: Promise<{ deviceId: string }> }) {
  return approveUnlockFromDevice(req, (await context.params).deviceId);
}
