import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase";
import { requireAccountEmail } from "@/lib/account";
import { isMpPausedForOwner } from "@/lib/mp-pause";
import { rollForwardPastPlanningSlots } from "@/lib/planning-promote";
import { withTimeout } from "@/lib/fetch-timeout";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/planning
 * Returns planning rows (planning_slots + order data) for the Bezorgplanner sheet.
 */
export async function GET(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const supabase = createServerSupabaseClient();
    await withTimeout(
      rollForwardPastPlanningSlots(ownerEmail, supabase as any),
      2500,
      0,
      "planning rollForward"
    );

    const PLANNING_ORDER_SELECT = [
      "id",
      "status",
      "source",
      "type",
      "reparatie_betaalwijze",
      "te_betalen",
      "al_betaald",
      "betaald",
      "bezorgtijd_voorkeur",
      "route_nummer",
      "route_naam",
      "leg_nummer",
      "rit_nummer",
      "order_nummer",
      "naam",
      "adres_url",
      "bel_link",
      "bestelling_totaal_prijs",
      "aantal_fietsen",
      "producten",
      "line_items_json",
      "opmerkingen_klant",
      "volledig_adres",
      "telefoon_nummer",
      "email",
    ].join(", ");

    const slotsBundle = await withTimeout(
      Promise.all([
        isMpPausedForOwner(supabase, ownerEmail),
        supabase
          .from("planning_slots")
          .select("id, datum, volgorde, aankomsttijd, tijd_opmerking, status, order_id")
          .eq("owner_email", ownerEmail)
          .neq("status", "afgerond")
          .order("datum", { ascending: true })
          .order("volgorde", { ascending: true }),
      ]),
      15_000,
      null,
      "planning slots query"
    );

    if (!slotsBundle) {
      return NextResponse.json(
        { error: "Database reageert niet. Probeer opnieuw." },
        { status: 503 }
      );
    }

    const [mpPaused, slotsResult] = slotsBundle;

    const { data: slots, error: slotsErr } = slotsResult;
    if (slotsErr) {
      console.error("[api/planning]", slotsErr);
      return NextResponse.json(
        { error: "Planning ophalen mislukt." },
        { status: 500 }
      );
    }

    const slotList = slots ?? [];
    if (slotList.length === 0) {
      return NextResponse.json({ rows: [] });
    }

    const orderIds = slotList.map((s: { order_id: string }) => s.order_id);
    const ordersResult = await withTimeout(
      Promise.resolve(
        supabase
          .from("orders")
          .select(PLANNING_ORDER_SELECT)
          .eq("owner_email", ownerEmail)
          .in("id", orderIds)
      ),
      15_000,
      null,
      "planning orders query"
    );

    if (!ordersResult) {
      return NextResponse.json(
        { error: "Database reageert niet. Probeer opnieuw." },
        { status: 503 }
      );
    }

    const { data: ordersData, error: ordersErr } = ordersResult;

    if (ordersErr) {
      console.error("[api/planning] orders", ordersErr);
      return NextResponse.json(
        { error: "Orders ophalen mislukt." },
        { status: 500 }
      );
    }

    const ordersById = new Map(
      ((ordersData ?? []) as unknown as Record<string, unknown>[]).map((o) => [
        o.id,
        o,
      ])
    );

    const rows = slotList
      .map((slot: Record<string, unknown>) => {
        const o = (ordersById.get(slot.order_id) as Record<string, unknown> | undefined) ?? {};
        const oStatus = String(o.status ?? "");

        // We tonen alleen orders die nog actief in de planning zitten.
        // Zodra je een order afrondt, zet je `orders.status` naar `bezorgd`/`mp_orders`.
        // Ook als `planning_slots` nog even blijven bestaan, mogen ze dan niet meer in de Planning sheet verschijnen.
        if (oStatus !== "ritjes_vandaag" && oStatus !== "gepland") return null;

        const source = String(o.source ?? "");
        if (mpPaused && source === "mp") return null;
        const type = String(o.type ?? "");
        const reparatieBetaal = String(o.reparatie_betaalwijze ?? "").toLowerCase();
        const teBetalenNum =
          o.te_betalen != null && Number.isFinite(Number(o.te_betalen))
            ? Number(o.te_betalen)
            : null;
        const alBetaaldNum =
          o.al_betaald != null && Number.isFinite(Number(o.al_betaald))
            ? Number(o.al_betaald)
            : null;
        const betaaldBool =
          teBetalenNum != null ? teBetalenNum < 0.01 : o.betaald === true;

        let betaalwijze = "Factuur betaling aan deur";
        if (source === "mp") {
          betaalwijze = "contant aan deur";
        } else if (source === "reparatie") {
          if (type === "reparatie_ophalen") {
            betaalwijze = "betaling na reparatie";
          } else if (reparatieBetaal === "contant") {
            betaalwijze = "contant aan deur";
          } else {
            betaalwijze = "factuur betaling aan deur";
          }
        } else if (betaaldBool) {
          betaalwijze = "was al betaald";
        } else if ((alBetaaldNum ?? 0) >= 0.01) {
          betaalwijze = "deels betaald";
        }

        const bezorgtijdVoorkeur = String(o.bezorgtijd_voorkeur ?? "").trim();
        const tijdOpmerking = bezorgtijdVoorkeur || String(slot.tijd_opmerking ?? "").trim();

        return {
          slot_id: slot.id,
          order_id: slot.order_id,
          datum: slot.datum,
          volgorde: slot.volgorde,
          aankomsttijd: slot.aankomsttijd ?? "",
          /** Parallelle routes (1, 2, …) of null bij één bus / grote bus */
          route_nummer: o.route_nummer != null ? Number(o.route_nummer) : null,
          route_naam: o.route_naam != null ? String(o.route_naam) : null,
          leg_nummer: o.leg_nummer != null ? Number(o.leg_nummer) : null,
          rit_nummer: o.rit_nummer,
          tijd_opmerking: tijdOpmerking,
          order_nummer: o.order_nummer ?? "",
          naam: o.naam ?? "",
          adres_url: o.adres_url ?? "",
          bel_link: o.bel_link ?? "",
          bestelling_totaal_prijs: o.bestelling_totaal_prijs ?? "",
          betaalwijze,
          al_betaald: alBetaaldNum ?? "",
          te_betalen: teBetalenNum ?? "",
          aantal_fietsen: o.aantal_fietsen ?? "",
          producten: o.producten ?? "",
          line_items_json: o.line_items_json ?? "",
          opmerking_klant: o.opmerkingen_klant ?? "",
          volledig_adres: o.volledig_adres ?? "",
          telefoon_nummer: o.telefoon_nummer ?? "",
          email: o.email ?? "",
        };
      })
      .filter((r) => r != null);

    return NextResponse.json(
      { rows },
      { headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
    );
  } catch (e) {
    console.error("[api/planning]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}
