import { NextRequest } from "next/server";
import { listUnlockRequests } from "@/lib/appbridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/appbridge/v1/devices/self/unlock-requests: held devices an approved phone or laptop may approve (S5).
export const GET = (req: NextRequest) => listUnlockRequests(req);
