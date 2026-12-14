/**
 * Shopify order → Ritjes voor vandaag
 * Filter, veldmapping en hulpfuncties.
 */

import {
  DEFAULT_PRODUCT_RULES_V2,
  getDefaultItemsForFiets,
  type ProductDefaultItemsRulesV2,
} from "@/lib/product-default-items-rules";
import { hasLeveringProperty } from "@/lib/line-items-json-sanitize";
import { defaultMeenemenInPlanning } from "@/lib/planning-date";

export { extractModelnaamVanProduct } from "@/lib/bike-model-name";
export type { ProductDefaultItemsRulesV2 as ProductDefaultItemsRulesV1 } from "@/lib/product-default-items-rules";
export { DEFAULT_PRODUCT_RULES_V2 as DEFAULT_PRODUCT_RULES_V1 } from "@/lib/product-default-items-rules";

export interface ShopifyAddress {
  address1?: string | null;
  address2?: string | null;
  zip?: string | null;
  city?: string | null;
  phone?: string | null;
}

export interface ShopifyCustomer {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface ShopifyLineItemProperty {
  name?: string | null;
  value?: string | null;
}

export interface ShopifyLineItem {
  /** Shopify line item id (voor edit-diff / credit). */
  id?: string | number | null;
  name?: string | null;
  /** Eenheidsprijs vóór regelkorting (REST Admin Order line_item.price). */
  price?: string | number | null;
  /** Aantal stuks; ontbreekt in sommige payloads → 1. */
  quantity?: number | null;
  /**
   * Resterend aantal na order-edit (Shopify REST).
   * Verwijderde regels blijven in `line_items` met oorspronkelijke `quantity`
   * en `current_quantity: 0`.
   */
  current_quantity?: number | null;
  product_id?: string | number | null;
  variant_id?: string | number | null;
  /**
   * Totale korting op deze regel (string/number). Wordt afgetrokken van price×quantity.
   * @see https://shopify.dev/docs/api/admin-rest/latest/resources/order
   */
  total_discount?: string | number | null;
  /** Alternatief voor total_discount: som van toegepaste regelkortingen. */
  discount_allocations?: { amount?: string }[] | null;
  properties?: ShopifyLineItemProperty[] | null;
}

export interface ShopifyShippingLine {
  title?: string | null;
  code?: string | null;
  /** Verzendkosten incl. BTW (Shopify REST). */
  price?: string | number | null;
  /** Na kortingen op verzending. */
  discounted_price?: string | number | null;
}

/** Refund-regel uit Shopify Order / refunds webhook. */
export type ShopifyRefundLineItem = {
  id?: string | number | null;
  quantity?: number | null;
  line_item_id?: string | number | null;
  restock_type?: string | null;
  /** Genest line_item (vaak aanwezig in Order.refunds). */
  line_item?: ShopifyLineItem | null;
  subtotal?: string | number | null;
  total_tax?: string | number | null;
};

export type ShopifyRefund = {
  id?: string | number | null;
  created_at?: string | null;
  note?: string | null;
  refund_line_items?: ShopifyRefundLineItem[] | null;
  transactions?: Array<{
    amount?: string | number | null;
    kind?: string | null;
    status?: string | null;
  }> | null;
};

export interface ShopifyFulfillment {
  id?: string | number | null;
  status?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ShopifyOrder {
  id?: string | number | null;
  name?: string | null;
  total_price?: string | number | null;
  tags?: string | null;
  note?: string | null;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  cancelled_at?: string | null;
  created_at?: string | null;
  /** Shopify closed_at — order afgehandeld/gesloten. */
  closed_at?: string | null;
  updated_at?: string | null;
  email?: string | null;
  contact_email?: string | null;
  phone?: string | null;
  customer?: ShopifyCustomer | null;
  shipping_address?: ShopifyAddress | null;
  billing_address?: ShopifyAddress | null;
  line_items?: ShopifyLineItem[] | null;
  shipping_lines?: ShopifyShippingLine[] | null;
  fulfillments?: ShopifyFulfillment[] | null;
  /** Huidig ordertotaal (nieuwere Shopify webhooks). */
  current_total_price?: string | number | null;
  /**
   * Nog openstaand bedrag (Shopify REST). Ontbreekt soms in oudere payloads.
   * @see https://shopify.dev/docs/api/admin-rest/latest/resources/order
   */
  total_outstanding?: string | number | null;
  /** Refunds (meestal aanwezig op orders/updated bij gedeeltelijke terugbetaling). */
  refunds?: ShopifyRefund[] | null;
}

const PRICE_LIMIT_FIETS = 500;

/**
 * Effectieve hoeveelheid na Shopify order-edit.
 * `current_quantity` wint (ook 0 = verwijderd); anders `quantity`; ontbreekt → 1.
 */
export function effectiveShopifyLineQuantity(item: ShopifyLineItem): number {
  if (item.current_quantity != null && String(item.current_quantity).trim() !== "") {
    const raw = item.current_quantity;
    const n =
      typeof raw === "number" ? raw : parseFloat(String(raw).replace(",", "."));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.round(n));
  }
  if (item.quantity == null || String(item.quantity).trim() === "") return 1;
  const n =
    typeof item.quantity === "number"
      ? item.quantity
      : parseFloat(String(item.quantity).replace(",", "."));
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.round(n));
}

/** Line items die na edit nog actief zijn (current_quantity > 0). */
export function activeShopifyLineItems(
  order: Pick<ShopifyOrder, "line_items">
): ShopifyLineItem[] {
  return (order.line_items ?? []).filter((li) => effectiveShopifyLineQuantity(li) > 0);
}

/**
 * Som van refund_line_items per Shopify line_item_id.
 * Refunds wijzigen `current_quantity` niet — alleen order-edits doen dat.
 */
export function refundedQuantityByShopifyLineItemId(
  order: Pick<ShopifyOrder, "refunds">
): Map<string, number> {
  const byLineId = new Map<string, number>();
  for (const refund of order.refunds ?? []) {
    for (const rli of refund.refund_line_items ?? []) {
      const lineId = String(rli.line_item_id ?? rli.line_item?.id ?? "").trim();
      if (!lineId) continue;
      const qtyRaw = rli.quantity;
      const qty =
        typeof qtyRaw === "number"
          ? qtyRaw
          : parseFloat(String(qtyRaw ?? "0").replace(",", "."));
      if (!Number.isFinite(qty) || qty <= 0) continue;
      byLineId.set(lineId, (byLineId.get(lineId) ?? 0) + Math.round(qty));
    }
  }
  return byLineId;
}

/**
 * Actieve line items voor voorraad/reservering: order-edit (`current_quantity`)
 * én gedeeltelijke refunds (`refunds[].refund_line_items`).
 */
export function netShopifyLineItemsForInventory(
  order: Pick<ShopifyOrder, "line_items" | "refunds">
): ShopifyLineItem[] {
  const refunded = refundedQuantityByShopifyLineItemId(order);
  const out: ShopifyLineItem[] = [];
  for (const li of order.line_items ?? []) {
    const base = effectiveShopifyLineQuantity(li);
    const lineId = String(li.id ?? "").trim();
    const refundQty = lineId ? refunded.get(lineId) ?? 0 : 0;
    const net = Math.max(0, base - refundQty);
    if (net <= 0) continue;
    out.push({
      ...li,
      current_quantity: net,
      quantity: net,
    });
  }
  return out;
}

/** Ordertotaal: prefer `current_total_price` (na edit) boven `total_price`. */
export function shopifyOrderCurrentTotal(order: ShopifyOrder): number {
  const current = order.current_total_price;
  if (current != null && String(current).trim() !== "") {
    const n =
      typeof current === "string" ? parseFloat(current) : Number(current);
    if (Number.isFinite(n)) return n;
  }
  const total = order.total_price;
  if (total != null && String(total).trim() !== "") {
    const n = typeof total === "string" ? parseFloat(total) : Number(total);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

/** Fietsregel: unitprijs boven drempel (Shopify) óf property Levering (o.a. MP). */
function isFietsShopifyLineItem(item: ShopifyLineItem): boolean {
  const unitPrice =
    typeof item.price === "string"
      ? parseFloat(item.price)
      : Number(item.price ?? 0);
  if (unitPrice > PRICE_LIMIT_FIETS) return true;
  return hasLeveringProperty(item.properties);
}

const SHIPPING_EXCLUDE_MATCH = "koopjefatbike showroom";

/**
 * Shipping line = showroom-afhalen (Shopify title/code bevat "koopjefatbike showroom").
 * Deze orders horen wél in Ritjes (≥ €450 / service); alleen pakketjes slaat ze over
 * (geen verzending nodig).
 */
export function isShowroomShippingOrder(order: ShopifyOrder): boolean {
  const shippingLines = order.shipping_lines ?? [];
  return shippingLines.some((line) => {
    const title = String(line.title ?? "").trim().toLowerCase();
    const code = String(line.code ?? "").trim().toLowerCase();
    return title.includes(SHIPPING_EXCLUDE_MATCH) || code.includes(SHIPPING_EXCLUDE_MATCH);
  });
}

/**
 * Ritjes-ordernummer: showroom-afhaal krijgt `#AFH` + Shopify-nummer (bijv. #6348 → #AFH6348).
 * Overige Shopify-orders behouden `order.name` (bijv. #6348).
 */
export function shopifyRitjesOrderNummer(order: ShopifyOrder): string | null {
  const raw = String(order.name ?? "").trim();
  if (!raw) return null;
  if (!isShowroomShippingOrder(order)) return raw;

  // Al gecodeerd als #AFH… → behouden.
  if (/^#AFH/i.test(raw)) return `#AFH${raw.replace(/^#AFH/i, "")}`;
  const digits = raw.replace(/^#/, "").trim();
  if (!digits) return "#AFH";
  return `#AFH${digits}`;
}

/** Pakketjes-wachtrij: orders met totaal onder dit bedrag (excl. €0 speciale service). */
export const PAKKETJES_MAX_PRIJS = 450;

function parseSpecialServiceProductFromNote(note: string | null | undefined): string {
  const text = String(note ?? "");
  // Alleen matchen als de regel BEGINT met het service-keyword + dubbele punt.
  const match = text.match(/^\s*((?:nalevering|naleveren|garantie)\s*:[^\n\r]+)/im);
  return String(match?.[1] ?? "").trim();
}

// Matcht alleen als de title/name BEGINT met het service-keyword + dubbele punt.
// Zo wordt "garantie" in het midden van een productnaam (bijv. beschrijving) niet
// verward met een echte "Garantie: ..." service-order.
const SPECIAL_SERVICE_START_RE = /^\s*(?:nalevering|naleveren|garantie)\s*:/i;

function parseSpecialServiceFromShippingLines(order: ShopifyOrder): string {
  for (const line of order.shipping_lines ?? []) {
    const title = String(line.title ?? "").trim();
    if (SPECIAL_SERVICE_START_RE.test(title)) return title;
    const code = String(line.code ?? "").trim();
    if (SPECIAL_SERVICE_START_RE.test(code)) return code || title;
  }
  return "";
}

function parseSpecialServiceFromLineItems(order: ShopifyOrder): string {
  for (const li of order.line_items ?? []) {
    const name = String(li.name ?? "").trim();
    if (SPECIAL_SERVICE_START_RE.test(name)) return name;
  }
  return "";
}

function getSpecialServiceProduct(order: ShopifyOrder): string {
  const fromNote = parseSpecialServiceProductFromNote(order.note);
  if (fromNote) return fromNote;
  const fromShipping = parseSpecialServiceFromShippingLines(order);
  if (fromShipping) return fromShipping;
  return parseSpecialServiceFromLineItems(order);
}

/** Onderhoudspakket (brons/zilver/goud e.d.) — geen fysiek product voor de pakketjes-paklijst. */
export function isOnderhoudspakketLineName(name: string): boolean {
  const n = String(name ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    // Emoji's (🥇🥈🥉) en overige symbolen weg — titles zoals "Onderhoudspakket Bronze 🥉".
    .replace(/[^a-z0-9\s\-_/]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!n) return false;
  // "onderhoudspakket", "onderhouds pakket", "onderhoud-pakket"
  return /onderhouds?\s*-?\s*pakket/.test(n);
}

/**
 * Shopify-order van het pakketjes-type (< €450 of €0 garantie/nalevering),
 * ongeacht of die al fulfilled is. Gebruikt voor wachtrij én klantgeschiedenis.
 */
export function isPakketjesTypeOrder(order: ShopifyOrder): boolean {
  if (isShowroomShippingOrder(order)) return false;
  if (order.cancelled_at) return false;
  const SERVICE_KEYWORDS = ["terugbrengen", "ophalen", "proefrit", "reparatie aan huis"];
  const tags = String(order.tags ?? "").toLowerCase();
  const lineItemNames = (order.line_items ?? []).map((li) => String(li.name ?? "").toLowerCase());
  const hasServiceKeyword = SERVICE_KEYWORDS.some(
    (kw) => tags.includes(kw) || lineItemNames.some((n) => n.includes(kw))
  );
  if (hasServiceKeyword) return false;
  // Fietslevering (unitprijs > €500 of Levering-property) hoort in ritjes, ook bij laag restantbedrag.
  const hasFietsLine = activeShopifyLineItems(order).some((li) =>
    isFietsShopifyLineItem(li)
  );
  if (hasFietsLine) return false;
  const total = shopifyOrderCurrentTotal(order);
  const hasSpecialServiceItem = Boolean(getSpecialServiceProduct(order));
  const lineItems = activeShopifyLineItems(order);
  const physicalLines = lineItems.filter(
    (li) => !isOnderhoudspakketLineName(String(li.name ?? ""))
  );
  const qualifiesByTotal = total > 0 && total < PAKKETJES_MAX_PRIJS;
  // €0: naleveren/garantie OF fysieke producten (verzekering/garantie-onderdelen).
  const qualifiesByZeroEuro =
    total === 0 && (hasSpecialServiceItem || physicalLines.length > 0);
  if (!qualifiesByTotal && !qualifiesByZeroEuro) return false;

  // Alleen onderhoudspakket(ten) of geen fysieke regels → geen pakketjes
  // (tenzij speciale €0-serviceregel zoals naleveren/garantie).
  if (physicalLines.length === 0 && !hasSpecialServiceItem) {
    return false;
  }
  return true;
}

/** Order is in Shopify afgehandeld (fulfilled of gesloten). */
export function isShopifyOrderHandled(order: ShopifyOrder): boolean {
  const fs = String(order.fulfillment_status ?? "").toLowerCase();
  if (fs === "fulfilled") return true;
  if (order.closed_at) return true;
  return false;
}

/**
 * Tijdstip waarop de order in Shopify werd afgehandeld:
 * laatste fulfillment → closed_at → updated_at → created_at.
 */
export function shopifyOrderHandledAt(order: ShopifyOrder): Date {
  let bestMs = NaN;
  for (const f of order.fulfillments ?? []) {
    const t = Date.parse(String(f.created_at ?? f.updated_at ?? ""));
    if (Number.isFinite(t) && (!Number.isFinite(bestMs) || t > bestMs)) {
      bestMs = t;
    }
  }
  if (Number.isFinite(bestMs)) return new Date(bestMs);

  const closed = Date.parse(String(order.closed_at ?? ""));
  if (Number.isFinite(closed)) return new Date(closed);

  const updated = Date.parse(String(order.updated_at ?? ""));
  if (Number.isFinite(updated) && isShopifyOrderHandled(order)) {
    return new Date(updated);
  }

  return shopifyOrderCreatedAt(order);
}

/**
 * Pakketjes-wachtrij: totaal &lt; €450, niet geannuleerd, nog niet volledig verzonden.
 * Service-orders (terugbrengen, ophalen, proefrit, reparatie) zijn geen pakketjes.
 * Alleen-onderhoudspakket-orders (brons/zilver/goud) horen hier niet.
 */
export function qualifiesForPakketjes(order: ShopifyOrder): boolean {
  if (!isPakketjesTypeOrder(order)) return false;
  if (isShopifyOrderHandled(order)) return false;
  return true;
}

export function pakketjesCustomerName(order: ShopifyOrder): string {
  const fn = String(order.customer?.first_name ?? "").trim();
  const ln = String(order.customer?.last_name ?? "").trim();
  return [fn, ln].filter(Boolean).join(" ").trim();
}

/** Tijdstip orderaanmaak in Shopify (voor pakketjes-cutoff na "afgerond"). */
export function shopifyOrderCreatedAt(order: ShopifyOrder): Date {
  const t = order.created_at ? Date.parse(String(order.created_at)) : NaN;
  return Number.isFinite(t) ? new Date(t) : new Date(0);
}

export function extractPakketjesLineItems(order: ShopifyOrder): { name: string; quantity: number }[] {
  const out: { name: string; quantity: number }[] = [];
  for (const li of activeShopifyLineItems(order)) {
    const name = String(li.name ?? "").trim();
    if (!name) continue;
    if (isOnderhoudspakketLineName(name)) continue;
    const qty = Math.max(1, effectiveShopifyLineQuantity(li));
    out.push({ name, quantity: qty });
  }
  // Voeg special service toe uit note of shipping lines (niet uit line_items — die staan er al in).
  const fromNoteOrShipping =
    parseSpecialServiceProductFromNote(order.note) ||
    parseSpecialServiceFromShippingLines(order);
  if (fromNoteOrShipping) {
    out.push({ name: fromNoteOrShipping, quantity: 1 });
  }
  return out;
}

/** Order komt alleen in Ritjes voor vandaag als hij door dit filter gaat */
export function passesRitjesFilter(order: ShopifyOrder): boolean {
  if (order.cancelled_at) return false;
  // Showroom-afhalen mag wél in Ritjes (zelfde bedrag-/service-regels als bezorging).

  const totalPrice = shopifyOrderCurrentTotal(order);
  const tags = (order.tags ?? "").toLowerCase();
  const hasSpecialServiceItem = Boolean(getSpecialServiceProduct(order));

  // Naleveren/garantie zijn pakketjes — horen niet in ritjes vandaag.
  if (hasSpecialServiceItem && totalPrice === 0) return false;

  const hasTerugbrengen = tags.includes("terugbrengen");
  const hasOphalen = tags.includes("ophalen");
  const hasReparatieAanHuis = tags.includes("reparatie aan huis");
  const hasProefrit = tags.includes("proefrit");

  // Detecteer ook via productnaam: "Ophalen: ...", "Terugbrengen: ...", etc.
  // zodat orders herkend worden ook als de tag ontbreekt of te laat werd toegevoegd.
  const SERVICE_NAME_RE = /^\s*(ophalen|terugbrengen|reparatie aan huis|proefrit)\s*:/i;
  const hasServiceInProductName = (order.line_items ?? []).some((li) =>
    SERVICE_NAME_RE.test(String(li.name ?? ""))
  );

  if (hasTerugbrengen || hasOphalen || hasReparatieAanHuis || hasProefrit || hasServiceInProductName) return true;
  if (totalPrice >= 450) return true;
  return false;
}

function ifempty(...values: (string | null | undefined)[]): string {
  for (const v of values) {
    const s = v != null ? String(v).trim() : "";
    if (s && s !== "geen nummer" && s !== "geen email") return s;
  }
  return "";
}

/** Nederlandse telefoon naar E.164 (+31...) */
export function phoneToE164(phone: string | null | undefined): string {
  let n = (phone ?? "").replace(/\D/g, "");
  if (!n) return "";
  if (n.startsWith("31") && n.length >= 11) return `+${n}`;
  if (n.startsWith("0")) return "+31" + n.slice(1);
  if (n.length <= 9) return "+31" + n;
  return "+" + n;
}

/** Regel hoort bij Tijd/Bezorgtijd (zelfde herkenning als extract hieronder). */
function isNoteTijdLine(line: string): boolean {
  return /^\s*(?:bezorgtijd\s*voorkeur|bezorgtijd|tijd)\s*[:\-]?\s*/i.test(line.trim());
}

/** Regel hoort bij Datum (niet Geboortedatum). */
function isNoteDatumLine(line: string): boolean {
  const t = line.trim();
  if (/^\s*geboortedatum/i.test(t)) return false;
  return /^\s*datum\s*[:\-]?\s*/i.test(t);
}

/** Parsed notitie: Tijd / Datum in vaste kolommen; overige notitietekst → opmerkingen klant. */
export function parseNote(note: string | null | undefined): {
  bezorgtijdVoorkeur: string;
  datumOpmerking: string;
  opmerkingenKlant: string;
} {
  const def = {
    bezorgtijdVoorkeur: "geen",
    datumOpmerking: "vandaag",
    opmerkingenKlant: "geen opmerking",
  };
  const text = (note ?? "").trim();
  if (!text) return def;

  const out = { ...def };

  {
    // Alleen als er echt een regel begint met "Tijd"
    // Maar sommige Shopify notes gebruiken "Bezorgtijd voorkeur" of "Bezorgtijd".
    const match = text.match(
      /^\s*(?:bezorgtijd\s*voorkeur|bezorgtijd|tijd)\s*[:\-]?\s*([^\n]+)/im
    );
    const raw = match ? match[1].trim() : "";
    if (raw) {
      out.bezorgtijdVoorkeur = raw;
      if (out.bezorgtijdVoorkeur.toLowerCase().includes("tussen") && !out.bezorgtijdVoorkeur.includes(":")) {
        out.bezorgtijdVoorkeur = out.bezorgtijdVoorkeur.replace(
          /(\d{1,2})\s*en\s*(\d{1,2})/i,
          "$1:00 - $2:00"
        );
      }
    }
  }
  {
    // Alleen als er echt een regel begint met "Datum" (niet "Geboortedatum")
    const match = text.match(/^\s*datum\s*[:\-]?\s*([^\n]+)/im);
    if (match) out.datumOpmerking = match[1].trim() || def.datumOpmerking;
  }
  {
    // Alles uit de notitie behalve regels die bij Tijd of Datum horen (niet alleen "Opmerking:")
    const lines = text.split(/\r?\n/);
    const rest: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (isNoteTijdLine(line)) continue;
      if (isNoteDatumLine(line)) continue;
      rest.push(trimmed);
    }
    const joined = rest.join("\n").trim();
    out.opmerkingenKlant = joined || def.opmerkingenKlant;
  }

  return out;
}

function getShippingOrBilling<T>(order: ShopifyOrder, field: keyof ShopifyAddress): string {
  const s = order.shipping_address?.[field];
  const b = order.billing_address?.[field];
  return ifempty(s, b) || "";
}

function getPhone(order: ShopifyOrder): string {
  return ifempty(
    order.shipping_address?.phone,
    order.customer?.phone,
    order.billing_address?.phone,
    order.phone,
    "geen nummer"
  );
}

function getEmail(order: ShopifyOrder): string {
  return ifempty(order.customer?.email, order.email, order.contact_email, "geen email");
}

function getVolledigAdres(order: ShopifyOrder): string {
  const parts = [
    getShippingOrBilling(order, "address1"),
    getShippingOrBilling(order, "address2"),
    getShippingOrBilling(order, "zip"),
    getShippingOrBilling(order, "city"),
  ].filter(Boolean);
  return parts.join(", ");
}

/** Adresregel(s) voor pakketjes-kaart (straat, postcode, plaats). */
export function shopifyOrderDisplayAdres(order: ShopifyOrder): string {
  return getVolledigAdres(order);
}

function buildAdresUrl(volledigAdres: string): string {
  if (!volledigAdres) return "";
  const q = encodeURIComponent(volledigAdres);
  return `https://maps.google.com/maps?q=${q}`;
}

function buildBelLink(phone: string, firstName: string): string {
  const e164 = phoneToE164(phone);
  if (!e164 || phone === "geen nummer") return "";
  const label = encodeURIComponent(`Bel ${firstName || "klant"}`);
  return `https://call.ctrlq.org/${e164};${label}`;
}

/**
 * Splits een producttitel op '&' om meerdere fietsen te herkennen.
 * "V20 PRO & V8 PRO + kettingslot" → ["V20 PRO", "V8 PRO + kettingslot"]
 */
function splitBikesOnAmpersand(title: string): string[] {
  return title.split("&").map((s) => s.trim()).filter(Boolean);
}

function getAantalFietsen(order: ShopifyOrder): number | null {
  const tags = (order.tags ?? "").toLowerCase();
  const lineItems = activeShopifyLineItems(order);

  // Reparatie aan huis = geen fietsen meenemen in de bus
  if (tags.includes("reparatie aan huis")) return 0;

  const isReparatieType =
    tags.includes("terugbrengen") ||
    tags.includes("ophalen") ||
    tags.includes("proefrit");

  if (isReparatieType) return lineItems.length || null;

  const count = lineItems
    .filter((item) => isFietsShopifyLineItem(item))
    .reduce((sum, item) => {
      // Elke '&' in de titel is een extra fiets
      const bikeCount = splitBikesOnAmpersand(item.name ?? "").length || 1;
      const qty = effectiveShopifyLineQuantity(item);
      return sum + bikeCount * Math.max(1, qty);
    }, 0);
  return count || null;
}

function getProducten(order: ShopifyOrder): string {
  const items = activeShopifyLineItems(order);
  const names: string[] = [];
  for (const item of items) {
    const name = (item.name ?? "").trim();
    if (!name) continue;
    const qty = Math.max(1, effectiveShopifyLineQuantity(item));

    if (name.includes("&")) {
      // Elke fiets na '&' als aparte regel tonen
      const splitNames = splitBikesOnAmpersand(name);
      for (let i = 0; i < qty; i += 1) {
        names.push(...splitNames);
      }
    } else {
      for (let i = 0; i < qty; i += 1) {
        names.push(name);
      }
    }
  }
  return names.join("\n");
}

const EXCLUDE_PROPERTY_NAME = "_Personalize";

export interface LineItemForJson {
  name: string;
  price: number;
  isFiets: boolean;
  properties: { name: string; value: string }[];
  /** Standaard inbegrepen producten die altijd bij deze fiets worden meegeleverd */
  defaultItems: string[];
}

/** Zelfde als LineItemForJson, met Shopify variant/product voor voorraadaftrek. */
export type StructuredLineItem = LineItemForJson & {
  product_id?: string | number | null;
  variant_id?: string | number | null;
  quantity: number;
};

function getShopifyLineItemQuantity(item: ShopifyLineItem): number {
  return Math.max(1, effectiveShopifyLineQuantity(item));
}

function shopifySourceIds(item: ShopifyLineItem): Pick<StructuredLineItem, "product_id" | "variant_id" | "quantity"> {
  return {
    product_id: item.product_id,
    variant_id: item.variant_id,
    quantity: getShopifyLineItemQuantity(item),
  };
}

function parseMoney(v: unknown): number {
  if (v == null || v === "") return 0;
  const n = typeof v === "string" ? parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Totaalbedrag voor één Shopify line item (wat je op een factuur bij die regel verwacht):
 * `price` (per stuk) × `quantity` − regelkorting (`total_discount` of som `discount_allocations`).
 *
 * Alleen `price` gebruiken (zoals voorheen) is onjuist bij quantity≠1 en bij regelkortingen.
 */
export function getShopifyLineItemLineTotal(item: ShopifyLineItem): number {
  const unit = parseMoney(item.price);
  const qty = effectiveShopifyLineQuantity(item);
  if (qty <= 0) return 0;

  let discount = parseMoney(item.total_discount);
  if (discount <= 0 && Array.isArray(item.discount_allocations)) {
    discount = item.discount_allocations.reduce((s, d) => s + parseMoney(d?.amount), 0);
  }

  return Math.max(0, unit * qty - discount);
}

function looksLikeMontageTekst(s: string): boolean {
  const t = s.toLowerCase();
  return (
    t.includes("montage") ||
    t.includes("monteren") ||
    t.includes("gemonteerd") ||
    t.includes("gemonteerde") ||
    t.includes("gemont") // vangt 'gemonteer...' varianten
  );
}

function expandQtyFromPrefix(raw: string): string[] {
  const s = raw.trim();
  if (!s) return [];
  const m = s.match(/^(\d+)\s*x\s*(.+)$/i);
  if (!m) return [s];
  const qty = Math.max(1, Math.min(50, parseInt(m[1], 10) || 1));
  const name = (m[2] ?? "").trim();
  if (!name) return [s];
  return Array.from({ length: qty }, () => name);
}

function shouldIgnoreExtraProductName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n) return true;
  // Deze zijn geen losse producten voor paklijst/afronden; het zijn levering/montage labels
  if (n === "volledig rijklaar") return true;
  if (n === "rijklaar") return true;
  if (n === "in doos") return true;
  return false;
}

const LEVERING_PROPERTY = "levering";
const VOLLEDIG_RIJKLAAR_LEVERING = "Volledig rijklaar";

function isVolledigRijklaarSurchargeName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "volledig rijklaar" || n === "rijklaar";
}

/** Order bevat losse Shopify-regel "Volledig rijklaar" (toeslag) → fiets is rijklaar, niet in doos. */
export function orderHasVolledigRijklaarSurcharge(items: ShopifyLineItem[]): boolean {
  return items.some((item) => {
    if (isVolledigRijklaarSurchargeName(String(item.name ?? ""))) return true;
    for (const p of item.properties ?? []) {
      const pn = String(p.name ?? "").trim().toLowerCase();
      const pv = String(p.value ?? "").trim().toLowerCase();
      if (pn === "type" && pv.includes("volledig rijklaar")) return true;
    }
    return false;
  });
}

function withLeveringOverride(
  props: ShopifyLineItemProperty[],
  levering: string
): ShopifyLineItemProperty[] {
  const next = (props ?? []).map((p) => ({ ...p }));
  let found = false;
  for (const p of next) {
    if (String(p.name ?? "").trim().toLowerCase() === LEVERING_PROPERTY) {
      p.value = levering;
      found = true;
      break;
    }
  }
  if (!found) next.push({ name: "Levering", value: levering });
  return next;
}

function shopifyPropsToStructured(
  props: ShopifyLineItemProperty[]
): { name: string; value: string }[] {
  return props
    .filter(
      (p) =>
        p.name &&
        p.name !== EXCLUDE_PROPERTY_NAME &&
        p.value != null &&
        String(p.value).trim() !== ""
    )
    .map((p) => ({ name: p.name!, value: String(p.value!) }));
}

function fietsLeveringProperties(
  rawProps: ShopifyLineItemProperty[],
  montageProperties: { name: string; value: string }[],
  volledigRijklaarOrder: boolean
): { name: string; value: string }[] {
  if (volledigRijklaarOrder) {
    const structured = shopifyPropsToStructured(
      withLeveringOverride(rawProps, VOLLEDIG_RIJKLAAR_LEVERING)
    );
    const names = new Set(structured.map((p) => p.name.toLowerCase()));
    for (const m of montageProperties) {
      if (!names.has(m.name.toLowerCase())) structured.push(m);
    }
    return structured;
  }
  if (montageProperties.length > 0) return montageProperties;
  return shopifyPropsToStructured(rawProps);
}

function propsForDefaultItems(
  rawProps: ShopifyLineItemProperty[],
  volledigRijklaarOrder: boolean
): ShopifyLineItemProperty[] {
  return volledigRijklaarOrder
    ? withLeveringOverride(rawProps, VOLLEDIG_RIJKLAAR_LEVERING)
    : rawProps;
}

/**
 * Handmatig aangemaakte Shopify orders hebben vaak geen properties.
 * In dat geval staan extra's in de producttitel: '... rijklaar + kettingslot + voorrekje gemonteerd'
 * - Extra's → losse non-fiets items
 * - Montage-achtige tekst → property onder de fiets
 */
function parseExtrasFromManualBikeTitle(title: string): {
  baseName: string;
  extraItems: string[];
  montageProperties: { name: string; value: string }[];
} {
  const parts = String(title ?? "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length <= 1) {
    return { baseName: String(title ?? "").trim(), extraItems: [], montageProperties: [] };
  }

  const baseName = parts[0];
  const extras = parts.slice(1);

  const montageBits: string[] = [];
  const extraItems: string[] = [];

  for (const e of extras) {
    if (looksLikeMontageTekst(e)) {
      montageBits.push(e);
      continue;
    }
    for (const expanded of expandQtyFromPrefix(e)) {
      const trimmed = expanded.trim();
      if (!trimmed) continue;
      if (shouldIgnoreExtraProductName(trimmed)) continue;
      extraItems.push(trimmed);
    }
  }

  const montageProperties =
    montageBits.length > 0
      ? [{ name: "Montage", value: montageBits.join(" + ") }]
      : [];

  return { baseName, extraItems, montageProperties };
}

function getDefaultItemsVoorFiets(
  naam: string,
  rawProperties: ShopifyLineItemProperty[],
  rules: ProductDefaultItemsRulesV2 = DEFAULT_PRODUCT_RULES_V2
): string[] {
  return getDefaultItemsForFiets(naam, rawProperties, rules);
}

/**
 * Zelfde structuur als buildLineItemsJson, met variant/product-id voor voorraadaftrek.
 */
export function buildStructuredLineItems(
  order: Pick<ShopifyOrder, "line_items">,
  rules: ProductDefaultItemsRulesV2 = DEFAULT_PRODUCT_RULES_V2
): StructuredLineItem[] {
  const items = activeShopifyLineItems(order);
  if (!items.length) return [];

  const volledigRijklaarOrder = orderHasVolledigRijklaarSurcharge(items);
  const structured: StructuredLineItem[] = [];

  for (const item of items) {
    const lineTotal = getShopifyLineItemLineTotal(item);
    const isFiets = isFietsShopifyLineItem(item);
    const rawName = (item.name ?? "").trim();
    const rawProps = item.properties ?? [];
    const hasProps = rawProps.length > 0;
    const effectiveProps = propsForDefaultItems(rawProps, volledigRijklaarOrder);
    const source = shopifySourceIds(item);

    // ── '&' in de titel → meerdere fietsen in één line item ──────────────
    if (isFiets && rawName.includes("&")) {
      const bikeTitles = splitBikesOnAmpersand(rawName);
      const pricePerBike = lineTotal / Math.max(1, bikeTitles.length);

      for (const bikeTitle of bikeTitles) {
        const parsed = parseExtrasFromManualBikeTitle(bikeTitle);
        const defaultItems = getDefaultItemsVoorFiets(parsed.baseName, effectiveProps, rules);

        structured.push({
          name: parsed.baseName,
          price: pricePerBike,
          isFiets: true,
          properties: fietsLeveringProperties(
            rawProps,
            parsed.montageProperties,
            volledigRijklaarOrder
          ),
          defaultItems,
          ...source,
        });

        for (const extra of parsed.extraItems) {
          structured.push({
            name: extra,
            price: 0,
            isFiets: false,
            properties: [],
            defaultItems: [],
            quantity: 1,
          });
        }
      }
      continue;
    }

    // ── Handmatige order zonder properties ('+' in titel) ─────────────────
    if (isFiets && !hasProps) {
      const parsed = parseExtrasFromManualBikeTitle(rawName);
      const defaultItems = getDefaultItemsVoorFiets(parsed.baseName, effectiveProps, rules);

      structured.push({
        name: parsed.baseName,
        price: lineTotal,
        isFiets: true,
        properties: fietsLeveringProperties(
          rawProps,
          parsed.montageProperties,
          volledigRijklaarOrder
        ),
        defaultItems,
        ...source,
      });

      for (const extra of parsed.extraItems) {
        structured.push({
          name: extra,
          price: 0,
          isFiets: false,
          properties: [],
          defaultItems: [],
          quantity: 1,
        });
      }

      continue;
    }

    // ── Reguliere Shopify order met properties ────────────────────────────
    const properties = isFiets
      ? fietsLeveringProperties(rawProps, [], volledigRijklaarOrder)
      : [];

    const defaultItems = isFiets
      ? getDefaultItemsVoorFiets(rawName, effectiveProps, rules)
      : [];

    structured.push({
      name: rawName,
      price: lineTotal,
      isFiets,
      properties,
      defaultItems,
      ...source,
    });
  }

  structured.sort((a, b) => Number(b.isFiets) - Number(a.isFiets));
  return structured;
}

/**
 * Bouw JSON voor de producten-popup: per zichtbare regel het **regeltotaal** (Shopify:
 * eenheidsprijs × quantity − regelkorting), niet alleen de eenheidsprijs.
 */
export function buildLineItemsJson(
  order: ShopifyOrder,
  rules: ProductDefaultItemsRulesV2 = DEFAULT_PRODUCT_RULES_V2
): string | null {
  const structured = buildStructuredLineItems(order, rules);
  if (!structured.length) return null;

  const jsonRows: LineItemForJson[] = structured.map(
    ({ product_id: _p, variant_id: _v, quantity: _q, ...row }) => row
  );
  return JSON.stringify(jsonRows);
}

/** Datum uit created_at (YYYY-MM-DD) */
function getDatum(order: ShopifyOrder): string | null {
  const created = order.created_at;
  if (!created) return null;
  try {
    const d = new Date(created);
    return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

/** Betaald: paid → true, anders false. We tonen later 'betaald' / 'factuur betaling aan deur'. */
function getBetaald(order: ShopifyOrder): boolean {
  return shopifyOrderPaymentAmounts(order).betaald;
}

/** Parse Shopify money string/number → finite number or null. */
function parseShopifyMoney(raw: string | number | null | undefined): number | null {
  if (raw == null || String(raw).trim() === "") return null;
  const n = typeof raw === "number" ? raw : parseFloat(String(raw).replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

/**
 * Al betaald / te betalen / totaal uit Shopify-order.
 * Primair: total_outstanding + current_total_price.
 * Fallback: financial_status === paid → te_betalen 0.
 */
export function shopifyOrderPaymentAmounts(order: ShopifyOrder): {
  totaal: number;
  alBetaald: number;
  teBetalen: number;
  betaald: boolean;
} {
  const totaalRaw = shopifyOrderCurrentTotal(order);
  const totaal = Math.max(0, Math.round(totaalRaw * 100) / 100);
  const outstanding = parseShopifyMoney(order.total_outstanding);
  const financial = String(order.financial_status ?? "").toLowerCase();

  let teBetalen: number;
  if (outstanding != null) {
    teBetalen = Math.max(0, Math.round(outstanding * 100) / 100);
  } else if (financial === "paid" || financial === "refunded" || financial === "voided") {
    teBetalen = 0;
  } else if (financial === "partially_refunded") {
    // Zonder outstanding: we weten niet hoeveel openstaat → behoudbaar als 0 (al terugbetaald-pad).
    teBetalen = 0;
  } else {
    teBetalen = totaal;
  }

  // Outstanding kan groter zijn dan current total bij rare payloads; clamp.
  if (teBetalen > totaal + 0.009) teBetalen = totaal;

  const alBetaald = Math.max(0, Math.round((totaal - teBetalen) * 100) / 100);
  return {
    totaal,
    alBetaald,
    teBetalen,
    betaald: teBetalen < 0.01,
  };
}

/** Compacte snapshot voor edit-diff (Moneybird add/credit). */
export type ShopifyLineSnapshot = {
  id: string;
  qty: number;
  name: string;
  unitPrice: number;
};

export function buildShopifyLineSnapshot(order: ShopifyOrder): ShopifyLineSnapshot[] {
  const out: ShopifyLineSnapshot[] = [];
  // Netto: order-edit + refunds (refunds raken current_quantity niet).
  const refunded = refundedQuantityByShopifyLineItemId(order);
  for (const li of order.line_items ?? []) {
    const id = String(li.id ?? "").trim();
    if (!id) continue;
    const qty = Math.max(
      0,
      effectiveShopifyLineQuantity(li) - (refunded.get(id) ?? 0)
    );
    const unitPrice =
      typeof li.price === "number"
        ? li.price
        : parseFloat(String(li.price ?? "0").replace(",", ".")) || 0;
    out.push({
      id,
      qty,
      name: String(li.name ?? "").trim(),
      unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
    });
  }
  return out;
}

export function parseShopifyLineSnapshot(raw: unknown): ShopifyLineSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: ShopifyLineSnapshot[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = String(r.id ?? "").trim();
    if (!id) continue;
    const qty = Math.max(0, Math.round(Number(r.qty) || 0));
    const unitPrice = Number(r.unitPrice) || 0;
    out.push({
      id,
      qty,
      name: String(r.name ?? "").trim(),
      unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
    });
  }
  return out;
}

export type ShopifyLineDiff = {
  additions: ShopifyLineSnapshot[];
  removals: ShopifyLineSnapshot[];
};

/** Vergelijk snapshots: qty-up = addition, qty-down/verwijderd = removal. */
export function diffShopifyLineSnapshots(
  prev: ShopifyLineSnapshot[],
  next: ShopifyLineSnapshot[]
): ShopifyLineDiff {
  const prevMap = new Map(prev.map((p) => [p.id, p]));
  const nextMap = new Map(next.map((n) => [n.id, n]));
  const additions: ShopifyLineSnapshot[] = [];
  const removals: ShopifyLineSnapshot[] = [];

  for (const n of next) {
    const p = prevMap.get(n.id);
    if (!p) {
      if (n.qty > 0) additions.push({ ...n });
      continue;
    }
    if (n.qty > p.qty) {
      additions.push({ ...n, qty: n.qty - p.qty });
    } else if (n.qty < p.qty) {
      removals.push({ ...p, qty: p.qty - n.qty });
    }
  }
  for (const p of prev) {
    if (!nextMap.has(p.id) && p.qty > 0) {
      removals.push({ ...p });
    }
  }
  return { additions, removals };
}

function parseMoneyish(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const n = parseFloat(String(raw ?? "0").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Zet één Shopify-refund om naar line-snapshots voor Moneybird-credit.
 * Heeft voorkeur voor refund_line_items; anders één regel met refund-totaal.
 */
export function shopifyRefundToCreditSnapshots(
  refund: ShopifyRefund,
  order?: Pick<ShopifyOrder, "line_items" | "name"> | null
): { refundId: string; snapshots: ShopifyLineSnapshot[]; amountIncl: number } | null {
  const refundId = String(refund.id ?? "").trim();
  if (!refundId) return null;

  const lineById = new Map<string, ShopifyLineItem>();
  for (const li of order?.line_items ?? []) {
    const id = String(li.id ?? "").trim();
    if (id) lineById.set(id, li);
  }

  const snapshots: ShopifyLineSnapshot[] = [];
  let amountIncl = 0;

  for (const rli of refund.refund_line_items ?? []) {
    const qty = Math.max(0, Math.round(Number(rli.quantity) || 0));
    if (qty <= 0) continue;
    const lineItemId = String(
      rli.line_item_id ?? rli.line_item?.id ?? ""
    ).trim();
    const nested = rli.line_item;
    const fromOrder = lineItemId ? lineById.get(lineItemId) : undefined;
    const src = nested ?? fromOrder;
    const unitPrice = parseMoneyish(src?.price);
    const name =
      String(src?.name ?? "").trim() ||
      `Terugbetaling${order?.name ? ` ${order.name}` : ""}`;
    const subtotal = parseMoneyish(rli.subtotal);
    const tax = parseMoneyish(rli.total_tax);
    const lineIncl =
      subtotal > 0.009 || tax > 0.009
        ? subtotal + tax
        : unitPrice * qty;
    amountIncl += lineIncl;
    snapshots.push({
      id: lineItemId || `refund-line-${String(rli.id ?? snapshots.length)}`,
      qty,
      name,
      unitPrice:
        qty > 0 && lineIncl > 0.009
          ? Math.round((lineIncl / qty) * 100) / 100
          : unitPrice,
    });
  }

  if (snapshots.length === 0) {
    // Geld-refund zonder line items: som van succesvolle refund-transacties.
    for (const tx of refund.transactions ?? []) {
      const kind = String(tx.kind ?? "").toLowerCase();
      const status = String(tx.status ?? "").toLowerCase();
      if (kind && kind !== "refund") continue;
      if (status && status !== "success" && status !== "pending") continue;
      amountIncl += Math.abs(parseMoneyish(tx.amount));
    }
    if (amountIncl < 0.01) return null;
    snapshots.push({
      id: `refund-amount-${refundId}`,
      qty: 1,
      name: `Terugbetaling${order?.name ? ` ${order.name}` : ""}`,
      unitPrice: Math.round(amountIncl * 100) / 100,
    });
  }

  return {
    refundId,
    snapshots,
    amountIncl: Math.round(amountIncl * 100) / 100,
  };
}

/** Alle refunds op een order → credit-snapshots (idempotent per refund-id elders). */
export function listShopifyRefundCredits(
  order: ShopifyOrder
): Array<{ refundId: string; snapshots: ShopifyLineSnapshot[]; amountIncl: number }> {
  const out: Array<{
    refundId: string;
    snapshots: ShopifyLineSnapshot[];
    amountIncl: number;
  }> = [];
  for (const refund of order.refunds ?? []) {
    const mapped = shopifyRefundToCreditSnapshots(refund, order);
    if (mapped) out.push(mapped);
  }
  return out;
}

export interface RitjesOrderRow {
  source: "shopify";
  type: "verkoop" | "reparatie_ophalen" | "reparatie_terugbrengen" | "reparatie_deur" | "mp_winkel";
  status: "ritjes_vandaag";
  order_nummer: string | null;
  naam: string | null;
  adres_url: string | null;
  bel_link: string | null;
  bezorgtijd_voorkeur: string | null;
  meenemen_in_planning: boolean;
  nieuw_appje_sturen: boolean;
  datum_opmerking: string | null;
  opmerkingen_klant: string | null;
  producten: string | null;
  bestelling_totaal_prijs: number | null;
  betaald: boolean | null;
  al_betaald: number | null;
  te_betalen: number | null;
  volledig_adres: string | null;
  telefoon_nummer: string | null;
  order_id: string | null;
  datum: string | null;
  aantal_fietsen: number | null;
  email: string | null;
  telefoon_e164: string | null;
  model: string | null;
  serienummer: string | null;
  mp_tags: string | null;
  line_items_json: string | null;
}

/** Ruwe Shopify-note voor snapshot-vergelijking (note-afgeleide velden). */
export function shopifyNoteSnapshot(order: ShopifyOrder): string {
  return String(order.note ?? "");
}

export type RitjesShopifyExisting = {
  meenemen_in_planning?: boolean | null;
  nieuw_appje_sturen?: boolean | null;
  datum_opmerking?: string | null;
  bezorgtijd_voorkeur?: string | null;
  opmerkingen_klant?: string | null;
  shopify_note_snapshot?: string | null;
  status?: string | null;
};

/**
 * UPDATE-payload vanuit Shopify: echte orderwijzigingen syncen,
 * maar geen spontane resets van planner-velden.
 *
 * - meenemen / nieuw_appje: behouden (niet herberekend forceren)
 * - model / serienummer: nooit wissen (mapping is altijd null)
 * - bezorgtijd / datum_opmerking / opmerkingen: alleen als note écht wijzigde
 * - overige Shopify-data (producten, prijs, adres, tags, …): altijd sync
 */
export function buildShopifyRitjesUpdatePayload(params: {
  row: RitjesOrderRow;
  existing: RitjesShopifyExisting;
  order: ShopifyOrder;
  hasActivePlanningSlot: boolean;
}): Record<string, unknown> {
  const { row, existing, order, hasActivePlanningSlot } = params;
  const noteNow = shopifyNoteSnapshot(order);
  const notePrev = existing.shopify_note_snapshot;
  const noteKnown = notePrev != null;
  const noteChanged = noteKnown && String(notePrev) !== noteNow;

  const update: Record<string, unknown> = {
    type: row.type,
    order_nummer: row.order_nummer,
    naam: row.naam,
    adres_url: row.adres_url,
    bel_link: row.bel_link,
    producten: row.producten,
    bestelling_totaal_prijs: row.bestelling_totaal_prijs,
    betaald: row.betaald,
    al_betaald: row.al_betaald,
    te_betalen: row.te_betalen,
    shopify_line_snapshot: buildShopifyLineSnapshot(order),
    volledig_adres: row.volledig_adres,
    telefoon_nummer: row.telefoon_nummer,
    order_id: row.order_id,
    aantal_fietsen: row.aantal_fietsen,
    email: row.email,
    telefoon_e164: row.telefoon_e164,
    mp_tags: row.mp_tags,
    line_items_json: row.line_items_json,
    shopify_note_snapshot: noteNow,
  };

  // Note-afgeleide velden: alleen syncen bij echte note-wijziging.
  // Eerste keer snapshot vullen (legacy rijen) → bestaande planner-waarden behouden.
  if (noteChanged) {
    update.bezorgtijd_voorkeur = row.bezorgtijd_voorkeur;
    update.datum_opmerking = row.datum_opmerking;
    update.opmerkingen_klant = row.opmerkingen_klant;
  }

  if (!hasActivePlanningSlot) {
    update.status = row.status;
    update.datum = row.datum;
  }

  return update;
}

/** Bepaal type uit tags, met fallback op productnaam (bijv. "Ophalen: ...") */
function getOrderType(order: ShopifyOrder): RitjesOrderRow["type"] {
  const tags = (order.tags ?? "").toLowerCase();
  if (tags.includes("ophalen")) return "reparatie_ophalen";
  if (tags.includes("terugbrengen")) return "reparatie_terugbrengen";
  if (tags.includes("reparatie aan huis")) return "reparatie_deur";
  if (tags.includes("proefrit")) return "verkoop";
  // Fallback: detecteer via productnaam als tag ontbreekt
  const firstItemName = String((order.line_items ?? [])[0]?.name ?? "").toLowerCase();
  if (/^\s*ophalen\s*:/i.test(firstItemName)) return "reparatie_ophalen";
  if (/^\s*terugbrengen\s*:/i.test(firstItemName)) return "reparatie_terugbrengen";
  if (/^\s*reparatie aan huis\s*:/i.test(firstItemName)) return "reparatie_deur";
  return "verkoop";
}

/**
 * Zet Shopify order.tags om naar een leesbare MP-tag-string.
 * Doel: de `tag` kolom op "Ritjes vandaag" vullen.
 */
function getMpTagFromShopifyOrderTags(order: ShopifyOrder): string | null {
  // Shopify tags komen als comma-separated string.
  // We willen deze tags 1-op-1 terugzien in de 'tag' kolom.
  const raw = String(order.tags ?? "").trim();
  if (!raw) return "geen tag";

  const tags = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const uniq = Array.from(new Set(tags));
  return uniq.length ? uniq.join(", ") : "geen tag";
}

/** Zet een Shopify-order om naar één rij voor Ritjes voor vandaag (orders-tabel). */
export function mapShopifyOrderToRitjesRow(
  order: ShopifyOrder,
  rules: ProductDefaultItemsRulesV2 = DEFAULT_PRODUCT_RULES_V2
): RitjesOrderRow {
  const noteParsed = parseNote(order.note);
  const volledigAdres = getVolledigAdres(order);
  const telefoon = getPhone(order);
  const firstName = order.customer?.first_name ?? "";
  const payments = shopifyOrderPaymentAmounts(order);

  return {
    source: "shopify",
    type: getOrderType(order),
    status: "ritjes_vandaag",
    order_nummer: shopifyRitjesOrderNummer(order),
    naam: [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ") || null,
    adres_url: buildAdresUrl(volledigAdres) || null,
    bel_link: buildBelLink(telefoon, firstName) || null,
    bezorgtijd_voorkeur: noteParsed.bezorgtijdVoorkeur || null,
    // Eerste insert: 20:00–22:00 Amsterdam → meenemen = nee. Updates behouden handmatige waarde.
    meenemen_in_planning: defaultMeenemenInPlanning(shopifyOrderCreatedAt(order)),
    nieuw_appje_sturen: true,
    // Eerste insert: uit Shopify-note (default "vandaag"). Updates behouden handmatige voorkeursdatum.
    datum_opmerking: noteParsed.datumOpmerking || null,
    opmerkingen_klant: noteParsed.opmerkingenKlant || null,
    producten: getProducten(order) || null,
    bestelling_totaal_prijs: payments.totaal,
    betaald: payments.betaald,
    al_betaald: payments.alBetaald,
    te_betalen: payments.teBetalen,
    volledig_adres: volledigAdres || null,
    telefoon_nummer: telefoon !== "geen nummer" ? telefoon : null,
    order_id: order.id != null ? String(order.id) : null,
    datum: getDatum(order),
    aantal_fietsen: getAantalFietsen(order),
    email: getEmail(order) !== "geen email" ? getEmail(order) : null,
    telefoon_e164: telefoon !== "geen nummer" ? phoneToE164(telefoon) : null,
    model: null,
    serienummer: null,
    mp_tags: getMpTagFromShopifyOrderTags(order),
    line_items_json: buildLineItemsJson(order, rules),
  };
}

function strFieldEq(a: unknown, b: unknown): boolean {
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function boolFieldEq(a: unknown, b: unknown): boolean {
  return Boolean(a) === Boolean(b);
}

function numFieldEq(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) && !Number.isFinite(nb)) return true;
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
  return Math.abs(na - nb) < 0.005;
}

function jsonFieldEq(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  } catch {
    return strFieldEq(a, b);
  }
}

/**
 * Shopify-gedreven ritjesvelden: true als update niets zou veranderen.
 * Bij actieve planning-slot worden schedule-velden niet overschreven → die tellen niet mee.
 */
export function ritjesShopifyRelevantFieldsEqual(
  existing: {
    type?: string | null;
    order_nummer?: string | null;
    naam?: string | null;
    adres_url?: string | null;
    bel_link?: string | null;
    bezorgtijd_voorkeur?: string | null;
    meenemen_in_planning?: boolean | null;
    datum_opmerking?: string | null;
    opmerkingen_klant?: string | null;
    producten?: string | null;
    bestelling_totaal_prijs?: number | null;
    betaald?: boolean | null;
    al_betaald?: number | null;
    te_betalen?: number | null;
    volledig_adres?: string | null;
    telefoon_nummer?: string | null;
    datum?: string | null;
    aantal_fietsen?: number | null;
    email?: string | null;
    telefoon_e164?: string | null;
    mp_tags?: string | null;
    line_items_json?: string | null;
    status?: string | null;
  },
  next: RitjesOrderRow,
  opts: { includePlannerScheduleFields: boolean }
): boolean {
  const core =
    strFieldEq(existing.type, next.type) &&
    strFieldEq(existing.order_nummer, next.order_nummer) &&
    strFieldEq(existing.naam, next.naam) &&
    strFieldEq(existing.adres_url, next.adres_url) &&
    strFieldEq(existing.bel_link, next.bel_link) &&
    // bezorgtijd / opmerkingen: note-snapshot-gestuurd in de webhook, niet hier.
    strFieldEq(existing.producten, next.producten) &&
    numFieldEq(existing.bestelling_totaal_prijs, next.bestelling_totaal_prijs) &&
    boolFieldEq(existing.betaald, next.betaald) &&
    numFieldEq(existing.al_betaald, next.al_betaald) &&
    numFieldEq(existing.te_betalen, next.te_betalen) &&
    strFieldEq(existing.volledig_adres, next.volledig_adres) &&
    strFieldEq(existing.telefoon_nummer, next.telefoon_nummer) &&
    numFieldEq(existing.aantal_fietsen, next.aantal_fietsen) &&
    strFieldEq(existing.email, next.email) &&
    strFieldEq(existing.telefoon_e164, next.telefoon_e164) &&
    strFieldEq(existing.mp_tags, next.mp_tags) &&
    strFieldEq(existing.line_items_json, next.line_items_json);

  if (!core) return false;
  if (!opts.includePlannerScheduleFields) return true;

  // meenemen/datum_opmerking: planner-eigendom of note-snapshot-gestuurd — niet hier.
  return (
    strFieldEq(existing.status, next.status) &&
    strFieldEq(existing.datum, next.datum)
  );
}

/** Pakketjesrij: true als Shopify-update niets zou wijzigen. */
export function pakketjesShopifyRelevantFieldsEqual(
  existing: {
    order_nummer?: string | null;
    naam?: string | null;
    adres?: string | null;
    items?: unknown;
    totaal_prijs?: number | null;
    fulfillment_status?: string | null;
    shopify_created_at?: string | null;
  },
  next: {
    order_nummer: string;
    naam: string;
    adres: string;
    items: { name: string; quantity: number }[];
    totaal_prijs: number;
    fulfillment_status: string | null;
    shopify_created_at?: string | null;
  }
): boolean {
  return (
    strFieldEq(existing.order_nummer, next.order_nummer) &&
    strFieldEq(existing.naam, next.naam) &&
    strFieldEq(existing.adres, next.adres) &&
    jsonFieldEq(existing.items, next.items) &&
    numFieldEq(existing.totaal_prijs, next.totaal_prijs) &&
    strFieldEq(existing.fulfillment_status, next.fulfillment_status) &&
    strFieldEq(existing.shopify_created_at, next.shopify_created_at ?? null)
  );
}

function totalPriceNumber(order: ShopifyOrder): number | null {
  const n = shopifyOrderCurrentTotal(order);
  return Number.isFinite(n) ? n : null;
}
