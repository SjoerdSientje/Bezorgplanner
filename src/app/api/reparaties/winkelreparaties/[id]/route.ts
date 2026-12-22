import { NextRequest, NextResponse } from "next/server";
import { requireAccountEmail } from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import {
  isOpenWinkelafhaalOrder,
  isOpenWinkelreparatie,
  parseTerugbrengenIntentie,
  parseWinkelStatus,
  parseWinkelWachtReden,
} from "@/lib/winkelreparaties";
import type { Order } from "@/types/database";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function loadOpenOrder(
  ownerEmail: string,
  id: string
): Promise<Order> {
  const supabase = createServerSupabaseClient();
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("id", id)
    .eq("source", "reparatie")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Order niet gevonden.");
  const order = data as Order;
  if (!isOpenWinkelreparatie(order) && !isOpenWinkelafhaalOrder(order)) {
    throw new Error("Order staat niet (meer) op Winkelreparaties.");
  }
  return order;
}

/** GET — detail open winkelreparatie. */
export async function GET(request: NextRequest, context: Ctx) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const { id } = await context.params;
    const order = await loadOpenOrder(ownerEmail, String(id ?? "").trim());
    return NextResponse.json(
      { order },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Ophalen mislukt.";
    const status = msg.includes("niet gevonden") ? 404 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

/** PATCH — status, intentie, notities, contactvelden, producten. */
export async function PATCH(request: NextRequest, context: Ctx) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const { id } = await context.params;
    const orderId = String(id ?? "").trim();
    const existing = await loadOpenOrder(ownerEmail, orderId);

    const body = await request.json();
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if ("winkel_status" in body) {
      const status = parseWinkelStatus(body.winkel_status);
      if (!status) {
        return NextResponse.json(
          { error: "Ongeldige winkel_status." },
          { status: 400 }
        );
      }
      patch.winkel_status = status;
      if (status === "wachtend") {
        const reden = parseWinkelWachtReden(body.winkel_wacht_reden);
        if (!reden) {
          return NextResponse.json(
            {
              error:
                "Kies een wachtreeden (onderdeel, goedkeuring of schadeclaim).",
            },
            { status: 400 }
          );
        }
        patch.winkel_wacht_reden = reden;
      } else {
        patch.winkel_wacht_reden = null;
      }
    } else if ("winkel_wacht_reden" in body) {
      const reden = parseWinkelWachtReden(body.winkel_wacht_reden);
      patch.winkel_wacht_reden = reden;
    }

    if ("bestelling_totaal_prijs" in body) {
      const n = Number(body.bestelling_totaal_prijs);
      patch.bestelling_totaal_prijs = Number.isFinite(n) ? n : null;
    }

    if ("klant_heeft_garantie" in body) {
      const raw = String(body.klant_heeft_garantie ?? "")
        .trim()
        .toLowerCase();
      if (raw === "ja" || raw === "nee" || raw === "onbekend") {
        patch.klant_heeft_garantie = raw;
        if (raw !== "nee") patch.garantie_niet_reden = null;
      } else if (body.klant_heeft_garantie == null || body.klant_heeft_garantie === "") {
        patch.klant_heeft_garantie = "onbekend";
        patch.garantie_niet_reden = null;
      } else {
        return NextResponse.json(
          { error: "Ongeldige garantie-status (ja/nee/onbekend)." },
          { status: 400 }
        );
      }
    }

    if ("garantie_niet_reden" in body) {
      const status = String(
        patch.klant_heeft_garantie ?? existing.klant_heeft_garantie ?? ""
      )
        .trim()
        .toLowerCase();
      if (status === "nee") {
        const t = String(body.garantie_niet_reden ?? "").trim();
        patch.garantie_niet_reden = t || null;
      } else {
        patch.garantie_niet_reden = null;
      }
    }

    if ("vergoeding_via_verzekering" in body) {
      patch.vergoeding_via_verzekering = Boolean(body.vergoeding_via_verzekering);
      if (!patch.vergoeding_via_verzekering) {
        patch.via_ons_verzekerd = null;
        patch.eigen_risico_pct = null;
        patch.eigen_risico_bedrag = null;
      }
    }

    if ("via_ons_verzekerd" in body) {
      if (body.via_ons_verzekerd == null || body.via_ons_verzekerd === "") {
        patch.via_ons_verzekerd = null;
      } else {
        patch.via_ons_verzekerd = Boolean(body.via_ons_verzekerd);
      }
    }

    if ("eigen_risico_pct" in body) {
      if (body.eigen_risico_pct == null || body.eigen_risico_pct === "") {
        patch.eigen_risico_pct = null;
      } else {
        const pct =
          typeof body.eigen_risico_pct === "number"
            ? body.eigen_risico_pct
            : parseFloat(String(body.eigen_risico_pct).replace(",", "."));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          return NextResponse.json(
            { error: "Eigen risico moet tussen 0 en 100% liggen." },
            { status: 400 }
          );
        }
        patch.eigen_risico_pct = Math.round(pct * 100) / 100;
      }
    }

    if ("eigen_risico_bedrag" in body) {
      if (body.eigen_risico_bedrag == null || body.eigen_risico_bedrag === "") {
        patch.eigen_risico_bedrag = null;
      } else {
        const b =
          typeof body.eigen_risico_bedrag === "number"
            ? body.eigen_risico_bedrag
            : parseFloat(String(body.eigen_risico_bedrag).replace(",", "."));
        if (!Number.isFinite(b) || b < 0) {
          return NextResponse.json(
            { error: "Eigen risico-bedrag is ongeldig." },
            { status: 400 }
          );
        }
        patch.eigen_risico_bedrag = Math.round(b * 100) / 100;
      }
    }

    if ("terugbrengen_intentie" in body) {
      const intentie = parseTerugbrengenIntentie(body.terugbrengen_intentie);
      if (!intentie) {
        return NextResponse.json(
          { error: "Ongeldige terugbrengen_intentie." },
          { status: 400 }
        );
      }
      patch.terugbrengen_intentie = intentie;
    }

    for (const key of [
      "achtergrondverhaal",
      "opmerkingen_klant",
      "producten",
      "line_items_json",
      "reparatie_regels_json",
      "naam",
      "email",
      "telefoon_nummer",
      "telefoon_e164",
      "volledig_adres",
      "adres_url",
      "bel_link",
      "model",
      "moneybird_estimate_id",
      "moneybird_estimate_number",
    ] as const) {
      if (key in body) {
        const v = body[key];
        if (key === "reparatie_regels_json" || key === "line_items_json") {
          patch[key] = v ?? null;
          continue;
        }
        patch[key] =
          v == null || v === ""
            ? null
            : typeof v === "string"
              ? v.trim() || null
              : v;
      }
    }

    if ("te_betalen" in body) {
      const n = Number(body.te_betalen);
      patch.te_betalen = Number.isFinite(n) ? n : null;
    }

    const supabase = createServerSupabaseClient();
    const { data, error } = await supabase
      .from("orders")
      .update(patch)
      .eq("id", orderId)
      .eq("owner_email", ownerEmail)
      .select("*")
      .single();
    if (error) throw new Error(error.message);

    return NextResponse.json({ order: data });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Bijwerken mislukt.";
    const status = msg.includes("niet gevonden") ? 404 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
