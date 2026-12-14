import { NextRequest, NextResponse } from "next/server";
import { requireAccountEmail } from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import { listAfgerondeReparaties } from "@/lib/winkelreparaties";

export const dynamic = "force-dynamic";

/** GET — afgeronde reparatie-orders (status bezorgd), nieuwste eerst. */
export async function GET(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const supabase = createServerSupabaseClient();
    const orders = await listAfgerondeReparaties(supabase, ownerEmail);
    return NextResponse.json(
      { orders },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Ophalen mislukt." },
      { status: 401 }
    );
  }
}
