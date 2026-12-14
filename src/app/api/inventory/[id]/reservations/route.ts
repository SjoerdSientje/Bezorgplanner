import { NextRequest, NextResponse } from "next/server";
import { getInventoryOwnerEmail, requireAccountEmail } from "@/lib/account";
import { getInventoryMutationsForProductLastDays } from "@/lib/inventory";
import { listReservationsForInventoryProduct } from "@/lib/inventory-reservations";
import { createServerSupabaseClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/** Reserveringen + werkelijk/gereserveerd/verkoopbaar + mutaties (7 dagen) voor één voorraadregel. */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    requireAccountEmail(request);
    const ownerEmail = getInventoryOwnerEmail(request);
    const { id } = await context.params;
    const productId = String(id ?? "").trim();
    if (!productId) {
      return NextResponse.json({ error: "id is verplicht." }, { status: 400 });
    }

    const supabase = createServerSupabaseClient();
    const [detail, recentMutations] = await Promise.all([
      listReservationsForInventoryProduct(supabase, ownerEmail, productId),
      getInventoryMutationsForProductLastDays(supabase, ownerEmail, productId, 7),
    ]);

    return NextResponse.json(
      { ...detail, recentMutations },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Ophalen mislukt." },
      { status: 500 }
    );
  }
}
