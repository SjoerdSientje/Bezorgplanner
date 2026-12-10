import { NextRequest, NextResponse } from "next/server";
import OpenAI from "openai";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  mayCreateMoneybirdInvoicesForOwner,
  requireAccountEmail,
} from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import { buildPlanningAgentSystemPrompt } from "@/lib/agent/system-prompt";
import {
  formatKennisVoorTool,
  zoekAppKennis,
} from "@/lib/agent/app-kennis";
import { raadpleegMoneybirdKoppeling } from "@/lib/agent/moneybird-capabilities";
import { isDatumOpmerkingVandaagOfMorgen } from "@/lib/planning-date";
import { isIncompleteMpOrder, isMpPausedForOwner } from "@/lib/mp-pause";
import {
  isMoneybirdConfigured,
  sendReparatieSalesInvoice,
  sendSalesInvoiceByEmail,
  fetchSalesInvoiceById,
  findSalesInvoiceByInvoiceNumberOrId,
  isDraftMoneybirdInvoice,
  upsertReparatieSalesInvoice,
  createSalesInvoiceFromShopifyOrder,
  updateDraftSalesInvoiceFromShopifyOrder,
  deleteSalesInvoiceForShopifyOrderId,
  deleteReparatieSalesInvoice,
  type ReparatieInvoiceLineInput,
} from "@/lib/moneybird";
import {
  fetchShopifyOrderById,
  markShopifyOrderAsFulfilled,
  markShopifyOrderAsPaid,
} from "@/lib/shopify-admin";
import {
  buildReparatieShopifyLineItems,
  parseStoredReparatieRegels,
  type ReparatieRegelInput,
} from "@/lib/reparaties";
import {
  shopifyOrderPaymentAmounts,
  type ShopifyLineItem,
} from "@/lib/shopify-order";
import { completeOphalenZonderVervolg } from "@/lib/ophalen-vervolg";
import { verwerkGarantiebewijs } from "@/lib/garantiebewijs";
import {
  attachMoneybirdFactuurForOrder,
  sendOrderFactuurByEmail,
  type OrderForFactuur,
} from "@/lib/order-factuur";
import { genereerDataRapportPdf } from "@/lib/agent/data-rapport-pdf";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = SupabaseClient<any>;

export const maxDuration = 60;

type RitjesOrder = {
  id?: string;
  order_nummer: string | null;
  naam: string | null;
  adres_url: string | null;
  bel_link: string | null;
  aankomsttijd_slot: string | null;
  bezorgtijd_voorkeur: string | null;
  meenemen_in_planning?: boolean | null;
  nieuw_appje_sturen?: boolean | null;
  datum_opmerking: string | null;
  opmerkingen_klant: string | null;
  producten: string | null;
  bestelling_totaal_prijs?: number | null;
  betaald?: boolean | null;
  volledig_adres: string | null;
  telefoon_nummer: string | null;
  order_id: string | null;
  datum: string | null;
  aantal_fietsen?: number | null;
  email: string | null;
  telefoon_e164: string | null;
  model: string | null;
  serienummer: string | null;
  mp_tags: string | null;
};

function isEligibleOrder(o: RitjesOrder): boolean {
  if (!o.meenemen_in_planning) return false;
  return isDatumOpmerkingVandaagOfMorgen(o.datum_opmerking);
}

function formatOrderForContext(o: RitjesOrder): string {
  const slot = o.aankomsttijd_slot?.trim() ?? "";
  const slotStr = slot ? slot : "(nog geen slot)";
  return `Order ${o.order_nummer ?? "?"} | ${o.naam ?? ""} | Adres: ${o.volledig_adres ?? ""} | Aankomsttijd (tijdslot): ${slotStr} | Bezorgtijd voorkeur (tijdsvenster/restrictie): ${o.bezorgtijd_voorkeur ?? "-"} | Datum opmerking: ${o.datum_opmerking ?? "-"} | Aantal fietsen: ${o.aantal_fietsen ?? ""}`;
}

function buildContextBlock(ritjesOrders: RitjesOrder[]): string {
  const eligible = ritjesOrders.filter(isEligibleOrder);
  if (eligible.length === 0) {
    return "\n\nEr zijn momenteel geen ritjes-orders in de client-context die aan de criteria voldoen (datum-opmerking = vandaag of morgen én meenemen in planning = ja). Gebruik zoek_orders indien nodig.";
  }
  const withSlot = eligible.filter(
    (o) => (o.aankomsttijd_slot ?? "").trim().length > 0
  );
  const withoutSlot = eligible.filter(
    (o) => !(o.aankomsttijd_slot ?? "").trim().length
  );
  let block =
    "\n\nOrders in ritjes-context (datum-opmerking vandaag/morgen, meenemen = ja):\n" +
    eligible.map(formatOrderForContext).join("\n");
  if (withSlot.length > 0) {
    block +=
      "\n\n**Belangrijk:** Rijen met tijdslot vormen de huidige geplande route. Orders zonder tijdslot zitten nog niet in de route.";
  }
  if (withoutSlot.length > 0 && withSlot.length > 0) {
    block += ` Momenteel ${withSlot.length} met slot, ${withoutSlot.length} zonder.`;
  }
  block +=
    "\n\nRoep **set_aankomsttijd_slots** alleen aan na **expliciete bevestiging**.";
  return block;
}

function toolDefs(): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return [
    {
      type: "function",
      function: {
        name: "zoek_app_kennis",
        description:
          "Zoek in de Bezorgplanner-handleiding en processkennis. Gebruik bij vragen over wat er gebeurt bij acties, ophalen, reparaties, koppelingen, voorraad.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Zoekvraag of trefwoorden in het Nederlands",
            },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "raadpleeg_moneybird_koppeling",
        description:
          "Wat de Bezorgplanner-Moneybird-koppeling in de app ondersteunt. Geen externe API-docs. Gebruik bij 'kan ik in Moneybird…?' alleen t.a.v. deze app.",
        parameters: {
          type: "object",
          properties: {
            vraag: {
              type: "string",
              description: "Wat wil de gebruiker weten of doen via onze Moneybird-koppeling?",
            },
          },
          required: ["vraag"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "zoek_orders",
        description:
          "Zoek orders van dit account op order_nummer, klantnaam of e-mail.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Ordernummer (#123), naam of e-mail",
            },
            limit: {
              type: "number",
              description: "Max resultaten (default 8, max 15)",
            },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "bekijk_shopify_order",
        description:
          "Haal live Shopify-ordergegevens op (status, regels, betaling). Gebruik order_nummer of shopify order_id uit de Bezorgplanner.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Bezorgplanner-ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern Bezorgplanner order-id",
            },
            shopify_order_id: {
              type: "string",
              description: "Optioneel Shopify numeric order id",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "bekijk_moneybird_factuur",
        description:
          "Haal live Moneybird-factuurgegevens op (status, bedrag, regels). Via Bezorgplanner-order of factuurnummer/id.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Bezorgplanner-ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern Bezorgplanner order-id",
            },
            moneybird_invoice_id: {
              type: "string",
              description: "Moneybird entity-id of zichtbaar factuurnummer (bijv. 2026-0821)",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "set_aankomsttijd_slots",
        description:
          "Zet, wijzig of wis klanttijdsloten (Aankomsttijd) voor ritjes-orders. Alleen na expliciete bevestiging. Match op order_nummer.",
        parameters: {
          type: "object",
          properties: {
            updates: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  order_nummer: { type: "string" },
                  aankomsttijd_slot: {
                    type: "string",
                    description:
                      "HH:MM - HH:MM, of leeg/'verwijder' om te wissen",
                  },
                },
                required: ["order_nummer", "aankomsttijd_slot"],
              },
            },
          },
          required: ["updates"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "maak_moneybird_factuur",
        description:
          "Maak of werk een Moneybird-conceptfactuur bij voor een bestaande Bezorgplanner-order (reparatie of Shopify). Shopify: bestaat er al een concept → bijwerken vanuit Shopify; anders aanmaken. Alleen na bevestiging. Optioneel meteen versturen per e-mail.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            ook_versturen: {
              type: "boolean",
              description:
                "true = na aanmaken meteen per e-mail versturen (alleen na bevestiging)",
            },
            email: {
              type: "string",
              description: "Optioneel e-mailadres override bij versturen",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "stuur_moneybird_factuur",
        description:
          "Verstuur de bestaande Moneybird-factuur van een order per e-mail. Alleen na bevestiging. Order moet moneybird_invoice_id hebben (anders eerst maak_moneybird_factuur).",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            email: {
              type: "string",
              description: "Optioneel e-mailadres override",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "verwijder_conceptfactuur",
        description:
          "Verwijder de Moneybird-conceptfactuur van een reparatie- of Shopify-order (alleen draft). Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "markeer_shopify_afgehandeld",
        description:
          "Markeer een Shopify-order als fulfilled (zoals afronden in de app; geen klantmail). Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            shopify_order_id: {
              type: "string",
              description: "Optioneel Shopify numeric order id",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "markeer_shopify_betaald",
        description:
          "Markeer een Shopify-order als betaald (outstanding → 0) en sync betaalvelden in de Bezorgplanner. Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            shopify_order_id: {
              type: "string",
              description: "Optioneel Shopify numeric order id",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "wijzig_order",
        description:
          "Pas velden aan van een Bezorgplanner-order (notities, adres, telefoon, e-mail, meenemen_in_planning, tijdslot, betaalvelden, serienummer, model, voorkeuren). Zelfde regels als order-PATCH in de app. Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            fields: {
              type: "object",
              description:
                "Alleen toegestane velden. Voorbeelden: opmerkingen_klant, achtergrondverhaal, planning_opmerking, volledig_adres, telefoon_nummer, telefoon_e164, email, naam, datum_opmerking, bezorgtijd_voorkeur, meenemen_in_planning (bool), aankomsttijd_slot, betaald, al_betaald, te_betalen, serienummer, model, nieuw_appje_sturen, planning_kleur, bestelling_totaal_prijs.",
              additionalProperties: true,
            },
          },
          required: ["fields"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "ophalen_zonder_vervolg",
        description:
          "Rond een ophaal-order in de wachtkamer af zonder terugbrengen/winkelafhaal (zoals knop 'afronden zonder vervolg'). Optioneel Moneybird-factuurnummer/id koppelen en/of achtergrondverhaal bijwerken. Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: {
              type: "string",
              description: "Ophaal-ordernummer (met of zonder #)",
            },
            order_id: {
              type: "string",
              description: "Optioneel intern order-id",
            },
            moneybird_invoice_id: {
              type: "string",
              description:
                "Optioneel factuurnummer (bijv. 2026-0805) of Moneybird-id om te koppelen",
            },
            achtergrondverhaal: {
              type: "string",
              description:
                "Optioneel: volledig achtergrondverhaal om op de ophaalorder te zetten",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "bekijk_order",
        description:
          "Haal een volledige Bezorgplanner-orderrij op (alle kolommen) op ordernummer of id.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: { type: "string" },
            order_id: { type: "string" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "lijst_orders",
        description:
          "Lijst Bezorgplanner-orders gefilterd op status/source/type/zoekterm. Voor overzichten en rapporten.",
        parameters: {
          type: "object",
          properties: {
            status: {
              type: "string",
              description:
                "Optioneel: ritjes_vandaag, gepland, bezorgd, mp_orders, opgehaald, of komma-gescheiden",
            },
            source: {
              type: "string",
              description: "Optioneel: shopify, reparatie, mp",
            },
            type: {
              type: "string",
              description: "Optioneel order.type prefix/waarde",
            },
            query: {
              type: "string",
              description: "Optioneel zoek in order_nummer/naam/email",
            },
            limit: {
              type: "number",
              description: "Max rijen (default 40, max 100)",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "lijst_planning",
        description:
          "Actieve planning_slots met order-samenvatting (niet-afgerond).",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Default 80, max 150" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "zoek_voorraad",
        description:
          "Zoek voorraadproducten in de Bezorgplanner (inventory_products).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Zoekterm (naam/sku)" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "haal_factuur_link",
        description:
          "Haal of maak de factuur-PDF-link voor een order (Moneybird → Storage). Geeft link_factuur terug.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: { type: "string" },
            order_id: { type: "string" },
            ook_mailen: {
              type: "boolean",
              description: "true = ook per e-mail sturen (na bevestiging)",
            },
            email: { type: "string" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "stuur_aankoopbewijs",
        description:
          "Genereer aankoop-/garantiebewijs-PDF, sla op, en mail naar de klant. Alleen na bevestiging.",
        parameters: {
          type: "object",
          properties: {
            order_nummer: { type: "string" },
            order_id: { type: "string" },
            skip_email: {
              type: "boolean",
              description: "true = alleen PDF maken/opslaan, niet mailen",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "maak_data_rapport",
        description:
          "Maak een PDF-datarapport (tabellen) uit data die je eerder hebt opgehaald. Upload naar Storage en geef publieke URL terug. Gebruik voor overzichten/rapporten aan de gebruiker.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            subtitle: { type: "string" },
            tables: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  columns: {
                    type: "array",
                    items: { type: "string" },
                  },
                  rows: {
                    type: "array",
                    items: {
                      type: "array",
                      items: {
                        type: ["string", "number", "null"],
                      },
                    },
                  },
                },
                required: ["columns", "rows"],
              },
            },
          },
          required: ["title", "tables"],
        },
      },
    },
  ];
}

type OrderForInvoice = {
  id: string;
  order_nummer: string | null;
  order_id: string | null;
  naam: string | null;
  email: string | null;
  telefoon_nummer: string | null;
  telefoon_e164: string | null;
  volledig_adres: string | null;
  moneybird_invoice_id: string | null;
  source: string | null;
  type: string | null;
  voorrij_bedrag: number | null;
  reparatie_regels_json: unknown;
  line_items_json: unknown;
};

const ORDER_INVOICE_SELECT =
  "id, order_nummer, order_id, naam, email, telefoon_nummer, telefoon_e164, volledig_adres, moneybird_invoice_id, source, type, voorrij_bedrag, reparatie_regels_json, line_items_json";

async function findOrderForInvoice(
  supabase: Db,
  ownerEmail: string,
  args: { order_nummer?: string; order_id?: string }
): Promise<OrderForInvoice | null> {
  const orderIdRaw = String(args.order_id ?? "").trim();
  const onr = String(args.order_nummer ?? "").trim();
  if (orderIdRaw) {
    const { data } = await supabase
      .from("orders")
      .select(ORDER_INVOICE_SELECT)
      .eq("owner_email", ownerEmail)
      .eq("id", orderIdRaw)
      .maybeSingle();
    return (data as OrderForInvoice | null) ?? null;
  }
  if (!onr) return null;
  const alt = onr.startsWith("#") ? onr.slice(1) : `#${onr}`;
  const { data } = await supabase
    .from("orders")
    .select(ORDER_INVOICE_SELECT)
    .eq("owner_email", ownerEmail)
    .or(`order_nummer.eq.${onr},order_nummer.eq.${alt}`)
    .limit(1)
    .maybeSingle();
  return (data as OrderForInvoice | null) ?? null;
}

function parseStoredLineItems(raw: unknown): ShopifyLineItem[] {
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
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
            : undefined,
        variant_id:
          typeof r.variant_id === "number" || typeof r.variant_id === "string"
            ? r.variant_id
            : undefined,
        properties: [],
      });
    }
    return out;
  } catch {
    return [];
  }
}

function reparatieLinesFromOrder(order: OrderForInvoice): ReparatieInvoiceLineInput[] {
  let lineItems = parseStoredLineItems(order.line_items_json);
  if (lineItems.length === 0) {
    const regels: ReparatieRegelInput[] = [
      ...parseStoredReparatieRegels(order.reparatie_regels_json),
    ];
    const voorrij =
      order.voorrij_bedrag != null && Number.isFinite(Number(order.voorrij_bedrag))
        ? Number(order.voorrij_bedrag)
        : 0;
    if (voorrij >= 0.01) {
      regels.push({
        kind: "voorrijkosten",
        naam: "Voorrijkosten",
        voorrij_bedrag: voorrij,
      });
    }
    lineItems = buildReparatieShopifyLineItems(regels);
  }

  return lineItems
    .filter((li) => {
      const n = String(li.name).toLowerCase();
      return n !== "producten nog niet bekend" && !n.startsWith("vrije tekst");
    })
    .map((li) => ({
      description: String(li.name ?? ""),
      priceIncl:
        typeof li.price === "number"
          ? li.price
          : parseFloat(String(li.price ?? 0)) || 0,
      quantity: Math.max(1, Math.floor(Number(li.quantity ?? 1))),
      shopifyProductId:
        li.product_id != null ? Number(li.product_id) || null : null,
    }));
}

function fnArgs(tc: OpenAI.Chat.Completions.ChatCompletionMessageToolCall): {
  name: string;
  arguments: string;
  id: string;
} | null {
  const fn = (tc as { function?: { name?: string; arguments?: string } })
    .function;
  if (!fn?.name) return null;
  return {
    name: fn.name,
    arguments: fn.arguments ?? "{}",
    id: tc.id,
  };
}

async function handleZoekOrders(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: { query?: string; limit?: number };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const q = String(args.query ?? "").trim();
  if (!q) return JSON.stringify({ error: "query is verplicht." });
  const limit = Math.min(15, Math.max(1, Math.floor(Number(args.limit) || 8)));

  // PostgREST .or() is gevoelig voor , ( ) — strip die uit de zoekterm.
  const safe = q.replace(/[%(),]/g, " ").replace(/\s+/g, " ").trim();
  if (!safe) return JSON.stringify({ error: "query is ongeldig." });
  const alt = safe.startsWith("#") ? safe.slice(1) : `#${safe}`;
  const orParts = [
    `order_nummer.eq.${safe}`,
    `order_nummer.eq.${alt}`,
    `naam.ilike.%${safe}%`,
    `email.ilike.%${safe}%`,
  ];

  const { data, error } = await supabase
    .from("orders")
    .select(
      "id, order_nummer, naam, email, status, type, source, volledig_adres, moneybird_invoice_id, bestelling_totaal_prijs, aankomsttijd_slot, meenemen_in_planning, datum_opmerking"
    )
    .eq("owner_email", ownerEmail)
    .or(orParts.join(","))
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) return JSON.stringify({ error: error.message });
  return JSON.stringify({
    count: data?.length ?? 0,
    orders: (data ?? []).map((o) => ({
      id: o.id,
      order_nummer: o.order_nummer,
      naam: o.naam,
      email: o.email,
      status: o.status,
      type: o.type,
      source: o.source,
      adres: o.volledig_adres,
      moneybird_invoice_id: o.moneybird_invoice_id ?? null,
      totaal: o.bestelling_totaal_prijs,
      aankomsttijd_slot: o.aankomsttijd_slot,
      meenemen_in_planning: o.meenemen_in_planning,
      datum_opmerking: o.datum_opmerking,
    })),
  });
}

async function handleBekijkShopifyOrder(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    shopify_order_id?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }

  let shopifyId = String(args.shopify_order_id ?? "").trim();
  if (!shopifyId) {
    const order = await findOrderForInvoice(supabase, ownerEmail, args);
    if (!order) {
      return JSON.stringify({
        error: "Order niet gevonden in de Bezorgplanner.",
      });
    }
    shopifyId = String(order.order_id ?? "").trim();
    if (String(order.source ?? "").toLowerCase() !== "shopify" && !/^\d+$/.test(shopifyId)) {
      return JSON.stringify({
        error: `Order ${order.order_nummer ?? order.id} is geen Shopify-order (source=${order.source ?? "?"}).`,
        order_nummer: order.order_nummer,
      });
    }
  }

  if (!/^\d+$/.test(shopifyId)) {
    return JSON.stringify({
      error: "Geen geldig Shopify order-id.",
      shopify_order_id: shopifyId || null,
    });
  }

  const shopifyOrder = await fetchShopifyOrderById(shopifyId);
  if (!shopifyOrder) {
    return JSON.stringify({
      error: `Shopify-order ${shopifyId} niet gevonden.`,
    });
  }

  const lineItems = Array.isArray(shopifyOrder.line_items)
    ? shopifyOrder.line_items.map((li) => ({
        name: li.name ?? null,
        quantity: li.quantity ?? null,
        price: li.price ?? null,
        product_id: li.product_id ?? null,
        variant_id: li.variant_id ?? null,
      }))
    : [];

  return JSON.stringify({
    shopify_order_id: shopifyOrder.id ?? shopifyId,
    name: shopifyOrder.name ?? null,
    email: shopifyOrder.email ?? shopifyOrder.contact_email ?? null,
    financial_status: shopifyOrder.financial_status ?? null,
    fulfillment_status: shopifyOrder.fulfillment_status ?? null,
    total_price: shopifyOrder.total_price ?? null,
    current_total_price: shopifyOrder.current_total_price ?? null,
    total_outstanding: shopifyOrder.total_outstanding ?? null,
    created_at: shopifyOrder.created_at ?? null,
    note: shopifyOrder.note ?? null,
    tags: shopifyOrder.tags ?? null,
    line_items: lineItems,
  });
}

async function handleBekijkMoneybirdFactuur(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  if (!isMoneybirdConfigured()) {
    return JSON.stringify({ error: "Moneybird is niet geconfigureerd." });
  }

  let args: {
    order_nummer?: string;
    order_id?: string;
    moneybird_invoice_id?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }

  let invoiceKey = String(args.moneybird_invoice_id ?? "").trim();
  let orderNummer: string | null = null;
  if (!invoiceKey) {
    const order = await findOrderForInvoice(supabase, ownerEmail, args);
    if (!order) {
      return JSON.stringify({
        error: "Order niet gevonden in de Bezorgplanner.",
      });
    }
    orderNummer = order.order_nummer;
    invoiceKey = String(order.moneybird_invoice_id ?? "").trim();
    if (!invoiceKey) {
      return JSON.stringify({
        error: `Order ${order.order_nummer ?? order.id} heeft nog geen moneybird_invoice_id.`,
        order_nummer: order.order_nummer,
      });
    }
  }

  const inv = await findSalesInvoiceByInvoiceNumberOrId(invoiceKey);
  if (!inv) {
    return JSON.stringify({
      error: `Moneybird-factuur niet gevonden voor ${invoiceKey}.`,
      order_nummer: orderNummer,
    });
  }

  const details = Array.isArray(inv.details)
    ? inv.details.map((d) => ({
        description: d.description ?? null,
        amount: d.amount ?? null,
        price: d.price ?? null,
        total_price_incl_tax: d.total_price_incl_tax ?? null,
      }))
    : [];

  const invExtra = inv as typeof inv & {
    total_price_incl_tax?: string | number | null;
    total_price_excl_tax?: string | number | null;
    contact?: {
      id?: string | null;
      company_name?: string | null;
      firstname?: string | null;
      lastname?: string | null;
    } | null;
  };

  return JSON.stringify({
    order_nummer: orderNummer,
    id: inv.id ?? null,
    invoice_id: inv.invoice_id ?? null,
    state: inv.state ?? null,
    draft: isDraftMoneybirdInvoice(inv),
    reference: inv.reference ?? null,
    price_total: inv.price_total ?? null,
    total_price_incl_tax: invExtra.total_price_incl_tax ?? inv.price_total ?? null,
    total_paid: inv.total_paid ?? null,
    total_unpaid: inv.total_unpaid ?? null,
    contact_id: inv.contact_id ?? null,
    contact: invExtra.contact
      ? {
          id: invExtra.contact.id ?? null,
          company_name: invExtra.contact.company_name ?? null,
          firstname: invExtra.contact.firstname ?? null,
          lastname: invExtra.contact.lastname ?? null,
        }
      : null,
    details,
  });
}

async function handleSetSlots(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string,
  mpPaused: boolean
): Promise<{ content: string; slotsUpdated: boolean }> {
  let args: {
    updates?: Array<{ order_nummer: string; aankomsttijd_slot: string }>;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return {
      content: JSON.stringify({ error: "Ongeldige parameters." }),
      slotsUpdated: false,
    };
  }
  const updates = args.updates ?? [];
  const results: string[] = [];
  let slotsUpdated = false;

  for (const u of updates) {
    const onr = String(u.order_nummer ?? "").trim();
    const slotRaw = String(u.aankomsttijd_slot ?? "").trim();
    const clearSlot =
      slotRaw === "" || /^(verwijder|leeg|wis|clear)$/i.test(slotRaw);
    if (!onr) continue;

    let orderId: string | null = null;
    const baseQuery = () =>
      supabase
        .from("orders")
        .select("id, datum_opmerking, source, status, mp_tags, order_nummer")
        .eq("owner_email", ownerEmail)
        .eq("status", "ritjes_vandaag")
        .eq("meenemen_in_planning", true)
        .limit(1);

    const { data: byExact } = await baseQuery()
      .eq("order_nummer", onr)
      .maybeSingle();
    if (
      byExact?.id &&
      isDatumOpmerkingVandaagOfMorgen(byExact.datum_opmerking) &&
      !(mpPaused && isIncompleteMpOrder(byExact))
    ) {
      orderId = byExact.id;
    }
    if (!orderId) {
      const alt = onr.startsWith("#") ? onr.slice(1) : "#" + onr;
      const { data: byAlt } = await baseQuery()
        .eq("order_nummer", alt)
        .maybeSingle();
      if (
        byAlt?.id &&
        isDatumOpmerkingVandaagOfMorgen(byAlt.datum_opmerking) &&
        !(mpPaused && isIncompleteMpOrder(byAlt))
      ) {
        orderId = byAlt.id;
      }
    }
    if (!orderId) {
      results.push(
        `Order ${onr}: niet gevonden (of voldoet niet: datum vandaag/morgen + meenemen = ja)`
      );
      continue;
    }

    const nieuweSlot = clearSlot ? null : slotRaw;
    const { error } = await supabase
      .from("orders")
      .update({ aankomsttijd_slot: nieuweSlot })
      .eq("owner_email", ownerEmail)
      .eq("id", orderId);

    if (error) {
      results.push(`Order ${onr}: fout (${error.message})`);
    } else {
      await supabase
        .from("planning_slots")
        .update({ aankomsttijd: nieuweSlot })
        .eq("owner_email", ownerEmail)
        .eq("order_id", orderId);
      results.push(
        clearSlot
          ? `Order ${onr}: tijdslot verwijderd`
          : `Order ${onr}: tijdslot gezet op ${slotRaw}`
      );
      slotsUpdated = true;
    }
  }

  return {
    content: JSON.stringify(
      results.length > 0
        ? { result: results.join(". ") }
        : { error: "Geen geldige updates." }
    ),
    slotsUpdated,
  };
}

async function handleMaakFactuur(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<{ content: string; invoiceCreated: boolean; invoiceSent: boolean }> {
  if (!mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
    return {
      content: JSON.stringify({
        error: "Dit account mag geen Moneybird-facturen aanmaken.",
      }),
      invoiceCreated: false,
      invoiceSent: false,
    };
  }
  if (!isMoneybirdConfigured()) {
    return {
      content: JSON.stringify({ error: "Moneybird niet geconfigureerd." }),
      invoiceCreated: false,
      invoiceSent: false,
    };
  }

  let args: {
    order_nummer?: string;
    order_id?: string;
    ook_versturen?: boolean;
    email?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return {
      content: JSON.stringify({ error: "Ongeldige parameters." }),
      invoiceCreated: false,
      invoiceSent: false,
    };
  }

  const order = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!order?.id) {
    return {
      content: JSON.stringify({ error: "Order niet gevonden." }),
      invoiceCreated: false,
      invoiceSent: false,
    };
  }

  const ookVersturen = Boolean(args.ook_versturen);
  const emailOverride = String(args.email ?? "").trim() || null;
  const isReparatie =
    String(order.source ?? "").toLowerCase() === "reparatie" ||
    String(order.type ?? "").startsWith("reparatie_");
  const isShopify = String(order.source ?? "").toLowerCase() === "shopify";

  try {
    let invoiceId = String(order.moneybird_invoice_id ?? "").trim();
    let createdOrUpdated = false;

    if (isReparatie) {
      const lines = reparatieLinesFromOrder(order);
      if (lines.length === 0) {
        return {
          content: JSON.stringify({
            error:
              "Geen factuurregels op deze reparatie-order. Vul eerst producten/kosten in de app.",
          }),
          invoiceCreated: false,
          invoiceSent: false,
        };
      }
      const inv = await upsertReparatieSalesInvoice({
        orderId: order.id,
        orderNummer: String(order.order_nummer ?? order.id),
        existingInvoiceId: invoiceId || null,
        contact: {
          email: String(order.email ?? "onbekend@koopjefatbike.nl"),
          lastname: String(order.naam ?? "Klant"),
          phone: String(order.telefoon_e164 ?? order.telefoon_nummer ?? ""),
          address1: String(order.volledig_adres ?? ""),
        },
        lines,
      });
      if (!inv?.id) {
        return {
          content: JSON.stringify({
            error: "Moneybird-factuur aanmaken mislukt (geen id terug).",
          }),
          invoiceCreated: false,
          invoiceSent: false,
        };
      }
      invoiceId = inv.id;
      createdOrUpdated = true;
      await supabase
        .from("orders")
        .update({
          moneybird_invoice_id: inv.id,
          reparatie_betaalwijze: "factuur",
        })
        .eq("id", order.id)
        .eq("owner_email", ownerEmail);
    } else if (isShopify) {
      const shopifyOrderId = String(order.order_id ?? "").trim();
      if (!/^\d+$/.test(shopifyOrderId)) {
        return {
          content: JSON.stringify({
            error:
              "Shopify order_id ontbreekt of is ongeldig — kan geen factuur syncen.",
          }),
          invoiceCreated: false,
          invoiceSent: false,
        };
      }
      const shopifyOrder = await fetchShopifyOrderById(shopifyOrderId);
      if (!shopifyOrder) {
        return {
          content: JSON.stringify({
            error: `Shopify-order ${shopifyOrderId} niet gevonden via Admin API.`,
          }),
          invoiceCreated: false,
          invoiceSent: false,
        };
      }
      // Eerst bijwerken (bestaande hoofdfactuur); anders aanmaken.
      let inv = await updateDraftSalesInvoiceFromShopifyOrder(shopifyOrder, {
        supabase,
      });
      if (!inv?.id) {
        inv = await createSalesInvoiceFromShopifyOrder(supabase, shopifyOrder);
      }
      if (!inv?.id) {
        return {
          content: JSON.stringify({
            error:
              "Shopify→Moneybird factuur aanmaken/bijwerken mislukt (mogelijk lock of configuratie).",
          }),
          invoiceCreated: false,
          invoiceSent: false,
        };
      }
      invoiceId = inv.id;
      createdOrUpdated = true;
      await supabase
        .from("orders")
        .update({ moneybird_invoice_id: inv.id })
        .eq("id", order.id)
        .eq("owner_email", ownerEmail);
    } else {
      return {
        content: JSON.stringify({
          error:
            "Factuur aanmaken ondersteund voor reparatie- en Shopify-orders. MP/winkel: meestal handmatig in Moneybird.",
          source: order.source,
          type: order.type,
        }),
        invoiceCreated: false,
        invoiceSent: false,
      };
    }

    let sent = false;
    let sendInfo: Record<string, unknown> | null = null;
    if (ookVersturen && invoiceId) {
      if (isReparatie) {
        const sendRes = await sendReparatieSalesInvoice({
          orderId: order.id,
          invoiceId,
          email: emailOverride || order.email,
        });
        sent = Boolean(sendRes.sent);
        sendInfo = {
          sent: sendRes.sent,
          skipped: sendRes.skipped,
          error: sendRes.error,
        };
      } else {
        const full = await fetchSalesInvoiceById(invoiceId);
        if (full?.id && isDraftMoneybirdInvoice(full)) {
          const s = await sendSalesInvoiceByEmail(full.id, {
            emailAddress: emailOverride || order.email,
          });
          sent = true;
          sendInfo = { sent: true, invoiceId: s.id ?? full.id };
        } else {
          sendInfo = {
            sent: false,
            skipped: full
              ? `state_${String(full.state ?? "unknown").toLowerCase()}`
              : "no_invoice",
          };
        }
      }
    }

    return {
      content: JSON.stringify({
        ok: true,
        order_nummer: order.order_nummer,
        invoiceId,
        createdOrUpdated,
        message: createdOrUpdated
          ? "Moneybird-conceptfactuur aangemaakt/bijgewerkt."
          : "Klaar.",
        send: sendInfo,
      }),
      invoiceCreated: createdOrUpdated,
      invoiceSent: sent,
    };
  } catch (e) {
    return {
      content: JSON.stringify({
        error: e instanceof Error ? e.message : "Factuur aanmaken mislukt.",
      }),
      invoiceCreated: false,
      invoiceSent: false,
    };
  }
}

async function handleStuurFactuur(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<{ content: string; invoiceSent: boolean }> {
  if (!mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
    return {
      content: JSON.stringify({
        error: "Dit account mag geen Moneybird-facturen versturen.",
      }),
      invoiceSent: false,
    };
  }
  if (!isMoneybirdConfigured()) {
    return {
      content: JSON.stringify({ error: "Moneybird niet geconfigureerd." }),
      invoiceSent: false,
    };
  }

  let args: { order_nummer?: string; order_id?: string; email?: string };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return {
      content: JSON.stringify({ error: "Ongeldige parameters." }),
      invoiceSent: false,
    };
  }

  const emailOverride = String(args.email ?? "").trim() || null;
  const order = await findOrderForInvoice(supabase, ownerEmail, args);

  if (!order?.id) {
    return {
      content: JSON.stringify({ error: "Order niet gevonden." }),
      invoiceSent: false,
    };
  }

  const invoiceId = String(order.moneybird_invoice_id ?? "").trim();
  if (!invoiceId) {
    return {
      content: JSON.stringify({
        error:
          "Deze order heeft nog geen Moneybird-factuur-id. Gebruik eerst maak_moneybird_factuur.",
      }),
      invoiceSent: false,
    };
  }

  const isReparatie =
    String(order.source ?? "").toLowerCase() === "reparatie" ||
    String(order.type ?? "").startsWith("reparatie_");

  try {
    if (isReparatie) {
      const sendRes = await sendReparatieSalesInvoice({
        orderId: order.id,
        invoiceId,
        email: emailOverride || order.email,
      });
      if (sendRes.sent) {
        return {
          content: JSON.stringify({
            ok: true,
            order_nummer: order.order_nummer,
            invoiceId: sendRes.invoiceId ?? invoiceId,
            message: "Factuur verzonden per e-mail.",
          }),
          invoiceSent: true,
        };
      }
      return {
        content: JSON.stringify({
          ok: false,
          skipped: sendRes.skipped,
          error: sendRes.error,
          invoiceId: sendRes.invoiceId ?? invoiceId,
        }),
        invoiceSent: false,
      };
    }

    const full = await fetchSalesInvoiceById(invoiceId);
    if (!full?.id) {
      return {
        content: JSON.stringify({ error: "Factuur niet gevonden in Moneybird." }),
        invoiceSent: false,
      };
    }
    if (!isDraftMoneybirdInvoice(full)) {
      return {
        content: JSON.stringify({
          ok: false,
          skipped: `state_${String(full.state ?? "unknown").toLowerCase()}`,
          message: "Factuur is geen concept meer — niet opnieuw gemaild.",
          invoiceId: full.id,
        }),
        invoiceSent: false,
      };
    }
    const sent = await sendSalesInvoiceByEmail(full.id, {
      emailAddress: emailOverride || order.email,
    });
    return {
      content: JSON.stringify({
        ok: true,
        order_nummer: order.order_nummer,
        invoiceId: sent.id ?? full.id,
        message: "Factuur verzonden per e-mail.",
      }),
      invoiceSent: true,
    };
  } catch (e) {
    return {
      content: JSON.stringify({
        error: e instanceof Error ? e.message : "Versturen mislukt.",
      }),
      invoiceSent: false,
    };
  }
}

/** Zelfde whitelist als PATCH /api/orders/[id]. */
const AGENT_ORDER_UPDATE_KEYS = new Set([
  "order_nummer",
  "naam",
  "adres_url",
  "bel_link",
  "bezorgtijd_voorkeur",
  "meenemen_in_planning",
  "nieuw_appje_sturen",
  "datum_opmerking",
  "opmerkingen_klant",
  "achtergrondverhaal",
  "producten",
  "bestelling_totaal_prijs",
  "betaald",
  "al_betaald",
  "te_betalen",
  "betaalmethode",
  "volledig_adres",
  "telefoon_nummer",
  "order_id",
  "datum",
  "aantal_fietsen",
  "email",
  "telefoon_e164",
  "model",
  "serienummer",
  "link_aankoopbewijs",
  "bezorger_naam",
  "betaald_bedrag",
  "aankomsttijd_slot",
  "mp_tags",
  "line_items_json",
  "planning_kleur",
  "planning_opmerking",
]);

async function handleWijzigOrder(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<{ content: string; slotsUpdated: boolean }> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    fields?: Record<string, unknown>;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return {
      content: JSON.stringify({ error: "Ongeldige parameters." }),
      slotsUpdated: false,
    };
  }

  const fieldsIn = args.fields && typeof args.fields === "object" ? args.fields : {};
  const updates: Record<string, unknown> = {};
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(fieldsIn)) {
    if (AGENT_ORDER_UPDATE_KEYS.has(key)) updates[key] = value;
    else rejected.push(key);
  }
  if (Object.keys(updates).length === 0) {
    return {
      content: JSON.stringify({
        error: "Geen toegestane velden om te updaten.",
        rejected,
        allowed: Array.from(AGENT_ORDER_UPDATE_KEYS),
      }),
      slotsUpdated: false,
    };
  }

  const order = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!order?.id) {
    return {
      content: JSON.stringify({ error: "Order niet gevonden." }),
      slotsUpdated: false,
    };
  }

  // MP: te_betalen sync bij totaal/al_betaald (zelfde als PATCH /api/orders/[id]).
  const totalChanging =
    "bestelling_totaal_prijs" in updates && !("te_betalen" in updates);
  const alBetaaldChanging =
    "al_betaald" in updates && !("te_betalen" in updates);
  if (totalChanging || alBetaaldChanging) {
    const { data: current } = await supabase
      .from("orders")
      .select("source, bestelling_totaal_prijs, al_betaald, te_betalen")
      .eq("owner_email", ownerEmail)
      .eq("id", order.id)
      .maybeSingle();
    if (String(current?.source ?? "").toLowerCase() === "mp") {
      const totaalRaw =
        "bestelling_totaal_prijs" in updates
          ? Number(updates.bestelling_totaal_prijs)
          : Number(current?.bestelling_totaal_prijs);
      const alRaw =
        "al_betaald" in updates
          ? Number(updates.al_betaald)
          : Number(current?.al_betaald);
      const totaal =
        Number.isFinite(totaalRaw) && totaalRaw > 0
          ? Math.round(totaalRaw * 100) / 100
          : 0;
      const alBetaald =
        Number.isFinite(alRaw) && alRaw > 0 ? Math.round(alRaw * 100) / 100 : 0;
      const teBetalen = Math.max(0, Math.round((totaal - alBetaald) * 100) / 100);
      updates.te_betalen = teBetalen;
      if (!("betaald" in updates)) updates.betaald = teBetalen < 0.01;
    }
  }

  if ("aankomsttijd_slot" in updates) {
    const slotRaw = String(updates.aankomsttijd_slot ?? "").trim();
    if (!slotRaw || /^(verwijder|leeg|wis|clear)$/i.test(slotRaw)) {
      updates.aankomsttijd_slot = null;
    }
  }

  const { error } = await supabase
    .from("orders")
    .update(updates)
    .eq("owner_email", ownerEmail)
    .eq("id", order.id);
  if (error) {
    return {
      content: JSON.stringify({ error: error.message }),
      slotsUpdated: false,
    };
  }

  let slotsUpdated = false;
  if (updates.meenemen_in_planning === false) {
    await supabase
      .from("orders")
      .update({
        aankomsttijd_slot: null,
        rit_nummer: null,
        route_nummer: null,
      })
      .eq("owner_email", ownerEmail)
      .eq("id", order.id);
    await supabase
      .from("planning_slots")
      .delete()
      .eq("owner_email", ownerEmail)
      .eq("order_id", order.id)
      .neq("status", "afgerond");
    slotsUpdated = true;
  }

  if ("aankomsttijd_slot" in updates) {
    const nieuweAankomsttijd =
      (updates.aankomsttijd_slot as string | null | undefined) ?? null;
    await supabase
      .from("planning_slots")
      .update({ aankomsttijd: nieuweAankomsttijd })
      .eq("owner_email", ownerEmail)
      .eq("order_id", order.id);
    slotsUpdated = true;
  }

  return {
    content: JSON.stringify({
      ok: true,
      order_nummer: order.order_nummer,
      order_id: order.id,
      updated: Object.keys(updates),
      rejected: rejected.length ? rejected : undefined,
      message: `Order ${order.order_nummer ?? order.id} bijgewerkt.`,
    }),
    slotsUpdated,
  };
}

async function handleBekijkOrder(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: { order_nummer?: string; order_id?: string };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const orderIdRaw = String(args.order_id ?? "").trim();
  const onr = String(args.order_nummer ?? "").trim();
  let q = supabase.from("orders").select("*").eq("owner_email", ownerEmail);
  if (orderIdRaw) q = q.eq("id", orderIdRaw);
  else if (onr) {
    const alt = onr.startsWith("#") ? onr.slice(1) : `#${onr}`;
    q = q.or(`order_nummer.eq.${onr},order_nummer.eq.${alt}`);
  } else {
    return JSON.stringify({ error: "order_nummer of order_id verplicht." });
  }
  const { data, error } = await q.limit(1).maybeSingle();
  if (error) return JSON.stringify({ error: error.message });
  if (!data) return JSON.stringify({ error: "Order niet gevonden." });
  return JSON.stringify({ order: data });
}

async function handleLijstOrders(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    status?: string;
    source?: string;
    type?: string;
    query?: string;
    limit?: number;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const limit = Math.min(100, Math.max(1, Math.floor(Number(args.limit) || 40)));
  let q = supabase
    .from("orders")
    .select(
      "id, order_nummer, naam, email, status, type, source, volledig_adres, telefoon_nummer, aankomsttijd_slot, meenemen_in_planning, datum_opmerking, bestelling_totaal_prijs, betaald, al_betaald, te_betalen, moneybird_invoice_id, link_factuur, link_aankoopbewijs, model, serienummer, created_at, afgerond_at"
    )
    .eq("owner_email", ownerEmail)
    .order("created_at", { ascending: false })
    .limit(limit);

  const statuses = String(args.status ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statuses.length === 1) q = q.eq("status", statuses[0]!);
  else if (statuses.length > 1) q = q.in("status", statuses);

  const source = String(args.source ?? "").trim();
  if (source) q = q.eq("source", source);
  const type = String(args.type ?? "").trim();
  if (type) q = q.ilike("type", `${type}%`);

  const query = String(args.query ?? "").trim().replace(/[%(),]/g, " ");
  if (query) {
    const alt = query.startsWith("#") ? query.slice(1) : `#${query}`;
    q = q.or(
      `order_nummer.eq.${query},order_nummer.eq.${alt},naam.ilike.%${query}%,email.ilike.%${query}%`
    );
  }

  const { data, error } = await q;
  if (error) return JSON.stringify({ error: error.message });
  return JSON.stringify({ count: data?.length ?? 0, orders: data ?? [] });
}

async function handleLijstPlanning(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: { limit?: number };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    args = {};
  }
  const limit = Math.min(150, Math.max(1, Math.floor(Number(args.limit) || 80)));
  const { data: slots, error } = await supabase
    .from("planning_slots")
    .select(
      "id, order_id, datum, aankomsttijd, status, route_nummer, rit_nummer"
    )
    .eq("owner_email", ownerEmail)
    .neq("status", "afgerond")
    .order("datum", { ascending: true })
    .limit(limit);
  if (error) return JSON.stringify({ error: error.message });
  const orderIds = Array.from(
    new Set(
      (slots ?? [])
        .map((s) => String(s.order_id ?? "").trim())
        .filter(Boolean)
    )
  );
  let ordersById: Record<string, Record<string, unknown>> = {};
  if (orderIds.length) {
    const { data: orders } = await supabase
      .from("orders")
      .select(
        "id, order_nummer, naam, volledig_adres, telefoon_nummer, source, type, aankomsttijd_slot, meenemen_in_planning"
      )
      .eq("owner_email", ownerEmail)
      .in("id", orderIds);
    for (const o of orders ?? []) {
      ordersById[String(o.id)] = o as Record<string, unknown>;
    }
  }
  return JSON.stringify({
    count: slots?.length ?? 0,
    slots: (slots ?? []).map((s) => ({
      ...s,
      order: ordersById[String(s.order_id)] ?? null,
    })),
  });
}

async function handleZoekVoorraad(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: { query?: string; limit?: number };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const query = String(args.query ?? "").trim();
  if (!query) return JSON.stringify({ error: "query is verplicht." });
  const limit = Math.min(40, Math.max(1, Math.floor(Number(args.limit) || 20)));
  const safe = query.replace(/[%(),]/g, " ").trim();
  const { data, error } = await supabase
    .from("inventory_products")
    .select(
      "id, title, variant_title, category, stock_quantity, shopify_product_id, model_name, color_name, levertijd, opmerking, updated_at"
    )
    .eq("owner_email", ownerEmail)
    .or(
      `title.ilike.%${safe}%,variant_title.ilike.%${safe}%,model_name.ilike.%${safe}%,color_name.ilike.%${safe}%`
    )
    .order("title", { ascending: true })
    .limit(limit);
  if (error) return JSON.stringify({ error: error.message });
  return JSON.stringify({ count: data?.length ?? 0, products: data ?? [] });
}

async function handleHaalFactuurLink(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    ook_mailen?: boolean;
    email?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const found = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!found?.id) return JSON.stringify({ error: "Order niet gevonden." });

  const { data: order, error } = await supabase
    .from("orders")
    .select(
      "id, owner_email, source, type, status, order_id, order_nummer, email, moneybird_invoice_id, link_factuur, afgerond_at, mp_tags"
    )
    .eq("owner_email", ownerEmail)
    .eq("id", found.id)
    .maybeSingle<OrderForFactuur>();
  if (error) return JSON.stringify({ error: error.message });
  if (!order) return JSON.stringify({ error: "Order niet gevonden." });

  try {
    const attached = await attachMoneybirdFactuurForOrder(supabase, order);
    let mailed: unknown = null;
    if (args.ook_mailen) {
      const to = String(args.email ?? order.email ?? "").trim();
      mailed = await sendOrderFactuurByEmail(supabase, order, to);
    }
    return JSON.stringify({
      ok: true,
      order_nummer: order.order_nummer,
      link_factuur: attached.link ?? order.link_factuur ?? null,
      moneybird_invoice_id: attached.invoiceId ?? order.moneybird_invoice_id,
      skipped: attached.skipped,
      mailed,
    });
  } catch (e) {
    return JSON.stringify({
      error: e instanceof Error ? e.message : "Factuur-link mislukt.",
    });
  }
}

async function handleStuurAankoopbewijs(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    skip_email?: boolean;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const found = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!found?.id) return JSON.stringify({ error: "Order niet gevonden." });

  const { data: order, error } = await supabase
    .from("orders")
    .select(
      "id, order_nummer, naam, email, producten, model, serienummer, bestelling_totaal_prijs, aantal_fietsen, datum, afgerond_at"
    )
    .eq("owner_email", ownerEmail)
    .eq("id", found.id)
    .maybeSingle();
  if (error) return JSON.stringify({ error: error.message });
  if (!order) return JSON.stringify({ error: "Order niet gevonden." });

  try {
    const url = await verwerkGarantiebewijs(
      {
        order_id: String(order.id),
        order_nummer: order.order_nummer,
        naam: order.naam,
        email: order.email,
        producten: order.producten,
        model: order.model,
        serienummer: order.serienummer,
        totaal_prijs:
          order.bestelling_totaal_prijs != null
            ? Number(order.bestelling_totaal_prijs)
            : null,
        aantal_fietsen:
          order.aantal_fietsen != null ? Number(order.aantal_fietsen) : null,
        datum: String(order.afgerond_at ?? order.datum ?? new Date().toISOString()),
      },
      supabase,
      { skipEmail: Boolean(args.skip_email) }
    );
    await supabase
      .from("orders")
      .update({ link_aankoopbewijs: url })
      .eq("id", order.id)
      .eq("owner_email", ownerEmail);
    return JSON.stringify({
      ok: true,
      order_nummer: order.order_nummer,
      link_aankoopbewijs: url,
      emailed: !args.skip_email,
    });
  } catch (e) {
    return JSON.stringify({
      error: e instanceof Error ? e.message : "Aankoopbewijs mislukt.",
    });
  }
}

async function handleMaakDataRapport(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    title?: string;
    subtitle?: string;
    tables?: Array<{
      title?: string;
      columns: string[];
      rows: Array<Array<string | number | null>>;
    }>;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }
  const title = String(args.title ?? "").trim() || "Data-rapport";
  const tables = Array.isArray(args.tables) ? args.tables : [];
  if (!tables.length) {
    return JSON.stringify({ error: "tables is verplicht (minstens 1 tabel)." });
  }

  try {
    const buf = await genereerDataRapportPdf({
      title,
      subtitle: args.subtitle,
      tables: tables.map((t) => ({
        title: t.title,
        columns: t.columns ?? [],
        rows: (t.rows ?? []).slice(0, 200),
      })),
    });
    const path = `agent-rapporten/${ownerEmail.replace(/[^a-z0-9@._-]/gi, "_")}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`;
    const { error: upErr } = await supabase.storage
      .from("garantiebewijzen")
      .upload(path, buf, {
        contentType: "application/pdf",
        upsert: true,
      });
    if (upErr) {
      return JSON.stringify({
        error: `Upload mislukt: ${upErr.message}`,
        hint: "PDF is gemaakt maar Storage-upload faalde.",
      });
    }
    const { data: pub } = supabase.storage.from("garantiebewijzen").getPublicUrl(path);
    return JSON.stringify({
      ok: true,
      title,
      url: pub?.publicUrl ?? null,
      path,
      message: "PDF-rapport klaar. Deel de url met de gebruiker.",
    });
  } catch (e) {
    return JSON.stringify({
      error: e instanceof Error ? e.message : "Rapport genereren mislukt.",
    });
  }
}

async function handleOphalenZonderVervolg(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    moneybird_invoice_id?: string;
    achtergrondverhaal?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }

  const order = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!order?.id) {
    return JSON.stringify({ error: "Order niet gevonden." });
  }

  const invoiceRaw = String(args.moneybird_invoice_id ?? "").trim();
  const body: Record<string, unknown> = {};
  if (invoiceRaw) body.moneybird_invoice_id = invoiceRaw;
  if (args.achtergrondverhaal !== undefined) {
    body.achtergrondverhaal = args.achtergrondverhaal;
  }
  try {
    const result = await completeOphalenZonderVervolg(
      supabase,
      ownerEmail,
      order.id,
      body
    );
    return JSON.stringify({
      ok: true,
      order_nummer: order.order_nummer,
      order_id: order.id,
      result,
      message: `Ophaal ${order.order_nummer ?? order.id} afgerond zonder vervolg.`,
    });
  } catch (e) {
    return JSON.stringify({
      error: e instanceof Error ? e.message : "Afronden mislukt.",
      order_nummer: order.order_nummer,
    });
  }
}

async function resolveShopifyOrderIdForAgent(
  supabase: Db,
  ownerEmail: string,
  args: {
    order_nummer?: string;
    order_id?: string;
    shopify_order_id?: string;
  }
): Promise<
  | { ok: true; shopifyOrderId: string; orderNummer: string | null; bpOrderId: string | null }
  | { ok: false; error: string }
> {
  const direct = String(args.shopify_order_id ?? "").trim();
  if (/^\d+$/.test(direct)) {
    return {
      ok: true,
      shopifyOrderId: direct,
      orderNummer: null,
      bpOrderId: null,
    };
  }
  const order = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!order?.id) return { ok: false, error: "Order niet gevonden in de Bezorgplanner." };
  const shopifyOrderId = String(order.order_id ?? "").trim();
  if (String(order.source ?? "").toLowerCase() !== "shopify" || !/^\d+$/.test(shopifyOrderId)) {
    return {
      ok: false,
      error: `Order ${order.order_nummer ?? order.id} is geen Shopify-order (source=${order.source ?? "?"}).`,
    };
  }
  return {
    ok: true,
    shopifyOrderId,
    orderNummer: order.order_nummer,
    bpOrderId: order.id,
  };
}

async function handleVerwijderConceptfactuur(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<{ content: string; invoiceDeleted: boolean }> {
  if (!mayCreateMoneybirdInvoicesForOwner(ownerEmail)) {
    return {
      content: JSON.stringify({
        error: "Dit account mag geen Moneybird-facturen wijzigen.",
      }),
      invoiceDeleted: false,
    };
  }
  if (!isMoneybirdConfigured()) {
    return {
      content: JSON.stringify({ error: "Moneybird niet geconfigureerd." }),
      invoiceDeleted: false,
    };
  }

  let args: { order_nummer?: string; order_id?: string };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return {
      content: JSON.stringify({ error: "Ongeldige parameters." }),
      invoiceDeleted: false,
    };
  }

  const order = await findOrderForInvoice(supabase, ownerEmail, args);
  if (!order?.id) {
    return {
      content: JSON.stringify({ error: "Order niet gevonden." }),
      invoiceDeleted: false,
    };
  }

  const isReparatie =
    String(order.source ?? "").toLowerCase() === "reparatie" ||
    String(order.type ?? "").startsWith("reparatie_");
  const isShopify = String(order.source ?? "").toLowerCase() === "shopify";
  const invoiceId = String(order.moneybird_invoice_id ?? "").trim();

  try {
    if (isReparatie) {
      const res = await deleteReparatieSalesInvoice({
        orderId: order.id,
        invoiceId: invoiceId || null,
      });
      if (res.deleted) {
        await supabase
          .from("orders")
          .update({ moneybird_invoice_id: null })
          .eq("id", order.id)
          .eq("owner_email", ownerEmail);
      }
      return {
        content: JSON.stringify({
          ok: res.deleted,
          order_nummer: order.order_nummer,
          invoiceId: res.invoiceId ?? invoiceId ?? null,
          skipped: res.skipped,
          message: res.deleted
            ? "Conceptfactuur verwijderd."
            : res.skipped
              ? `Niet verwijderd (${res.skipped}).`
              : "Geen conceptfactuur gevonden.",
        }),
        invoiceDeleted: res.deleted,
      };
    }

    if (isShopify) {
      const shopifyOrderId = String(order.order_id ?? "").trim();
      if (!/^\d+$/.test(shopifyOrderId)) {
        return {
          content: JSON.stringify({
            error: "Shopify order_id ontbreekt of is ongeldig.",
          }),
          invoiceDeleted: false,
        };
      }
      const res = await deleteSalesInvoiceForShopifyOrderId(shopifyOrderId);
      if (res.deleted) {
        await supabase
          .from("orders")
          .update({ moneybird_invoice_id: null })
          .eq("id", order.id)
          .eq("owner_email", ownerEmail);
      }
      return {
        content: JSON.stringify({
          ok: res.deleted,
          order_nummer: order.order_nummer,
          invoiceId: res.invoiceId ?? null,
          skipped: res.skipped,
          error: res.error,
          message: res.deleted
            ? "Conceptfactuur verwijderd."
            : res.skipped
              ? `Niet verwijderd (${res.skipped}).`
              : res.error ?? "Geen conceptfactuur gevonden.",
        }),
        invoiceDeleted: res.deleted,
      };
    }

    return {
      content: JSON.stringify({
        error:
          "Conceptfactuur verwijderen ondersteund voor reparatie- en Shopify-orders.",
        source: order.source,
      }),
      invoiceDeleted: false,
    };
  } catch (e) {
    return {
      content: JSON.stringify({
        error: e instanceof Error ? e.message : "Verwijderen mislukt.",
      }),
      invoiceDeleted: false,
    };
  }
}

async function handleMarkeerShopifyAfgehandeld(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    shopify_order_id?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }

  const resolved = await resolveShopifyOrderIdForAgent(
    supabase,
    ownerEmail,
    args
  );
  if (!resolved.ok) return JSON.stringify({ error: resolved.error });

  const res = await markShopifyOrderAsFulfilled(resolved.shopifyOrderId);
  return JSON.stringify({
    ok: res.ok,
    order_nummer: resolved.orderNummer,
    shopify_order_id: resolved.shopifyOrderId,
    fulfilled: res.fulfilled,
    skipped: res.skipped,
    error: res.error,
    message: res.ok
      ? res.skipped === "already_fulfilled"
        ? "Shopify-order was al fulfilled."
        : `Shopify-order afgehandeld (${res.fulfilled} fulfillment(s)).`
      : res.error ?? res.skipped ?? "Fulfilled mislukt.",
  });
}

async function handleMarkeerShopifyBetaald(
  supabase: Db,
  ownerEmail: string,
  rawArgs: string
): Promise<string> {
  let args: {
    order_nummer?: string;
    order_id?: string;
    shopify_order_id?: string;
  };
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return JSON.stringify({ error: "Ongeldige parameters." });
  }

  const resolved = await resolveShopifyOrderIdForAgent(
    supabase,
    ownerEmail,
    args
  );
  if (!resolved.ok) return JSON.stringify({ error: resolved.error });

  const res = await markShopifyOrderAsPaid(resolved.shopifyOrderId);
  if (!res.ok && res.error) {
    return JSON.stringify({
      ok: false,
      order_nummer: resolved.orderNummer,
      shopify_order_id: resolved.shopifyOrderId,
      error: res.error,
      skipped: res.skipped,
    });
  }

  let bpUpdated = 0;
  try {
    const shopifyOrder = await fetchShopifyOrderById(resolved.shopifyOrderId);
    if (shopifyOrder) {
      const payments = shopifyOrderPaymentAmounts(shopifyOrder);
      const q = supabase
        .from("orders")
        .update({
          betaald: payments.betaald,
          al_betaald: payments.alBetaald,
          te_betalen: payments.teBetalen,
        })
        .eq("owner_email", ownerEmail)
        .eq("source", "shopify")
        .eq("order_id", resolved.shopifyOrderId);
      const { data, error } = await q.select("id");
      if (!error) bpUpdated = data?.length ?? 0;
    }
  } catch (e) {
    console.error(
      "[planning-agent] BP betaling sync na markAsPaid",
      resolved.shopifyOrderId,
      e
    );
  }

  return JSON.stringify({
    ok: true,
    order_nummer: resolved.orderNummer,
    shopify_order_id: resolved.shopifyOrderId,
    skipped: res.skipped,
    bp_updated: bpUpdated,
    message: res.skipped
      ? `Shopify markAsPaid: ${res.skipped}. BP-regels bijgewerkt: ${bpUpdated}.`
      : `Shopify-order als betaald gemarkeerd. BP-regels bijgewerkt: ${bpUpdated}.`,
  });
}

/**
 * POST /api/planning-agent
 * Body: { messages, pathname?, ritjesContext?: { orders, routeVertrektijden } }
 */
export async function POST(request: NextRequest) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: "OPENAI_API_KEY niet geconfigureerd." },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const messages = body.messages as
      | Array<{ role: string; content: string }>
      | undefined;
    if (!Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json(
        { error: "messages array is verplicht." },
        { status: 400 }
      );
    }

    const pathname = String(body.pathname ?? "").trim() || "/";
    const ritjesOrders = (body.ritjesContext?.orders ?? []) as RitjesOrder[];
    const routeVertrektijden = (
      body.ritjesContext as { routeVertrektijden?: string } | undefined
    )?.routeVertrektijden;

    const systemPrompt = buildPlanningAgentSystemPrompt({
      pathname,
      contextBlock: buildContextBlock(ritjesOrders),
      routeVertrektijdenContext: routeVertrektijden,
    });

    const openai = new OpenAI({ apiKey });
    const tools = toolDefs();

    let currentMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
      [
        { role: "system", content: systemPrompt },
        ...messages.map((m) => ({
          role: m.role as "user" | "assistant" | "system",
          content: m.content,
        })),
      ];

    let slotsUpdated = false;
    let invoiceSent = false;
    let invoiceCreated = false;
    let lastContent = "";
    let maxRounds = 10;

    while (maxRounds-- > 0) {
      const completion = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: currentMessages,
        tools,
        tool_choice: "auto",
        max_tokens: 1400,
      });

      const msg = completion.choices[0]?.message;
      if (!msg) break;
      lastContent = msg.content ?? "";

      if (!msg.tool_calls?.length) break;

      let supabase: Db;
      try {
        supabase = createServerSupabaseClient();
      } catch {
        currentMessages = [
          ...currentMessages,
          msg,
          {
            role: "tool",
            tool_call_id: msg.tool_calls[0]!.id,
            content: JSON.stringify({ error: "Supabase niet geconfigureerd." }),
          },
        ];
        continue;
      }

      const mpPaused = await isMpPausedForOwner(supabase, ownerEmail);
      const toolResults: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
        [];

      for (const tc of msg.tool_calls) {
        const parsed = fnArgs(tc);
        if (!parsed) continue;

        console.info("[planning-agent] tool", parsed.name, ownerEmail);

        if (parsed.name === "zoek_app_kennis") {
          let query = "";
          try {
            query = String(JSON.parse(parsed.arguments).query ?? "");
          } catch {
            query = "";
          }
          const blokken = zoekAppKennis(query);
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: formatKennisVoorTool(blokken),
          });
          continue;
        }

        if (
          parsed.name === "raadpleeg_moneybird_koppeling" ||
          parsed.name === "raadpleeg_moneybird_api"
        ) {
          let vraag = "";
          try {
            const a = JSON.parse(parsed.arguments) as { vraag?: string };
            vraag = String(a.vraag ?? "");
          } catch {
            /* ignore */
          }
          const text = await raadpleegMoneybirdKoppeling({ vraag });
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: text,
          });
          continue;
        }

        if (parsed.name === "zoek_orders") {
          const content = await handleZoekOrders(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "bekijk_shopify_order") {
          const content = await handleBekijkShopifyOrder(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "bekijk_moneybird_factuur") {
          const content = await handleBekijkMoneybirdFactuur(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "set_aankomsttijd_slots") {
          const r = await handleSetSlots(
            supabase,
            ownerEmail,
            parsed.arguments,
            mpPaused
          );
          if (r.slotsUpdated) slotsUpdated = true;
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: r.content,
          });
          continue;
        }

        if (parsed.name === "maak_moneybird_factuur") {
          const r = await handleMaakFactuur(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          if (r.invoiceCreated) invoiceCreated = true;
          if (r.invoiceSent) invoiceSent = true;
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: r.content,
          });
          continue;
        }

        if (parsed.name === "stuur_moneybird_factuur") {
          const r = await handleStuurFactuur(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          if (r.invoiceSent) invoiceSent = true;
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: r.content,
          });
          continue;
        }

        if (parsed.name === "verwijder_conceptfactuur") {
          const r = await handleVerwijderConceptfactuur(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: r.content,
          });
          continue;
        }

        if (parsed.name === "markeer_shopify_afgehandeld") {
          const content = await handleMarkeerShopifyAfgehandeld(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "markeer_shopify_betaald") {
          const content = await handleMarkeerShopifyBetaald(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "wijzig_order") {
          const r = await handleWijzigOrder(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          if (r.slotsUpdated) slotsUpdated = true;
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: r.content,
          });
          continue;
        }

        if (parsed.name === "ophalen_zonder_vervolg") {
          const content = await handleOphalenZonderVervolg(
            supabase,
            ownerEmail,
            parsed.arguments
          );
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content,
          });
          continue;
        }

        if (parsed.name === "bekijk_order") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleBekijkOrder(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "lijst_orders") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleLijstOrders(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "lijst_planning") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleLijstPlanning(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "zoek_voorraad") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleZoekVoorraad(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "haal_factuur_link") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleHaalFactuurLink(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "stuur_aankoopbewijs") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleStuurAankoopbewijs(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        if (parsed.name === "maak_data_rapport") {
          toolResults.push({
            role: "tool",
            tool_call_id: parsed.id,
            content: await handleMaakDataRapport(
              supabase,
              ownerEmail,
              parsed.arguments
            ),
          });
          continue;
        }

        toolResults.push({
          role: "tool",
          tool_call_id: parsed.id,
          content: JSON.stringify({ error: `Onbekende tool: ${parsed.name}` }),
        });
      }

      currentMessages = [...currentMessages, msg, ...toolResults];
    }

    return NextResponse.json({
      content: lastContent,
      role: "assistant",
      slotsUpdated,
      invoiceSent,
      invoiceCreated,
    });
  } catch (e) {
    console.error("[api/planning-agent]", e);
    const message = e instanceof Error ? e.message : "Chat mislukt.";
    const status = /niet ingelogd|unauthorized|401/i.test(message) ? 401 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
