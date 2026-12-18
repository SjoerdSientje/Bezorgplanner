import { NextRequest, NextResponse } from "next/server";
import { requireAccountEmail } from "@/lib/account";
import { PAKKETJES_BEZORGER_NAAM } from "@/lib/pakketjes-order-history";
import { createServerSupabaseClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/** GET — afgehandelde Shopify-pakketjes (status bezorgd), nieuwste eerst. */
export async function GET(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const supabase = createServerSupabaseClient();

    const { data: orders, error } = await supabase
      .from("orders")
      .select(
        "id, order_nummer, naam, producten, bestelling_totaal_prijs, afgerond_at, datum, email, telefoon_nummer, link_factuur, moneybird_invoice_id, order_id"
      )
      .eq("owner_email", ownerEmail)
      .eq("source", "shopify")
      .eq("status", "bezorgd")
      .eq("bezorger_naam", PAKKETJES_BEZORGER_NAAM)
      .order("afgerond_at", { ascending: false, nullsFirst: false })
      .range(0, 9999);

    if (error) {
      console.error("[api/bezorgde-pakketjes] query", error);
      return NextResponse.json({ error: "Ophalen mislukt." }, { status: 500 });
    }

    return NextResponse.json(
      { orders: orders ?? [] },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("[api/bezorgde-pakketjes]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Ophalen mislukt." },
      { status: 401 }
    );
  }
}
