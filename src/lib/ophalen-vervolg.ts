/**
 * Vervolg na ophaal-wachtkamer: terugbrengen of winkelafhaal.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { mayCreateMoneybirdInvoicesForOwner } from "@/lib/account";
import { defaultMeenemenInPlanning } from "@/lib/planning-date";
import {
  formatPostcodeNl,
  formatVolledigAdres,
  splitVolledigAdres,
} from "@/lib/adres-fields";
import { resolveDutchAddressParts } from "@/lib/pdok-geocode";
import {
  deductInventoryForReparatieOrder,
  reparatieLineItemsForInventoryDeduction,
} from "@/lib/inventory";
import {
  clearReservationsForOrder,
  commitInventoryForReparatieOrder,
  reserveInventoryForReparatieOrder,
} from "@/lib/inventory-reservations";
import {
  buildOphalenTerugbrengenProductenKolom,
  buildReparatieLineItemsJson,
  buildReparatieProductenKolom,
  buildReparatieShopifyLineItems,
  expandReparatieRegelsFromInput,
  listReparatieStandaardItems,
  reparatieRegelsHaveVerzekeringSplit,
  splitReparatieRegelsForVerzekering,
  stripReparatieProductenPrefix,
  stripVoorrijFromRegels,
  sumLineItemsIncl,
  type ReparatieBetaalwijze,
  type ReparatieRegelInput,
} from "@/lib/reparaties";
import {
  deleteReparatieEstimate,
  deleteReparatieSalesInvoice,
  fetchSalesInvoiceById,
  findSalesInvoiceByInvoiceNumberOrId,
  isDraftMoneybirdInvoice,
  sendReparatieSalesInvoice,
  sendSalesInvoiceManually,
  upsertReparatieSalesInvoice,
  type ReparatieInvoiceLineInput,
} from "@/lib/moneybird";
import {
  attachEigenRisicoFactuurForOrder,
  attachMoneybirdFactuurForOrder,
} from "@/lib/order-factuur";
import { normalizeGarantieNietReden, parseGarantieStatus } from "@/lib/reparatie-garantie";
import { parseOrderMedewerker } from "@/lib/order-medewerker";
import type { ShopifyLineItem } from "@/lib/shopify-order";
import {
  assertMeegenomenTeruggegeven,
  parseOphalenMeegenomenJson,
} from "@/lib/ophalen-meegenomen";

type SrcOrder = Record<string, unknown> & { id: string };

function requireMeegenomenTeruggegeven(src: SrcOrder, body: Record<string, unknown>) {
  const expected = parseOphalenMeegenomenJson(src.ophalen_meegenomen_json);
  const check = assertMeegenomenTeruggegeven(
    expected,
    body.ophalen_meegenomen_teruggegeven
  );
  if (!check.ok) throw new Error(check.error);
  return expected;
}

function parsePhoneE164(raw: string): string {
  const telefoonRaw = raw.replace(/[\s\-()]/g, "");
  if (!telefoonRaw) return "";
  if (telefoonRaw.startsWith("+")) return telefoonRaw;
  if (telefoonRaw.startsWith("0")) return "+31" + telefoonRaw.slice(1);
  return telefoonRaw;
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

async function enrichAdres(input: {
  straatnaam: string;
  huisnummer: string;
  postcode: string;
  woonplaats: string;
}) {
  let straatnaam = input.straatnaam.trim();
  let huisnummer = input.huisnummer.trim();
  let postcode = input.postcode.trim();
  let woonplaats = input.woonplaats.trim();
  const needsResolve =
    !/^\d{4}\s*[A-Za-z]{2}$/.test(postcode) ||
    !straatnaam ||
    !huisnummer ||
    !woonplaats;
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
  return {
    straatnaam,
    huisnummer,
    postcode,
    woonplaats,
    volledigAdres: formatVolledigAdres({
      straatnaam,
      huisnummer,
      postcode,
      woonplaats,
    }),
  };
}

async function nextReparatieOrderNummer(ownerEmail: string): Promise<string> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  const sb = createClient(url, key);
  const { data: laatste } = await sb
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

function pushDualVoorrij(
  expanded: ReparatieRegelInput[],
  ophalenBedrag: number,
  terugbrengenBedrag: number
): number {
  const a = Math.max(0, Math.round(ophalenBedrag * 100) / 100);
  const b = Math.max(0, Math.round(terugbrengenBedrag * 100) / 100);
  if (a >= 0.01) {
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten ophalen",
      voorrij_bedrag: a,
    });
  }
  if (b >= 0.01) {
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten terugbrengen",
      voorrij_bedrag: b,
    });
  }
  return Math.round((a + b) * 100) / 100;
}

function parseMoney(raw: unknown, fallback: number): number {
  if (raw == null || raw === "") return fallback;
  const n =
    typeof raw === "number" ? raw : parseFloat(String(raw).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

function voorrijBasis(src: SrcOrder): number {
  const v = src.voorrij_bedrag;
  if (v != null && Number.isFinite(Number(v))) return Number(v);
  return 0;
}

/** Open winkelreparatie: ophaal-wachtkamer of reparatie_winkel. */
export async function assertOphaalWachtkamerOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
): Promise<SrcOrder> {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .eq("owner_email", ownerEmail)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Order niet gevonden.");
  if (String(data.source) !== "reparatie") {
    throw new Error("Alleen reparatie-orders.");
  }
  const type = String(data.type ?? "");
  if (type !== "reparatie_ophalen" && type !== "reparatie_winkel") {
    throw new Error("Alleen ophaal- of winkelreparatie-orders.");
  }
  if (String(data.status) !== "opgehaald") {
    throw new Error("Order staat niet op Winkelreparaties.");
  }
  if (data.ophalen_afgehandeld_via) {
    throw new Error("Deze order is al afgehandeld.");
  }
  return data as SrcOrder;
}

function parseEigenRisicoPct(body: Record<string, unknown>): number | null {
  if (!body.vergoeding_via_verzekering) return null;
  if (body.eigen_risico_pct == null || body.eigen_risico_pct === "") {
    return 0;
  }
  const pct =
    typeof body.eigen_risico_pct === "number"
      ? body.eigen_risico_pct
      : parseFloat(String(body.eigen_risico_pct ?? "").replace(",", "."));
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    throw new Error("Vul een eigen risico tussen 0 en 100% in.");
  }
  return Math.round(pct * 100) / 100;
}

function parseEigenRisicoBedrag(body: Record<string, unknown>): number | null {
  if (!body.vergoeding_via_verzekering) return null;
  if (body.eigen_risico_bedrag == null || body.eigen_risico_bedrag === "") {
    return null;
  }
  const b =
    typeof body.eigen_risico_bedrag === "number"
      ? body.eigen_risico_bedrag
      : parseFloat(String(body.eigen_risico_bedrag).replace(",", "."));
  if (!Number.isFinite(b) || b < 0) return null;
  return Math.round(b * 100) / 100;
}

function parseViaOnsVerzekerd(body: Record<string, unknown>): boolean | null {
  if (!body.vergoeding_via_verzekering) return null;
  if (body.via_ons_verzekerd == null || body.via_ons_verzekerd === "") {
    return null;
  }
  return Boolean(body.via_ons_verzekerd);
}

function withEigenRisicoLines(
  lines: ReparatieInvoiceLineInput[],
  totaalIncl: number,
  pct: number
): {
  mainLines: ReparatieInvoiceLineInput[];
  customerLines: ReparatieInvoiceLineInput[];
  eigenRisicoBedrag: number;
} {
  const eigenRisicoBedrag =
    Math.round(((Math.max(0, totaalIncl) * pct) / 100) * 100) / 100;
  const customerLines: ReparatieInvoiceLineInput[] =
    eigenRisicoBedrag >= 0.01
      ? [
          {
            description: `Eigen risico: €${eigenRisicoBedrag.toFixed(2)}`,
            priceIncl: eigenRisicoBedrag,
            quantity: 1,
          },
        ]
      : [];
  const mainLines: ReparatieInvoiceLineInput[] = [
    ...lines,
    ...(eigenRisicoBedrag >= 0.01
      ? [
          {
            description: "Eigen risico",
            priceIncl: -eigenRisicoBedrag,
            quantity: 1,
          },
        ]
      : []),
  ];
  return { mainLines, customerLines, eigenRisicoBedrag };
}

/** Verzekering: productsplit, anders legacy %-eigen-risico. */
function splitVerzekeringFactuurLines(params: {
  regels: ReparatieRegelInput[];
  baseLines: ReparatieInvoiceLineInput[];
  totaalIncl: number;
  eigenRisicoPct: number | null;
  vergoeding: boolean;
}): {
  mainLines: ReparatieInvoiceLineInput[];
  customerLines: ReparatieInvoiceLineInput[];
} | null {
  if (!params.vergoeding) return null;

  const hasProductFlags = params.regels.some(
    (r) =>
      r.onder_verzekering != null || r.arbeid_onder_verzekering != null
  );
  if (hasProductFlags || reparatieRegelsHaveVerzekeringSplit(params.regels)) {
    const split = splitReparatieRegelsForVerzekering(params.regels);
    const toInv = (
      rows: {
        description: string;
        priceIncl: number;
        quantity: number;
        shopifyProductId?: number | null;
      }[]
    ): ReparatieInvoiceLineInput[] =>
      rows
        .filter((r) => r.priceIncl >= 0 && Number.isFinite(r.priceIncl))
        .map((r) => ({
          description: r.description,
          priceIncl: r.priceIncl,
          quantity: r.quantity,
          shopifyProductId: r.shopifyProductId ?? null,
        }));
    const mainLines = toInv(split.insured);
    const customerLines = toInv(split.customer);
    if (mainLines.length === 0 && customerLines.length === 0) return null;
    if (mainLines.length === 0) {
      throw new Error(
        "Vink minstens één product (of arbeid) aan onder verzekering."
      );
    }
    return { mainLines, customerLines };
  }

  // Legacy: percentage van totaal als eigen-risico-regel.
  const pct = params.eigenRisicoPct;
  if (pct != null && pct > 0) {
    const legacy = withEigenRisicoLines(
      params.baseLines,
      params.totaalIncl,
      pct
    );
    return {
      mainLines: legacy.mainLines,
      customerLines: legacy.customerLines,
    };
  }
  // Vergoeding zonder productsplit en zonder ER% → alles op verzekering.
  return { mainLines: params.baseLines, customerLines: [] };
}

export async function assertTerugbrengenBronOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
): Promise<SrcOrder> {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .eq("owner_email", ownerEmail)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Order niet gevonden.");
  if (String(data.source) !== "reparatie") {
    throw new Error("Alleen reparatie-orders.");
  }
  const type = String(data.type ?? "");
  if (type !== "reparatie_ophalen" && type !== "reparatie_winkel") {
    throw new Error("Alleen ophaal- of winkelreparatie-orders.");
  }
  const via = String(data.ophalen_afgehandeld_via ?? "");
  const status = String(data.status ?? "");
  // Wachtkamer (nog geen vervolg) óf open winkelafhaal ("toch terugbrengen").
  if (status === "opgehaald" && !via) return data as SrcOrder;
  if (status === "bezorgd" && via === "winkelafhaal" && data.afgerond_at == null) {
    return data as SrcOrder;
  }
  throw new Error(
    "Order staat niet klaar voor terugbrengen (wachtkamer of open winkelafhaal)."
  );
}

export async function createTerugbrengenFromOphalen(
  supabase: SupabaseClient,
  ownerEmail: string,
  ophaalId: string,
  body: Record<string, unknown>
) {
  const src = await assertTerugbrengenBronOrder(supabase, ownerEmail, ophaalId);
  const fromWinkelafhaal =
    String(src.ophalen_afgehandeld_via ?? "") === "winkelafhaal";
  const meegenomen = fromWinkelafhaal
    ? parseOphalenMeegenomenJson(src.ophalen_meegenomen_json)
    : requireMeegenomenTeruggegeven(src, body);

  const betaalwijze = String(body.betaalwijze ?? "") as ReparatieBetaalwijze;
  if (betaalwijze !== "contant" && betaalwijze !== "factuur") {
    throw new Error("Kies contant of factuur.");
  }
  const aangemaaktDoor = parseOrderMedewerker(body.aangemaakt_door);
  if (!aangemaaktDoor) throw new Error("Kies wie deze order aanmaakt.");

  const model = String(body.model ?? src.model ?? "").trim();
  if (!model) throw new Error("Model fiets ontbreekt.");

  const naam = String(body.naam ?? src.naam ?? "").trim();
  const email = String(body.email ?? src.email ?? "").trim().toLowerCase();
  const telefoon = String(body.telefoonnummer ?? src.telefoon_nummer ?? "").trim();

  const enriched = await enrichAdres({
    straatnaam: String(body.straatnaam ?? ""),
    huisnummer: String(body.huisnummer ?? ""),
    postcode: String(body.postcode ?? ""),
    woonplaats: String(body.woonplaats ?? ""),
  });
  if (!naam || !enriched.volledigAdres) {
    throw new Error("Naam en adres zijn verplicht.");
  }

  const standaardItems = await listReparatieStandaardItems(supabase, ownerEmail, {
    includeInactive: true,
  });
  const standaardById = new Map(standaardItems.map((i) => [i.id, i]));
  const rawRegels: ReparatieRegelInput[] = Array.isArray(body.regels)
    ? (body.regels as ReparatieRegelInput[])
    : [];
  const expanded = expandReparatieRegelsFromInput(rawRegels, standaardById);

  const defaultLine = voorrijBasis(src);
  const voorrijOphalen = parseMoney(body.voorrij_ophalen_bedrag, defaultLine);
  const voorrijTerug = parseMoney(body.voorrij_terugbrengen_bedrag, defaultLine);
  const voorrijTotaal = pushDualVoorrij(expanded, voorrijOphalen, voorrijTerug);

  if (stripVoorrijFromRegels(expanded).length === 0) {
    throw new Error("Voeg minstens één reparatieregel toe.");
  }

  const lineItems = buildReparatieShopifyLineItems(expanded);
  const totaal = sumLineItemsIncl(lineItems);
  const productenKolomTekst = String(body.producten_kolom_tekst ?? "").trim();
  const productenBase = buildReparatieProductenKolom({
    soort: "reparatie_terugbrengen",
    modelnaam: model,
    vrijeTekst: productenKolomTekst || null,
    regels: productenKolomTekst ? [] : stripVoorrijFromRegels(expanded),
    voorrijBedrag: voorrijTotaal,
  });
  const producten = buildOphalenTerugbrengenProductenKolom({
    modelnaam: model,
    rest:
      stripReparatieProductenPrefix(
        productenBase,
        "reparatie_terugbrengen",
        model
      ) ||
      productenKolomTekst ||
      null,
    voorrijBedrag: voorrijTotaal,
  });

  const e164 = parsePhoneE164(telefoon);
  const mapsUrl = `https://maps.google.com/maps?q=${encodeURIComponent(enriched.volledigAdres)}`;
  const orderNummer = await nextReparatieOrderNummer(ownerEmail);
  const nu = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Europe/Amsterdam" })
  );
  const datumDb = `${nu.getFullYear()}-${String(nu.getMonth() + 1).padStart(2, "0")}-${String(nu.getDate()).padStart(2, "0")}`;
  const voorrijKm =
    src.voorrij_km != null && Number.isFinite(Number(src.voorrij_km))
      ? Number(src.voorrij_km)
      : null;

  const insert = {
    owner_email: ownerEmail,
    source: "reparatie" as const,
    type: "reparatie_terugbrengen" as const,
    status: "ritjes_vandaag" as const,
    order_nummer: orderNummer,
    naam,
    email: email || null,
    telefoon_nummer: telefoon || null,
    telefoon_e164: e164 || null,
    volledig_adres: enriched.volledigAdres,
    adres_url: mapsUrl,
    bel_link: e164 ? `https://call.ctrlq.org/${e164}` : null,
    bezorgtijd_voorkeur:
      String(body.bezorgtijd_voorkeur ?? "").trim().toLowerCase() === "x"
        ? "geen"
        : String(body.bezorgtijd_voorkeur ?? "").trim() || null,
    datum_opmerking:
      String(body.datum_voorkeur ?? "").trim().toLowerCase() === "x"
        ? "vandaag"
        : String(body.datum_voorkeur ?? "").trim() || null,
    opmerkingen_klant:
      String(body.opmerking ?? "").trim().toLowerCase() === "x"
        ? "geen opmerking"
        : String(body.opmerking ?? "").trim() || null,
    achtergrondverhaal:
      String(body.achtergrondverhaal ?? src.achtergrondverhaal ?? "").trim() || null,
    aangemaakt_door: aangemaaktDoor,
    model,
    producten,
    line_items_json: buildReparatieLineItemsJson(lineItems),
    bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
    aantal_fietsen: 0,
    betaald: false,
    al_betaald: 0,
    te_betalen: Math.round(totaal * 100) / 100,
    reparatie_betaalwijze: betaalwijze,
    producten_nog_niet_bekend: false,
    fiets_ook_opgehaald: true,
    voorrij_km: voorrijKm,
    voorrij_bedrag: voorrijTotaal || null,
    reparatie_regels_json: stripVoorrijFromRegels(expanded),
    meenemen_in_planning: defaultMeenemenInPlanning(new Date()),
    datum: datumDb,
    gekoppeld_ophalen_order_id: src.id,
    ophalen_meegenomen_json: meegenomen,
    klant_heeft_garantie: (() => {
      const raw = String(body.klant_heeft_garantie ?? src.klant_heeft_garantie ?? "")
        .trim()
        .toLowerCase();
      if (raw === "ja" || raw === "nee" || raw === "onbekend") return raw;
      return "onbekend";
    })(),
    garantie_niet_reden: normalizeGarantieNietReden(
      parseGarantieStatus(
        body.klant_heeft_garantie ?? src.klant_heeft_garantie
      ),
      body.garantie_niet_reden !== undefined
        ? String(body.garantie_niet_reden ?? "")
        : String(
            (src as { garantie_niet_reden?: string | null }).garantie_niet_reden ??
              ""
          )
    ),
    moneybird_invoice_id: null as string | null,
  };

  const { data: order, error } = await supabase
    .from("orders")
    .insert(insert)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  await supabase
    .from("orders")
    .update({
      ophalen_afgehandeld_via: "terugbrengen",
      ...(fromWinkelafhaal
        ? {
            // Verlaat winkelafhaal-lijst; concept/reservering gaan naar terugbreng-order.
            afgerond_at: new Date().toISOString(),
          }
        : {}),
    })
    .eq("id", src.id)
    .eq("owner_email", ownerEmail);

  // Bron-concept + reserveringen opruimen (nieuwe order krijgt eigen concept).
  if (src.moneybird_invoice_id) {
    try {
      await deleteReparatieSalesInvoice({
        orderId: src.id,
        invoiceId: String(src.moneybird_invoice_id),
      });
    } catch (err) {
      console.warn("[ophalen-vervolg] bron-concept wissen bij terugbrengen:", err);
    }
    await supabase
      .from("orders")
      .update({ moneybird_invoice_id: null })
      .eq("id", src.id);
  }
  try {
    await clearReservationsForOrder(supabase, ownerEmail, "reparatie", src.id, {
      skipAlerts: true,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] bron-reserveringen wissen:", err);
  }

  let moneybirdInvoiceId: string | null = null;
  const allowMoneybird = mayCreateMoneybirdInvoicesForOwner(ownerEmail);
  const eigenRisicoPct =
    betaalwijze === "factuur" ? parseEigenRisicoPct(body) : null;
  const eigenRisicoBedrag =
    betaalwijze === "factuur" ? parseEigenRisicoBedrag(body) : null;
  const viaOnsVerzekerd =
    betaalwijze === "factuur" ? parseViaOnsVerzekerd(body) : null;

  // Altijd eerst concept op de terugbreng-order; daarna versturen of wissen.
  if (allowMoneybird) {
    const { first, last } = splitName(naam);
    // Factuurcontact: ophaal-adres (MB-klant), niet eventueel ander terugbrengadres.
    const srcAdres = String(src.volledig_adres ?? "");
    const contact = {
      email: email || "onbekend@koopjefatbike.nl",
      firstname: first,
      lastname: last,
      phone: e164 || telefoon,
      address1: srcAdres.split(",")[0]?.trim() || enriched.straatnaam,
      zipcode: enriched.postcode,
      city: enriched.woonplaats,
    };
    const baseLines = lineItemsToInvoiceLines(lineItems);
    const vergoeding =
      betaalwijze === "factuur" && Boolean(body.vergoeding_via_verzekering);
    const split = splitVerzekeringFactuurLines({
      regels: expanded,
      baseLines,
      totaalIncl: totaal,
      eigenRisicoPct,
      vergoeding,
    });
    const inv = await upsertReparatieSalesInvoice({
      orderId: order.id,
      orderNummer,
      contact,
      lines: split?.mainLines ?? baseLines,
    });
    moneybirdInvoiceId = inv?.id ?? null;
    if (!moneybirdInvoiceId) {
      throw new Error("Moneybird-factuur aanmaken mislukt.");
    }
    await supabase
      .from("orders")
      .update({
        moneybird_invoice_id: moneybirdInvoiceId,
        reparatie_betaalwijze: betaalwijze,
        ...(() => {
          const raw = String(body.klant_heeft_garantie ?? "")
            .trim()
            .toLowerCase();
          if (raw === "ja" || raw === "nee" || raw === "onbekend") {
            return { klant_heeft_garantie: raw };
          }
          return {};
        })(),
        vergoeding_via_verzekering: vergoeding,
        via_ons_verzekerd: viaOnsVerzekerd,
        eigen_risico_pct: eigenRisicoPct,
        eigen_risico_bedrag: eigenRisicoBedrag,
      })
      .eq("id", order.id);

    try {
      await deductInventoryForReparatieOrder(
        supabase,
        ownerEmail,
        order.id,
        orderNummer,
        reparatieLineItemsForInventoryDeduction(lineItems)
      );
    } catch (invErr) {
      console.error("[ophalen-vervolg] inventory deduct:", invErr);
    }

    if (betaalwijze === "contant") {
      // Concept wissen; voorraad is al afgeschreven.
      try {
        await deleteReparatieSalesInvoice({
          orderId: order.id,
          invoiceId: moneybirdInvoiceId,
        });
      } catch (err) {
        console.warn(
          "[ophalen-vervolg] concept wissen bij contant terugbrengen:",
          err
        );
      }
      moneybirdInvoiceId = null;
      await supabase
        .from("orders")
        .update({ moneybird_invoice_id: null, reparatie_betaalwijze: "contant" })
        .eq("id", order.id);
    } else if (split && split.customerLines.length > 0) {
      // Verzekeringsfactuur Manual; klant/ER-factuur per mail.
      await sendSalesInvoiceManually(moneybirdInvoiceId, {
        deductInventory: false,
      });
      const erInv = await upsertReparatieSalesInvoice({
        orderId: `${order.id}__eigen_risico`,
        orderNummer: `${orderNummer}-ER`,
        contact,
        lines: split.customerLines,
      });
      if (erInv?.id) {
        await supabase
          .from("orders")
          .update({ moneybird_eigen_risico_invoice_id: erInv.id })
          .eq("id", order.id);
        await sendReparatieSalesInvoice({
          orderId: `${order.id}__eigen_risico`,
          invoiceId: erInv.id,
          email: email || null,
        });
        try {
          await attachEigenRisicoFactuurForOrder(
            supabase,
            {
              id: order.id,
              order_nummer: orderNummer,
              moneybird_eigen_risico_invoice_id: erInv.id,
              link_factuur_eigen_risico: null,
            },
            erInv.id
          );
        } catch (err) {
          console.warn("[ophalen-vervolg] ER-factuur-pdf koppelen:", err);
        }
      }
      try {
        await attachMoneybirdFactuurForOrder(supabase, {
          id: order.id,
          owner_email: ownerEmail,
          source: "reparatie",
          type: "reparatie_terugbrengen",
          status: "ritjes_vandaag",
          order_nummer: orderNummer,
          email: email || null,
          moneybird_invoice_id: moneybirdInvoiceId,
          link_factuur: null,
          mp_tags: null,
        });
      } catch (err) {
        console.warn("[ophalen-vervolg] verzekeringsfactuur-pdf koppelen:", err);
      }
    } else {
      const sendRes = await sendReparatieSalesInvoice({
        orderId: order.id,
        invoiceId: moneybirdInvoiceId,
        email: email || null,
      });
      if (!sendRes.sent) {
        const skipped = String(sendRes.skipped ?? "");
        if (!(skipped.startsWith("state_") && !skipped.includes("draft"))) {
          throw new Error(
            `Factuur niet verzonden: ${sendRes.error || skipped || "onbekend"}`
          );
        }
      }
    }
  } else {
    try {
      await deductInventoryForReparatieOrder(
        supabase,
        ownerEmail,
        order.id,
        orderNummer,
        reparatieLineItemsForInventoryDeduction(lineItems)
      );
    } catch (invErr) {
      console.error("[ophalen-vervolg] inventory deduct:", invErr);
    }
  }

  return {
    order: { ...order, moneybird_invoice_id: moneybirdInvoiceId },
  };
}

export async function completeWinkelafhaalFromOphalen(
  supabase: SupabaseClient,
  ownerEmail: string,
  ophaalId: string,
  body: Record<string, unknown>
) {
  const src = await assertOphaalWachtkamerOrder(supabase, ownerEmail, ophaalId);
  requireMeegenomenTeruggegeven(src, body);

  // Geen contant/factuur hier — conceptfactuur blijft tot afronden bij Winkelafhaal orders.
  const model = String(body.model ?? src.model ?? "").trim();
  if (!model) throw new Error("Model fiets ontbreekt.");

  const standaardItems = await listReparatieStandaardItems(supabase, ownerEmail, {
    includeInactive: true,
  });
  const standaardById = new Map(standaardItems.map((i) => [i.id, i]));
  const rawRegels: ReparatieRegelInput[] = Array.isArray(body.regels)
    ? (body.regels as ReparatieRegelInput[])
    : [];
  const expanded = expandReparatieRegelsFromInput(rawRegels, standaardById);
  if (stripVoorrijFromRegels(expanded).length === 0) {
    throw new Error("Voeg minstens één reparatieregel toe.");
  }

  const defaultVoorrij = voorrijBasis(src);
  const voorrijBedrag = parseMoney(
    body.voorrij_ophalen_bedrag ?? body.voorrij_bedrag,
    defaultVoorrij
  );
  if (voorrijBedrag >= 0.01) {
    expanded.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten",
      voorrij_bedrag: Math.round(voorrijBedrag * 100) / 100,
    });
  }

  const lineItems = buildReparatieShopifyLineItems(expanded);
  const totaal = sumLineItemsIncl(lineItems);
  const productenKolomTekst = String(body.producten_kolom_tekst ?? "").trim();
  const producten = buildReparatieProductenKolom({
    soort: "reparatie_ophalen",
    modelnaam: model,
    vrijeTekst: productenKolomTekst || null,
    regels: productenKolomTekst ? [] : stripVoorrijFromRegels(expanded),
    voorrijBedrag: voorrijBedrag > 0 ? voorrijBedrag : null,
  });

  const achtergrond =
    String(body.achtergrondverhaal ?? src.achtergrondverhaal ?? "").trim() || null;

  const bezorgdatum = new Date().toLocaleDateString("en-CA", {
    timeZone: "Europe/Amsterdam",
  });

  const allowMoneybird = mayCreateMoneybirdInvoicesForOwner(ownerEmail);
  const naam = String(src.naam ?? "").trim() || "Klant";
  const email = String(src.email ?? "").trim().toLowerCase();
  const telefoon = String(src.telefoon_nummer ?? "").trim();
  const e164 = parsePhoneE164(telefoon);
  const { first, last } = splitName(naam);
  const orderNummer = String(src.order_nummer ?? src.id);
  const invLines = reparatieLineItemsForInventoryDeduction(lineItems);

  const eigenRisicoPct = parseEigenRisicoPct(body);
  const eigenRisicoBedrag = parseEigenRisicoBedrag(body);
  const viaOnsVerzekerd = parseViaOnsVerzekerd(body);

  let invoiceId: string | null = src.moneybird_invoice_id
    ? String(src.moneybird_invoice_id)
    : null;

  if (allowMoneybird) {
    // Concept = verzekeringsdeel (of alles); klant/ER-factuur pas bij Factureer.
    const baseLines = lineItemsToInvoiceLines(lineItems);
    const split = splitVerzekeringFactuurLines({
      regels: expanded,
      baseLines,
      totaalIncl: totaal,
      eigenRisicoPct,
      vergoeding: Boolean(body.vergoeding_via_verzekering),
    });
    const inv = await upsertReparatieSalesInvoice({
      orderId: src.id,
      orderNummer,
      existingInvoiceId: invoiceId,
      contact: {
        email: email || "onbekend@koopjefatbike.nl",
        firstname: first,
        lastname: last,
        phone: e164 || telefoon,
        address1: String(src.volledig_adres ?? "").split(",")[0]?.trim() || "",
        zipcode: "",
        city: "",
      },
      lines: split?.mainLines ?? baseLines,
    });
    invoiceId = inv?.id ? String(inv.id) : null;
    if (!invoiceId) {
      throw new Error("Moneybird-conceptfactuur aanmaken mislukt.");
    }
  }

  try {
    await reserveInventoryForReparatieOrder(
      supabase,
      ownerEmail,
      src.id,
      orderNummer,
      invLines,
      { customerName: naam, customerPhone: e164 || telefoon }
    );
  } catch (invErr) {
    console.error("[ophalen-vervolg] inventory reserve winkelafhaal:", invErr);
  }

  // afgerond_at pas bij Factureer/cash-afronden — tot die tijd in Winkelafhaal orders.
  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "bezorgd",
      afgerond_at: null,
      datum: bezorgdatum,
      model,
      producten,
      line_items_json: buildReparatieLineItemsJson(lineItems),
      bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
      te_betalen: Math.round(totaal * 100) / 100,
      betaald: false,
      voorrij_bedrag: voorrijBedrag > 0 ? voorrijBedrag : null,
      reparatie_regels_json: stripVoorrijFromRegels(expanded),
      achtergrondverhaal: achtergrond,
      ophalen_afgehandeld_via: "winkelafhaal",
      moneybird_estimate_id: null,
      moneybird_estimate_number: null,
      moneybird_invoice_id: invoiceId,
      reparatie_betaalwijze: null,
      winkel_status: "klaar",
      klant_heeft_garantie: (() => {
        const raw = String(
          body.klant_heeft_garantie ?? src.klant_heeft_garantie ?? ""
        )
          .trim()
          .toLowerCase();
        if (raw === "ja" || raw === "nee" || raw === "onbekend") return raw;
        return "onbekend";
      })(),
      garantie_niet_reden: normalizeGarantieNietReden(
        parseGarantieStatus(
          body.klant_heeft_garantie ?? src.klant_heeft_garantie
        ),
        body.garantie_niet_reden !== undefined
          ? String(body.garantie_niet_reden ?? "")
          : String(
              (src as { garantie_niet_reden?: string | null })
                .garantie_niet_reden ?? ""
            )
      ),
      vergoeding_via_verzekering: Boolean(body.vergoeding_via_verzekering),
      via_ons_verzekerd: viaOnsVerzekerd,
      eigen_risico_pct: eigenRisicoPct,
      eigen_risico_bedrag: eigenRisicoBedrag,
      link_factuur: null,
    })
    .eq("id", src.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  return {
    order: updated,
    invoiceId,
  };
}

/** Contant afronden vanaf Winkelreparaties (geen factuur). */
export async function completeContantFromWinkel(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
) {
  const src = await assertOphaalWachtkamerOrder(supabase, ownerEmail, orderId);
  const nowIso = new Date().toISOString();
  const bezorgdatum = new Date().toLocaleDateString("en-CA", {
    timeZone: "Europe/Amsterdam",
  });

  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "bezorgd",
      afgerond_at: nowIso,
      datum: bezorgdatum,
      ophalen_afgehandeld_via: "contant",
      reparatie_betaalwijze: "contant",
      winkel_status: "klaar",
      te_betalen: 0,
      betaald: true,
    })
    .eq("id", src.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  try {
    const lineItems = parseStoredLineItems(src.line_items_json);
    if (lineItems.length > 0) {
      await deductInventoryForReparatieOrder(
        supabase,
        ownerEmail,
        src.id,
        String(src.order_nummer ?? src.id),
        reparatieLineItemsForInventoryDeduction(lineItems)
      );
    }
  } catch (invErr) {
    console.error("[ophalen-vervolg] inventory deduct contant:", invErr);
  }

  return { order: updated };
}

function parseStoredLineItems(raw: unknown): ShopifyLineItem[] {
  if (!raw) return [];
  try {
    const parsed =
      typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    if (!Array.isArray(parsed)) return [];
    const out: ShopifyLineItem[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const r = entry as Record<string, unknown>;
      const name = String(r.name ?? r.title ?? "").trim();
      if (!name) continue;
      const priceRaw = r.price;
      const price =
        typeof priceRaw === "number" || typeof priceRaw === "string"
          ? priceRaw
          : 0;
      out.push({
        name,
        price,
        quantity: Math.max(1, Math.floor(Number(r.quantity ?? 1) || 1)),
        product_id:
          typeof r.product_id === "number" || typeof r.product_id === "string"
            ? r.product_id
            : null,
        variant_id:
          typeof r.variant_id === "number" || typeof r.variant_id === "string"
            ? r.variant_id
            : null,
        properties: Array.isArray(r.properties)
          ? (r.properties as ShopifyLineItem["properties"])
          : [],
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Open winkelafhaal-orders: nog niet gefactureerd/verstuurd of cash-afronding.
 * (Geen 7-dagenlimiet.)
 */
export async function listRecenteWinkelafhaal(
  supabase: SupabaseClient,
  ownerEmail: string
) {
  const { data, error } = await supabase
    .from("orders")
    .select(
      "id, order_nummer, naam, email, telefoon_nummer, producten, model, afgerond_at, moneybird_estimate_id, moneybird_estimate_number, moneybird_invoice_id, bestelling_totaal_prijs, volledig_adres, type, eigen_risico_pct, reparatie_betaalwijze, link_factuur, updated_at"
    )
    .eq("owner_email", ownerEmail)
    .eq("source", "reparatie")
    .in("type", ["reparatie_ophalen", "reparatie_winkel"])
    .eq("status", "bezorgd")
    .eq("ophalen_afgehandeld_via", "winkelafhaal")
    .order("updated_at", { ascending: false, nullsFirst: false });

  if (error) throw new Error(error.message);

  // Open = nog niet definitief afgerond:
  // - nieuw: afgerond_at null
  // - legacy offerte: estimate open, geen factuur
  return (data ?? []).filter((row) => {
    if (row.afgerond_at == null) return true;
    const hasEstimate = Boolean(String(row.moneybird_estimate_id ?? "").trim());
    const hasInvoice = Boolean(String(row.moneybird_invoice_id ?? "").trim());
    return hasEstimate && !hasInvoice;
  });
}

async function assertOpenWinkelafhaalOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
): Promise<SrcOrder> {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .eq("owner_email", ownerEmail)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Order niet gevonden.");
  const type = String(data.type ?? "");
  if (
    String(data.source) !== "reparatie" ||
    (type !== "reparatie_ophalen" && type !== "reparatie_winkel")
  ) {
    throw new Error("Alleen ophaal/winkelafhaal-orders.");
  }
  if (String(data.status) !== "bezorgd") {
    throw new Error("Order staat niet als winkelafhaal/bezorgd.");
  }
  if (String(data.ophalen_afgehandeld_via ?? "") !== "winkelafhaal") {
    throw new Error("Geen open winkelafhaal-order.");
  }
  const hasEstimate = Boolean(String(data.moneybird_estimate_id ?? "").trim());
  const hasInvoice = Boolean(String(data.moneybird_invoice_id ?? "").trim());
  const open =
    data.afgerond_at == null || (hasEstimate && !hasInvoice);
  if (!open) {
    throw new Error("Deze winkelafhaal is al afgerond.");
  }
  if (hasInvoice) {
    const full = await fetchSalesInvoiceById(String(data.moneybird_invoice_id));
    if (full && !isDraftMoneybirdInvoice(full)) {
      throw new Error("Deze order is al gefactureerd.");
    }
  }
  return data as SrcOrder;
}

/** @deprecated alias */
async function assertRecentWinkelafhaalOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
): Promise<SrcOrder> {
  return assertOpenWinkelafhaalOrder(supabase, ownerEmail, orderId);
}

/**
 * Conceptfactuur verzenden (+ legacy: conceptofferte → factuur).
 * Reserveringen worden afgeschreven.
 */
export async function factureerWinkelafhaalEstimate(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
) {
  const order = await assertOpenWinkelafhaalOrder(supabase, ownerEmail, orderId);
  if (!mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
    throw new Error("Moneybird-facturen niet beschikbaar voor dit account.");
  }

  const lineItems = parseStoredLineItems(order.line_items_json);
  if (lineItems.length === 0) {
    throw new Error("Geen factuurregels op de order.");
  }

  const naam = String(order.naam ?? "").trim() || "Klant";
  const email = String(order.email ?? "").trim().toLowerCase();
  const telefoon = String(order.telefoon_nummer ?? "").trim();
  const e164 = parsePhoneE164(telefoon);
  const { first, last } = splitName(naam);
  const adres = splitVolledigAdres(String(order.volledig_adres ?? ""));
  const orderNummer = String(order.order_nummer ?? order.id);

  const contact = {
    email: email || "onbekend@koopjefatbike.nl",
    firstname: first,
    lastname: last,
    phone: e164 || telefoon,
    address1: adres.straatnaam
      ? `${adres.straatnaam} ${adres.huisnummer}`.trim()
      : String(order.volledig_adres ?? "").split(",")[0]?.trim() || "",
    zipcode: adres.postcode,
    city: adres.woonplaats,
  };
  const baseLines = lineItemsToInvoiceLines(lineItems);
  const totaal = sumLineItemsIncl(lineItems);
  const pctRaw = order.eigen_risico_pct;
  const pct =
    pctRaw != null && Number.isFinite(Number(pctRaw))
      ? Number(pctRaw)
      : null;
  const rawRegels = Array.isArray(order.reparatie_regels_json)
    ? (order.reparatie_regels_json as ReparatieRegelInput[])
    : [];
  // Voorrij zit vaak los in voorrij_bedrag — voeg toe voor de split.
  const regelsForSplit = [...rawRegels];
  if (
    order.voorrij_bedrag != null &&
    Number(order.voorrij_bedrag) >= 0.01 &&
    !regelsForSplit.some((r) => r.kind === "voorrijkosten")
  ) {
    regelsForSplit.push({
      kind: "voorrijkosten",
      naam: "Voorrijkosten",
      voorrij_bedrag: Number(order.voorrij_bedrag),
      onder_verzekering: false,
    });
  }
  const split = splitVerzekeringFactuurLines({
    regels: regelsForSplit,
    baseLines,
    totaalIncl: totaal,
    eigenRisicoPct: pct,
    vergoeding: Boolean(order.vergoeding_via_verzekering),
  });

  const inv = await upsertReparatieSalesInvoice({
    orderId: order.id,
    orderNummer,
    existingInvoiceId: order.moneybird_invoice_id
      ? String(order.moneybird_invoice_id)
      : null,
    contact,
    lines: split?.mainLines ?? baseLines,
  });
  if (!inv?.id) throw new Error("Factuur aanmaken mislukt.");

  let sent: { sent: boolean; skipped?: string; error?: string };
  let eigenRisicoInvoiceId: string | null = null;
  if (split && split.customerLines.length > 0) {
    await sendSalesInvoiceManually(inv.id, { deductInventory: false });
    sent = { sent: true };
    const erInv = await upsertReparatieSalesInvoice({
      orderId: `${order.id}__eigen_risico`,
      orderNummer: `${orderNummer}-ER`,
      contact,
      lines: split.customerLines,
    });
    if (erInv?.id) {
      eigenRisicoInvoiceId = erInv.id;
      await sendReparatieSalesInvoice({
        orderId: `${order.id}__eigen_risico`,
        invoiceId: erInv.id,
        email: email || null,
      });
    }
  } else {
    sent = await sendReparatieSalesInvoice({
      orderId: order.id,
      invoiceId: inv.id,
      email: email || null,
    });
    if (!sent.sent && !String(sent.skipped ?? "").startsWith("state_")) {
      throw new Error(
        sent.error || sent.skipped || "Factuur verzenden mislukt."
      );
    }
  }

  const invLines = reparatieLineItemsForInventoryDeduction(lineItems);
  try {
    await commitInventoryForReparatieOrder(
      supabase,
      ownerEmail,
      order.id,
      orderNummer,
      invLines
    );
  } catch (invErr) {
    console.error("[ophalen-vervolg] inventory commit bij factuur:", invErr);
    try {
      await deductInventoryForReparatieOrder(
        supabase,
        ownerEmail,
        order.id,
        orderNummer,
        invLines
      );
    } catch (deductErr) {
      console.error("[ophalen-vervolg] inventory deduct fallback:", deductErr);
    }
  }

  try {
    await deleteReparatieEstimate({
      orderId: order.id,
      estimateId: order.moneybird_estimate_id
        ? String(order.moneybird_estimate_id)
        : null,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] estimate delete na factuur:", err);
  }

  const nowIso = new Date().toISOString();
  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      moneybird_invoice_id: inv.id,
      ...(eigenRisicoInvoiceId
        ? { moneybird_eigen_risico_invoice_id: eigenRisicoInvoiceId }
        : {}),
      moneybird_estimate_id: null,
      moneybird_estimate_number: null,
      reparatie_betaalwijze: "factuur",
      afgerond_at: nowIso,
    })
    .eq("id", order.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  try {
    await attachMoneybirdFactuurForOrder(supabase, {
      id: order.id,
      owner_email: ownerEmail,
      source: "reparatie",
      type: String(order.type ?? "reparatie_winkel"),
      status: "bezorgd",
      order_nummer: orderNummer,
      email,
      moneybird_invoice_id: inv.id,
      link_factuur: null,
      mp_tags: null,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] factuur-pdf koppelen:", err);
  }

  if (eigenRisicoInvoiceId) {
    try {
      await attachEigenRisicoFactuurForOrder(
        supabase,
        {
          id: order.id,
          order_nummer: orderNummer,
          moneybird_eigen_risico_invoice_id: eigenRisicoInvoiceId,
          link_factuur_eigen_risico: null,
        },
        eigenRisicoInvoiceId
      );
    } catch (err) {
      console.warn("[ophalen-vervolg] ER-factuur-pdf koppelen:", err);
    }
  }

  const afterSend = (await fetchSalesInvoiceById(inv.id)) ?? inv;
  const invoiceNumber =
    String(afterSend.invoice_id ?? inv.invoice_id ?? "").trim() || null;

  return {
    order: updated,
    invoiceId: inv.id,
    invoiceNumber,
    sent,
  };
}

/** Cash winkelafhaal: concept wissen, reserveringen afschrijven, afronden. */
export async function afrondenCashWinkelafhaal(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
) {
  const order = await assertOpenWinkelafhaalOrder(supabase, ownerEmail, orderId);

  if (order.moneybird_invoice_id) {
    try {
      await deleteReparatieSalesInvoice({
        orderId: order.id,
        invoiceId: String(order.moneybird_invoice_id),
      });
    } catch (err) {
      console.warn(
        "[ophalen-vervolg] concept wissen bij cash winkelafhaal:",
        err
      );
    }
  }
  try {
    await deleteReparatieEstimate({
      orderId: order.id,
      estimateId: order.moneybird_estimate_id
        ? String(order.moneybird_estimate_id)
        : null,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] estimate wissen bij cash:", err);
  }

  const lineItems = parseStoredLineItems(order.line_items_json);
  const orderNummer = String(order.order_nummer ?? order.id);
  if (lineItems.length > 0) {
    const invLines = reparatieLineItemsForInventoryDeduction(lineItems);
    try {
      await commitInventoryForReparatieOrder(
        supabase,
        ownerEmail,
        order.id,
        orderNummer,
        invLines
      );
    } catch (invErr) {
      console.error(
        "[ophalen-vervolg] inventory commit cash afronden:",
        invErr
      );
      try {
        await deductInventoryForReparatieOrder(
          supabase,
          ownerEmail,
          order.id,
          orderNummer,
          invLines
        );
      } catch (deductErr) {
        console.error(
          "[ophalen-vervolg] inventory deduct cash afronden:",
          deductErr
        );
        throw new Error(
          deductErr instanceof Error
            ? `Voorraad afschrijven mislukt: ${deductErr.message}`
            : "Voorraad afschrijven mislukt."
        );
      }
    }
  }

  const nowIso = new Date().toISOString();
  const bezorgdatum = new Date().toLocaleDateString("en-CA", {
    timeZone: "Europe/Amsterdam",
  });
  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      ophalen_afgehandeld_via: "contant",
      reparatie_betaalwijze: "contant",
      betaald: true,
      te_betalen: 0,
      afgerond_at: nowIso,
      datum: bezorgdatum,
      moneybird_invoice_id: null,
      moneybird_estimate_id: null,
      moneybird_estimate_number: null,
      link_factuur: null,
      winkel_status: "klaar",
    })
    .eq("id", order.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  return { order: updated };
}

/**
 * Winkelafhaal terugdraaien → weer in ophaal-wachtkamer (conceptofferte weg).
 * Daarna kan normaal "Fiets terugbrengen" gekozen worden.
 */
export async function heropenWinkelafhaalNaarOphalen(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string
) {
  const order = await assertOpenWinkelafhaalOrder(supabase, ownerEmail, orderId);

  try {
    await deleteReparatieEstimate({
      orderId: order.id,
      estimateId: order.moneybird_estimate_id
        ? String(order.moneybird_estimate_id)
        : null,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] estimate delete bij heropenen:", err);
  }

  if (order.moneybird_invoice_id) {
    try {
      await deleteReparatieSalesInvoice({
        orderId: order.id,
        invoiceId: String(order.moneybird_invoice_id),
      });
    } catch (err) {
      console.warn("[ophalen-vervolg] conceptfactuur delete bij heropenen:", err);
    }
  }

  try {
    await clearReservationsForOrder(supabase, ownerEmail, "reparatie", order.id, {
      skipAlerts: true,
    });
  } catch (err) {
    console.warn("[ophalen-vervolg] reserveringen wissen bij heropenen:", err);
  }

  const model = String(order.model ?? "").trim();
  const voorrijBedrag =
    order.voorrij_bedrag != null && Number.isFinite(Number(order.voorrij_bedrag))
      ? Number(order.voorrij_bedrag)
      : null;
  const soortKolom =
    String(order.type) === "reparatie_winkel"
      ? ("reparatie_winkel" as const)
      : ("reparatie_ophalen" as const);
  const producten = buildReparatieProductenKolom({
    soort: soortKolom,
    modelnaam: model || null,
    voorrijBedrag,
  });

  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "opgehaald",
      afgerond_at: null,
      ophalen_afgehandeld_via: null,
      moneybird_estimate_id: null,
      moneybird_estimate_number: null,
      moneybird_invoice_id: null,
      link_factuur: null,
      producten,
      line_items_json: buildReparatieLineItemsJson([]),
      reparatie_regels_json: [],
      bestelling_totaal_prijs: voorrijBedrag ?? 0,
      te_betalen: voorrijBedrag ?? 0,
      betaald: false,
      reparatie_betaalwijze: "contant",
      winkel_status: "nieuw",
      winkel_wacht_reden: null,
      eigen_risico_pct: null,
    })
    .eq("id", order.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  return { order: updated };
}

/**
 * Ophaal-wachtkamer afronden zonder terugbrengen/winkelafhaal.
 * Bewaart ophaalgeschiedenis; optioneel Moneybird-factuur koppelen (elders gemaakt).
 */
export async function completeOphalenZonderVervolg(
  supabase: SupabaseClient,
  ownerEmail: string,
  ophaalId: string,
  body: Record<string, unknown> = {}
) {
  const src = await assertOphaalWachtkamerOrder(supabase, ownerEmail, ophaalId);

  const invoiceRaw = String(
    body.moneybird_invoice_id ?? body.moneybird_invoice_number ?? ""
  ).trim();

  let moneybirdInvoiceId: string | null = null;
  let invoiceTotal: number | null = null;
  if (invoiceRaw) {
    const inv = await findSalesInvoiceByInvoiceNumberOrId(invoiceRaw);
    if (!inv?.id) {
      throw new Error(
        `Moneybird-factuur niet gevonden voor “${invoiceRaw}”. Gebruik het factuurnummer (bijv. 2026-0805) of het Moneybird-id.`
      );
    }
    moneybirdInvoiceId = String(inv.id);
    const totalRaw =
      (inv as { total_price_incl_tax?: string | number | null })
        .total_price_incl_tax ?? inv.price_total;
    const n = parseFloat(String(totalRaw ?? ""));
    if (Number.isFinite(n) && n >= 0) {
      invoiceTotal = Math.round(n * 100) / 100;
    }
  }

  const nowIso = new Date().toISOString();
  const bezorgdatum = new Date().toLocaleDateString("en-CA", {
    timeZone: "Europe/Amsterdam",
  });

  const achtergrond =
    body.achtergrondverhaal !== undefined
      ? String(body.achtergrondverhaal ?? "").trim() || null
      : undefined;

  const patch: Record<string, unknown> = {
    status: "bezorgd",
    afgerond_at: nowIso,
    datum: bezorgdatum,
    ophalen_afgehandeld_via: "zonder_vervolg",
    moneybird_estimate_id: null,
    moneybird_estimate_number: null,
  };

  if (achtergrond !== undefined) {
    patch.achtergrondverhaal = achtergrond;
  }

  if (moneybirdInvoiceId) {
    patch.moneybird_invoice_id = moneybirdInvoiceId;
    patch.reparatie_betaalwijze = "factuur";
    if (invoiceTotal != null) {
      patch.bestelling_totaal_prijs = invoiceTotal;
      patch.al_betaald = invoiceTotal;
      patch.te_betalen = 0;
      patch.betaald = true;
    }
  }

  const { data: updated, error } = await supabase
    .from("orders")
    .update(patch)
    .eq("id", src.id)
    .eq("owner_email", ownerEmail)
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  let linkFactuur: string | null = null;
  if (moneybirdInvoiceId) {
    try {
      const attached = await attachMoneybirdFactuurForOrder(
        supabase,
        {
          id: String(updated.id),
          order_nummer: updated.order_nummer as string | null,
          source: updated.source as string | null,
          type: updated.type as string | null,
          mp_tags: (updated as { mp_tags?: string | null }).mp_tags ?? null,
          moneybird_invoice_id: moneybirdInvoiceId,
          link_factuur: null,
        },
        { force: true }
      );
      linkFactuur = attached.link;
    } catch (attachErr) {
      console.error(
        "[ophalen-vervolg] factuur PDF koppelen (zonder vervolg):",
        attachErr
      );
    }
  }

  return {
    order: updated,
    moneybirdInvoiceId,
    linkFactuur,
  };
}
