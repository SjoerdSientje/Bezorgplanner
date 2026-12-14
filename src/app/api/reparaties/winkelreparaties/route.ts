import { NextRequest, NextResponse } from "next/server";
import { requireAccountEmail } from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import { listOpenWinkelreparaties } from "@/lib/winkelreparaties";

export const dynamic = "force-dynamic";

/** GET — open winkelreparaties (werkplaats + afgeronde ophaalritten). */
export async function GET(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const supabase = createServerSupabaseClient();
    const orders = await listOpenWinkelreparaties(supabase, ownerEmail);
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
