import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase";
import { sendWhatsAppByEvent } from "@/lib/whatsapp";
import {
  mayCreateMoneybirdInvoicesForOwner,
  requireAccountEmail,
} from "@/lib/account";
import { verwerkGarantiebewijs } from "@/lib/garantiebewijs";
import { promoteRitjesVoorMorgen } from "@/lib/planning-promote";
import { inferCompletedStatus } from "@/lib/order-completion";
import { attachMoneybirdFactuurForOrder } from "@/lib/order-factuur";
import { appendAchtergrondverhaal } from "@/lib/order-medewerker";

export const dynamic = "force-dynamic";

const PAYMENT_OPTIONS = new Set([
  "Was al betaald",
  "Factuur betaling aan deur",
  "Contant aan deur",
  "Opgehaald",
  "Garantie",
  "Anders",
]);
const MAKE_AFRONDEN_WEBHOOK_URL =
  "https://hook.eu2.make.com/vuvbe7u93yr2lbg8augxh23gu7u22sgd";
const MAKE_AFRONDEN_OWNER_EMAIL = "info@koopjefatbike.nl";

function isMpTagged(mpTags: unknown): boolean {
  const t = String(mpTags ?? "").toLowerCase();
  // Match zowel "MP" als "mp" als losse tag of onderdeel van comma/space-separated tekst
  return /\bmp\b/.test(t);
}

function isMpOrderNummer(orderNummer: unknown): boolean {
  return /^#mp/i.test(String(orderNummer ?? "").trim());
}

export async function POST(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.orderId ?? "").trim();
    const bezorgerNaam = String(body.bezorger_naam ?? "").trim();
    const betaalOptie = String(body.betaal_optie ?? "").trim();
    const betaalAnders = String(body.betaal_anders ?? "").trim();
    const betaalBedragRaw = body.betaal_bedrag;
    const betaalBedragNum =
      betaalBedragRaw === undefined || betaalBedragRaw === null || String(betaalBedragRaw).trim() === ""
        ? null
        : parseFloat(String(betaalBedragRaw).replace(",", "."));
    const serienummerInput = String(body.serienummer ?? "").trim();
    const reparatieRegels = Array.isArray(body.reparatie_regels)
      ? body.reparatie_regels
      : null;
    const convertToOphalen = Boolean(body.convert_to_ophalen);
    const convertToReparatieDeur = Boolean(body.convert_to_reparatie_deur);
    const reparatieBetaalwijzeBody = String(body.reparatie_betaalwijze ?? "")
      .trim()
      .toLowerCase();
    const achtergrondverhaalToevoeging = String(
      body.achtergrondverhaal_toevoeging ?? ""
    ).trim();
    const ophalenMeegenomenAntwoorden = body.ophalen_meegenomen;
    const ophalenMeegenomenTeruggegeven = body.ophalen_meegenomen_teruggegeven;

    if (!orderId) {
      return NextResponse.json({ error: "Order-id ontbreekt." }, { status: 400 });
    }
    if (!bezorgerNaam) {
      return NextResponse.json({ error: "Naam bezorger ontbreekt." }, { status: 400 });
    }
    if (!PAYMENT_OPTIONS.has(betaalOptie)) {
      return NextResponse.json({ error: "Ongeldige betaaloptie." }, { status: 400 });
    }
    const betaalmethode =
      betaalOptie === "Anders" ? (betaalAnders || "Anders") : betaalOptie;
    const needsBedrag =
      betaalOptie === "Factuur betaling aan deur" || betaalOptie === "Contant aan deur";
    if (needsBedrag) {
      if (betaalBedragNum == null || Number.isNaN(betaalBedragNum) || betaalBedragNum < 0) {
        return NextResponse.json({ error: "Bedrag ontbreekt of ongeldig." }, { status: 400 });
      }
    }

    const supabase = createServerSupabaseClient();

    // Haal order op om MP-tag te bepalen
    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .select("*")
      .eq("owner_email", ownerEmail)
      .eq("id", orderId)
      .maybeSingle();
    if (orderErr) {
      console.error("[api/afronden] order", orderErr);
      return NextResponse.json({ error: "Order ophalen mislukt." }, { status: 500 });
    }
    if (!order) {
      return NextResponse.json({ error: "Order niet gevonden." }, { status: 404 });
    }

    const reparatieWilFactuur =
      reparatieBetaalwijzeBody === "factuur"
        ? true
        : reparatieBetaalwijzeBody === "contant"
          ? false
          : String(order.reparatie_betaalwijze ?? "") === "factuur";

    // Reparatie aan huis: producten/arbeid controleren of omzetten naar ophalen.
    // Ophalen → reparatie aan huis: type flip + zelfde producten/factuur-pad.
    let reparatieInvoiceId =
      (order.moneybird_invoice_id as string | null | undefined) ?? null;
    let reparatieLineItemsForDeduct: Array<{
      name?: string | null;
      price?: string | number | null;
      quantity?: number | null;
      product_id?: string | number | null;
      variant_id?: string | number | null;
    }> = [];
    let convertedToOphalen = false;
    let convertedToReparatieDeur = false;

    if (
      order.type === "reparatie_ophalen" &&
      convertToReparatieDeur &&
      !convertToOphalen
    ) {
      await supabase
        .from("orders")
        .update({
          type: "reparatie_deur",
          producten_nog_niet_bekend: false,
          // Ophaal-wachtkamer velden wissen — dit wordt een normale deur-afronding.
          opgehaald_at: null,
          opgehaald_door: null,
          ophalen_meegenomen_json: null,
          ophalen_afgehandeld_via: null,
        })
        .eq("id", orderId)
        .eq("owner_email", ownerEmail);
      convertedToReparatieDeur = true;
      (order as { type?: string }).type = "reparatie_deur";
    }

    if (order.type === "reparatie_deur" && convertToOphalen) {
      const {
        buildReparatieLineItemsJson,
      } = await import("@/lib/reparaties");
      const { deleteReparatieSalesInvoice } = await import("@/lib/moneybird");

      // Conceptfactuur verwijderen als de order niet op contant stond.
      if (
        mayCreateMoneybirdInvoicesForOwner(ownerEmail) &&
        String(order.reparatie_betaalwijze ?? "") !== "contant"
      ) {
        try {
          await deleteReparatieSalesInvoice({
            orderId,
            invoiceId: reparatieInvoiceId,
          });
        } catch (delErr) {
          console.error("[api/afronden] reparatie moneybird delete (→ophalen):", delErr);
        }
      }

      const modelnaam = String((order as { model?: string | null }).model ?? "").trim();
      const { buildReparatieProductenKolom } = await import("@/lib/reparaties");
      const ophalenLineItems = [
        {
          name: "Ophalen",
          price: 0,
          quantity: 1,
          properties: [] as { name: string; value: string }[],
        },
      ];
      await supabase
        .from("orders")
        .update({
          type: "reparatie_ophalen",
          reparatie_betaalwijze: "contant",
          producten_nog_niet_bekend: false,
          reparatie_regels_json: [],
          producten: buildReparatieProductenKolom({
            soort: "reparatie_ophalen",
            modelnaam: modelnaam || null,
          }),
          line_items_json: buildReparatieLineItemsJson(ophalenLineItems as any),
          bestelling_totaal_prijs: 0,
          moneybird_invoice_id: null,
          voorrij_km: null,
          voorrij_bedrag: null,
        })
        .eq("id", orderId)
        .eq("owner_email", ownerEmail);

      convertedToOphalen = true;
      (order as { type?: string }).type = "reparatie_ophalen";
    } else if (order.type === "reparatie_deur") {
      // Altijd producten/arbeid toepassen (nieuw invullen of bestaande bijwerken).
      const hasContent =
        Array.isArray(reparatieRegels) &&
        reparatieRegels.some((r: Record<string, unknown>) => {
          const naam = String(r.onderdeel_naam ?? r.naam ?? "").trim();
          const uren = Number(r.arbeid_uren) || 0;
          return Boolean(naam) || uren > 0;
        });
      if (!hasContent) {
        return NextResponse.json(
          {
            error:
              Boolean(order.producten_nog_niet_bekend)
                ? "Vul eerst de gebruikte producten en arbeidsuren in (er stond vrije tekst)."
                : "Controleer of vul producten en arbeidsuren in vóór afronden.",
          },
          { status: 400 }
        );
      }

      const {
        buildReparatieShopifyLineItems,
        buildReparatieLineItemsJson,
        buildReparatieProductenKolom,
        sumLineItemsIncl,
      } = await import("@/lib/reparaties");
      const { upsertReparatieSalesInvoice } = await import("@/lib/moneybird");

      const expanded = (reparatieRegels ?? []).map((r: Record<string, unknown>) => ({
        kind: "custom" as const,
        naam: String(r.naam ?? r.onderdeel_naam ?? "Reparatie"),
        onderdeel_naam: String(r.onderdeel_naam ?? r.naam ?? ""),
        onderdeel_prijs_incl: Number(r.onderdeel_prijs_incl) || 0,
        shopify_product_id: r.shopify_product_id != null ? Number(r.shopify_product_id) : null,
        shopify_variant_id: r.shopify_variant_id != null ? Number(r.shopify_variant_id) : null,
        arbeid_uren: Number(r.arbeid_uren) || 0,
        kolom_tekst: r.kolom_tekst != null ? String(r.kolom_tekst) : null,
      }));
      if (order.voorrij_bedrag != null && Number(order.voorrij_bedrag) >= 0.01) {
        expanded.push({
          kind: "voorrijkosten" as const,
          naam: "Voorrijkosten",
          onderdeel_naam: "",
          onderdeel_prijs_incl: 0,
          shopify_product_id: null,
          shopify_variant_id: null,
          arbeid_uren: 0,
          voorrij_bedrag: Number(order.voorrij_bedrag),
        } as any);
      }

      const lineItems = buildReparatieShopifyLineItems(expanded as any);
      reparatieLineItemsForDeduct = lineItems;
      const totaal = sumLineItemsIncl(lineItems);
      const regelsForStore = expanded.filter(
        (r: { kind: string }) => r.kind !== "voorrijkosten"
      );
      await supabase
        .from("orders")
        .update({
          producten: buildReparatieProductenKolom({
            soort: (String(order.type ?? "reparatie_deur") ||
              "reparatie_deur") as
              | "reparatie_deur"
              | "reparatie_ophalen"
              | "reparatie_terugbrengen",
            modelnaam: String((order as { model?: string | null }).model ?? "").trim() || null,
            regels: regelsForStore,
            voorrijBedrag:
              order.voorrij_bedrag != null && Number.isFinite(Number(order.voorrij_bedrag))
                ? Number(order.voorrij_bedrag)
                : null,
          }),
          line_items_json: buildReparatieLineItemsJson(lineItems),
          bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
          producten_nog_niet_bekend: false,
          reparatie_regels_json: regelsForStore,
          reparatie_betaalwijze: reparatieWilFactuur ? "factuur" : "contant",
        })
        .eq("id", orderId)
        .eq("owner_email", ownerEmail);

      if (reparatieWilFactuur && mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
        try {
          const inv = await upsertReparatieSalesInvoice({
            orderId,
            orderNummer: String(order.order_nummer ?? orderId),
            existingInvoiceId: reparatieInvoiceId,
            contact: {
              email: String(order.email ?? "onbekend@koopjefatbike.nl"),
              lastname: String(order.naam ?? "Klant"),
              phone: String(order.telefoon_e164 ?? order.telefoon_nummer ?? ""),
              address1: String(order.volledig_adres ?? ""),
            },
            lines: lineItems
              .filter((li) => {
                const n = String(li.name).toLowerCase();
                return (
                  n !== "producten nog niet bekend" &&
                  !n.startsWith("vrije tekst")
                );
              })
              .map((li) => ({
                description: String(li.name ?? ""),
                priceIncl:
                  typeof li.price === "number"
                    ? li.price
                    : parseFloat(String(li.price ?? 0)) || 0,
                quantity: Math.max(1, Math.floor(Number(li.quantity ?? 1))),
              })),
          });
          if (inv?.id) {
            reparatieInvoiceId = inv.id;
            await supabase
              .from("orders")
              .update({ moneybird_invoice_id: inv.id })
              .eq("id", orderId);
          } else {
            return NextResponse.json(
              {
                error:
                  "Reparatie-factuur kon niet worden aangemaakt in Moneybird. Controleer de Moneybird-koppeling.",
              },
              { status: 500 }
            );
          }
        } catch (mbErr) {
          console.error("[api/afronden] reparatie moneybird:", mbErr);
          return NextResponse.json(
            {
              error:
                mbErr instanceof Error
                  ? `Reparatie-factuur mislukt: ${mbErr.message}`
                  : "Reparatie-factuur aanmaken/bijwerken mislukt.",
            },
            { status: 500 }
          );
        }
      } else if (reparatieWilFactuur && !mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
        reparatieInvoiceId = null;
        await supabase
          .from("orders")
          .update({ moneybird_invoice_id: null })
          .eq("id", orderId)
          .eq("owner_email", ownerEmail);
      } else {
        // Geen factuur: concept verwijderen als die er nog was.
        if (mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
          try {
            const { deleteReparatieSalesInvoice } = await import("@/lib/moneybird");
            await deleteReparatieSalesInvoice({
              orderId,
              invoiceId: reparatieInvoiceId,
            });
          } catch (delErr) {
            console.error("[api/afronden] reparatie moneybird delete (geen factuur):", delErr);
          }
        }
        reparatieInvoiceId = null;
        await supabase
          .from("orders")
          .update({ moneybird_invoice_id: null })
          .eq("id", orderId)
          .eq("owner_email", ownerEmail);
      }
    }

    // Reparatie aan huis: bij afronden factuur versturen + voorraad afschrijven
    // (niet bij omzetting naar ophalen). Terugbrengen: factuur/voorraad al bij aanmaken.
    let reparatieFactuurError: string | null = null;
    if (order.type === "reparatie_deur" && !convertedToOphalen) {
      if (reparatieWilFactuur && mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
        if (!reparatieInvoiceId) {
          return NextResponse.json(
            { error: "Geen Moneybird-factuur-id — kan factuur niet versturen." },
            { status: 500 }
          );
        }
        try {
          const { sendReparatieSalesInvoice } = await import("@/lib/moneybird");
          const sendRes = await sendReparatieSalesInvoice({
            orderId,
            invoiceId: reparatieInvoiceId,
            email: String(order.email ?? "").trim() || null,
          });
          if (!sendRes.sent) {
            const skipped = String(sendRes.skipped ?? "");
            // Al verstuurd/open/betaald → ok. Anders fout tonen.
            if (
              skipped.startsWith("state_") &&
              !skipped.includes("draft")
            ) {
              console.info(
                "[api/afronden] reparatie factuur al niet meer concept",
                reparatieInvoiceId,
                skipped
              );
            } else {
              reparatieFactuurError =
                sendRes.error ||
                (skipped === "no_invoice"
                  ? "Factuur niet gevonden in Moneybird."
                  : skipped === "moneybird_not_configured"
                    ? "Moneybird niet geconfigureerd."
                    : skipped === "send_failed"
                      ? "Moneybird weigerde het versturen (probeer handmatig in Moneybird)."
                      : skipped
                        ? `Factuur niet verzonden (${skipped}).`
                        : "Factuur niet verzonden.");
              console.error(
                "[api/afronden] reparatie moneybird send skip:",
                sendRes
              );
            }
          }
        } catch (sendErr) {
          console.error("[api/afronden] reparatie moneybird send:", sendErr);
          reparatieFactuurError =
            sendErr instanceof Error
              ? sendErr.message
              : "Factuur versturen mislukt.";
        }
        if (reparatieFactuurError) {
          return NextResponse.json(
            {
              error: `Order niet afgerond: factuur niet verzonden. ${reparatieFactuurError}`,
            },
            { status: 500 }
          );
        }
      }
      try {
        const { commitInventoryForReparatieOrder } = await import(
          "@/lib/inventory-reservations"
        );
        const { reparatieLineItemsForInventoryDeduction } = await import(
          "@/lib/inventory"
        );
        await commitInventoryForReparatieOrder(
          supabase,
          ownerEmail,
          orderId,
          String(order.order_nummer ?? orderId),
          reparatieLineItemsForInventoryDeduction(reparatieLineItemsForDeduct)
        );
      } catch (invErr) {
        console.error("[api/afronden] reparatie inventory commit:", invErr);
      }
    } else if (convertedToOphalen) {
      // Omgezet naar ophalen: geen producten meer → reservering vrijgeven.
      // (order.type is al reparatie_ophalen gemuteerd.)
      try {
        const { clearReservationsForOrder } = await import(
          "@/lib/inventory-reservations"
        );
        await clearReservationsForOrder(
          supabase,
          ownerEmail,
          "reparatie",
          orderId,
          { skipAlerts: true }
        );
      } catch (invErr) {
        console.error("[api/afronden] reparatie reservation clear (ophalen):", invErr);
      }
    }

    const orderSource = String((order as { source?: string }).source ?? "")
      .trim()
      .toLowerCase();
    const isRealMpOrder =
      isMpTagged(order.mp_tags) ||
      orderSource === "mp" ||
      isMpOrderNummer((order as { order_nummer?: string }).order_nummer);

    const orderType = String((order as { type?: string }).type ?? "").trim();
    const isOphaalWachtkamer =
      orderSource === "reparatie" &&
      orderType === "reparatie_ophalen" &&
      !convertedToReparatieDeur;

    const {
      parseOphalenMeegenomenJson,
      resolveMeegenomenFromAntwoorden,
      assertMeegenomenTeruggegeven,
    } = await import("@/lib/ophalen-meegenomen");

    let meegenomenVoorOpslaan: unknown[] | null = null;
    if (isOphaalWachtkamer) {
      const aantallenRaw =
        (body as { ophalen_meegenomen_aantal?: unknown }).ophalen_meegenomen_aantal;
      const resolved = resolveMeegenomenFromAntwoorden(
        ophalenMeegenomenAntwoorden,
        aantallenRaw
      );
      if (!resolved.ok) {
        return NextResponse.json({ error: resolved.error }, { status: 400 });
      }
      meegenomenVoorOpslaan = resolved.meegenomen;
    }

    // Terugbrengen vanuit ophaal: meegenomen items opnieuw afvinken.
    if (
      orderSource === "reparatie" &&
      orderType === "reparatie_terugbrengen"
    ) {
      let expected = parseOphalenMeegenomenJson(
        (order as { ophalen_meegenomen_json?: unknown }).ophalen_meegenomen_json
      );
      const gekoppeldId = String(
        (order as { gekoppeld_ophalen_order_id?: string | null })
          .gekoppeld_ophalen_order_id ?? ""
      ).trim();
      if (expected.length === 0 && gekoppeldId) {
        const { data: srcOphaal } = await supabase
          .from("orders")
          .select("ophalen_meegenomen_json")
          .eq("owner_email", ownerEmail)
          .eq("id", gekoppeldId)
          .maybeSingle();
        expected = parseOphalenMeegenomenJson(
          srcOphaal?.ophalen_meegenomen_json
        );
      }
      if (expected.length > 0) {
        const check = assertMeegenomenTeruggegeven(
          expected,
          ophalenMeegenomenTeruggegeven
        );
        if (!check.ok) {
          return NextResponse.json({ error: check.error }, { status: 400 });
        }
      }
    }

    const nextStatus = isOphaalWachtkamer
      ? ("opgehaald" as const)
      : inferCompletedStatus({
          source: (order as { source?: string }).source,
          type: (order as { type?: string }).type,
          reparatie_betaalwijze:
            orderSource === "reparatie"
              ? reparatieWilFactuur
                ? "factuur"
                : "contant"
              : (order as { reparatie_betaalwijze?: string | null })
                  .reparatie_betaalwijze,
          moneybird_invoice_id: reparatieInvoiceId,
          mp_tags: (order as { mp_tags?: string | null }).mp_tags,
          order_nummer: (order as { order_nummer?: string | null }).order_nummer,
        });

    // MP-orders: verstuur aankoopbewijs na afronden met het opgegeven serienummer.
    // (Niet voor reparatie-contant die toevallig ook in mp_orders belandt.)
    // Orders met geen_garantie krijgen bewust geen aankoopbewijs.
    const geenGarantie = Boolean((order as { geen_garantie?: boolean | null }).geen_garantie);
    let aankoopbewijsError: string | null = null;
    if (isRealMpOrder && geenGarantie) {
      if (serienummerInput) {
        await supabase
          .from("orders")
          .update({ serienummer: serienummerInput })
          .eq("owner_email", ownerEmail)
          .eq("id", orderId);
      }
    } else if (isRealMpOrder && serienummerInput) {
      const inDoos = /^in\s*doos$/i.test(serienummerInput);
      const serienummerVoorOrder = inDoos ? serienummerInput : serienummerInput;
      try {
        const link = await verwerkGarantiebewijs(
          {
            order_id: String((order as any).id),
            order_nummer: (order as any).order_nummer ?? null,
            naam: (order as any).naam ?? null,
            email: (order as any).email ?? null,
            producten: (order as any).producten ?? null,
            model: (order as any).model ?? null,
            serienummer: inDoos ? null : serienummerInput,
            totaal_prijs:
              (order as any).bestelling_totaal_prijs != null
                ? Number((order as any).bestelling_totaal_prijs)
                : null,
            aantal_fietsen:
              (order as any).aantal_fietsen != null ? Number((order as any).aantal_fietsen) : null,
            datum: new Date().toLocaleDateString("nl-NL"),
          },
          supabase as any,
          { inDoos }
        );
        (order as any).link_aankoopbewijs = link;
        // Sla serienummer + link op in de order
        await supabase
          .from("orders")
          .update({ serienummer: serienummerVoorOrder, link_aankoopbewijs: link })
          .eq("owner_email", ownerEmail)
          .eq("id", orderId);
      } catch (e) {
        aankoopbewijsError = e instanceof Error ? e.message : String(e);
        console.error("[api/afronden] aankoopbewijs versturen mislukt", e);
      }
    }

    // Huidige datum in Amsterdam-tijd (YYYY-MM-DD) = de werkelijke bezorgdatum
    const bezorgdatum = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Amsterdam" });

    // Update order afrond-info + status.
    // Ophaal → wachtkamer (opgehaald). Overig bezorgd/mp_orders → afgeronde orders.
    const nowIso = new Date().toISOString();
    const updatePayload: Record<string, unknown> = {
      bezorger_naam: bezorgerNaam,
      betaalmethode,
      datum: bezorgdatum,
      status: nextStatus,
    };
    if (isOphaalWachtkamer) {
      updatePayload.opgehaald_at = nowIso;
      updatePayload.opgehaald_door = bezorgerNaam;
      // Geen afgerond_at: de fiets is opgehaald, niet klaar → Winkelreparaties.
      updatePayload.afgerond_at = null;
      updatePayload.ophalen_meegenomen_json = meegenomenVoorOpslaan ?? [];
      updatePayload.winkel_status = "nieuw";
      updatePayload.winkel_wacht_reden = null;
      updatePayload.terugbrengen_intentie = "onbekend";
    } else {
      updatePayload.afgerond_at = nowIso;
    }
    if (needsBedrag && betaalBedragNum != null) {
      updatePayload.betaald_bedrag = betaalBedragNum;
    }
    // Reparatie: optioneel extra info aan achtergrondverhaal plakken.
    if (orderSource === "reparatie" && achtergrondverhaalToevoeging) {
      updatePayload.achtergrondverhaal = appendAchtergrondverhaal(
        (order as { achtergrondverhaal?: string | null }).achtergrondverhaal,
        achtergrondverhaalToevoeging
      );
    }

    // Terugbrengen vanuit ophaal-wachtkamer: productenkolom combineren.
    if (
      orderSource === "reparatie" &&
      orderType === "reparatie_terugbrengen" &&
      String(
        (order as { gekoppeld_ophalen_order_id?: string | null })
          .gekoppeld_ophalen_order_id ?? ""
      ).trim()
    ) {
      const {
        buildOphalenTerugbrengenProductenKolom,
        stripReparatieProductenPrefix,
      } = await import("@/lib/reparaties");
      const modelnaam = String(
        (order as { model?: string | null }).model ?? ""
      ).trim();
      const rest = stripReparatieProductenPrefix(
        (order as { producten?: string | null }).producten,
        "reparatie_terugbrengen",
        modelnaam
      );
      const voorrijBedrag =
        (order as { voorrij_bedrag?: number | null }).voorrij_bedrag != null &&
        Number.isFinite(
          Number((order as { voorrij_bedrag?: number | null }).voorrij_bedrag)
        )
          ? Number((order as { voorrij_bedrag?: number | null }).voorrij_bedrag)
          : null;
      updatePayload.producten = buildOphalenTerugbrengenProductenKolom({
        modelnaam: modelnaam || null,
        rest: rest || null,
        voorrijBedrag,
      });
    }

    const { error: updErr } = await supabase
      .from("orders")
      .update(updatePayload)
      .eq("owner_email", ownerEmail)
      .eq("id", orderId);

    if (updErr) {
      console.error("[api/afronden] update", updErr);
      const detail = String(updErr.message ?? "").trim();
      return NextResponse.json(
        {
          error: detail
            ? `Order bijwerken mislukt: ${detail}`
            : "Order bijwerken mislukt.",
        },
        { status: 500 }
      );
    }

    // Niet-MP bezorgde orders: Moneybird-factuur-PDF ophalen en koppelen (best-effort).
    let factuurError: string | null = null;
    if (nextStatus === "bezorgd" && !isRealMpOrder) {
      try {
        await attachMoneybirdFactuurForOrder(supabase, {
          id: orderId,
          owner_email: ownerEmail,
          source: (order as { source?: string }).source,
          type: (order as { type?: string }).type,
          status: nextStatus,
          order_id: (order as { order_id?: string | null }).order_id,
          order_nummer: (order as { order_nummer?: string | null }).order_nummer,
          email: (order as { email?: string | null }).email,
          moneybird_invoice_id:
            reparatieInvoiceId ??
            (order as { moneybird_invoice_id?: string | null }).moneybird_invoice_id,
          link_factuur: (order as { link_factuur?: string | null }).link_factuur,
          mp_tags: (order as { mp_tags?: string | null }).mp_tags,
        });
      } catch (e) {
        factuurError = e instanceof Error ? e.message : String(e);
        console.error("[api/afronden] factuur koppelen mislukt", e);
      }
    }

    // Voorraad bij afronden:
    // - Echte MP-orders: reservering committen (aftrekken).
    // - Shopify < €490: committen via Shopify-id (ook al vaak via fulfilled).
    // - Shopify ≥ €490: níet hier — voorraad pas bij handmatig versturen Moneybird-factuur.
    try {
      if (orderSource === "mp") {
        const { commitInventoryForMpOrder } = await import(
          "@/lib/inventory-reservations"
        );
        await commitInventoryForMpOrder(
          supabase,
          ownerEmail,
          orderId,
          String((order as { order_nummer?: string | null }).order_nummer ?? orderId)
        );
      } else if (orderSource === "shopify") {
        const { AUTO_FINALIZE_INVOICE_BELOW_EUR } = await import("@/lib/moneybird");
        const totaal = Number(
          (order as { bestelling_totaal_prijs?: number | null }).bestelling_totaal_prijs
        );
        const skipForLargeInvoice =
          Number.isFinite(totaal) && totaal >= AUTO_FINALIZE_INVOICE_BELOW_EUR;

        if (skipForLargeInvoice) {
          console.info(
            "[api/afronden] Shopify ≥€" +
              AUTO_FINALIZE_INVOICE_BELOW_EUR +
              " — voorraad niet bij afronden (wacht op handmatige factuur)",
            orderId,
            totaal
          );
        } else {
          const shopifyOrderId = String(
            (order as { order_id?: string | null }).order_id ?? ""
          ).trim();
          if (shopifyOrderId) {
            const { commitReservationsForOrder } = await import(
              "@/lib/inventory-reservations"
            );
            const { buildInventoryDeductionLineItems } = await import(
              "@/lib/inventory"
            );
            const { loadProductDefaultItemsRules } = await import(
              "@/lib/product-rules-server"
            );
            let lineItemsFallback: Array<{
              name?: string | null;
              quantity?: number | null;
              product_id?: string | number | null;
              variant_id?: string | number | null;
            }> = [];
            try {
              const raw = (order as { line_items_json?: unknown }).line_items_json;
              const parsed =
                typeof raw === "string"
                  ? (JSON.parse(raw) as unknown)
                  : raw;
              if (Array.isArray(parsed)) {
                const rules = await loadProductDefaultItemsRules(supabase, ownerEmail);
                lineItemsFallback = buildInventoryDeductionLineItems(
                  parsed as Parameters<typeof buildInventoryDeductionLineItems>[0],
                  rules
                );
              }
            } catch {
              // fallback leeg → alleen bestaande reserveringsrijen
            }
            await commitReservationsForOrder(supabase, {
              ownerEmail,
              source: "shopify",
              externalOrderId: shopifyOrderId,
              orderReference: String(
                (order as { order_nummer?: string | null }).order_nummer ??
                  shopifyOrderId
              ),
              lineItemsFallback,
            });
          }
        }
      }
    } catch (invErr) {
      console.error("[api/afronden] inventory commit:", invErr);
    }

    // Shopify: bij afronden order als afgehandeld (fulfilled) zetten.
    if (orderSource === "shopify") {
      const shopifyOrderId = String(
        (order as { order_id?: string | null }).order_id ?? ""
      ).trim();
      if (shopifyOrderId) {
        try {
          const { markShopifyOrderAsFulfilled } = await import(
            "@/lib/shopify-admin"
          );
          const fulfillRes = await markShopifyOrderAsFulfilled(shopifyOrderId);
          if (!fulfillRes.ok) {
            console.error(
              "[api/afronden] Shopify fulfill mislukt",
              shopifyOrderId,
              fulfillRes.error ?? fulfillRes.skipped
            );
          } else {
            console.info(
              "[api/afronden] Shopify-order afgehandeld",
              shopifyOrderId,
              `fulfilled=${fulfillRes.fulfilled}`,
              fulfillRes.skipped ?? ""
            );
          }
        } catch (fulfillErr) {
          console.error("[api/afronden] Shopify fulfill:", fulfillErr);
        }
      }
    }

    // Controleer hoeveel slots er zijn vóór delete (voor debuggen).
    const { data: slotsVoor, error: checkErr } = await supabase
      .from("planning_slots")
      .select("id, order_id, datum, aankomsttijd")
      .eq("owner_email", ownerEmail)
      .eq("order_id", orderId);
    console.log("[api/afronden] slots VOOR delete:", JSON.stringify(slotsVoor), "orderId:", orderId, "checkErr:", checkErr?.message);

    // Verwijder alle planning_slots voor deze order.
    const { error: delErr } = await supabase
      .from("planning_slots")
      .delete()
      .eq("owner_email", ownerEmail)
      .eq("order_id", orderId);
    console.log("[api/afronden] delete result - error:", delErr?.message ?? "geen");

    // Verifieer dat ze echt weg zijn.
    const { data: slotsNa } = await supabase
      .from("planning_slots")
      .select("id")
      .eq("owner_email", ownerEmail)
      .eq("order_id", orderId);
    console.log("[api/afronden] slots NA delete:", slotsNa?.length ?? 0, "rijen voor orderId:", orderId);

    if (delErr) {
      console.error("[api/afronden] delete planning_slots fout:", delErr);
    }

    // Als planning nu leeg is, promoot ritjes voor morgen naar vandaag.
    await promoteRitjesVoorMorgen(ownerEmail, supabase as any);

    const slotDatums = (slotsVoor ?? [])
      .map((s: { datum?: string | null }) => String(s.datum ?? "").trim())
      .filter(Boolean)
      .sort();
    const templateBezorgdatum =
      slotDatums.length > 0 ? slotDatums[slotDatums.length - 1]! : String((order as any).datum ?? "").trim();

    const waRes = await sendWhatsAppByEvent(
      "afronden",
      {
        order_nummer: (order as any).order_nummer,
        naam: (order as any).naam,
        aankomsttijd_slot: (order as any).aankomsttijd_slot,
        bestelling_totaal_prijs: (order as any).bestelling_totaal_prijs,
        telefoon_e164: (order as any).telefoon_e164,
        telefoon_nummer: (order as any).telefoon_nummer,
        type: (order as any).type,
        betaald: (order as any).betaald,
        mp_tags: (order as any).mp_tags,
        datum: templateBezorgdatum,
        opmerkingen_klant: (order as any).opmerkingen_klant,
        bezorgtijd_voorkeur: (order as any).bezorgtijd_voorkeur,
      },
      { ownerEmail }
    );

    // Make-webhook: alleen voor shopify orders (ordernummer zonder #MP) die uit planning komen.
    const hadPlanningSlot = (slotsVoor?.length ?? 0) > 0;
    const orderNummer = String((order as any).order_nummer ?? "").trim();
    if (
      ownerEmail.toLowerCase() === MAKE_AFRONDEN_OWNER_EMAIL &&
      hadPlanningSlot &&
      orderNummer &&
      !isMpOrderNummer(orderNummer) &&
      orderSource !== "reparatie"
    ) {
      try {
        await fetch(MAKE_AFRONDEN_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ordernummer: orderNummer,
            order_nummer: orderNummer,
          }),
        });
      } catch (webhookErr) {
        console.error("[api/afronden] make webhook fout:", webhookErr);
      }
    }

    return NextResponse.json(
      {
        ok: true,
        nextStatus,
        aankoopbewijsError,
        factuurError,
        debug: {
          orderId,
          slotsVoorDelete: slotsVoor?.length ?? 0,
          slotsNaDelete: slotsNa?.length ?? 0,
          deleteError: delErr?.message ?? null,
        },
        whatsapp: waRes,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("[api/afronden]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}

