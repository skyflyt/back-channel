import { NextRequest } from "next/server";
import { approveUnlockFromDashboard } from "@/lib/appbridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/appbridge/v1/account/devices/{id}/approve-unlock: the dashboard approves a held device, with a passkey (S5).
export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return approveUnlockFromDashboard(req, (await context.params).id);
}
