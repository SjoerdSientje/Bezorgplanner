import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  mayCreateMoneybirdInvoicesForOwner,
  requireAccountEmail,
} from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import { defaultMeenemenInPlanning } from "@/lib/planning-date";
import {
  buildReparatieLineItemsJson,
  buildReparatieProductenKolom,
  buildReparatieShopifyLineItems,
  calcVoorrijkostenForAddress,
  expandReparatieRegelsFromInput,
  listReparatieStandaardItems,
  reparatieSoortHeeftProducten,
  stripVoorrijFromRegels,
  sumLineItemsIncl,
  type ReparatieBetaalwijze,
  type ReparatieRegelInput,
  type ReparatieSoort,
} from "@/lib/reparaties";
import {
  deleteReparatieSalesInvoice,
  sendReparatieSalesInvoice,
  upsertReparatieSalesInvoice,
  type ReparatieInvoiceLineInput,
} from "@/lib/moneybird";
import type { ShopifyLineItem } from "@/lib/shopify-order";
import { resolveDutchAddressParts } from "@/lib/pdok-geocode";
import { formatPostcodeNl, formatVolledigAdres } from "@/lib/adres-fields";
import {
  deductInventoryForReparatieOrder,
  reparatieLineItemsForInventoryDeduction,
} from "@/lib/inventory";
import { sendReparatieOrderBevestiging } from "@/lib/whatsapp";
import { parseOrderMedewerker } from "@/lib/order-medewerker";

export const dynamic = "force-dynamic";

function parsePhoneE164(raw: string): string {
  const telefoonRaw = raw.replace(/[\s\-()]/g, "");
  if (!telefoonRaw) return "";
  if (telefoonRaw.startsWith("+")) return telefoonRaw;
  if (telefoonRaw.startsWith("0")) return "+31" + telefoonRaw.slice(1);
  return telefoonRaw;
}

/** Zorg dat postcode (en ontbrekende delen) via PDOK worden aangevuld vóór opslaan. */
async function enrichAdresFields(input: {
  straatnaam: string;
  huisnummer: string;
  postcode: string;
  woonplaats: string;
}): Promise<{
  straatnaam: string;
  huisnummer: string;
  postcode: string;
  woonplaats: string;
  volledigAdres: string;
}> {
  let straatnaam = input.straatnaam.trim();
  let huisnummer = input.huisnummer.trim();
  let postcode = input.postcode.trim();
  let woonplaats = input.woonplaats.trim();

  const needsResolve =
    !/^\d{4}\s*[A-Za-z]{2}$/.test(postcode) || !straatnaam || !huisnummer || !woonplaats;

  if (needsResolve && (straatnaam || postcode || woonplaats)) {
    const resolved = await resolveDutchAddressParts({
      straatnaam,
      huisnummer,
      postcode,
      woonplaats,
    });
    if (resolved) {
      straatnaam = straatnaam || resolved.straatnaam;
      huisnummer = huisnummer || resolved.huisnummer;
      if (!/^\d{4}\s*[A-Za-z]{2}$/.test(postcode) && resolved.postcode) {
        postcode = resolved.postcode;
      }
      woonplaats = woonplaats || resolved.woonplaats;
      if (!/^\d{4}\s*[A-Za-z]{2}$/.test(postcode) && resolved.weergavenaam) {
        const m = resolved.weergavenaam.match(/\b(\d{4}\s*[A-Za-z]{2})\b/i);
        if (m) postcode = formatPostcodeNl(m[1]);
      }
    }
  }

  const volledigAdres = formatVolledigAdres({
    straatnaam,
    huisnummer,
    postcode,
    woonplaats,
  });

  return { straatnaam, huisnummer, postcode, woonplaats, volledigAdres };
}

/** Optionele override van het totaal voorrijbedrag (incl. ×2-scenario). */
function parseVoorrijOverride(body: Record<string, unknown>): number | null {
  if (!("voorrij_bedrag" in body)) return null;
  const raw = body.voorrij_bedrag;
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseFloat(String(raw).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Voeg voorrij-regels toe. Override = totaalbedrag op de factuur (bij ook-opgehaald
 * wordt dat 50/50 over twee regels verdeeld). Zonder override: berekende basis, ×2 indien nodig.
 */
function pushVoorrijRegels(
  expanded: ReparatieRegelInput[],
  params: {
    calculatedBasis: number;
    overrideTotal: number | null;
    fietsOokOpgehaald: boolean;
  }
): number {
  let lineBedrag: number;
  let totalBedrag: number;
  if (params.overrideTotal != null) {
    totalBedrag = params.overrideTotal;
    lineBedrag = params.fietsOokOpgehaald
      ? Math.round((totalBedrag / 2) * 100) / 100
      : totalBedrag;
  } else {
    lineBedrag = Math.round(params.calculatedBasis * 100) / 100;
    totalBedrag = params.fietsOokOpgehaald
      ? Math.round(lineBedrag * 2 * 100) / 100
      : lineBedrag;
  }

  if (totalBedrag < 0.01) return 0;

  if (params.fietsOokOpgehaald) {
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten ophalen",
      voorrij_bedrag: lineBedrag,
    });
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten terugbrengen",
      voorrij_bedrag: lineBedrag,
    });
  } else {
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten",
      voorrij_bedrag: lineBedrag,
    });
  }
  return totalBedrag;
}

function splitName(naam: string): { first: string; last: string } {
  const parts = naam.trim().split(/\s+/);
  if (parts.length <= 1) return { first: "", last: parts[0] || "Klant" };
  return { first: parts[0]!, last: parts.slice(1).join(" ") };
}

function lineItemsToInvoiceLines(items: ShopifyLineItem[]): ReparatieInvoiceLineInput[] {
  return items.map((li) => ({
    description: String(li.name ?? ""),
    priceIncl:
      typeof li.price === "number"
        ? li.price
        : parseFloat(String(li.price ?? 0)) || 0,
    quantity: Math.max(1, Math.floor(Number(li.quantity ?? 1))),
    shopifyProductId: li.product_id != null ? Number(li.product_id) : null,
  }));
}

async function nextReparatieOrderNummer(
  ownerEmail: string
): Promise<string> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  const supabase = createClient(url, key);
  const { data: laatste } = await supabase
    .from("orders")
    .select("order_nummer")
    .eq("owner_email", ownerEmail)
    .like("order_nummer", "#REP%")
    .order("order_nummer", { ascending: false })
    .limit(1)
    .maybeSingle();
  const prev = laatste?.order_nummer
    ? parseInt(String(laatste.order_nummer).replace("#REP", ""), 10)
    : 999;
  return `#REP${Number.isFinite(prev) ? prev + 1 : 1000}`;
}

/** GET — geplande reparaties (ritjes_vandaag of gepland). */
export async function GET(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const supabase = createServerSupabaseClient();
    const { data, error } = await supabase
      .from("orders")
      .select("*")
      .eq("owner_email", ownerEmail)
      .in("type", [
        "reparatie_deur",
        "reparatie_ophalen",
        "reparatie_terugbrengen",
      ])
      .in("status", ["ritjes_vandaag", "gepland"])
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return NextResponse.json({ orders: data ?? [] });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Ophalen mislukt.";
    return NextResponse.json({ error: message }, { status: 401 });
  }
}

/** POST — nieuwe reparatie-order. */
export async function POST(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const body = await request.json();
    const supabase = createServerSupabaseClient();

    const soort = String(body.soort ?? "") as ReparatieSoort;
    if (
      ![
        "reparatie_deur",
        "reparatie_ophalen",
        "reparatie_terugbrengen",
        "reparatie_winkel",
      ].includes(soort)
    ) {
      return NextResponse.json({ error: "Ongeldig type." }, { status: 400 });
    }

    // Ophalen: nooit factuur — geen betaalkeuze.
    let betaalwijze = String(body.betaalwijze ?? "") as ReparatieBetaalwijze;
    if (soort === "reparatie_ophalen") {
      betaalwijze = "contant";
    } else if (!["contant", "factuur"].includes(betaalwijze)) {
      return NextResponse.json(
        { error: "Kies contant of factuur." },
        { status: 400 }
      );
    }

    const naam = String(body.naam ?? "").trim();
    const email = String(body.email ?? "").trim().toLowerCase();
    const telefoon = String(body.telefoonnummer ?? "").trim();
    const isWinkelCreate = soort === "reparatie_winkel";
    const enriched = await enrichAdresFields({
      straatnaam: String(body.straatnaam ?? ""),
      huisnummer: String(body.huisnummer ?? ""),
      postcode: String(body.postcode ?? ""),
      woonplaats: String(body.woonplaats ?? ""),
    });
    const straat = enriched.straatnaam;
    const huisnr = enriched.huisnummer;
    const postcode = enriched.postcode;
    const woonplaats = enriched.woonplaats;
    const volledigAdres = enriched.volledigAdres;

    if (!naam) {
      return NextResponse.json({ error: "Naam is verplicht." }, { status: 400 });
    }
    if (isWinkelCreate) {
      if (!telefoon) {
        return NextResponse.json(
          { error: "Telefoonnummer is verplicht." },
          { status: 400 }
        );
      }
    } else if (!volledigAdres) {
      return NextResponse.json(
        { error: "Naam en adres zijn verplicht." },
        { status: 400 }
      );
    }

    const aangemaaktDoor = parseOrderMedewerker(body.aangemaakt_door);
    if (!aangemaaktDoor) {
      return NextResponse.json(
        { error: "Kies wie deze order aanmaakt." },
        { status: 400 }
      );
    }

    let modelnaam = String(body.model ?? body.modelnaam ?? "").trim();
    if (!modelnaam) {
      if (isWinkelCreate) {
        modelnaam = "Onbekend";
      } else {
        return NextResponse.json(
          { error: "Vul het model van de fiets in." },
          { status: 400 }
        );
      }
    }

    const fietsOokOpgehaald =
      soort === "reparatie_terugbrengen" && Boolean(body.fiets_ook_opgehaald);

    const productenNogNietBekend =
      (soort === "reparatie_deur" || soort === "reparatie_winkel") &&
      Boolean(body.producten_nog_niet_bekend);

    const standaardItems = await listReparatieStandaardItems(supabase, ownerEmail, {
      includeInactive: true,
    });
    const standaardById = new Map(standaardItems.map((i) => [i.id, i]));

    const rawRegels: ReparatieRegelInput[] = Array.isArray(body.regels)
      ? body.regels
      : [];

    const expanded: ReparatieRegelInput[] = expandReparatieRegelsFromInput(
      rawRegels,
      standaardById
    );

    const vrijeTekst = String(body.producten_vrije_tekst ?? "").trim();
    const productenKolomTekst = String(body.producten_kolom_tekst ?? "").trim();

    let voorrijKm: number | null = null;
    let voorrijBedrag: number | null = null;
    const voorrijOverride = parseVoorrijOverride(body as Record<string, unknown>);
    // Winkelreparatie: fiets al in de zaak — geen voorrijkosten.
    if (soort !== "reparatie_winkel") {
      try {
        const vr = await calcVoorrijkostenForAddress(
          supabase,
          ownerEmail,
          volledigAdres
        );
        voorrijKm = vr.km;
        voorrijBedrag = pushVoorrijRegels(expanded, {
          calculatedBasis: vr.bedrag,
          overrideTotal: voorrijOverride,
          fietsOokOpgehaald: fietsOokOpgehaald,
        });
      } catch (err) {
        console.warn("[reparaties] voorrijkosten berekening:", err);
        if (voorrijOverride != null) {
          voorrijBedrag = pushVoorrijRegels(expanded, {
            calculatedBasis: 0,
            overrideTotal: voorrijOverride,
            fietsOokOpgehaald: fietsOokOpgehaald,
          });
        }
      }
    }

    if (
      reparatieSoortHeeftProducten(soort) &&
      !productenNogNietBekend &&
      expanded.filter((r) => r.kind !== "voorrijkosten").length === 0
    ) {
      return NextResponse.json(
        {
          error:
            soort === "reparatie_deur" || soort === "reparatie_winkel"
              ? "Voeg minstens één reparatieregel toe, of kies ‘vul vrije tekst’."
              : "Voeg minstens één reparatieregel toe.",
        },
        { status: 400 }
      );
    }

    if (productenNogNietBekend && !vrijeTekst) {
      return NextResponse.json(
        { error: "Vul vrije tekst in voor de productenkolom." },
        { status: 400 }
      );
    }

    const lineItems = productenNogNietBekend
      ? buildReparatieShopifyLineItems(
          expanded.filter((r) => r.kind === "voorrijkosten")
        )
      : buildReparatieShopifyLineItems(expanded);

    // Placeholder zodat afronden-logica de order nog als “open producten” ziet.
    if (productenNogNietBekend) {
      lineItems.unshift({
        name: "Vrije tekst (producten later)",
        price: 0,
        quantity: 1,
        properties: [{ name: "Status", value: "vrije_tekst" }],
      });
    }

    const totaal = sumLineItemsIncl(lineItems);
    const producten = buildReparatieProductenKolom({
      soort,
      modelnaam,
      vrijeTekst:
        productenNogNietBekend || soort === "reparatie_ophalen"
          ? vrijeTekst
          : productenKolomTekst || null,
      regels:
        productenNogNietBekend || soort === "reparatie_ophalen"
          ? []
          : stripVoorrijFromRegels(expanded),
      voorrijBedrag,
    });
    const lineItemsJson = buildReparatieLineItemsJson(lineItems);

    const e164 = parsePhoneE164(telefoon);
    const mapsUrl = volledigAdres
      ? `https://maps.google.com/maps?q=${encodeURIComponent(volledigAdres)}`
      : null;
    const belLink = e164 ? `https://call.ctrlq.org/${e164}` : null;

    const nu = new Date(
      new Date().toLocaleString("en-US", { timeZone: "Europe/Amsterdam" })
    );
    const dd = String(nu.getDate()).padStart(2, "0");
    const mm = String(nu.getMonth() + 1).padStart(2, "0");
    const yyyy = nu.getFullYear();
    const datumDb = `${yyyy}-${mm}-${dd}`;

    const orderNummer = await nextReparatieOrderNummer(ownerEmail);
    const datumOpmerking =
      String(body.datum_voorkeur ?? "").trim().toLowerCase() === "x"
        ? "vandaag"
        : String(body.datum_voorkeur ?? "").trim() || null;
    const bezorgtijdVoorkeur =
      String(body.bezorgtijd_voorkeur ?? "").trim().toLowerCase() === "x"
        ? "geen"
        : String(body.bezorgtijd_voorkeur ?? "").trim() || null;
    const opmerkingenKlant =
      String(body.opmerking ?? "").trim().toLowerCase() === "x"
        ? "geen opmerking"
        : String(body.opmerking ?? "").trim() || null;

    const isWinkel = soort === "reparatie_winkel";
    const estimateAllowed =
      soort === "reparatie_terugbrengen" ||
      soort === "reparatie_winkel" ||
      soort === "reparatie_deur";

    const insert = {
      owner_email: ownerEmail,
      source: "reparatie",
      type: soort,
      status: isWinkel ? "opgehaald" : "ritjes_vandaag",
      order_nummer: orderNummer,
      naam,
      email: email || null,
      telefoon_nummer: telefoon || null,
      telefoon_e164: e164 || null,
      volledig_adres: volledigAdres || null,
      adres_url: mapsUrl,
      bel_link: belLink,
      bezorgtijd_voorkeur: isWinkel ? null : bezorgtijdVoorkeur,
      datum_opmerking: isWinkel ? null : datumOpmerking,
      opmerkingen_klant: opmerkingenKlant,
      achtergrondverhaal: String(body.achtergrondverhaal ?? "").trim() || null,
      aangemaakt_door: aangemaaktDoor,
      model: modelnaam,
      producten,
      line_items_json: lineItemsJson,
      bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
      aantal_fietsen: 0,
      betaald: false,
      al_betaald: 0,
      te_betalen: Math.round(totaal * 100) / 100,
      betaalmethode: null,
      reparatie_betaalwijze: betaalwijze,
      producten_nog_niet_bekend: productenNogNietBekend,
      fiets_ook_opgehaald: fietsOokOpgehaald,
      voorrij_km: voorrijKm,
      voorrij_bedrag: voorrijBedrag,
      klant_heeft_garantie: (() => {
        const raw = String(body.klant_heeft_garantie ?? "")
          .trim()
          .toLowerCase();
        if (raw === "ja" || raw === "nee" || raw === "onbekend") return raw;
        return "onbekend";
      })(),
      vergoeding_via_verzekering: Boolean(body.vergoeding_via_verzekering),
      via_ons_verzekerd: Boolean(body.vergoeding_via_verzekering)
        ? body.via_ons_verzekerd == null
          ? null
          : Boolean(body.via_ons_verzekerd)
        : null,
      eigen_risico_pct: (() => {
        if (!Boolean(body.vergoeding_via_verzekering)) return null;
        if (body.eigen_risico_pct == null || body.eigen_risico_pct === "") {
          return null;
        }
        const pct =
          typeof body.eigen_risico_pct === "number"
            ? body.eigen_risico_pct
            : parseFloat(String(body.eigen_risico_pct).replace(",", "."));
        return Number.isFinite(pct)
          ? Math.min(100, Math.max(0, Math.round(pct * 100) / 100))
          : null;
      })(),
      eigen_risico_bedrag: (() => {
        if (!Boolean(body.vergoeding_via_verzekering)) return null;
        if (body.eigen_risico_bedrag == null || body.eigen_risico_bedrag === "") {
          return null;
        }
        const b =
          typeof body.eigen_risico_bedrag === "number"
            ? body.eigen_risico_bedrag
            : parseFloat(String(body.eigen_risico_bedrag).replace(",", "."));
        return Number.isFinite(b) ? Math.round(b * 100) / 100 : null;
      })(),
      reparatie_regels_json: productenNogNietBekend
        ? []
        : stripVoorrijFromRegels(expanded),
      meenemen_in_planning: isWinkel
        ? false
        : defaultMeenemenInPlanning(new Date()),
      datum: datumDb,
      mp_tags: null,
      moneybird_invoice_id: null as string | null,
      moneybird_estimate_id: estimateAllowed
        ? String(body.moneybird_estimate_id ?? "").trim() || null
        : null,
      moneybird_estimate_number: estimateAllowed
        ? String(body.moneybird_estimate_number ?? "").trim() || null
        : null,
      winkel_status: isWinkel ? "nieuw" : null,
      winkel_wacht_reden: null,
      terugbrengen_intentie: isWinkel ? "onbekend" : null,
      opgehaald_at: null,
    };

    const { data: order, error } = await supabase
      .from("orders")
      .insert(insert)
      .select("*")
      .single();
    if (error) throw new Error(error.message);

    let moneybirdInvoiceId: string | null = null;
    const allowMoneybird = mayCreateMoneybirdInvoicesForOwner(ownerEmail);

    // Ophaal: wel Moneybird-klant aanmaken (zonder factuur), zodat terugbreng/offerte
    // later aan hetzelfde contact hangt ongeacht een ander bezorgadres.
    if (allowMoneybird && soort === "reparatie_ophalen") {
      try {
        const { ensureReparatieContact } = await import("@/lib/moneybird");
        const { first, last } = splitName(naam);
        await ensureReparatieContact({
          email: email || "onbekend@koopjefatbike.nl",
          firstname: first,
          lastname: last,
          phone: e164 || telefoon,
          address1: [straat, huisnr].filter(Boolean).join(" "),
          zipcode: postcode,
          city: woonplaats,
        });
      } catch (mbContactErr) {
        console.warn(
          "[reparaties] MB-contact bij ophalen mislukt:",
          mbContactErr instanceof Error ? mbContactErr.message : mbContactErr
        );
      }
    }

    // Winkelreparatie: geen Moneybird-factuur bij aanmaken — pas bij Vervolg
    // (conceptofferte bij winkelafhaal, of factuur bij terugbrengen).
    if (
      allowMoneybird &&
      soort !== "reparatie_ophalen" &&
      soort !== "reparatie_winkel" &&
      betaalwijze === "factuur" &&
      !productenNogNietBekend
    ) {
      const { first, last } = splitName(naam);
      try {
        const inv = await upsertReparatieSalesInvoice({
          orderId: order.id,
          orderNummer,
          contact: {
            email: email || "onbekend@koopjefatbike.nl",
            firstname: first,
            lastname: last,
            phone: e164 || telefoon,
            address1: [straat, huisnr].filter(Boolean).join(" "),
            zipcode: postcode,
            city: woonplaats,
          },
          lines: lineItemsToInvoiceLines(
            lineItems.filter((li) => {
              const n = String(li.name).toLowerCase();
              return (
                n !== "producten nog niet bekend" &&
                !n.startsWith("vrije tekst")
              );
            })
          ),
        });
        moneybirdInvoiceId = inv?.id ?? null;
        if (moneybirdInvoiceId) {
          await supabase
            .from("orders")
            .update({ moneybird_invoice_id: moneybirdInvoiceId })
            .eq("id", order.id);
        }
      } catch (mbErr) {
        console.error("[reparaties] moneybird create:", mbErr);
        // Terugbrengen + factuur: hard fail — anders denkt de gebruiker dat alles ok is.
        if (soort === "reparatie_terugbrengen") {
          return NextResponse.json(
            {
              error:
                mbErr instanceof Error
                  ? `Order aangemaakt, maar factuur mislukt: ${mbErr.message}. Controleer Moneybird.`
                  : "Order aangemaakt, maar factuur aanmaken mislukt. Controleer Moneybird.",
              order: { ...order, moneybird_invoice_id: null },
            },
            { status: 500 }
          );
        }
      }
      if (soort === "reparatie_terugbrengen" && !moneybirdInvoiceId) {
        return NextResponse.json(
          {
            error:
              "Order aangemaakt, maar geen Moneybird-factuur aangemaakt. Controleer de koppeling en probeer opnieuw via Geplande reparaties.",
            order: { ...order, moneybird_invoice_id: null },
          },
          { status: 500 }
        );
      }
    }

    // Terugbrengen: voorraad meteen afschrijven; bij factuur meteen versturen.
    if (soort === "reparatie_terugbrengen" && !productenNogNietBekend) {
      try {
        await deductInventoryForReparatieOrder(
          supabase,
          ownerEmail,
          order.id,
          orderNummer,
          reparatieLineItemsForInventoryDeduction(lineItems)
        );
      } catch (invErr) {
        console.error("[reparaties] inventory deduct (terugbrengen):", invErr);
      }

      // Bestaande offerte: op verzoek eerst verwijderen (vóór factuur versturen).
      const estimateIdToDelete = String(
        body.moneybird_estimate_id ?? ""
      ).trim();
      if (
        allowMoneybird &&
        Boolean(body.delete_moneybird_estimate) &&
        estimateIdToDelete
      ) {
        try {
          const { deleteMoneybirdEstimateById } = await import(
            "@/lib/moneybird"
          );
          const del = await deleteMoneybirdEstimateById(estimateIdToDelete);
          if (!del.deleted) {
            console.warn(
              "[reparaties] offerte verwijderen overgeslagen/mislukt:",
              del
            );
          } else {
            await supabase
              .from("orders")
              .update({
                moneybird_estimate_id: null,
                moneybird_estimate_number: null,
              })
              .eq("id", order.id)
              .eq("owner_email", ownerEmail);
          }
        } catch (delEstErr) {
          console.warn(
            "[reparaties] offerte verwijderen mislukt (order/factuur gaan door):",
            delEstErr
          );
        }
      }

      if (allowMoneybird && betaalwijze === "factuur") {
        if (!moneybirdInvoiceId) {
          return NextResponse.json(
            {
              error:
                "Geen factuur-id — kan factuur niet versturen. Order staat wel in de planner (voorraad wel afgeschreven).",
              order: { ...order, moneybird_invoice_id: null },
            },
            { status: 500 }
          );
        }

        const sendRes = await sendReparatieSalesInvoice({
          orderId: order.id,
          invoiceId: moneybirdInvoiceId,
          email: email || null,
        });
        if (!sendRes.sent) {
          const skipped = String(sendRes.skipped ?? "");
          // Al open/betaald = ok (dubbele webhook / handmatig al verstuurd).
          if (!(skipped.startsWith("state_") && !skipped.includes("draft"))) {
            console.error(
              "[reparaties] moneybird send (terugbrengen) mislukt:",
              sendRes
            );
            return NextResponse.json(
              {
                error: `Order aangemaakt en voorraad afgeschreven, maar factuur niet verzonden: ${
                  sendRes.error || skipped || "onbekende fout"
                }. Open de factuur in Moneybird en verstuur handmatig.`,
                order: { ...order, moneybird_invoice_id: moneybirdInvoiceId },
              },
              { status: 500 }
            );
          }
        }
      }
    }

    // Aan huis met bekende producten: reserveren tot afronden/verwijderen.
    if (soort === "reparatie_deur" && !productenNogNietBekend) {
      try {
        const { reserveInventoryForReparatieOrder } = await import(
          "@/lib/inventory-reservations"
        );
        await reserveInventoryForReparatieOrder(
          supabase,
          ownerEmail,
          order.id,
          orderNummer,
          reparatieLineItemsForInventoryDeduction(lineItems),
          { customerName: naam, customerPhone: e164 || telefoon || null }
        );
      } catch (invErr) {
        console.error("[reparaties] inventory reserve (deur):", invErr);
      }
    }

    // Bevestigingsappje (alleen reparatie, niet MP). Falen blokkeert aanmaken niet.
    let whatsappBevestiging: Awaited<
      ReturnType<typeof sendReparatieOrderBevestiging>
    > | null = null;
    try {
      whatsappBevestiging = await sendReparatieOrderBevestiging({
        ownerEmail,
        naam,
        telefoonE164: e164 || null,
        telefoonNummer: telefoon || null,
        soort,
      });
      if (!whatsappBevestiging.ok && !whatsappBevestiging.skipped) {
        console.error(
          "[reparaties] bevestigingsappje mislukt:",
          whatsappBevestiging.error
        );
      }
    } catch (waErr) {
      console.error("[reparaties] bevestigingsappje:", waErr);
    }

    return NextResponse.json({
      order: { ...order, moneybird_invoice_id: moneybirdInvoiceId },
      whatsappBevestiging,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Aanmaken mislukt.";
    console.error("[reparaties] create:", e);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

/** PATCH — bewerk geplande reparatie (na bevestiging). */
export async function PATCH(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const body = await request.json();
    const orderId = String(body.id ?? "").trim();
    if (!orderId) {
      return NextResponse.json({ error: "id verplicht." }, { status: 400 });
    }
    const supabase = createServerSupabaseClient();

    const { data: existing, error: fetchErr } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .eq("owner_email", ownerEmail)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!existing) {
      return NextResponse.json({ error: "Order niet gevonden." }, { status: 404 });
    }
    if (!["ritjes_vandaag", "gepland"].includes(String(existing.status))) {
      return NextResponse.json(
        { error: "Alleen openstaande reparaties kunnen worden bewerkt." },
        { status: 400 }
      );
    }

    const soort = (String(body.soort ?? existing.type) ||
      existing.type) as ReparatieSoort;
    let betaalwijze = String(
      body.betaalwijze ?? existing.reparatie_betaalwijze ?? ""
    ) as ReparatieBetaalwijze | "";
    if (soort === "reparatie_ophalen") {
      betaalwijze = "contant";
    } else if (!["contant", "factuur"].includes(betaalwijze)) {
      return NextResponse.json(
        { error: "Kies contant of factuur." },
        { status: 400 }
      );
    }

    const naam = String(body.naam ?? existing.naam ?? "").trim();
    const email = String(body.email ?? existing.email ?? "")
      .trim()
      .toLowerCase();
    const telefoon = String(
      body.telefoonnummer ?? existing.telefoon_nummer ?? ""
    ).trim();
    const enriched = await enrichAdresFields({
      straatnaam: String(body.straatnaam ?? ""),
      huisnummer: String(body.huisnummer ?? ""),
      postcode: String(body.postcode ?? ""),
      woonplaats: String(body.woonplaats ?? ""),
    });
    const straat = enriched.straatnaam;
    const huisnr = enriched.huisnummer;
    const postcode = enriched.postcode;
    const woonplaats = enriched.woonplaats;
    let volledigAdres = enriched.volledigAdres;
    if (!volledigAdres) {
      volledigAdres = String(existing.volledig_adres ?? "").trim();
    }

    const fietsOokOpgehaald =
      soort === "reparatie_terugbrengen" &&
      (body.fiets_ook_opgehaald != null
        ? Boolean(body.fiets_ook_opgehaald)
        : Boolean(existing.fiets_ook_opgehaald));

    const productenNogNietBekend =
      soort === "reparatie_deur" &&
      (body.producten_nog_niet_bekend != null
        ? Boolean(body.producten_nog_niet_bekend)
        : Boolean(existing.producten_nog_niet_bekend));

    const standaardItems = await listReparatieStandaardItems(supabase, ownerEmail, {
      includeInactive: true,
    });
    const standaardById = new Map(standaardItems.map((i) => [i.id, i]));
    const rawRegels: ReparatieRegelInput[] = Array.isArray(body.regels)
      ? body.regels
      : [];

    const expanded: ReparatieRegelInput[] = expandReparatieRegelsFromInput(
      rawRegels,
      standaardById
    );

    const vrijeTekst =
      body.producten_vrije_tekst != null
        ? String(body.producten_vrije_tekst).trim()
        : "";
    const productenKolomTekst =
      body.producten_kolom_tekst != null
        ? String(body.producten_kolom_tekst).trim()
        : "";

    let voorrijKm = existing.voorrij_km != null ? Number(existing.voorrij_km) : null;
    let voorrijBedrag =
      existing.voorrij_bedrag != null ? Number(existing.voorrij_bedrag) : null;
    const voorrijOverride = parseVoorrijOverride(body as Record<string, unknown>);
    if (volledigAdres) {
      try {
        const vr = await calcVoorrijkostenForAddress(
          supabase,
          ownerEmail,
          volledigAdres
        );
        voorrijKm = vr.km;
        voorrijBedrag = pushVoorrijRegels(expanded, {
          calculatedBasis: vr.bedrag,
          overrideTotal: voorrijOverride,
          fietsOokOpgehaald,
        });
      } catch {
        const fallbackTotal =
          voorrijOverride ??
          (voorrijBedrag != null && Number.isFinite(voorrijBedrag) ? voorrijBedrag : null);
        if (fallbackTotal != null) {
          voorrijBedrag = pushVoorrijRegels(expanded, {
            calculatedBasis: 0,
            overrideTotal: fallbackTotal,
            fietsOokOpgehaald,
          });
        }
      }
    } else if (voorrijOverride != null || (voorrijBedrag != null && voorrijBedrag >= 0)) {
      voorrijBedrag = pushVoorrijRegels(expanded, {
        calculatedBasis: 0,
        overrideTotal: voorrijOverride ?? voorrijBedrag,
        fietsOokOpgehaald,
      });
    }

    if (
      reparatieSoortHeeftProducten(soort) &&
      !productenNogNietBekend &&
      expanded.filter((r) => r.kind !== "voorrijkosten").length === 0
    ) {
      return NextResponse.json(
        {
          error:
            soort === "reparatie_deur"
              ? "Voeg minstens één reparatieregel toe, of kies ‘vul vrije tekst’."
              : "Voeg minstens één reparatieregel toe.",
        },
        { status: 400 }
      );
    }

    if (productenNogNietBekend && !vrijeTekst) {
      return NextResponse.json(
        { error: "Vul vrije tekst in voor de productenkolom." },
        { status: 400 }
      );
    }

    const lineItems = productenNogNietBekend
      ? buildReparatieShopifyLineItems(
          expanded.filter((r) => r.kind === "voorrijkosten")
        )
      : buildReparatieShopifyLineItems(expanded);

    if (productenNogNietBekend) {
      lineItems.unshift({
        name: "Vrije tekst (producten later)",
        price: 0,
        quantity: 1,
        properties: [{ name: "Status", value: "vrije_tekst" }],
      });
    }

    const modelnaam =
      body.model != null || body.modelnaam != null
        ? String(body.model ?? body.modelnaam ?? "").trim()
        : String(existing.model ?? "").trim();
    if (!modelnaam) {
      return NextResponse.json(
        { error: "Vul het model van de fiets in." },
        { status: 400 }
      );
    }

    const totaal = sumLineItemsIncl(lineItems);
    const producten = buildReparatieProductenKolom({
      soort,
      modelnaam,
      vrijeTekst:
        productenNogNietBekend || soort === "reparatie_ophalen"
          ? vrijeTekst
          : productenKolomTekst || null,
      regels:
        productenNogNietBekend || soort === "reparatie_ophalen"
          ? []
          : stripVoorrijFromRegels(expanded),
      voorrijBedrag,
    });
    const e164 = parsePhoneE164(telefoon);
    const mapsUrl = volledigAdres
      ? `https://maps.google.com/maps?q=${encodeURIComponent(volledigAdres)}`
      : existing.adres_url;
    const datumOpmerking =
      body.datum_voorkeur != null
        ? String(body.datum_voorkeur).trim().toLowerCase() === "x"
          ? "vandaag"
          : String(body.datum_voorkeur).trim() || null
        : existing.datum_opmerking;
    const bezorgtijdVoorkeur =
      body.bezorgtijd_voorkeur != null
        ? String(body.bezorgtijd_voorkeur).trim().toLowerCase() === "x"
          ? "geen"
          : String(body.bezorgtijd_voorkeur).trim() || null
        : existing.bezorgtijd_voorkeur;
    const opmerkingenKlant =
      body.opmerking != null
        ? String(body.opmerking).trim().toLowerCase() === "x"
          ? "geen opmerking"
          : String(body.opmerking).trim() || null
        : existing.opmerkingen_klant;

    const update = {
      type: soort,
      naam,
      email: email || null,
      telefoon_nummer: telefoon || null,
      telefoon_e164: e164 || null,
      volledig_adres: volledigAdres || existing.volledig_adres,
      adres_url: mapsUrl,
      bel_link: e164 ? `https://call.ctrlq.org/${e164}` : existing.bel_link,
      bezorgtijd_voorkeur: bezorgtijdVoorkeur,
      datum_opmerking: datumOpmerking,
      opmerkingen_klant: opmerkingenKlant,
      model: modelnaam,
      producten,
      line_items_json: buildReparatieLineItemsJson(lineItems),
      bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
      te_betalen: Math.round(totaal * 100) / 100,
      reparatie_betaalwijze: betaalwijze,
      producten_nog_niet_bekend: productenNogNietBekend,
      fiets_ook_opgehaald: fietsOokOpgehaald,
      voorrij_km: voorrijKm,
      voorrij_bedrag: voorrijBedrag,
      reparatie_regels_json: productenNogNietBekend
        ? []
        : stripVoorrijFromRegels(expanded),
      updated_at: new Date().toISOString(),
    };

    const { data: order, error } = await supabase
      .from("orders")
      .update(update)
      .eq("id", orderId)
      .eq("owner_email", ownerEmail)
      .select("*")
      .single();
    if (error) throw new Error(error.message);

    let moneybirdInvoiceId = existing.moneybird_invoice_id as string | null;
    const allowMoneybird = mayCreateMoneybirdInvoicesForOwner(ownerEmail);

    // Terugbrengen: bij bewerken geen nieuwe factuur maken/verzenden (handmatig).
    if (!allowMoneybird) {
      moneybirdInvoiceId = null;
    } else if (soort === "reparatie_terugbrengen") {
      moneybirdInvoiceId = existing.moneybird_invoice_id as string | null;
    } else if (
      soort === "reparatie_ophalen" ||
      betaalwijze === "contant" ||
      productenNogNietBekend
    ) {
      try {
        await deleteReparatieSalesInvoice({
          orderId,
          invoiceId: moneybirdInvoiceId,
        });
      } catch (e) {
        console.error("[reparaties] moneybird delete:", e);
      }
      moneybirdInvoiceId = null;
    } else {
      const { first, last } = splitName(naam);
      try {
        const inv = await upsertReparatieSalesInvoice({
          orderId,
          orderNummer: String(order.order_nummer ?? orderId),
          existingInvoiceId: moneybirdInvoiceId,
          contact: {
            email: email || "onbekend@koopjefatbike.nl",
            firstname: first,
            lastname: last,
            phone: e164 || telefoon,
            address1: volledigAdres,
            zipcode: postcode,
            city: woonplaats,
          },
          lines: lineItemsToInvoiceLines(
            lineItems.filter((li) => {
              const n = String(li.name).toLowerCase();
              return (
                n !== "producten nog niet bekend" &&
                !n.startsWith("vrije tekst")
              );
            })
          ),
        });
        moneybirdInvoiceId = inv?.id ?? moneybirdInvoiceId;
      } catch (e) {
        console.error("[reparaties] moneybird upsert:", e);
      }
    }

    await supabase
      .from("orders")
      .update({ moneybird_invoice_id: moneybirdInvoiceId })
      .eq("id", orderId);

    // Aan huis: reserveringen syncen bij bekende producten; anders vrijgeven.
    // Terugbrengen/ophalen: geen open reservering (terugbrengen schreef al af).
    try {
      const { reserveInventoryForReparatieOrder, clearReservationsForOrder } =
        await import("@/lib/inventory-reservations");
      if (soort === "reparatie_deur" && !productenNogNietBekend) {
        await reserveInventoryForReparatieOrder(
          supabase,
          ownerEmail,
          orderId,
          String(order.order_nummer ?? orderId),
          reparatieLineItemsForInventoryDeduction(lineItems),
          { customerName: naam, customerPhone: e164 || telefoon || null }
        );
      } else {
        await clearReservationsForOrder(
          supabase,
          ownerEmail,
          "reparatie",
          orderId,
          { skipAlerts: true }
        );
      }
    } catch (invErr) {
      console.error("[reparaties] inventory reserve sync (patch):", invErr);
    }

    return NextResponse.json({
      order: { ...order, moneybird_invoice_id: moneybirdInvoiceId },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Opslaan mislukt.";
    console.error("[reparaties] patch:", e);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
