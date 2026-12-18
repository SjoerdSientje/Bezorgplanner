/**
 * Moneybird API-client (sales invoices + webhook signature).
 * @see https://developer.moneybird.com/
 */

import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ShopifyLineItem,
  ShopifyLineSnapshot,
  ShopifyOrder,
  ShopifyShippingLine,
} from "@/lib/shopify-order";
import {
  buildShopifyLineSnapshot,
  diffShopifyLineSnapshots,
  effectiveShopifyLineQuantity,
  listShopifyRefundCredits,
  netShopifyLineItemsForInventory,
  shopifyOrderPaymentAmounts,
} from "@/lib/shopify-order";
import {
  fetchShopifyOrderById,
  fetchShopifyOrderClearingPayment,
  fetchShopifyOrderMolliePayment,
  isShopifyProductActive,
  markShopifyOrderAsPaid,
  type ShopifyAdminProduct,
} from "@/lib/shopify-admin";
import { createServerSupabaseClient } from "@/lib/supabase";
import {
  moneybirdContactDisplayName,
  type MoneybirdContactSuggestion,
} from "@/lib/moneybird-contact-shared";

export type { MoneybirdContactSuggestion } from "@/lib/moneybird-contact-shared";
export {
  moneybirdContactDisplayName,
  splitMoneybirdAddress1,
} from "@/lib/moneybird-contact-shared";

const MONEYBIRD_API_BASE = "https://moneybird.com/api/v2";

/**
 * Drempel (incl. BTW): onder dit bedrag auto-mailen zodra Shopify fulfillment_status = fulfilled.
 * ≥ deze drempel blijft concept (handmatig versturen, o.a. serienummer).
 */
export const AUTO_FINALIZE_INVOICE_BELOW_EUR = 490;

export function isMoneybirdConfigured(): boolean {
  return Boolean(
    process.env.MONEYBIRD_ADMINISTRATION_ID?.trim() &&
      process.env.MONEYBIRD_API_TOKEN?.trim() &&
      process.env.MONEYBIRD_TAX_RATE_ID?.trim() &&
      process.env.MONEYBIRD_LEDGER_ACCOUNT_ID?.trim()
  );
}

function adminId(): string {
  const id = process.env.MONEYBIRD_ADMINISTRATION_ID?.trim();
  if (!id) throw new Error("MONEYBIRD_ADMINISTRATION_ID ontbreekt.");
  return id;
}

function apiToken(): string {
  const token = process.env.MONEYBIRD_API_TOKEN?.trim();
  if (!token) throw new Error("MONEYBIRD_API_TOKEN ontbreekt.");
  return token;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isMoneybirdRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg.includes("429") || /retry later/i.test(msg);
}

/**
 * Parse Retry-After → ms.
 * Cap bewust laag: Shopify-webhooks mogen niet minutenlang op MB wachten
 * (anders timeout vóór ritjes/reserveringen). Langdurige misses → cron-naloop.
 */
function retryAfterMs(res: Response, attempt: number): number {
  const raw = res.headers.get("retry-after")?.trim();
  if (raw) {
    const asSec = Number(raw);
    if (Number.isFinite(asSec) && asSec >= 0) {
      return Math.min(12_000, Math.max(500, asSec * 1000));
    }
    const asDate = Date.parse(raw);
    if (Number.isFinite(asDate)) {
      return Math.min(12_000, Math.max(500, asDate - Date.now()));
    }
  }
  // Exponentieel: ~1s, 2s, 4s, 8s… max 12s.
  const base = Math.min(12_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return base + Math.floor(Math.random() * 250);
}

/** Minimale spacing tussen MB-calls binnen één isolate (burst → 429). */
const MB_MIN_GAP_MS = 150;
let mbQueue: Promise<unknown> = Promise.resolve();
let mbLastStartedAt = 0;

/**
 * Moneybird API-call met korte retry bij 429 / 503 + lichte in-process throttle.
 * Zonder dit sneuvelen Shopify-webhooks stil (catch) → geen conceptfactuur.
 * Bij aanhoudende rate-limit: Shopify 503-retry + `/api/cron/moneybird-missing-invoices`.
 */
async function moneybirdFetch<T>(
  path: string,
  init?: RequestInit,
  opts?: { maxAttempts?: number }
): Promise<T> {
  const url = `${MONEYBIRD_API_BASE}/${adminId()}${path}`;
  const maxAttempts = Math.min(6, Math.max(1, opts?.maxAttempts ?? 4));

  const run = async (): Promise<T> => {
    const gap = Math.max(0, MB_MIN_GAP_MS - (Date.now() - mbLastStartedAt));
    if (gap > 0) await sleepMs(gap);
    mbLastStartedAt = Date.now();

    let lastErr: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${apiToken()}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(init?.headers ?? {}),
        },
        cache: "no-store",
      });
      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      if (res.status === 429 || res.status === 503) {
        const detail =
          typeof body === "object" && body != null
            ? JSON.stringify(body)
            : String(body ?? res.statusText);
        lastErr = new Error(`Moneybird ${res.status}: ${detail}`);
        if (attempt >= maxAttempts) break;
        const wait = retryAfterMs(res, attempt);
        console.warn(
          `[moneybird] ${res.status} — retry ${attempt}/${maxAttempts} over ${wait}ms`,
          path.split("?")[0]
        );
        await sleepMs(wait);
        mbLastStartedAt = Date.now();
        continue;
      }

      if (!res.ok) {
        const detail =
          typeof body === "object" && body != null
            ? JSON.stringify(body)
            : String(body ?? res.statusText);
        throw new Error(`Moneybird ${res.status}: ${detail}`);
      }
      // DELETE e.d. kunnen 204 zonder body teruggeven.
      if (body == null && (res.status === 204 || res.status === 200)) {
        return undefined as T;
      }
      return body as T;
    }

    throw lastErr ?? new Error("Moneybird request mislukt na retries.");
  };

  // Serialiseer binnen deze isolate: parallelle create/update-webhooks delen anders
  // dezelfde MB-quota en 429'en elkaar kapot vóór de POST.
  const queued = mbQueue.then(run, run);
  mbQueue = queued.then(
    () => undefined,
    () => undefined
  );
  return queued;
}

export type MoneybirdContact = {
  id: string;
  email?: string | null;
  firstname?: string | null;
  lastname?: string | null;
  company_name?: string | null;
  phone?: string | null;
  address1?: string | null;
  address2?: string | null;
  zipcode?: string | null;
  city?: string | null;
  country?: string | null;
};

export type MoneybirdSalesInvoiceDetail = {
  id?: string;
  description?: string | null;
  amount?: string | null;
  price?: string | null;
  product_id?: string | null;
  tax_rate_id?: string | null;
  total_price_excl_tax?: string | null;
  total_price_incl_tax?: string | null;
  total_price_excl_tax_with_discount?: string | null;
  total_price_incl_tax_with_discount?: string | null;
};

export type MoneybirdPayment = {
  id?: string;
  transaction_identifier?: string | null;
  price?: string | number | null;
  payment_date?: string | null;
};

export type MoneybirdSalesInvoice = {
  id: string;
  invoice_id?: string | null;
  reference?: string | null;
  state?: string | null;
  contact_id?: string | null;
  details?: MoneybirdSalesInvoiceDetail[] | null;
  payments?: MoneybirdPayment[] | null;
  total_paid?: string | number | null;
  total_unpaid?: string | number | null;
  price_total?: string | number | null;
};

/** Machine-leesbare Shopify-koppeling op factuur.reference (niet-Klarna/PAY.). */
export function shopifyReferenceForOrderId(shopifyOrderId: string): string {
  return `shopify:${shopifyOrderId}`;
}

/**
 * Kenmerk (reference) voor hoofdfactuur:
 * - Klarna / PAY. (pay.nl) → Shopify Payment ID (zo in clearing)
 * - overig → shopify:{orderId}
 */
export async function resolveShopifyMainInvoiceReference(
  shopifyOrderId: string
): Promise<string> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!id) return shopifyReferenceForOrderId(id);
  try {
    const clearing = await fetchShopifyOrderClearingPayment(id);
    if (clearing?.paymentId) return clearing.paymentId;
  } catch (err) {
    console.warn(
      "[moneybird] Klarna/PAY. payment-id ophalen mislukt, fallback shopify:id",
      id,
      err instanceof Error ? err.message : err
    );
  }
  return shopifyReferenceForOrderId(id);
}

/** Reference voor bijfactuur na betaalde/verstuurde hoofdfactuur (toegevoegde regels). */
export function shopifyAdditionReference(
  shopifyOrderId: string,
  snapshots: ShopifyLineSnapshot[]
): string {
  // Incl. qty zodat 2→1 en later 1→0 niet dezelfde idempotency-key delen.
  const ids = [...snapshots.map((s) => `${s.id}x${s.qty}`)].sort().join(",");
  return `shopify:${shopifyOrderId}:add:${ids}`;
}

/** Reference voor deelcredit na verwijderde/verlaagde regels. */
export function shopifyCreditReference(
  shopifyOrderId: string,
  snapshots: ShopifyLineSnapshot[]
): string {
  const ids = [...snapshots.map((s) => `${s.id}x${s.qty}`)].sort().join(",");
  return `shopify:${shopifyOrderId}:credit:${ids}`;
}

/** Reference voor credit op één Shopify-refund (idempotent per refund-id). */
export function shopifyRefundCreditReference(
  shopifyOrderId: string,
  refundId: string
): string {
  return `shopify:${shopifyOrderId}:refund:${refundId}`;
}

/** Reference voor volledige credit bij refund/cancel. */
export function shopifyFullCreditReference(shopifyOrderId: string): string {
  return `shopify:${shopifyOrderId}:credit:full`;
}

export function parseShopifyOrderIdFromReference(
  reference: string | null | undefined
): string | null {
  const raw = String(reference ?? "").trim();
  const m = raw.match(/^shopify:(\d+)\b/i);
  return m?.[1] ?? null;
}

/** Alleen hoofdfactuur `shopify:{id}` — geen add-/credit-referenties. */
export function parseMainShopifyOrderIdFromInvoiceReference(
  reference: string | null | undefined
): string | null {
  const raw = String(reference ?? "").trim();
  const m = raw.match(/^shopify:(\d+)$/i);
  return m?.[1] ?? null;
}

/** True als reference een Shopify add/credit/correctie-kenmerk is (geen hoofdfactuur). */
function isShopifyDerivedInvoiceReference(
  reference: string | null | undefined
): boolean {
  return /^shopify:\d+:/i.test(String(reference ?? "").trim());
}

/**
 * Shopify order-id bij een Moneybird-hoofdfactuur.
 * Klassiek via `shopify:{id}`; Klarna/PAY. via lock op moneybird_invoice_id.
 */
export async function resolveShopifyOrderIdFromMoneybirdMainInvoice(
  supabase: SupabaseClient,
  invoice: { id?: string | null; reference?: string | null }
): Promise<string | null> {
  const fromRef = parseMainShopifyOrderIdFromInvoiceReference(invoice.reference);
  if (fromRef) return fromRef;
  if (isShopifyDerivedInvoiceReference(invoice.reference)) return null;

  const invoiceId = String(invoice.id ?? "").trim();
  if (!invoiceId) return null;

  const { data } = await supabase
    .from("moneybird_shopify_invoice_locks")
    .select("shopify_order_id")
    .eq("moneybird_invoice_id", invoiceId)
    .maybeSingle();
  const orderId = String(data?.shopify_order_id ?? "").trim();
  return orderId || null;
}

/** Credit-/correctiefactuur: negatief totaal of afgeleid kenmerk (niet de hoofdfactuur). */
function looksLikeCreditOrCorrectionInvoice(
  invoice: MoneybirdSalesInvoice | null | undefined
): boolean {
  if (!invoice) return false;
  if (isShopifyDerivedInvoiceReference(invoice.reference)) return true;
  const raw =
    (invoice as { total_price_incl_tax?: string | number | null })
      .total_price_incl_tax ?? invoice.price_total;
  const total = parseFloat(String(raw ?? "0"));
  return Number.isFinite(total) && total < 0;
}

/**
 * Bij gedeelde kenmerken (bug: credit behield `shopify:{id}`): verkies echte hoofdfactuur.
 * Volgorde: niet-concept → niet-negatief totaal → oudste id.
 */
function preferMainSalesInvoice(
  invoices: MoneybirdSalesInvoice[]
): MoneybirdSalesInvoice | null {
  if (invoices.length === 0) return null;
  if (invoices.length === 1) return invoices[0] ?? null;
  const ranked = [...invoices].sort((a, b) => {
    const aCredit = looksLikeCreditOrCorrectionInvoice(a) ? 1 : 0;
    const bCredit = looksLikeCreditOrCorrectionInvoice(b) ? 1 : 0;
    if (aCredit !== bCredit) return aCredit - bCredit;
    const aDraft = isDraftMoneybirdInvoice(a) ? 1 : 0;
    const bDraft = isDraftMoneybirdInvoice(b) ? 1 : 0;
    if (aDraft !== bDraft) return aDraft - bDraft;
    return String(a.id).localeCompare(String(b.id));
  });
  return ranked[0] ?? null;
}

/**
 * Zoek hoofdfactuur: lock.invoice_id → shopify:{id} → Klarna/PAY. payment-id als kenmerk
 * → conceptfacturen waarvan de regels het Shopify-ordernummer (#NNNN) bevatten.
 * Lock eerst: find_by_reference kan een concept-credit met hetzelfde kenmerk teruggeven.
 *
 * Extra ordernummer-zoekpad: handmatig gewijzigde Klarna/PAY-kenmerken matchen anders niet.
 */
export async function findShopifyMainInvoice(
  shopifyOrderId: string,
  supabase?: SupabaseClient | null,
  opts?: {
    /**
     * Goedkoop pad voor create: lock + shopify:{id} (+ Klarna/PAY kenmerk).
     * Géén draft-ordernummer-scan (die kan 100+ MB-calls doen en 429'en vóór POST).
     */
    cheap?: boolean;
  }
): Promise<MoneybirdSalesInvoice | null> {
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId) return null;
  const cheap = Boolean(opts?.cheap);

  const sb =
    supabase ??
    (process.env.NEXT_PUBLIC_SUPABASE_URL ? createServerSupabaseClient() : null);
  if (sb) {
    const { data: lockRow } = await sb
      .from("moneybird_shopify_invoice_locks")
      .select("moneybird_invoice_id")
      .eq("shopify_order_id", orderId)
      .maybeSingle();
    const storedId = String(lockRow?.moneybird_invoice_id ?? "").trim();
    if (storedId) {
      try {
        const byId = await fetchSalesInvoiceById(storedId);
        // Lock wijst naar hoofdfactuur; negeer als hij per ongeluk een credit is.
        if (byId && !looksLikeCreditOrCorrectionInvoice(byId)) return byId;
        if (byId) {
          console.warn(
            "[moneybird] lock invoice lijkt credit/correctie — zoek door",
            orderId,
            storedId
          );
        }
      } catch (err) {
        if (isMoneybirdRateLimitError(err)) {
          console.warn(
            "[moneybird] lock-invoice fetch 429 — skip verdere zoektocht",
            orderId,
            storedId
          );
          return null;
        }
        throw err;
      }
    }
  }

  const classic = await findSalesInvoiceByReference(
    shopifyReferenceForOrderId(orderId)
  );
  if (classic?.id && !looksLikeCreditOrCorrectionInvoice(classic)) {
    return classic;
  }

  try {
    const clearing = await fetchShopifyOrderClearingPayment(orderId);
    if (clearing?.paymentId) {
      const byPay = await findSalesInvoiceByReference(clearing.paymentId);
      if (byPay?.id && !looksLikeCreditOrCorrectionInvoice(byPay)) return byPay;
    }
  } catch {
    // ignore — fallback hieronder
  }

  if (cheap) {
    return classic?.id ? classic : null;
  }

  const byOrderNummer = await findDraftInvoiceByShopifyOrderNummer(orderId, sb);
  if (byOrderNummer?.id && !looksLikeCreditOrCorrectionInvoice(byOrderNummer)) {
    // Herstel lock zodat volgende lookups (en cancel) de factuur weer vinden.
    if (sb) {
      try {
        await sb.from("moneybird_shopify_invoice_locks").upsert(
          {
            shopify_order_id: orderId,
            moneybird_invoice_id: String(byOrderNummer.id),
          },
          { onConflict: "shopify_order_id" }
        );
      } catch (lockErr) {
        console.warn(
          "[moneybird] lock herstellen na ordernummer-match mislukt",
          orderId,
          lockErr instanceof Error ? lockErr.message : lockErr
        );
      }
    }
    return byOrderNummer;
  }

  // Laatste redmiddel: credit-achtige hit (beter iets dan niets voor delete/credit-flows).
  return classic?.id ? classic : null;
}

/** Haal #ordernummer (Shopify name) op uit BP of Shopify Admin. */
async function resolveShopifyOrderNummerForLookup(
  shopifyOrderId: string,
  sb: SupabaseClient | null
): Promise<string | null> {
  if (sb) {
    const { data: orderRow } = await sb
      .from("orders")
      .select("order_nummer")
      .eq("order_id", shopifyOrderId)
      .eq("source", "shopify")
      .limit(1)
      .maybeSingle();
    const fromOrder = String(orderRow?.order_nummer ?? "").trim();
    if (fromOrder) return fromOrder.startsWith("#") ? fromOrder : `#${fromOrder}`;

    const { data: resRow } = await sb
      .from("inventory_reservations")
      .select("order_nummer")
      .eq("source", "shopify")
      .eq("external_order_id", shopifyOrderId)
      .limit(1)
      .maybeSingle();
    const fromRes = String(resRow?.order_nummer ?? "").trim();
    if (fromRes) return fromRes.startsWith("#") ? fromRes : `#${fromRes}`;
  }

  try {
    const { fetchShopifyOrderById } = await import("@/lib/shopify-admin");
    const shopify = await fetchShopifyOrderById(shopifyOrderId);
    const name = String(shopify?.name ?? "").trim();
    if (name) return name.startsWith("#") ? name : `#${name}`;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Vind conceptfactuur waarvan regels het Shopify-ordernummer bevatten.
 * Nodig als kenmerk handmatig naar Klarna/PAY-payment-id is gezet.
 */
async function findDraftInvoiceByShopifyOrderNummer(
  shopifyOrderId: string,
  sb: SupabaseClient | null
): Promise<MoneybirdSalesInvoice | null> {
  const orderNummer = await resolveShopifyOrderNummerForLookup(shopifyOrderId, sb);
  if (!orderNummer) return null;
  const needle = orderNummer.startsWith("#") ? orderNummer : `#${orderNummer}`;

  try {
    // Recentste concepten eerst (max 3 pagina's ≈ 300 drafts).
    for (let page = 1; page <= 3; page++) {
      const list = await moneybirdFetch<MoneybirdSalesInvoice[]>(
        `/sales_invoices.json?filter=${encodeURIComponent("state:draft")}&per_page=100&page=${page}`
      );
      if (!Array.isArray(list) || list.length === 0) break;

      for (const inv of list) {
        if (!inv?.id || looksLikeCreditOrCorrectionInvoice(inv)) continue;
        const full = (await fetchSalesInvoiceById(String(inv.id))) ?? inv;
        if (looksLikeCreditOrCorrectionInvoice(full)) continue;
        const blob = (full.details ?? [])
          .map((d) => String(d.description ?? ""))
          .join("\n");
        if (blob.includes(needle)) {
          console.info(
            "[moneybird] hoofdfactuur via ordernummer in regels",
            needle,
            full.id,
            full.reference ?? ""
          );
          return full;
        }
      }
      if (list.length < 100) break;
    }
  } catch (err) {
    console.warn(
      "[moneybird] zoeken op ordernummer mislukt",
      shopifyOrderId,
      err instanceof Error ? err.message : err
    );
  }
  return null;
}

async function findShopifyMainInvoiceWithRetry(
  shopifyOrderId: string,
  supabase: SupabaseClient | null | undefined,
  attempts = 3,
  delayMs = 250,
  opts?: { cheap?: boolean }
): Promise<MoneybirdSalesInvoice | null> {
  for (let i = 0; i < attempts; i++) {
    const found = await findShopifyMainInvoice(shopifyOrderId, supabase, opts);
    if (found) return found;
    if (i < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/**
 * Zet/upgrade kenmerk naar Shopify Payment ID voor Klarna of PAY. (pay.nl).
 * Overige gateways blijven shopify:{orderId}.
 */
export async function ensureClearingPaymentIdAsInvoiceReference(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  invoice?: MoneybirdSalesInvoice | null
): Promise<MoneybirdSalesInvoice | null> {
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId) return invoice ?? null;

  const clearing = await fetchShopifyOrderClearingPayment(orderId);
  if (!clearing?.paymentId) return invoice ?? null;

  // Nooit add/credit/correctie-concepten hernoemen naar het payment-id
  // (dat brak idempotency: volgende update zag de add-ref niet meer → nieuw concept).
  const passedRef = String(invoice?.reference ?? "").trim();
  if (isShopifyDerivedInvoiceReference(passedRef)) {
    return findShopifyMainInvoice(orderId, supabase);
  }

  // Altijd de echte hoofdfactuur (lock), niet wat de laatste sync toevallig terugbracht.
  let main = await findShopifyMainInvoice(orderId, supabase);
  if (!main?.id && invoice?.id && !isShopifyDerivedInvoiceReference(passedRef)) {
    main = invoice;
  }
  if (!main?.id) return null;

  // Lock-id wint: als `invoice` een ander concept is, niet dat kenmerk overschrijven.
  if (invoice?.id && main.id !== invoice.id) {
    console.info(
      "[moneybird] kenmerk-upgrade skip — meegegeven factuur is niet hoofdfactuur",
      invoice.id,
      "hoofd",
      main.id,
      "order",
      orderId
    );
  }

  const full = (await fetchSalesInvoiceById(main.id)) ?? main;
  const current = String(full.reference ?? "").trim();
  if (current === clearing.paymentId) return full;
  if (isShopifyDerivedInvoiceReference(current)) return full;

  const updated = await moneybirdFetch<MoneybirdSalesInvoice>(
    `/sales_invoices/${full.id}.json`,
    {
      method: "PATCH",
      body: JSON.stringify({
        sales_invoice: { reference: clearing.paymentId },
      }),
    }
  );
  console.info(
    "[moneybird] kenmerk → clearing payment-id",
    clearing.gateway,
    full.id,
    current || "(leeg)",
    "→",
    clearing.paymentId,
    "order",
    orderId
  );
  return updated;
}

/** @deprecated gebruik ensureClearingPaymentIdAsInvoiceReference */
export async function ensureKlarnaPaymentIdAsInvoiceReference(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  invoice?: MoneybirdSalesInvoice | null
): Promise<MoneybirdSalesInvoice | null> {
  return ensureClearingPaymentIdAsInvoiceReference(
    supabase,
    shopifyOrderId,
    invoice
  );
}

/** Volledige factuur ophalen (incl. details) — o.a. als webhook-entity incomplete is. */
export async function fetchSalesInvoiceById(
  invoiceId: string
): Promise<MoneybirdSalesInvoice | null> {
  const id = String(invoiceId ?? "").trim();
  if (!id) return null;
  try {
    return await moneybirdFetch<MoneybirdSalesInvoice>(`/sales_invoices/${id}.json`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404")) return null;
    throw err;
  }
}

/**
 * Zoek factuur op Moneybird-id (lang getal) of zichtbaar factuurnummer (bijv. 2026-0805).
 */
export async function findSalesInvoiceByInvoiceNumberOrId(
  raw: string
): Promise<MoneybirdSalesInvoice | null> {
  const q = String(raw ?? "").trim();
  if (!q) return null;

  // Moneybird entity-id's zijn lange digits.
  if (/^\d{10,}$/.test(q)) {
    return fetchSalesInvoiceById(q);
  }

  const invoiceId = q.replace(/^#/, "").trim();
  if (!invoiceId) return null;

  for (const period of ["this_year", "previous_year"] as const) {
    const filter = encodeURIComponent(`invoice_id:${invoiceId},period:${period}`);
    try {
      const list = await moneybirdFetch<MoneybirdSalesInvoice[]>(
        `/sales_invoices.json?filter=${filter}&per_page=10`
      );
      const exact = (list ?? []).find(
        (inv) => String(inv.invoice_id ?? "").trim() === invoiceId
      );
      if (exact?.id) {
        return (await fetchSalesInvoiceById(String(exact.id))) ?? exact;
      }
      if (list?.[0]?.id) {
        return (
          (await fetchSalesInvoiceById(String(list[0].id))) ?? list[0] ?? null
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Moneybird 404")) continue;
      throw err;
    }
  }
  return null;
}

async function findSalesInvoiceByReference(
  reference: string
): Promise<MoneybirdSalesInvoice | null> {
  const enc = encodeURIComponent(reference);
  let fromEndpoint: MoneybirdSalesInvoice | null = null;
  try {
    fromEndpoint = await moneybirdFetch<MoneybirdSalesInvoice>(
      `/sales_invoices/find_by_reference/${enc}.json`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404")) {
      // niet gevonden → lijst-fallback hieronder
    } else if (isMoneybirdRateLimitError(err)) {
      // 429 mag create/update niet blokkeren: behandel als "niet gevonden".
      console.warn(
        "[moneybird] find_by_reference 429 — skip (geen harde fail)",
        reference
      );
      return null;
    } else {
      throw err;
    }
  }

  // Alleen bij kenmerken die kunnen botsen (hoofd `shopify:{id}` of payment-id)
  // lijst raadplegen — find_by_reference geeft max 1 hit.
  const ref = String(reference ?? "").trim();
  const mayCollide =
    /^shopify:\d+$/i.test(ref) ||
    (!!fromEndpoint && looksLikeCreditOrCorrectionInvoice(fromEndpoint));
  if (fromEndpoint && !mayCollide) return fromEndpoint;

  try {
    const filter = encodeURIComponent(`reference:${reference},period:this_year`);
    const list = await moneybirdFetch<MoneybirdSalesInvoice[]>(
      `/sales_invoices.json?filter=${filter}&per_page=25`
    );
    if (!Array.isArray(list) || list.length === 0) return fromEndpoint;
    const exact = list.filter(
      (inv) => String(inv.reference ?? "") === reference
    );
    const pool =
      exact.length > 0
        ? exact
        : fromEndpoint
          ? [fromEndpoint, ...list]
          : list;
    const preferred = preferMainSalesInvoice(pool);
    if (preferred) return preferred;
    return fromEndpoint ?? list[0] ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404") || isMoneybirdRateLimitError(err)) {
      if (isMoneybirdRateLimitError(err)) {
        console.warn(
          "[moneybird] reference-lijst 429 — skip (geen harde fail)",
          reference
        );
      }
      return fromEndpoint;
    }
    if (fromEndpoint) return fromEndpoint;
    throw err;
  }
}

async function findSalesInvoiceByReferenceWithRetry(
  reference: string,
  attempts = 3,
  delayMs = 250
): Promise<MoneybirdSalesInvoice | null> {
  for (let i = 0; i < attempts; i++) {
    const found = await findSalesInvoiceByReference(reference);
    if (found) return found;
    if (i < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

async function acquireMoneybirdShopifyInvoiceLock(
  supabase: SupabaseClient,
  shopifyOrderId: string
): Promise<"acquired" | "existing" | "unavailable"> {
  const { error } = await supabase
    .from("moneybird_shopify_invoice_locks")
    .insert({ shopify_order_id: shopifyOrderId });

  if (!error) return "acquired";
  if (error.code === "23505") return "existing";
  // Tabel ontbreekt / RLS / netwerk: niet behandelen als "bestaat al" (dat skipte create).
  console.error("[moneybird] invoice lock insert error:", error.message);
  return "unavailable";
}

async function releaseMoneybirdShopifyInvoiceLock(
  supabase: SupabaseClient,
  shopifyOrderId: string
): Promise<void> {
  await supabase
    .from("moneybird_shopify_invoice_locks")
    .delete()
    .eq("shopify_order_id", shopifyOrderId);
}

async function storeMoneybirdShopifyInvoiceId(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  moneybirdInvoiceId: string
): Promise<void> {
  await supabase
    .from("moneybird_shopify_invoice_locks")
    .update({ moneybird_invoice_id: moneybirdInvoiceId })
    .eq("shopify_order_id", shopifyOrderId);
}

const UPDATE_LEASE_MS = 45_000;
const UPDATE_LEASE_WAIT_MS = 2_000;
const UPDATE_LEASE_ATTEMPTS = 20;

/**
 * Lease zodat parallelle Shopify-webhooks niet tegelijk factuurregels PATCHen.
 * Zonder lease: twee destroy+replace PATCHes → dubbele regels (Moneybird append).
 */
async function acquireShopifyInvoiceUpdateLease(
  supabase: SupabaseClient,
  shopifyOrderId: string
): Promise<{ token: string } | null> {
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId) return null;

  // Zorg dat er een lock-rij is (ook als create elders al klaar was).
  await supabase.from("moneybird_shopify_invoice_locks").upsert(
    { shopify_order_id: orderId },
    { onConflict: "shopify_order_id", ignoreDuplicates: true }
  );

  for (let attempt = 0; attempt < UPDATE_LEASE_ATTEMPTS; attempt++) {
    const token = randomUUID();
    const until = new Date(Date.now() + UPDATE_LEASE_MS).toISOString();
    const nowIso = new Date().toISOString();

    const { data, error } = await supabase
      .from("moneybird_shopify_invoice_locks")
      .update({
        update_lease_token: token,
        update_lease_until: until,
      })
      .eq("shopify_order_id", orderId)
      .or(`update_lease_until.is.null,update_lease_until.lt."${nowIso}"`)
      .select("shopify_order_id")
      .maybeSingle();

    if (error) {
      // Kolommen nog niet gemigreerd → geen lease, caller doet wel verify/repair.
      if (
        /update_lease_until|update_lease_token|schema cache/i.test(
          error.message
        )
      ) {
        console.warn(
          "[moneybird] update-lease kolommen ontbreken — alleen verify/repair actief"
        );
        return { token: `nomig:${token}` };
      }
      console.error("[moneybird] update-lease claim mislukt:", error.message);
      return { token: `fallback:${token}` };
    }

    if (data?.shopify_order_id) return { token };

    await new Promise((r) => setTimeout(r, UPDATE_LEASE_WAIT_MS));
  }

  console.warn(
    "[moneybird] update-lease timeout — ga door met verify/repair",
    orderId
  );
  return { token: `timeout:${randomUUID()}` };
}

async function releaseShopifyInvoiceUpdateLease(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  token: string
): Promise<void> {
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId || !token || token.startsWith("nomig:") || token.startsWith("fallback:") || token.startsWith("timeout:")) {
    return;
  }
  await supabase
    .from("moneybird_shopify_invoice_locks")
    .update({ update_lease_token: null, update_lease_until: null })
    .eq("shopify_order_id", orderId)
    .eq("update_lease_token", token);
}

/** True als er roughly ≥2× zoveel regels staan als gewenst (klassieke race-dubbeling). */
function invoiceDetailsLookDuplicated(
  existing: MoneybirdSalesInvoiceDetail[] | null | undefined,
  desired: MoneybirdInvoiceDetailPayload[]
): boolean {
  const actual = (existing ?? []).filter((d) =>
    String(d.description ?? "").trim()
  );
  const want = desired.length;
  if (want <= 0) return false;
  if (actual.length >= want * 2) return true;
  return false;
}

/** Strip ordertoevoegingen zodat Shopify-regelnamen matchen met Moneybird-omschrijvingen. */
function invoiceDescriptionBase(description: string): string {
  return String(description ?? "")
    .replace(/\s*\|\s*Framenummer:.*$/i, "")
    .replace(/\s*\(#\d+\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Shopify-regels die op de factuur ontbreken (naam-match).
 * Vangt o.a. #6405: voorrekje stond in Shopify/snapshot maar niet op de Moneybird-factuur,
 * terwijl latere webhooks als "paymentOnly" werden overgeslagen.
 */
function shopifyLinesMissingFromInvoice(
  order: ShopifyOrder,
  invoiceDetails: Array<{ description?: string | null }> | null | undefined
): string[] {
  const present = new Set(
    (invoiceDetails ?? [])
      .map((d) => invoiceDescriptionBase(String(d.description ?? "")))
      .filter(Boolean)
  );
  const missing: string[] = [];
  for (const li of order.line_items ?? []) {
    const qty = effectiveShopifyLineQuantity(li);
    if (qty <= 0) continue;
    const name = String(li.name ?? "").trim();
    if (!name) continue;
    const key = invoiceDescriptionBase(name);
    if (!key) continue;
    if (present.has(key)) continue;
    // Losse vrije-tekst "voorrekje" dekt "Voorrekje voor Fatbikes" niet — terecht missing.
    missing.push(name);
  }
  return missing;
}

/**
 * Vervang alle factuurregels atomisch t.o.v. de huidige GET.
 * Na PATCH: controleer op verdubbeling (race) en herstel één keer.
 */
async function replaceMoneybirdInvoiceDetails(params: {
  invoiceId: string;
  contactId?: string;
  reference?: string;
  details: MoneybirdInvoiceDetailPayload[];
  /** Zet Moneybird contact-snapshot op de factuur opnieuw (naam/adres). */
  updateContact?: boolean;
}): Promise<MoneybirdSalesInvoice> {
  const invoiceId = String(params.invoiceId ?? "").trim();
  const details = params.details;

  const patchOnce = async (from: MoneybirdSalesInvoice) => {
    const destroyOld = (from.details ?? [])
      .filter((d) => d.id)
      .map((d) => ({ id: d.id, _destroy: "1" as const }));
    const salesInvoice: Record<string, unknown> = {
      details_attributes: [...destroyOld, ...details],
    };
    if (params.contactId) salesInvoice.contact_id = params.contactId;
    if (params.reference != null) salesInvoice.reference = params.reference;
    if (params.updateContact) salesInvoice.update_contact = true;
    return moneybirdFetch<MoneybirdSalesInvoice>(
      `/sales_invoices/${invoiceId}.json`,
      {
        method: "PATCH",
        body: JSON.stringify({ sales_invoice: salesInvoice }),
      }
    );
  };

  const freshBefore =
    (await fetchSalesInvoiceById(invoiceId)) ??
    ({ id: invoiceId, details: [] } as MoneybirdSalesInvoice);
  let updated = await patchOnce(freshBefore);

  const after = (await fetchSalesInvoiceById(invoiceId)) ?? updated;
  const tooMany =
    invoiceDetailsLookDuplicated(after.details, details) ||
    ((after.details?.length ?? 0) > details.length &&
      !invoiceDetailsUnchanged(after.details, details));
  const tooFew = (after.details?.length ?? 0) < details.length;

  if (tooMany || tooFew) {
    console.warn(
      tooFew
        ? "[moneybird] te weinig factuurregels na PATCH — herstel"
        : "[moneybird] dubbele/teveel factuurregels na PATCH — herstel",
      invoiceId,
      `had=${after.details?.length ?? 0}`,
      `want=${details.length}`
    );
    updated = await patchOnce(after);
  }

  return updated;
}

/**
 * Verifieert Moneybird-Signature header (HMAC-SHA256 over `{t}.{rawBody}`).
 * Als geen secret is geconfigureerd: skip (dev), return true.
 */
export function verifyMoneybirdWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined
): boolean {
  const secret = process.env.MONEYBIRD_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.warn("[moneybird] MONEYBIRD_WEBHOOK_SECRET ontbreekt — signature check overgeslagen.");
    return true;
  }
  if (!signatureHeader) return false;

  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestamp: string | null = null;
  const v1Digests: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === "t") timestamp = value;
    if (key === "v1") v1Digests.push(value);
  }
  if (!timestamp || v1Digests.length === 0) return false;

  const tsNum = parseInt(timestamp, 10);
  if (!Number.isFinite(tsNum)) return false;
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - tsNum);
  if (ageSec > 5 * 60) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");

  for (const digest of v1Digests) {
    const got = Buffer.from(digest, "utf8");
    if (got.length === expectedBuf.length && timingSafeEqual(got, expectedBuf)) {
      return true;
    }
  }
  return false;
}

async function findContactByEmail(email: string): Promise<MoneybirdContact | null> {
  const q = encodeURIComponent(email.trim());
  const list = await moneybirdFetch<MoneybirdContact[]>(`/contacts.json?query=${q}&per_page=10`);
  if (!Array.isArray(list) || list.length === 0) return null;
  const needle = email.trim().toLowerCase();
  const exact = list.find((c) => String(c.email ?? "").trim().toLowerCase() === needle);
  return exact ?? list[0] ?? null;
}

function toContactSuggestion(contact: MoneybirdContact): MoneybirdContactSuggestion | null {
  if (!contact.id) return null;
  const email = String(contact.email ?? "").trim().toLowerCase();
  const displayName = moneybirdContactDisplayName(contact);
  // E-mail of naam nodig om nuttig te zijn in het orderformulier
  if (!email && (!displayName || displayName === "Onbekende klant")) return null;
  return {
    id: String(contact.id),
    email,
    displayName,
    firstname: String(contact.firstname ?? "").trim(),
    lastname: String(contact.lastname ?? "").trim(),
    companyName: String(contact.company_name ?? "").trim(),
    phone: String(contact.phone ?? "").trim(),
    address1: String(contact.address1 ?? "").trim(),
    zipcode: String(contact.zipcode ?? "").trim(),
    city: String(contact.city ?? "").trim(),
    source: "moneybird",
  };
}

function contactMatchesQuery(
  suggestion: MoneybirdContactSuggestion,
  q: string
): "prefix" | "includes" | null {
  const email = suggestion.email;
  const first = suggestion.firstname.toLowerCase();
  const last = suggestion.lastname.toLowerCase();
  const company = suggestion.companyName.toLowerCase();
  const display = suggestion.displayName.toLowerCase();
  const fullName = [first, last].filter(Boolean).join(" ");

  if (
    (email && email.startsWith(q)) ||
    first.startsWith(q) ||
    last.startsWith(q) ||
    company.startsWith(q) ||
    display.startsWith(q) ||
    fullName.startsWith(q)
  ) {
    return "prefix";
  }
  if (
    (email && email.includes(q)) ||
    first.includes(q) ||
    last.includes(q) ||
    company.includes(q) ||
    display.includes(q) ||
    fullName.includes(q)
  ) {
    return "includes";
  }
  return null;
}

/**
 * Zoek Moneybird-contacten op e-mail, voornaam, achternaam of bedrijfsnaam.
 * Moneybird `query` is breed; we ranken zelf op prefix vs substring.
 */
export async function searchMoneybirdContactsByEmailPrefix(
  query: string,
  options?: { limit?: number }
): Promise<MoneybirdContactSuggestion[]> {
  if (!isMoneybirdConfigured()) return [];
  const q = String(query ?? "").trim().toLowerCase();
  if (q.length < 2) return [];
  const limit = Math.min(20, Math.max(1, Math.floor(options?.limit ?? 10)));

  const list = await moneybirdFetch<MoneybirdContact[]>(
    `/contacts.json?query=${encodeURIComponent(q)}&per_page=25`
  );
  if (!Array.isArray(list) || list.length === 0) return [];

  const prefixHits: MoneybirdContactSuggestion[] = [];
  const otherHits: MoneybirdContactSuggestion[] = [];
  const seen = new Set<string>();

  for (const contact of list) {
    const suggestion = toContactSuggestion(contact);
    if (!suggestion || seen.has(suggestion.id)) continue;
    seen.add(suggestion.id);
    const match = contactMatchesQuery(suggestion, q);
    if (match === "prefix") prefixHits.push(suggestion);
    else if (match === "includes") otherHits.push(suggestion);
  }

  return [...prefixHits, ...otherHits].slice(0, limit);
}

/** Lijst/zoek Moneybird-contacten (pagina). Incl. contacten zonder e-mail. */
export async function listMoneybirdContacts(options?: {
  query?: string;
  page?: number;
  perPage?: number;
}): Promise<MoneybirdContact[]> {
  if (!isMoneybirdConfigured()) return [];
  const page = Math.max(1, Math.floor(options?.page ?? 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(options?.perPage ?? 50)));
  const q = String(options?.query ?? "").trim();
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage),
  });
  if (q) params.set("query", q);
  const list = await moneybirdFetch<MoneybirdContact[]>(
    `/contacts.json?${params.toString()}`
  );
  return Array.isArray(list) ? list : [];
}

export async function getMoneybirdContactById(
  contactId: string
): Promise<MoneybirdContact | null> {
  if (!isMoneybirdConfigured()) return null;
  const id = String(contactId ?? "").trim();
  if (!id) return null;
  try {
    return await moneybirdFetch<MoneybirdContact>(`/contacts/${id}.json`);
  } catch {
    return null;
  }
}

/** Exacte e-mailmatch in Moneybird (of null). */
export async function findMoneybirdContactByEmail(
  email: string
): Promise<MoneybirdContact | null> {
  if (!isMoneybirdConfigured()) return null;
  const needle = String(email ?? "").trim().toLowerCase();
  if (!needle) return null;
  return findContactByEmail(needle);
}

async function createContact(input: {
  email: string;
  firstname?: string;
  lastname?: string;
  phone?: string;
  address1?: string;
  zipcode?: string;
  city?: string;
  country?: string;
}): Promise<MoneybirdContact> {
  const payload = {
    contact: {
      email: input.email,
      firstname: input.firstname ?? "",
      lastname: input.lastname ?? "",
      phone: input.phone ?? "",
      address1: input.address1 ?? "",
      zipcode: input.zipcode ?? "",
      city: input.city ?? "",
      country: input.country ?? "NL",
      send_invoices_to_email: input.email,
    },
  };
  return moneybirdFetch<MoneybirdContact>("/contacts.json", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

async function updateContact(
  contactId: string,
  input: {
    email?: string;
    firstname?: string;
    lastname?: string;
    phone?: string;
    address1?: string;
    zipcode?: string;
    city?: string;
    country?: string;
  }
): Promise<MoneybirdContact> {
  const id = String(contactId ?? "").trim();
  if (!id) throw new Error("contactId is verplicht.");
  const contact: Record<string, string> = {};
  if (input.email != null) {
    contact.email = input.email;
    contact.send_invoices_to_email = input.email;
  }
  if (input.firstname != null) contact.firstname = input.firstname;
  if (input.lastname != null) contact.lastname = input.lastname;
  if (input.phone != null) contact.phone = input.phone;
  if (input.address1 != null) contact.address1 = input.address1;
  if (input.zipcode != null) contact.zipcode = input.zipcode;
  if (input.city != null) contact.city = input.city;
  if (input.country != null) contact.country = input.country;

  return moneybirdFetch<MoneybirdContact>(`/contacts/${id}.json`, {
    method: "PATCH",
    body: JSON.stringify({ contact }),
  });
}

/** Zoek of maak Moneybird-klant; bestaande klant wordt bijgewerkt met formuliervelden. */
async function findOrUpsertReparatieContact(
  input: ReparatieInvoiceContactInput
): Promise<MoneybirdContact> {
  const email =
    String(input.email ?? "").trim().toLowerCase() || "onbekend@koopjefatbike.nl";
  const payload = {
    email,
    firstname: String(input.firstname ?? "").trim(),
    lastname: String(input.lastname ?? "").trim() || "Klant",
    phone: String(input.phone ?? "").trim(),
    address1: String(input.address1 ?? "").trim(),
    zipcode: String(input.zipcode ?? "").trim(),
    city: String(input.city ?? "").trim(),
    country: "NL",
  };

  const existing = await findContactByEmail(email);
  if (!existing?.id) {
    return createContact(payload);
  }

  try {
    return await updateContact(existing.id, payload);
  } catch (err) {
    console.warn(
      "[moneybird] contact bijwerken mislukt, gebruik bestaande klant:",
      err instanceof Error ? err.message : err
    );
    return existing;
  }
}

export async function findOrCreateContactForShopifyOrder(
  order: ShopifyOrder
): Promise<MoneybirdContact> {
  const email =
    String(order.email ?? order.contact_email ?? order.customer?.email ?? "")
      .trim()
      .toLowerCase() || "onbekend@koopjefatbike.nl";

  const existing = await findContactByEmail(email);
  if (existing) return existing;

  const shipping = order.shipping_address ?? order.billing_address;
  return createContact({
    email,
    firstname: String(order.customer?.first_name ?? "").trim(),
    lastname: String(order.customer?.last_name ?? "").trim() || "Klant",
    phone: String(order.phone ?? order.customer?.phone ?? shipping?.phone ?? "").trim(),
    address1: String(shipping?.address1 ?? "").trim(),
    zipcode: String(shipping?.zip ?? "").trim(),
    city: String(shipping?.city ?? "").trim(),
    country: "NL",
  });
}

function unitPriceExclApprox(
  price: string | number | null | undefined,
  vatMultiplier = 1.21
): string {
  const n =
    typeof price === "string" ? parseFloat(price) : Number(price ?? 0);
  if (!Number.isFinite(n) || n < 0) return "0.00";
  // Shopify-prijzen zijn typisch incl. BTW; Moneybird-regelprijs is excl.
  const mul = vatMultiplier > 1 ? vatMultiplier : 1.21;
  const excl = n / mul;
  return excl.toFixed(2);
}

function parseMoneyAmount(value: string | number | null | undefined): number {
  const raw = String(value ?? "").trim().replace(",", ".");
  if (!raw) return NaN;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : NaN;
}

function lineItemNetTotalIncl(li: ShopifyLineItem): number {
  const price = parseMoneyAmount(li.price);
  const qty = effectiveShopifyLineQuantity(li);
  if (qty <= 0 || !Number.isFinite(price)) return 0;
  let total = price * qty;
  const discount = parseMoneyAmount(li.total_discount);
  if (Number.isFinite(discount)) total -= discount;
  for (const allocation of li.discount_allocations ?? []) {
    const amt = parseMoneyAmount(allocation.amount);
    if (Number.isFinite(amt)) total -= amt;
  }
  return Math.max(0, total);
}

function lineItemUnitPriceIncl(li: ShopifyLineItem): number {
  const qty = effectiveShopifyLineQuantity(li);
  if (qty <= 0) return 0;
  return lineItemNetTotalIncl(li) / qty;
}

function shippingLineNetTotalIncl(line: ShopifyShippingLine): number {
  const discounted = parseMoneyAmount(line.discounted_price);
  if (Number.isFinite(discounted)) return Math.max(0, discounted);
  const price = parseMoneyAmount(line.price);
  return Number.isFinite(price) ? Math.max(0, price) : 0;
}

function moneybirdNinePercentTaxRateId(): string {
  return (
    process.env.MONEYBIRD_TAX_RATE_ID_9?.trim() ||
    process.env.MONEYBIRD_TAX_RATE_ID_LOW?.trim() ||
    ""
  );
}

/** Incl.-factor voor een Moneybird tax_rate_id (9% of standaard 21%). */
function vatMultiplierForTaxRateId(taxRateId: string): number {
  const nine = moneybirdNinePercentTaxRateId();
  if (nine && taxRateId === nine) return 1.09;
  return 1.21;
}

/**
 * Zelfde BTW-keuze als product-sync: gereduceerd (rijklaar e.d.) → 9%, anders 21%.
 * Factuurregels kunnen per regel een ander tarief hebben.
 */
function resolveInvoiceTaxForTitle(title: string): {
  taxRateId: string;
  vatMultiplier: number;
} {
  const defaultId = process.env.MONEYBIRD_TAX_RATE_ID!.trim();
  const taxRateId = moneybirdTaxRateIdForProductTitle(title) || defaultId;
  return {
    taxRateId,
    vatMultiplier: vatMultiplierForTaxRateId(taxRateId),
  };
}

function invoiceDetailLineTotalIncl(detail: MoneybirdInvoiceDetailPayload): number {
  const excl = (parseFloat(detail.price) || 0) * (parseFloat(detail.amount) || 0);
  return excl * vatMultiplierForTaxRateId(detail.tax_rate_id);
}

/** Ordertotaal incl. BTW — current_total_price (na edit), anders total_price, anders som. */
export function shopifyOrderBillableTotalIncl(order: ShopifyOrder): number {
  const fromCurrent = parseMoneyAmount(order.current_total_price);
  const fromTotal = parseMoneyAmount(order.total_price);
  const lineSum = (order.line_items ?? []).reduce(
    (sum, li) => sum + lineItemNetTotalIncl(li),
    0
  );
  const shippingSum = (order.shipping_lines ?? []).reduce(
    (sum, sl) => sum + shippingLineNetTotalIncl(sl),
    0
  );

  if (Number.isFinite(fromCurrent)) return Math.max(0, fromCurrent);
  if (Number.isFinite(fromTotal)) return Math.max(0, fromTotal);
  return lineSum + shippingSum;
}

function isZeroInvoiceTotal(totalIncl: number): boolean {
  return !Number.isFinite(totalIncl) || totalIncl < 0.01;
}

type MoneybirdInvoiceDetailPayload = {
  description: string;
  price: string;
  amount: string;
  tax_rate_id: string;
  ledger_account_id: string;
  product_id?: string;
};

/**
 * Factuurregels voor een subset van Shopify-regels (snapshot qty).
 * Geen verzending / geen ordertotaal-reconciliatie — voor add/credit deel-facturen.
 */
export async function buildInvoiceDetailsFromLineSnapshots(
  order: ShopifyOrder,
  snapshots: ShopifyLineSnapshot[]
): Promise<MoneybirdInvoiceDetailPayload[] | null> {
  return buildInvoiceDetailsInternal(order, {
    mode: "snapshots",
    snapshots,
  });
}

async function buildInvoiceDetailsFromShopifyOrder(
  order: ShopifyOrder
): Promise<MoneybirdInvoiceDetailPayload[] | null> {
  return buildInvoiceDetailsInternal(order, { mode: "full" });
}

async function buildInvoiceDetailsInternal(
  order: ShopifyOrder,
  opts: { mode: "full" } | { mode: "snapshots"; snapshots: ShopifyLineSnapshot[] }
): Promise<MoneybirdInvoiceDetailPayload[] | null> {
  const shopifyOrderId = String(order.id ?? "").trim();
  const taxRateId21 = process.env.MONEYBIRD_TAX_RATE_ID!.trim();
  const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
  const orderName = String(order.name ?? shopifyOrderId).trim();

  const details: MoneybirdInvoiceDetailPayload[] = [];
  const mbProductIdByShopifyProduct = new Map<string, string | null>();

  async function moneybirdProductIdForShopifyProduct(
    shopifyProductId: string | number | null | undefined
  ): Promise<string | undefined> {
    const key = String(shopifyProductId ?? "").trim();
    if (!key || key === "0") return undefined;
    if (mbProductIdByShopifyProduct.has(key)) {
      return mbProductIdByShopifyProduct.get(key) || undefined;
    }
    try {
      const mb = await findProductByIdentifier(shopifyProductIdentifier(key));
      const id = mb?.id ? String(mb.id) : null;
      mbProductIdByShopifyProduct.set(key, id);
      return id || undefined;
    } catch {
      mbProductIdByShopifyProduct.set(key, null);
      return undefined;
    }
  }

  async function pushLineItemDetail(
    li: ShopifyLineItem,
    qtyOverride?: number
  ): Promise<void> {
    const description = String(li.name ?? "").trim();
    if (!description) return;
    const qty =
      qtyOverride != null
        ? Math.max(0, Math.round(qtyOverride))
        : effectiveShopifyLineQuantity(li);
    if (qty <= 0) return;
    const synthetic: ShopifyLineItem =
      qtyOverride != null
        ? { ...li, quantity: qty, current_quantity: qty }
        : li;
    const unitIncl = lineItemUnitPriceIncl(synthetic);
    // €0-regels wél meenemen (naleveren/garantie) — negatief nooit.
    if (!(unitIncl >= 0) || !Number.isFinite(unitIncl)) return;
    const amount = Math.max(1, qty);
    const productId = await moneybirdProductIdForShopifyProduct(li.product_id);
    const { taxRateId, vatMultiplier } = resolveInvoiceTaxForTitle(description);
    if (
      isMoneybirdReducedVatProductTitle(description) &&
      !moneybirdNinePercentTaxRateId()
    ) {
      console.warn(
        "[moneybird] factuurregel 9%-product zonder MONEYBIRD_TAX_RATE_ID_9 — valt terug op 21%:",
        description
      );
    }
    details.push({
      description: `${description} (${orderName})`,
      price: unitPriceExclApprox(unitIncl, vatMultiplier),
      amount: String(amount),
      tax_rate_id: taxRateId,
      ledger_account_id: ledgerAccountId,
      ...(productId ? { product_id: productId } : {}),
    });
  }

  // Prefetch Moneybird product-ids parallel (niet N× sequentieel).
  const productIdsToPrefetch = new Set<string>();
  if (opts.mode === "snapshots") {
    const byIdPrefetch = new Map(
      (order.line_items ?? []).map((li) => [String(li.id ?? "").trim(), li])
    );
    for (const snap of opts.snapshots) {
      const li = byIdPrefetch.get(snap.id);
      const pid = String(li?.product_id ?? "").trim();
      if (pid && pid !== "0") productIdsToPrefetch.add(pid);
    }
  } else {
    for (const li of order.line_items ?? []) {
      const pid = String(li.product_id ?? "").trim();
      if (pid && pid !== "0") productIdsToPrefetch.add(pid);
    }
  }
  await Promise.all(
    Array.from(productIdsToPrefetch).map((pid) =>
      moneybirdProductIdForShopifyProduct(pid)
    )
  );

  if (opts.mode === "snapshots") {
    const byId = new Map(
      (order.line_items ?? []).map((li) => [String(li.id ?? "").trim(), li])
    );
    for (const snap of opts.snapshots) {
      if (snap.qty <= 0) continue;
      const li = byId.get(snap.id);
      if (li) {
        await pushLineItemDetail(li, snap.qty);
        continue;
      }
      // Fallback: snapshot zonder matchende line item (zeldzaam).
      const description = String(snap.name ?? "").trim();
      if (!description || snap.unitPrice < 0.01) continue;
      const { taxRateId, vatMultiplier } = resolveInvoiceTaxForTitle(description);
      details.push({
        description: `${description} (${orderName})`,
        price: unitPriceExclApprox(snap.unitPrice, vatMultiplier),
        amount: String(Math.max(1, Math.round(snap.qty))),
        tax_rate_id: taxRateId,
        ledger_account_id: ledgerAccountId,
      });
    }
    return details.length > 0 ? details : null;
  }

  // Netto na order-edit + gedeeltelijke refunds (anders blijft draft na refund vol).
  for (const li of netShopifyLineItemsForInventory(order)) {
    await pushLineItemDetail(li);
  }

  for (const sl of order.shipping_lines ?? []) {
    const shippingIncl = shippingLineNetTotalIncl(sl);
    if (shippingIncl < 0.01) continue;
    const title = String(sl.title ?? "Verzendkosten").trim() || "Verzendkosten";
    details.push({
      description: `${title} (${orderName})`,
      price: unitPriceExclApprox(shippingIncl, 1.21),
      amount: "1",
      tax_rate_id: taxRateId21,
      ledger_account_id: ledgerAccountId,
    });
  }

  if (details.length === 0) return null;

  const targetIncl = shopifyOrderBillableTotalIncl(order);
  if (targetIncl >= 0.01) {
    const builtIncl = details.reduce((sum, d) => sum + invoiceDetailLineTotalIncl(d), 0);
    const diffIncl = Math.round((builtIncl - targetIncl) * 100) / 100;
    // Restbedrag op standaard 21% (geen productregel).
    if (diffIncl > 0.01) {
      details.push({
        description: `Korting (${orderName})`,
        price: (-diffIncl / 1.21).toFixed(2),
        amount: "1",
        tax_rate_id: taxRateId21,
        ledger_account_id: ledgerAccountId,
      });
    } else if (diffIncl < -0.01) {
      details.push({
        description: `Aanpassing (${orderName})`,
        price: (-diffIncl / 1.21).toFixed(2),
        amount: "1",
        tax_rate_id: taxRateId21,
        ledger_account_id: ledgerAccountId,
      });
    }
  }

  // €0-orders (naleveren/garantie) mogen een conceptfactuur met €0-regels houden.
  return details;
}

export function isDraftMoneybirdInvoice(invoice: MoneybirdSalesInvoice): boolean {
  return String(invoice.state ?? "").toLowerCase() === "draft";
}

/** Hoofdfactuur mag in-place bijgewerkt: concept, of verzonden zolang (Shopify) onbetaald. */
function canUpdateShopifyMainInvoiceInPlace(
  invoice: MoneybirdSalesInvoice,
  shopifyUnpaid: boolean
): boolean {
  if (isDraftMoneybirdInvoice(invoice)) return true;
  if (!shopifyUnpaid) return false;
  const state = String(invoice.state ?? "").toLowerCase();
  // Betaald/oninvorderbaar: niet meer wijzigen (koppeling betaling).
  if (state === "paid" || state === "uncollectible") return false;
  return true;
}

/** Shopify-order e-mail voor factuurverzending (leeg = Moneybird contact-default). */
function shopifyOrderInvoiceEmail(order: ShopifyOrder): string | null {
  const raw = String(
    order.email ?? order.contact_email ?? order.customer?.email ?? ""
  )
    .trim()
    .toLowerCase();
  if (!raw || !raw.includes("@") || raw === "onbekend@koopjefatbike.nl") {
    return null;
  }
  return raw;
}

/**
 * Mag de conceptfactuur automatisch definitief worden (draft → open)?
 * - niet geannuleerd
 * - fulfillment_status === fulfilled
 * - totaal &lt; AUTO_FINALIZE_INVOICE_BELOW_EUR (incl. €0)
 *
 * €0: wel definitief maken, maar zonder klantmail (Manual).
 * &gt;0: e-mail naar klant.
 */
export function shouldAutoSendShopifyInvoice(order: ShopifyOrder): boolean {
  if (order.cancelled_at) return false;
  const fulfillment = String(order.fulfillment_status ?? "").toLowerCase();
  if (fulfillment !== "fulfilled") return false;
  const totalIncl = shopifyOrderBillableTotalIncl(order);
  if (totalIncl < 0) return false;
  return totalIncl < AUTO_FINALIZE_INVOICE_BELOW_EUR;
}

/** €0-facturen: Manual (CRM/voorraad), geen klantmail. */
export function shouldSendShopifyInvoiceWithoutCustomerEmail(
  order: ShopifyOrder
): boolean {
  return isZeroInvoiceTotal(shopifyOrderBillableTotalIncl(order));
}

/**
 * Download de PDF van een Moneybird-factuur (volgt redirect van download_pdf).
 * @see https://developer.moneybird.com/api/sales_invoices/#get_sales_invoices_id_download_pdf
 */
export async function downloadSalesInvoicePdf(invoiceId: string): Promise<Buffer> {
  const id = String(invoiceId ?? "").trim();
  if (!id) throw new Error("invoiceId ontbreekt.");

  const url = `${MONEYBIRD_API_BASE}/${adminId()}/sales_invoices/${id}/download_pdf`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiToken()}`,
      Accept: "application/pdf,*/*",
    },
    redirect: "follow",
    cache: "no-store",
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`Moneybird PDF download mislukt (${res.status}): ${detail}`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) {
    throw new Error("Moneybird PDF download gaf een leeg bestand.");
  }
  return buf;
}

export type MoneybirdInvoiceDeliveryMethod = "Email" | "Manual";

/**
 * Maak een Moneybird-factuur definitief (draft → open).
 * - Email: naar klant
 * - Manual: geen klantmail (wel in administratie/CRM + voorraadaftrek)
 * @see https://developer.moneybird.com/api/sales_invoices/#patch_sales_invoices_id_send_invoice
 */
export async function sendSalesInvoice(
  invoiceId: string,
  options?: {
    deliveryMethod?: MoneybirdInvoiceDeliveryMethod;
    emailAddress?: string | null;
    /** Default true: reservering → echte aftrek na verzenden. */
    deductInventory?: boolean;
  }
): Promise<MoneybirdSalesInvoice> {
  const id = String(invoiceId ?? "").trim();
  if (!id) throw new Error("invoiceId ontbreekt.");

  const deliveryMethod: MoneybirdInvoiceDeliveryMethod =
    options?.deliveryMethod === "Manual" ? "Manual" : "Email";
  const salesInvoiceSending: Record<string, string> = {
    delivery_method: deliveryMethod,
  };
  if (deliveryMethod === "Email") {
    const email = String(options?.emailAddress ?? "").trim();
    if (email.includes("@")) {
      salesInvoiceSending.email_address = email;
    }
  }

  const sent = await moneybirdFetch<MoneybirdSalesInvoice>(
    `/sales_invoices/${id}/send_invoice.json`,
    {
      method: "PATCH",
      body: JSON.stringify({ sales_invoice_sending: salesInvoiceSending }),
    }
  );

  // Niet alleen op Moneybird-webhook vertrouwen (≥€490 mist die vaak) —
  // reservering → echte aftrek direct na verzenden.
  if (options?.deductInventory !== false) {
    try {
      const { createServerSupabaseClient } = await import("@/lib/supabase");
      const { deductInventoryForMoneybirdInvoice } = await import(
        "@/lib/inventory"
      );
      const sb = createServerSupabaseClient();
      const full = (await fetchSalesInvoiceById(sent.id ?? id)) ?? sent;
      const result = await deductInventoryForMoneybirdInvoice(sb, full);
      console.info(
        "[moneybird] voorraad na verzenden",
        full.id,
        deliveryMethod,
        result.deducted ? "afgeschreven" : result.skippedReason ?? "skip"
      );
    } catch (invErr) {
      console.error(
        "[moneybird] voorraad na verzenden mislukt:",
        invErr instanceof Error ? invErr.message : invErr
      );
    }
  }

  return sent;
}

/** Verstuur factuur per e-mail (draft → open). */
export async function sendSalesInvoiceByEmail(
  invoiceId: string,
  options?: { emailAddress?: string | null; deductInventory?: boolean }
): Promise<MoneybirdSalesInvoice> {
  return sendSalesInvoice(invoiceId, {
    deliveryMethod: "Email",
    emailAddress: options?.emailAddress,
    deductInventory: options?.deductInventory,
  });
}

/**
 * Markeer factuur als verzonden zonder klantmail (draft → open).
 * Gebruikt voor o.a. €0 garantie/naleveren: wel CRM + voorraad, geen mail.
 */
export async function sendSalesInvoiceManually(
  invoiceId: string,
  options?: { deductInventory?: boolean }
): Promise<MoneybirdSalesInvoice> {
  return sendSalesInvoice(invoiceId, {
    deliveryMethod: "Manual",
    deductInventory: options?.deductInventory,
  });
}

/**
 * Creditfactuur: altijd Manual (geen klantmail). Alleen bij betaalde order.
 * Voorraad is al gereversed bij credit-create — geen 2e aftrek hier.
 */
async function finalizeCreditInvoiceManually(
  invoice: MoneybirdSalesInvoice | null | undefined
): Promise<MoneybirdSalesInvoice | null> {
  if (!invoice?.id) return invoice ?? null;
  const full = (await fetchSalesInvoiceById(String(invoice.id))) ?? invoice;
  if (!isDraftMoneybirdInvoice(full)) return full;
  try {
    const sent = await sendSalesInvoiceManually(String(full.id), {
      deductInventory: false,
    });
    console.info(
      "[moneybird] credit Manual verzonden",
      sent.id ?? full.id,
      full.reference ?? ""
    );
    return sent;
  } catch (err) {
    console.error(
      "[moneybird] credit Manual verzenden mislukt",
      full.id,
      full.reference ?? "",
      err instanceof Error ? err.message : err
    );
    return full;
  }
}

/**
 * Na create/update: fulfilled + totaal &lt; €490 → concept definitief maken (idempotent).
 * €0: Manual (geen klantmail). Overig: Email.
 */
export async function maybeSendSalesInvoiceAfterShopifyFulfillment(
  supabase: SupabaseClient,
  order: ShopifyOrder
): Promise<{
  sent: boolean;
  skipped?: string;
  invoiceId?: string;
  deliveryMethod?: MoneybirdInvoiceDeliveryMethod;
}> {
  if (!isMoneybirdConfigured()) {
    return { sent: false, skipped: "not_configured" };
  }
  if (!shouldAutoSendShopifyInvoice(order)) {
    return { sent: false, skipped: "not_eligible" };
  }

  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) {
    return { sent: false, skipped: "missing_order_id" };
  }

  let invoice = await findShopifyMainInvoice(shopifyOrderId, supabase);

  // Edge case: create miste eerder, order is nu al fulfilled.
  if (!invoice?.id) {
    console.info(
      "[moneybird] fulfilled <490 zonder factuur — create alsnog",
      shopifyOrderId
    );
    invoice = await createSalesInvoiceFromShopifyOrder(supabase, order);
  }
  if (!invoice?.id) {
    return { sent: false, skipped: "no_invoice" };
  }

  const full = (await fetchSalesInvoiceById(invoice.id)) ?? invoice;
  if (!isDraftMoneybirdInvoice(full)) {
    console.info(
      "[moneybird] auto-send skip — factuur niet meer concept",
      full.id,
      full.state ?? "?"
    );
    return {
      sent: false,
      skipped: `state_${String(full.state ?? "unknown").toLowerCase()}`,
      invoiceId: full.id,
    };
  }

  const deliveryMethod: MoneybirdInvoiceDeliveryMethod =
    shouldSendShopifyInvoiceWithoutCustomerEmail(order) ? "Manual" : "Email";

  try {
    const sent = await sendSalesInvoice(full.id, {
      deliveryMethod,
      emailAddress:
        deliveryMethod === "Email" ? shopifyOrderInvoiceEmail(order) : null,
    });
    console.info(
      deliveryMethod === "Manual"
        ? "[moneybird] factuur auto-definitief zonder klantmail (fulfilled €0)"
        : "[moneybird] factuur auto-verzonden (fulfilled <€490)",
      sent.id ?? full.id,
      full.reference ?? shopifyOrderId,
      `€${shopifyOrderBillableTotalIncl(order).toFixed(2)}`,
      deliveryMethod
    );
    return {
      sent: true,
      invoiceId: sent.id ?? full.id,
      deliveryMethod,
    };
  } catch (err) {
    console.error(
      "[moneybird] auto-send mislukt",
      full.id,
      full.reference ?? shopifyOrderId,
      err instanceof Error ? err.message : err
    );
    return { sent: false, skipped: "send_failed", invoiceId: full.id };
  }
}

/** Vergelijkbare factuurregels (om irrelevante Shopify-pings te skippen). */
function invoiceDetailsFingerprint(
  details: Array<{
    description?: string | null;
    amount?: string | null;
    price?: string | null;
  }>
): string {
  const rows = details
    .map((d) => ({
      description: String(d.description ?? "").trim(),
      amount: String(Math.max(0, Math.floor(parseFloat(String(d.amount ?? "0")) || 0))),
      price: (parseFloat(String(d.price ?? "0")) || 0).toFixed(2),
    }))
    .filter((d) => d.description.length > 0)
    .sort((a, b) =>
      a.description.localeCompare(b.description) ||
      a.amount.localeCompare(b.amount) ||
      a.price.localeCompare(b.price)
    );
  return JSON.stringify(rows);
}

function invoiceDetailsUnchanged(
  existing: MoneybirdSalesInvoiceDetail[] | null | undefined,
  desired: MoneybirdInvoiceDetailPayload[]
): boolean {
  return (
    invoiceDetailsFingerprint(existing ?? []) ===
    invoiceDetailsFingerprint(desired)
  );
}

/** Schaal factuurregel-prijzen (excl.) zodat som incl. ≈ targetIncl. */
function scaleInvoiceDetailsToTargetIncl(
  details: MoneybirdInvoiceDetailPayload[],
  targetIncl: number
): MoneybirdInvoiceDetailPayload[] {
  if (!(targetIncl >= 0.01) || details.length === 0) return details;
  const current = details.reduce((sum, d) => sum + invoiceDetailLineTotalIncl(d), 0);
  if (!(current >= 0.01) || Math.abs(current - targetIncl) < 0.01) return details;
  const factor = targetIncl / current;
  return details.map((d) => ({
    ...d,
    price: ((parseFloat(d.price) || 0) * factor).toFixed(2),
  }));
}

function correctionKenmerkForMainInvoice(main: MoneybirdSalesInvoice): string {
  const num =
    String(main.invoice_id ?? "").trim() ||
    String(main.id ?? "").trim() ||
    "onbekend";
  return `correctie factuur ${num}`;
}

/** Uniek kenmerk dat altijd naar de hoofdfactuur verwijst (zichtbaar in Moneybird). */
function correctionKenmerkWithSuffix(
  main: MoneybirdSalesInvoice,
  suffix: string
): string {
  const base = correctionKenmerkForMainInvoice(main);
  const s = String(suffix ?? "").trim();
  if (!s) return base;
  // Houd kenmerk leesbaar; suffix voor idempotency bij meerdere credits.
  const short = s.length > 48 ? s.slice(-48) : s;
  return `${base} (${short})`;
}

function moneybirdInvoiceTotalIncl(invoice: MoneybirdSalesInvoice): number | null {
  const raw =
    (invoice as { total_price_incl_tax?: string | number | null })
      .total_price_incl_tax ?? invoice.price_total;
  const n =
    typeof raw === "number"
      ? raw
      : parseFloat(String(raw ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

/** Factuur mag weg bij Shopify-cancel: concept, of verzonden zolang niet betaald. */
function canDeleteUnpaidShopifyMainInvoice(
  invoice: MoneybirdSalesInvoice,
  shopifyUnpaid: boolean
): boolean {
  if (!shopifyUnpaid) return false;
  const state = String(invoice.state ?? "").toLowerCase();
  if (state === "paid" || state === "uncollectible") return false;
  return true; // draft, open, pending_payment, late, reminded, …
}

function shopifyCorrectionReference(shopifyOrderId: string): string {
  return `shopify:${shopifyOrderId}:correctie`;
}

/**
 * orders/updated: bestaande hoofdfactuur bijwerken — nooit een nieuwe aanmaken.
 * Concept altijd; verzonden alleen als Shopify-order onbetaald is (geen auto-herzenden).
 * Alleen PATCH als regels/contact echt wijzigen.
 * Parallelle webhooks worden geserialiseerd via update-lease + post-PATCH verify.
 * @param lockTotalIncl als gezet: nieuwe producten, maar prijzen geschaald naar dit totaal (betaalde concept).
 * @param shopifyUnpaid Shopify al_betaald &lt; €0,01 — nodig om open factuur te mogen patchen.
 */
export async function updateDraftSalesInvoiceFromShopifyOrder(
  order: ShopifyOrder,
  opts?: {
    lockTotalIncl?: number | null;
    shopifyUnpaid?: boolean;
    supabase?: SupabaseClient | null;
  }
): Promise<MoneybirdSalesInvoice | null> {
  if (!isMoneybirdConfigured()) {
    console.warn("[moneybird] niet geconfigureerd — factuur-update overgeslagen.");
    return null;
  }

  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return null;

  const lockTotal =
    opts?.lockTotalIncl != null && Number.isFinite(Number(opts.lockTotalIncl))
      ? Number(opts.lockTotalIncl)
      : null;
  const unpaid =
    opts?.shopifyUnpaid != null
      ? Boolean(opts.shopifyUnpaid)
      : shopifyOrderPaymentAmounts(order).alBetaald < 0.01;

  const supabase =
    opts?.supabase ??
    (process.env.NEXT_PUBLIC_SUPABASE_URL ? createServerSupabaseClient() : null);

  const lease = supabase
    ? await acquireShopifyInvoiceUpdateLease(supabase, shopifyOrderId)
    : null;

  try {
    const existing = await findShopifyMainInvoice(shopifyOrderId, supabase);
    if (!existing?.id) {
      console.info(
        "[moneybird] order update — geen bestaande factuur, geen nieuwe create",
        shopifyOrderId
      );
      return null;
    }

    // Verse GET onder lease — destroy-lijst mag niet stale zijn t.o.v. parallelle PATCH.
    const full =
      (await fetchSalesInvoiceById(existing.id)) ??
      (await moneybirdFetch<MoneybirdSalesInvoice>(
        `/sales_invoices/${existing.id}.json`
      ));

    if (!canUpdateShopifyMainInvoiceInPlace(full, unpaid)) {
      console.info(
        "[moneybird] order update — factuur niet in-place bewerkbaar, skip",
        full.id,
        full.state ?? "?",
        unpaid ? "shopify_unpaid" : "shopify_paid"
      );
      return full;
    }

    let details = await buildInvoiceDetailsFromShopifyOrder(order);
    if (!details || details.length === 0) {
      const orderName = String(order.name ?? shopifyOrderId).trim();
      const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
      const { taxRateId } = resolveInvoiceTaxForTitle(orderName || "Order");
      details = [
        {
          description: `${orderName || "Order"} (€0)`,
          price: "0.00",
          amount: "1",
          tax_rate_id: taxRateId,
          ledger_account_id: ledgerAccountId,
        },
      ];
    }
    if (lockTotal != null && lockTotal >= 0.01) {
      details = scaleInvoiceDetailsToTargetIncl(details, lockTotal);
    }

    const contact = await findOrCreateContactForShopifyOrder(order);
    const contactUnchanged =
      String(full.contact_id ?? "") === String(contact.id ?? "");
    if (contactUnchanged && invoiceDetailsUnchanged(full.details, details)) {
      console.info(
        "[moneybird] order update — factuur al in sync, skip",
        full.id,
        order.name ?? shopifyOrderId
      );
      return full;
    }

    const updated = await replaceMoneybirdInvoiceDetails({
      invoiceId: full.id!,
      contactId: contact.id,
      details,
    });

    const wasDraft = isDraftMoneybirdInvoice(full);
    console.info(
      wasDraft
        ? "[moneybird] conceptfactuur bijgewerkt"
        : "[moneybird] verzonden factuur bijgewerkt (geen auto-herzenden)",
      updated.id,
      "voor Shopify",
      order.name ?? shopifyOrderId,
      full.state ?? "?"
    );
    return updated;
  } finally {
    if (supabase && lease?.token) {
      await releaseShopifyInvoiceUpdateLease(
        supabase,
        shopifyOrderId,
        lease.token
      );
    }
  }
}

/**
 * Registreer Mollie-betaling op Moneybird-factuur met transaction_identifier (tr_…).
 * Nodig zodat de officiële Moneybird↔Mollie-koppeling uitbetalingen kan afletteren.
 * tr_ komt via Mollie API (directe route bij Mollie-gateway); idempotent op dezelfde tr_.
 */
export async function registerMolliePaymentOnShopifyInvoice(
  shopifyOrderId: string,
  invoiceId?: string | null,
  opts?: { orderName?: string | null }
): Promise<{
  registered: boolean;
  skipped?: string;
  molliePaymentId?: string;
  paymentId?: string;
  error?: string;
}> {
  if (!isMoneybirdConfigured()) {
    return { registered: false, skipped: "moneybird_not_configured" };
  }
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId) return { registered: false, skipped: "missing_shopify_order_id" };

  const mollie = await fetchShopifyOrderMolliePayment(orderId, {
    orderName: opts?.orderName,
  });
  if (!mollie?.molliePaymentId) {
    return { registered: false, skipped: "no_mollie_payment" };
  }

  // Altijd hoofdfactuur (shopify:{id} of Klarna/PAY. payment-id) — geen correctie/add.
  let invoice = await findShopifyMainInvoice(orderId);
  if (!invoice?.id) {
    const invId = String(invoiceId ?? "").trim();
    if (invId) invoice = await fetchSalesInvoiceById(invId);
  }
  if (!invoice?.id) {
    return {
      registered: false,
      skipped: "no_invoice",
      molliePaymentId: mollie.molliePaymentId,
    };
  }

  const full = (await fetchSalesInvoiceById(invoice.id)) ?? invoice;
  const existingPayments = Array.isArray(full.payments) ? full.payments : [];
  const already = existingPayments.some(
    (p) =>
      String(p.transaction_identifier ?? "").trim() === mollie.molliePaymentId
  );
  if (already) {
    return {
      registered: false,
      skipped: "already_registered",
      molliePaymentId: mollie.molliePaymentId,
      paymentId: full.id,
    };
  }

  const invoiceTotal = parseMoneyAmount(full.price_total);
  const unpaid = parseMoneyAmount(
    (full as { total_unpaid?: string | number | null }).total_unpaid
  );
  let price =
    mollie.amount > 0.009
      ? mollie.amount
      : Number.isFinite(invoiceTotal) && invoiceTotal > 0
        ? invoiceTotal
        : 0;
  // Nooit meer boeken dan openstaand (voorkomt 422 als er al iets op staat).
  if (Number.isFinite(unpaid) && unpaid > 0.009) {
    price = Math.min(price, unpaid);
  }
  if (!(price > 0.009)) {
    return {
      registered: false,
      skipped: "zero_amount",
      molliePaymentId: mollie.molliePaymentId,
    };
  }
  const paymentDateRaw = mollie.processedAt
    ? new Date(mollie.processedAt)
    : new Date();
  const paymentDate = Number.isNaN(paymentDateRaw.getTime())
    ? new Date().toISOString().slice(0, 10)
    : paymentDateRaw.toISOString().slice(0, 10);

  try {
    // Alleen transaction_identifier=tr_… — géén manual_payment_action.
    // Moneybird Mollie-koppeling matcht uitbetalingen op die tr_.
    const created = await moneybirdFetch<MoneybirdPayment>(
      `/sales_invoices/${full.id}/payments.json`,
      {
        method: "POST",
        body: JSON.stringify({
          payment: {
            payment_date: paymentDate,
            price: price.toFixed(2),
            transaction_identifier: mollie.molliePaymentId,
          },
        }),
      }
    );
    console.info(
      "[moneybird] Mollie-betaling geregistreerd",
      full.id,
      mollie.molliePaymentId,
      `€${price.toFixed(2)}`
    );
    return {
      registered: true,
      molliePaymentId: mollie.molliePaymentId,
      paymentId: created?.id,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Draft-facturen accepteren soms geen betaling — later opnieuw bij versturen.
    console.error(
      "[moneybird] Mollie-betaling registreren mislukt",
      full.id,
      mollie.molliePaymentId,
      msg
    );
    return {
      registered: false,
      molliePaymentId: mollie.molliePaymentId,
      error: msg,
    };
  }
}

/**
 * Routeert Moneybird-factuuractie op Shopify-webhook topic.
 * - orders/create → nieuwe conceptfactuur (indien van toepassing)
 * - orders/updated | orders/edited → draft bijwerken; bij betaald+zelfde totaal ook draft;
 *   anders add/credit bij betaald/verstuurd
 * - daarna: auto-mail als fulfilled én totaal < €490 (alleen hoofdfactuur)
 * - daarna: Mollie tr_ op factuurbetaling (voor uitbetalingskoppeling)
 */
export async function syncSalesInvoiceFromShopifyOrder(
  supabase: SupabaseClient,
  order: ShopifyOrder,
  topic: string,
  opts?: {
    previousSnapshot?: ShopifyLineSnapshot[] | null;
    /** Ordertotaal vóór deze update (bestelling_totaal_prijs uit DB). */
    previousTotal?: number | null;
  }
): Promise<MoneybirdSalesInvoice | null> {
  const normalizedTopic = topic.trim().toLowerCase();
  let invoice: MoneybirdSalesInvoice | null = null;

  if (
    normalizedTopic === "orders/updated" ||
    normalizedTopic === "orders/edited"
  ) {
    invoice = await syncSalesInvoiceOnShopifyOrderUpdate(supabase, order, opts);
    // Gedeeltelijke refunds (refunds[]) — ook als line-snapshot niet wijzigt.
    try {
      await syncCreditsFromShopifyRefunds(order, invoice);
    } catch (err) {
      console.error(
        "[moneybird] refund-credits sync mislukt (webhook gaat door):",
        err instanceof Error ? err.message : err
      );
    }
  } else if (normalizedTopic === "orders/create") {
    invoice = await createSalesInvoiceFromShopifyOrder(supabase, order);
  } else {
    return null;
  }

  try {
    const sendResult = await maybeSendSalesInvoiceAfterShopifyFulfillment(
      supabase,
      order
    );
    if (sendResult.sent && sendResult.invoiceId) {
      const fresh = await fetchSalesInvoiceById(sendResult.invoiceId);
      if (fresh) invoice = fresh;
    }
  } catch (err) {
    console.error(
      "[moneybird] auto-send na sync mislukt (webhook gaat door):",
      err instanceof Error ? err.message : err
    );
  }

  // Klarna / PAY.: kenmerk upgraden naar Shopify Payment ID zodra beschikbaar.
  try {
    const shopifyOrderId = String(order.id ?? "").trim();
    if (shopifyOrderId) {
      const withClearingRef = await ensureClearingPaymentIdAsInvoiceReference(
        supabase,
        shopifyOrderId,
        invoice
      );
      if (withClearingRef) invoice = withClearingRef;
    }
  } catch (err) {
    console.error(
      "[moneybird] Klarna/PAY. kenmerk sync mislukt (webhook gaat door):",
      err instanceof Error ? err.message : err
    );
  }

  // Mollie tr_ op hoofdfactuur (direct via Mollie API bij Mollie-betaling).
  try {
    const shopifyOrderId = String(order.id ?? "").trim();
    if (shopifyOrderId) {
      await registerMolliePaymentOnShopifyInvoice(shopifyOrderId, invoice?.id, {
        orderName: order.name ?? null,
      });
    }
  } catch (err) {
    console.error(
      "[moneybird] Mollie payment sync mislukt (webhook gaat door):",
      err instanceof Error ? err.message : err
    );
  }

  // Defensief: verzonden hoofdfactuur + openstaande reservering → alsnog committen.
  // Dekt gemiste Moneybird-webhooks (Bianca/Bjorn-casus).
  try {
    const inv =
      invoice?.id
        ? ((await fetchSalesInvoiceById(invoice.id)) ?? invoice)
        : invoice;
    if (inv?.id && !isDraftMoneybirdInvoice(inv)) {
      const { deductInventoryForMoneybirdInvoice } = await import(
        "@/lib/inventory"
      );
      const result = await deductInventoryForMoneybirdInvoice(supabase, inv);
      if (result.deducted) {
        console.info(
          "[moneybird] voorraad nagekomen bij Shopify-sync",
          inv.id,
          inv.reference ?? ""
        );
      }
    }
    // Factuur al betaald in Moneybird → BP-order (nog open) op betaald zetten.
    if (inv?.id && String(inv.state ?? "").toLowerCase() === "paid") {
      try {
        const paid = await markOrdersPaidFromMoneybirdShopifyInvoice(
          supabase,
          inv
        );
        if (paid.shopifyMarked || paid.updated > 0) {
          console.info(
            "[moneybird] MB-paid → Shopify/BP nagekomen bij sync",
            paid.shopifyOrderId,
            `shopifyMarked=${paid.shopifyMarked}`,
            `bpUpdated=${paid.updated}`
          );
        }
      } catch (paidErr) {
        console.error(
          "[moneybird] betaald-sync na factuur mislukt:",
          paidErr instanceof Error ? paidErr.message : paidErr
        );
      }
    }
  } catch (invErr) {
    console.error(
      "[moneybird] voorraad-sync na factuur mislukt:",
      invErr instanceof Error ? invErr.message : invErr
    );
  }

  return invoice;
}

/**
 * orders/updated|edited:
 * - onbetaald concept → hoofdfactuur bijwerken
 * - onbetaald verzonden → hoofdfactuur bijwerken (geen auto-herzenden)
 * - betaald concept + zelfde totaal → concept bijwerken
 * - betaald concept + ander totaal → concept (nieuwe producten, oude totaal) + delta-correctie
 * - betaald verzonden + zelfde totaal → credit removals + add additions (geen PATCH hoofd)
 * - betaald verzonden + ander totaal → alleen delta-correctie (hoofd ongemoeid)
 */
async function syncSalesInvoiceOnShopifyOrderUpdate(
  supabase: SupabaseClient,
  order: ShopifyOrder,
  opts?: {
    previousSnapshot?: ShopifyLineSnapshot[] | null;
    previousTotal?: number | null;
  }
): Promise<MoneybirdSalesInvoice | null> {
  if (!isMoneybirdConfigured()) {
    console.warn("[moneybird] niet geconfigureerd — factuur-update overgeslagen.");
    return null;
  }

  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return null;

  const payments = shopifyOrderPaymentAmounts(order);
  const shopifyUnpaid = payments.alBetaald < 0.01;
  // Cheap: geen ordernummer-scan (429 vóór create-alsnog bij missende factuur).
  const existing = await findShopifyMainInvoice(shopifyOrderId, supabase, {
    cheap: true,
  });
  let main = existing?.id
    ? ((await fetchSalesInvoiceById(existing.id)) ?? existing)
    : null;
  const reference =
    String(main?.reference ?? "").trim() ||
    shopifyReferenceForOrderId(shopifyOrderId);

  // Missende hoofdfactuur (create timeout/lock): alsnog aanmaken op update —
  // maar NOOIT als de lock al een invoice-id heeft (voorkomt Klarna-dubbelconcepten).
  if (!main) {
    const { data: lockRow } = await supabase
      .from("moneybird_shopify_invoice_locks")
      .select("moneybird_invoice_id")
      .eq("shopify_order_id", shopifyOrderId)
      .maybeSingle();
    const lockedId = String(lockRow?.moneybird_invoice_id ?? "").trim();
    if (lockedId) {
      const byId = await fetchSalesInvoiceById(lockedId);
      if (byId) {
        main = byId;
      } else {
        console.warn(
          "[moneybird] order update — lock-invoice niet fetchbaar, skip create",
          shopifyOrderId,
          lockedId
        );
        return null;
      }
    } else {
      console.info(
        "[moneybird] order update — geen hoofdfactuur, create alsnog",
        shopifyOrderId
      );
      return createSalesInvoiceFromShopifyOrder(supabase, order);
    }
  }

  const nextSnap = buildShopifyLineSnapshot(order);
  const previous = opts?.previousSnapshot;
  const diff =
    previous != null
      ? diffShopifyLineSnapshots(previous, nextSnap)
      : null;
  const hasLineChanges =
    diff != null && (diff.additions.length > 0 || diff.removals.length > 0);
  const paymentOnly =
    diff != null && diff.additions.length === 0 && diff.removals.length === 0;

  const isDraft = isDraftMoneybirdInvoice(main);

  // Onbetaald (concept of verzonden): ALLEEN hoofdfactuur bijwerken.
  // Nooit add-/correctie-/extra-concepten — max. 1 factuur per onbetaalde order.
  if (shopifyUnpaid) {
    if (paymentOnly) {
      // Snapshot ongewijzigd ≠ factuur compleet. #6405: voorrekje ontbrak op factuur
      // terwijl snapshot al klopte → updates werden hier permanent overgeslagen.
      const freshMain = main.id
        ? ((await fetchSalesInvoiceById(main.id)) ?? main)
        : main;
      const missing = shopifyLinesMissingFromInvoice(order, freshMain.details);
      if (missing.length === 0) {
        console.info(
          "[moneybird] order update — alleen betaling, factuur ongewijzigd",
          reference,
          isDraft ? "concept" : "verzonden"
        );
        return freshMain;
      }
      console.warn(
        "[moneybird] order update — snapshot ongewijzigd maar factuur mist regels — force update",
        reference,
        missing.join(" | ")
      );
    }
    return updateDraftSalesInvoiceFromShopifyOrder(order, {
      shopifyUnpaid: true,
      supabase,
    });
  }

  // Vanaf hier: Shopify-betaald.
  if (paymentOnly || diff == null || !hasLineChanges) {
    if (paymentOnly) {
      console.info(
        "[moneybird] order update — alleen betaling, geen add/credit",
        reference
      );
    } else if (diff == null) {
      console.info(
        "[moneybird] order update — geen vorige line-snapshot, skip add/credit",
        reference
      );
    }
    return main;
  }

  const snapTotal = (rows: ShopifyLineSnapshot[]) =>
    rows.reduce((sum, row) => sum + row.qty * row.unitPrice, 0);
  const prevFromOpts =
    opts?.previousTotal != null && Number.isFinite(Number(opts.previousTotal))
      ? Number(opts.previousTotal)
      : null;
  const previousTotal =
    prevFromOpts ?? (previous != null ? snapTotal(previous) : null);
  const newTotal = payments.totaal;
  const totalsEqual =
    previousTotal != null &&
    Number.isFinite(previousTotal) &&
    Number.isFinite(newTotal) &&
    Math.abs(newTotal - previousTotal) < 0.01;

  // Betaald + hoofdfactuur nog concept:
  // - totaal gelijk → concept volledig bijwerken
  // - totaal wijzigt → concept bijwerken (nieuwe producten, oude totaalprijs)
  //   + correctiefactuur voor extra / te veel betaald (positief of negatief).
  if (isDraft) {
    const baselineTotal =
      previousTotal ?? moneybirdInvoiceTotalIncl(main);
    const totalsNowEqual =
      baselineTotal != null &&
      Number.isFinite(baselineTotal) &&
      Number.isFinite(newTotal) &&
      Math.abs(newTotal - baselineTotal) < 0.01;

    if (totalsNowEqual || baselineTotal == null) {
      console.info(
        "[moneybird] order update — betaald concept bijwerken",
        reference,
        totalsNowEqual
          ? `(totaal ongewijzigd €${newTotal.toFixed(2)})`
          : "(geen baseline-totaal)"
      );
      return updateDraftSalesInvoiceFromShopifyOrder(order, {
        shopifyUnpaid: false,
        supabase,
      });
    }

    const deltaIncl = Math.round((newTotal - baselineTotal) * 100) / 100;
    console.info(
      "[moneybird] order update — betaald concept + correctie delta",
      reference,
      `was €${baselineTotal.toFixed(2)} → €${newTotal.toFixed(2)}`,
      `(Δ €${deltaIncl.toFixed(2)})`
    );

    const updatedMain = await updateDraftSalesInvoiceFromShopifyOrder(order, {
      lockTotalIncl: baselineTotal,
      shopifyUnpaid: false,
      supabase,
    });
    const mainForCorr = updatedMain ?? main;

    const lineDescription =
      deltaIncl < 0
        ? (diff.removals[0]?.name && String(diff.removals[0].name).trim()) ||
          (previous?.find((s) => s.qty > 0)?.name &&
            String(previous.find((s) => s.qty > 0)!.name).trim()) ||
          String(order.name ?? shopifyOrderId)
        : (diff.additions[0]?.name && String(diff.additions[0].name).trim()) ||
          (nextSnap.find((s) => s.qty > 0)?.name &&
            String(nextSnap.find((s) => s.qty > 0)!.name).trim()) ||
          String(order.name ?? shopifyOrderId);

    try {
      await createOrUpdateDeltaCorrectionInvoice({
        order,
        main: mainForCorr,
        deltaIncl,
        lineDescription,
      });
    } catch (err) {
      console.error(
        "[moneybird] correctiefactuur mislukt",
        shopifyOrderId,
        err instanceof Error ? err.message : err
      );
    }
    return mainForCorr;
  }

  // Betaald + verzonden: nooit PATCH op hoofd. Altijd product-credit + add
  // (ook bij ander totaal — anders missen productwisselingen een echte credit).
  // Removals bij partially_refunded + refunds[] → syncCreditsFromShopifyRefunds
  // (voorkomt dubbele credit: snapshot-diff én refunds[]).
  const financial = String(order.financial_status ?? "").toLowerCase();
  const refundsHandleRemovals =
    financial === "partially_refunded" &&
    Array.isArray(order.refunds) &&
    order.refunds.length > 0;

  console.info(
    "[moneybird] order update — betaald+verzonden, credit+add",
    reference,
    totalsEqual
      ? `(totaal ongewijzigd €${newTotal.toFixed(2)})`
      : previousTotal != null
        ? `(totaal €${previousTotal.toFixed(2)} → €${newTotal.toFixed(2)})`
        : "(geen vorig totaal)",
    refundsHandleRemovals ? "(removals via refunds[])" : ""
  );
  let last: MoneybirdSalesInvoice | null = main;

  if (diff.additions.length > 0) {
    try {
      const added = await createAdditionDraftFromSnapshots(
        order,
        diff.additions
      );
      if (added) last = added;
    } catch (err) {
      console.error(
        "[moneybird] add-factuur mislukt",
        shopifyOrderId,
        err instanceof Error ? err.message : err
      );
    }
  }

  if (diff.removals.length > 0 && main?.id && !refundsHandleRemovals) {
    try {
      const credited = await createPartialCreditFromRemovals(
        order,
        main,
        diff.removals
      );
      if (credited) last = credited;
    } catch (err) {
      console.error(
        "[moneybird] credit-factuur mislukt",
        shopifyOrderId,
        err instanceof Error ? err.message : err
      );
    }
  }

  return last;
}

/**
 * Correctiefactuur voor betaald concept: alleen het verschil.
 * deltaIncl > 0 → concept met nieuw product (extra te betalen);
 * deltaIncl < 0 → concept met oud product + negatief bedrag (nieuw staat op hoofdconcept).
 * Reference vast: shopify:{id}:correctie (idempotent bij parallelle webhooks).
 * Omschrijving bevat "correctie factuur {hoofdnummer}".
 */
async function createOrUpdateDeltaCorrectionInvoice(params: {
  order: ShopifyOrder;
  main: MoneybirdSalesInvoice;
  deltaIncl: number;
  lineDescription: string;
}): Promise<MoneybirdSalesInvoice | null> {
  const shopifyOrderId = String(params.order.id ?? "").trim();
  const deltaIncl = params.deltaIncl;
  if (!shopifyOrderId || Math.abs(deltaIncl) < 0.01) return null;

  const machineRef = shopifyCorrectionReference(shopifyOrderId);
  const kenmerk = correctionKenmerkForMainInvoice(params.main);
  const orderName = String(params.order.name ?? shopifyOrderId).trim();
  const productLabel = String(params.lineDescription ?? "").trim() || "Correctie";
  const absIncl = Math.abs(deltaIncl);
  const signedIncl = deltaIncl;
  const { taxRateId, vatMultiplier } = resolveInvoiceTaxForTitle(productLabel);
  const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
  const priceExcl = signedIncl / vatMultiplier;

  const detail: MoneybirdInvoiceDetailPayload = {
    description: `${kenmerk} — ${productLabel} (${orderName})`,
    price: priceExcl.toFixed(2),
    amount: "1",
    tax_rate_id: taxRateId,
    ledger_account_id: ledgerAccountId,
  };

  const contact = await findOrCreateContactForShopifyOrder(params.order);

  // Idempotent: ALTIJD vaste machine-reference (niet de losse kenmerk-tekst).
  let existing = await findSalesInvoiceByReference(machineRef);
  if (!existing?.id) {
    // Legacy: eerdere bug zette kenmerk als reference.
    existing = await findSalesInvoiceByReference(kenmerk);
  }

  if (existing?.id) {
    const full = (await fetchSalesInvoiceById(existing.id)) ?? existing;
    if (!isDraftMoneybirdInvoice(full)) {
      console.info(
        "[moneybird] correctie niet meer concept — skip update",
        full.id,
        full.state
      );
      return full;
    }
    const destroyOld = (full.details ?? [])
      .filter((d) => d.id)
      .map((d) => ({ id: d.id, _destroy: "1" as const }));
    const updated = await moneybirdFetch<MoneybirdSalesInvoice>(
      `/sales_invoices/${full.id}.json`,
      {
        method: "PATCH",
        body: JSON.stringify({
          sales_invoice: {
            contact_id: contact.id,
            // Machine-ref houden (idempotent); zichtbare tekst zit in de regel.
            reference: machineRef,
            details_attributes: [...destroyOld, detail],
          },
        }),
      }
    );
    console.info(
      "[moneybird] correctie-concept bijgewerkt",
      updated.id,
      machineRef,
      `€${deltaIncl.toFixed(2)}`
    );
    return updated;
  }

  const created = await moneybirdFetch<MoneybirdSalesInvoice>(
    "/sales_invoices.json",
    {
      method: "POST",
      body: JSON.stringify({
        sales_invoice: {
          contact_id: contact.id,
          reference: machineRef,
          currency: "EUR",
          prices_are_incl_tax: false,
          details_attributes: [detail],
        },
      }),
    }
  );

  // Race: parallelle webhook kan net ook ge-POSTed hebben → ontdubbel.
  const finalInv = await dedupeDraftInvoicesByReference(machineRef, created);
  console.info(
    "[moneybird] correctie-concept aangemaakt",
    finalInv.id ?? created.id,
    machineRef,
    `€${deltaIncl.toFixed(2)}`,
    `(abs €${absIncl.toFixed(2)}; label ${kenmerk})`
  );
  return finalInv;
}

/** Bij parallelle creates met dezelfde reference: houd 1 factuur, verwijder rest-concepten. */
async function dedupeDraftInvoicesByReference(
  reference: string,
  preferred: MoneybirdSalesInvoice
): Promise<MoneybirdSalesInvoice> {
  try {
    const filter = encodeURIComponent(`reference:${reference},period:this_year`);
    const list = await moneybirdFetch<MoneybirdSalesInvoice[]>(
      `/sales_invoices.json?filter=${filter}&per_page=25`
    );
    const matches = (Array.isArray(list) ? list : []).filter(
      (inv) => String(inv.reference ?? "") === reference
    );
    if (matches.length <= 1) return preferred;

    // Verkies: non-draft → preferred → oudste id
    const nonDraft = matches.find((inv) => !isDraftMoneybirdInvoice(inv));
    const preferredMatch = matches.find((inv) => inv.id === preferred.id);
    const sorted = [...matches].sort((a, b) =>
      String(a.id).localeCompare(String(b.id))
    );
    const keep = nonDraft ?? preferredMatch ?? sorted[0]!;

    for (const extra of matches) {
      if (!extra.id || extra.id === keep.id) continue;
      if (!isDraftMoneybirdInvoice(extra)) continue;
      try {
        await moneybirdFetch<unknown>(`/sales_invoices/${extra.id}.json`, {
          method: "DELETE",
        });
        console.warn(
          "[moneybird] dubbele concept verwijderd",
          extra.id,
          reference,
          `(keep ${keep.id})`
        );
      } catch (delErr) {
        console.error(
          "[moneybird] dedupe delete mislukt",
          extra.id,
          delErr instanceof Error ? delErr.message : delErr
        );
      }
    }
    return (await fetchSalesInvoiceById(keep.id)) ?? keep;
  } catch (err) {
    console.error(
      "[moneybird] dedupe mislukt",
      reference,
      err instanceof Error ? err.message : err
    );
    return preferred;
  }
}

/**
 * Extra vangnet: Klarna/PAY-kenmerk én shopify:{id} kunnen parallel ontstaan
 * (lock unavailable + clearing soms wel/niet). Verwijder overtollige concepten
 * voor dezelfde Shopify-order; behoud non-draft of oudste.
 */
async function dedupeDraftInvoicesForShopifyOrder(
  shopifyOrderId: string,
  preferred: MoneybirdSalesInvoice,
  supabase?: SupabaseClient | null
): Promise<MoneybirdSalesInvoice> {
  const orderId = String(shopifyOrderId ?? "").trim();
  if (!orderId || !preferred?.id) return preferred;

  const byId = new Map<string, MoneybirdSalesInvoice>();
  const add = (inv: MoneybirdSalesInvoice | null | undefined) => {
    if (!inv?.id) return;
    if (looksLikeCreditOrCorrectionInvoice(inv)) return;
    byId.set(String(inv.id), inv);
  };
  add(preferred);

  try {
    const classicRef = shopifyReferenceForOrderId(orderId);
    const classicList = await moneybirdFetch<MoneybirdSalesInvoice[]>(
      `/sales_invoices.json?filter=${encodeURIComponent(
        `reference:${classicRef},period:this_year`
      )}&per_page=25`
    );
    for (const inv of Array.isArray(classicList) ? classicList : []) {
      if (String(inv.reference ?? "") === classicRef) add(inv);
    }
  } catch {
    // ignore
  }

  try {
    const clearing = await fetchShopifyOrderClearingPayment(orderId);
    if (clearing?.paymentId) {
      const payList = await moneybirdFetch<MoneybirdSalesInvoice[]>(
        `/sales_invoices.json?filter=${encodeURIComponent(
          `reference:${clearing.paymentId},period:this_year`
        )}&per_page=25`
      );
      for (const inv of Array.isArray(payList) ? payList : []) {
        if (String(inv.reference ?? "") === clearing.paymentId) add(inv);
      }
    }
  } catch {
    // ignore
  }

  const matches = Array.from(byId.values());
  if (matches.length <= 1) return preferred;

  const nonDraft = matches.find((inv) => !isDraftMoneybirdInvoice(inv));
  const sorted = matches.slice().sort((a, b) =>
    String(a.id).localeCompare(String(b.id))
  );
  const keep = nonDraft ?? sorted[0]!;

  for (const extra of matches) {
    if (!extra.id || extra.id === keep.id) continue;
    if (!isDraftMoneybirdInvoice(extra)) continue;
    try {
      await moneybirdFetch<unknown>(`/sales_invoices/${extra.id}.json`, {
        method: "DELETE",
      });
      console.warn(
        "[moneybird] dubbele concept (cross-ref) verwijderd",
        extra.id,
        extra.reference ?? "",
        `order=${orderId}`,
        `(keep ${keep.id} ${keep.reference ?? ""})`
      );
    } catch (delErr) {
      console.error(
        "[moneybird] cross-ref dedupe delete mislukt",
        extra.id,
        delErr instanceof Error ? delErr.message : delErr
      );
    }
  }

  if (supabase && keep.id) {
    try {
      await supabase.from("moneybird_shopify_invoice_locks").upsert(
        {
          shopify_order_id: orderId,
          moneybird_invoice_id: String(keep.id),
        },
        { onConflict: "shopify_order_id" }
      );
    } catch (lockErr) {
      console.warn(
        "[moneybird] lock herstel na cross-ref dedupe mislukt",
        orderId,
        lockErr instanceof Error ? lockErr.message : lockErr
      );
    }
  }

  return (await fetchSalesInvoiceById(keep.id)) ?? keep;
}

/** Nieuwe conceptfactuur alleen voor toegevoegde regels (geen main-order lock). */
async function createAdditionDraftFromSnapshots(
  order: ShopifyOrder,
  additions: ShopifyLineSnapshot[]
): Promise<MoneybirdSalesInvoice | null> {
  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId || additions.length === 0) return null;

  const reference = shopifyAdditionReference(shopifyOrderId, additions);
  const existing = await findSalesInvoiceByReference(reference);
  if (existing?.id) {
    console.info(
      "[moneybird] add-factuur bestaat al",
      reference,
      existing.id
    );
    return existing;
  }

  const details = await buildInvoiceDetailsFromLineSnapshots(order, additions);
  if (!details) {
    console.warn("[moneybird] add-factuur — geen regels", reference);
    return null;
  }

  const contact = await findOrCreateContactForShopifyOrder(order);
  const created = await moneybirdFetch<MoneybirdSalesInvoice>(
    "/sales_invoices.json",
    {
      method: "POST",
      body: JSON.stringify({
        sales_invoice: {
          contact_id: contact.id,
          reference,
          currency: "EUR",
          prices_are_incl_tax: false,
          details_attributes: details,
        },
      }),
    }
  );

  console.info(
    "[moneybird] add-conceptfactuur aangemaakt",
    created.id,
    reference,
    `(${additions.length} regels)`
  );
  return created;
}

/**
 * Credits voor Shopify refunds[] (gedeeltelijke terugbetaling zonder line-edit).
 * Idempotent per refund-id: shopify:{orderId}:refund:{refundId}.
 */
export async function syncCreditsFromShopifyRefunds(
  order: ShopifyOrder,
  mainInvoice?: MoneybirdSalesInvoice | null
): Promise<{ created: number; skipped: number }> {
  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId || !isMoneybirdConfigured()) {
    return { created: 0, skipped: 0 };
  }

  const refunds = listShopifyRefundCredits(order);
  if (refunds.length === 0) return { created: 0, skipped: 0 };

  let main = mainInvoice?.id
    ? mainInvoice
    : await findShopifyMainInvoice(shopifyOrderId);
  if (!main?.id) {
    console.info(
      "[moneybird] refunds — geen hoofdfactuur, skip credits",
      shopifyOrderId
    );
    return { created: 0, skipped: refunds.length };
  }
  main = (await fetchSalesInvoiceById(main.id)) ?? main;

  // Onbetaald concept: refund zonder verzonden factuur → liever hoofdfactuur bijwerken.
  if (isDraftMoneybirdInvoice(main)) {
    const payments = shopifyOrderPaymentAmounts(order);
    if (payments.alBetaald < 0.01) {
      console.info(
        "[moneybird] refunds — onbetaald concept, geen aparte credit (hoofd bijwerken elders)",
        shopifyOrderId
      );
      return { created: 0, skipped: refunds.length };
    }
  }

  let created = 0;
  let skipped = 0;
  for (const refund of refunds) {
    const reference = shopifyRefundCreditReference(
      shopifyOrderId,
      refund.refundId
    );
    try {
      const existing = await findSalesInvoiceByReference(reference);
      if (existing?.id) {
        skipped += 1;
        continue;
      }
      const credited = await createPartialCreditFromRemovals(
        order,
        main,
        refund.snapshots,
        reference
      );
      if (credited?.id) created += 1;
      else skipped += 1;
    } catch (err) {
      console.error(
        "[moneybird] refund-credit mislukt",
        shopifyOrderId,
        refund.refundId,
        err instanceof Error ? err.message : err
      );
    }
  }

  if (created > 0 || skipped > 0) {
    console.info(
      "[moneybird] refunds verwerkt",
      shopifyOrderId,
      `created=${created}`,
      `skipped=${skipped}`
    );
  }
  return { created, skipped };
}

/**
 * Deelcredit: duplicate_creditinvoice van hoofdfactuur, daarna alleen removal-regels.
 * Direct Manual verzenden (geen klantmail) — credit alleen bij betaalde order.
 * @param referenceOverride vaste kenmerk (bv. shopify:{id}:refund:{refundId}).
 */
async function createPartialCreditFromRemovals(
  order: ShopifyOrder,
  mainInvoice: MoneybirdSalesInvoice,
  removals: ShopifyLineSnapshot[],
  referenceOverride?: string | null
): Promise<MoneybirdSalesInvoice | null> {
  const shopifyOrderId = String(order.id ?? "").trim();
  const mainId = String(mainInvoice.id ?? "").trim();
  if (!shopifyOrderId || !mainId || removals.length === 0) return null;

  const machineRef =
    String(referenceOverride ?? "").trim() ||
    shopifyCreditReference(shopifyOrderId, removals);
  // Zichtbaar kenmerk: zelfde stijl als betaald-concept correcties.
  const suffix = machineRef.includes(":refund:")
    ? machineRef.split(":refund:").pop() || machineRef
    : machineRef.split(":").slice(-1)[0] || machineRef;
  const kenmerk = correctionKenmerkWithSuffix(mainInvoice, suffix);

  const existing =
    (await findSalesInvoiceByReference(machineRef)) ??
    (await findSalesInvoiceByReference(kenmerk));
  if (existing?.id) {
    console.info(
      "[moneybird] credit-factuur bestaat al",
      existing.reference ?? kenmerk,
      existing.id
    );
    return (await finalizeCreditInvoiceManually(existing)) ?? existing;
  }

  const details = await buildInvoiceDetailsFromLineSnapshots(order, removals);
  if (!details) {
    console.warn("[moneybird] credit — geen removal-regels", kenmerk);
    return null;
  }

  const duplicated = await moneybirdFetch<MoneybirdSalesInvoice>(
    `/sales_invoices/${mainId}/duplicate_creditinvoice.json`,
    {
      method: "PATCH",
      body: JSON.stringify({}),
    }
  );
  if (!duplicated?.id) {
    console.error("[moneybird] duplicate_creditinvoice gaf geen id", mainId);
    return null;
  }

  const full = (await fetchSalesInvoiceById(duplicated.id)) ?? duplicated;
  const samplePrice = parseMoneyAmount(full.details?.[0]?.price);
  const useNegativePrices = Number.isFinite(samplePrice) && samplePrice < 0;

  const destroyOld = (full.details ?? [])
    .filter((d) => d.id)
    .map((d) => ({ id: d.id, _destroy: "1" as const }));

  const creditDetails = details.map((d) => {
    const priceAbs = Math.abs(parseFloat(d.price) || 0);
    return {
      ...d,
      price: useNegativePrices
        ? (-priceAbs).toFixed(2)
        : priceAbs.toFixed(2),
    };
  });

  // Houd machine-ref vast (idempotent). Zichtbare "correctie factuur …" zat
  // eerder als kenmerk → parallelle webhooks zagen 'm niet meer en maakten dubbels.
  let updated = await moneybirdFetch<MoneybirdSalesInvoice>(
    `/sales_invoices/${full.id}.json`,
    {
      method: "PATCH",
      body: JSON.stringify({
        sales_invoice: {
          reference: machineRef,
          details_attributes: [...destroyOld, ...creditDetails],
        },
      }),
    }
  );
  updated = await dedupeDraftInvoicesByReference(machineRef, updated);

  console.info(
    "[moneybird] credit-conceptfactuur aangemaakt",
    updated.id ?? full.id,
    machineRef,
    `van hoofdfactuur ${mainId}`,
    `(zichtbaar ${kenmerk})`
  );
  return (await finalizeCreditInvoiceManually(updated)) ?? updated;
}

/**
 * Volledige refund/cancel:
 * - onbetaald + concept → concept verwijderen
 * - betaald (ook als concept) → full credit + Manual verzenden
 * - niet-concept (verstuurd) → full credit + Manual verzenden
 */
export async function creditSalesInvoiceForShopifyOrderFullRefund(
  shopifyOrderId: string,
  opts?: { wasPaid?: boolean }
): Promise<{
  credited: boolean;
  deleted?: boolean;
  invoiceId?: string;
  creditInvoiceId?: string;
  skipped?: string;
  error?: string;
}> {
  if (!isMoneybirdConfigured()) {
    return { credited: false, error: "moneybird_not_configured" };
  }
  const id = String(shopifyOrderId ?? "").trim();
  if (!id) return { credited: false, error: "missing_shopify_order_id" };

  const sbForFind = process.env.NEXT_PUBLIC_SUPABASE_URL
    ? createServerSupabaseClient()
    : null;
  const existing = await findShopifyMainInvoice(id, sbForFind);
  if (!existing?.id) {
    return { credited: false, skipped: "no_invoice" };
  }

  const full = (await fetchSalesInvoiceById(existing.id)) ?? existing;
  const wasPaid = Boolean(opts?.wasPaid);
  // Klarna/PAY: Shopify kan "paid" tonen terwijl Moneybird-concept nog €0 betaald heeft.
  // Bij cancel/refund dan wél concept verwijderen i.p.v. credit (Lyons/#6662-casus).
  const mbPaidAmount = parseFloat(
    String(full.total_paid ?? "0").replace(",", ".")
  );
  const moneybirdStillUnpaid =
    !Number.isFinite(mbPaidAmount) || mbPaidAmount < 0.01;
  const deleteUnpaidDraftOrSent =
    (!wasPaid || (isDraftMoneybirdInvoice(full) && moneybirdStillUnpaid)) &&
    canDeleteUnpaidShopifyMainInvoice(full, true);

  // Onbetaald (concept of verzonden): factuur weghalen i.p.v. credit.
  if (deleteUnpaidDraftOrSent) {
    const del = await deleteSalesInvoiceForShopifyOrderId(id, {
      allowUnpaidSent: true,
    });
    try {
      const { createServerSupabaseClient } = await import("@/lib/supabase");
      const { reverseShopifyOrderInventoryOnCreditOrCancel } = await import(
        "@/lib/inventory-reservations"
      );
      await reverseShopifyOrderInventoryOnCreditOrCancel(
        createServerSupabaseClient(),
        id
      );
    } catch (invErr) {
      console.error(
        "[moneybird] voorraad reverse na factuur-delete:",
        invErr instanceof Error ? invErr.message : invErr
      );
    }
    return {
      credited: false,
      deleted: del.deleted,
      invoiceId: del.invoiceId ?? full.id,
      skipped: del.skipped,
      error: del.error,
    };
  }

  // Vaste machine-reference — NOOIT overschrijven naar "correctie factuur …"
  // (dat brak idempotency: orders/cancelled + refunds/create maakten 2 credits, zie #6634 Julio).
  const machineCreditRef = shopifyFullCreditReference(id);
  const legacyKenmerk = correctionKenmerkForMainInvoice(full);
  const existingCredit =
    (await findSalesInvoiceByReference(machineCreditRef)) ??
    (await findSalesInvoiceByReference(legacyKenmerk));
  if (existingCredit?.id) {
    console.info(
      "[moneybird] full credit bestaat al",
      existingCredit.reference ?? machineCreditRef,
      existingCredit.id
    );
    const finalized =
      (await finalizeCreditInvoiceManually(existingCredit)) ?? existingCredit;
    // Credit bestond al maar voorraad/reservering kan nog openstaan (Bjorn-casus).
    try {
      const { createServerSupabaseClient } = await import("@/lib/supabase");
      const { reverseShopifyOrderInventoryOnCreditOrCancel } = await import(
        "@/lib/inventory-reservations"
      );
      await reverseShopifyOrderInventoryOnCreditOrCancel(
        createServerSupabaseClient(),
        id
      );
    } catch (invErr) {
      console.error(
        "[moneybird] voorraad reverse bij bestaande credit:",
        invErr instanceof Error ? invErr.message : invErr
      );
    }
    return {
      credited: false,
      invoiceId: full.id,
      creditInvoiceId: finalized.id ?? existingCredit.id,
      skipped: "credit_exists",
    };
  }

  // Extra race-lock: cancel + void + refunds/create raken vaak tegelijk.
  // FAIL CLOSED: zonder lock GEEN tweede credit aanmaken (vorige "fix" faalde
  // precies hier — bij lock-fout werd toch gedupliceerd).
  const creditLockKey = `${id}__credit_full`;
  let creditLock: "acquired" | "existing" | "unavailable" = "unavailable";
  let sb: ReturnType<typeof createServerSupabaseClient>;
  try {
    sb = createServerSupabaseClient();
  } catch (lockErr) {
    console.error(
      "[moneybird] full-credit: geen supabase — abort (geen credit)",
      lockErr instanceof Error ? lockErr.message : lockErr
    );
    return {
      credited: false,
      invoiceId: full.id,
      skipped: "credit_lock_unavailable",
      error: "supabase_unavailable_for_credit_lock",
    };
  }

  creditLock = await acquireMoneybirdShopifyInvoiceLock(sb, creditLockKey);
  if (creditLock === "unavailable") {
    console.error(
      "[moneybird] full-credit lock unavailable — abort (geen credit)",
      machineCreditRef
    );
    return {
      credited: false,
      invoiceId: full.id,
      skipped: "credit_lock_unavailable",
      error: "credit_lock_unavailable",
    };
  }
  if (creditLock === "existing") {
    const waited =
      (await findSalesInvoiceByReferenceWithRetry(machineCreditRef, 8, 200)) ??
      (await findSalesInvoiceByReference(legacyKenmerk));
    if (waited?.id) {
      const finalized =
        (await finalizeCreditInvoiceManually(waited)) ?? waited;
      return {
        credited: false,
        invoiceId: full.id,
        creditInvoiceId: finalized.id ?? waited.id,
        skipped: "credit_exists_lock",
      };
    }
    // Lock bestaat al (andere worker bezig of klaar). Geen 2e duplicate_credit.
    console.warn(
      "[moneybird] full-credit lock bezet — skip create",
      machineCreditRef
    );
    return {
      credited: false,
      invoiceId: full.id,
      skipped: "credit_lock_busy",
    };
  }

  try {
    // Nogmaals check na lock (andere worker kan net klaar zijn).
    const again =
      (await findSalesInvoiceByReference(machineCreditRef)) ??
      (await findSalesInvoiceByReference(legacyKenmerk));
    if (again?.id) {
      return {
        credited: false,
        invoiceId: full.id,
        creditInvoiceId: again.id,
        skipped: "credit_exists",
      };
    }

    const duplicated = await moneybirdFetch<MoneybirdSalesInvoice>(
      `/sales_invoices/${full.id}/duplicate_creditinvoice.json`,
      {
        method: "PATCH",
        body: JSON.stringify({}),
      }
    );
    if (!duplicated?.id) {
      return {
        credited: false,
        invoiceId: full.id,
        error: "duplicate_creditinvoice_no_id",
      };
    }

    // Direct machine-ref zetten (zichtbare tekst zit al in creditregels).
    // Als PATCH faalt blijft duplicate_creditinvoice bestaan — voorraad toch reverten.
    let updated: MoneybirdSalesInvoice = duplicated;
    try {
      updated = await moneybirdFetch<MoneybirdSalesInvoice>(
        `/sales_invoices/${duplicated.id}.json`,
        {
          method: "PATCH",
          body: JSON.stringify({
            sales_invoice: { reference: machineCreditRef },
          }),
        }
      );
      updated = await dedupeDraftInvoicesByReference(machineCreditRef, updated);
      try {
        await dedupeDraftInvoicesByReference(legacyKenmerk, updated);
      } catch {
        /* ignore */
      }
    } catch (refErr) {
      console.error(
        "[moneybird] credit kenmerk zetten mislukt (credit bestaat al)",
        duplicated.id,
        refErr instanceof Error ? refErr.message : refErr
      );
    }

    console.info(
      "[moneybird] full credit-concept aangemaakt",
      updated.id ?? duplicated.id,
      String(updated.reference ?? machineCreditRef),
      `van ${full.id}`,
      wasPaid ? "(betaalde order)" : "(niet-concept)"
    );

    const finalized =
      (await finalizeCreditInvoiceManually(updated)) ?? updated;

    // Reservering/aftrek meteen terug (niet afhankelijk van Manual-send).
    try {
      const { reverseShopifyOrderInventoryOnCreditOrCancel } = await import(
        "@/lib/inventory-reservations"
      );
      await reverseShopifyOrderInventoryOnCreditOrCancel(sb!, id);
    } catch (invErr) {
      console.error(
        "[moneybird] voorraad reverse na full credit:",
        invErr instanceof Error ? invErr.message : invErr
      );
    }

    return {
      credited: true,
      invoiceId: full.id,
      creditInvoiceId: finalized.id ?? updated.id ?? duplicated.id,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[moneybird] full credit mislukt", full.id, msg);
    return { credited: false, invoiceId: full.id, error: msg };
  } finally {
    if (creditLock === "acquired") {
      try {
        // Lock-rij behouden als idempotency-marker (invoice-id van credit).
        // Geen release: voorkomt 2e credit bij parallelle webhook.
        const creditId = (
          await findSalesInvoiceByReference(machineCreditRef)
        )?.id;
        if (creditId) {
          await storeMoneybirdShopifyInvoiceId(sb!, creditLockKey, creditId);
        } else {
          // Create mislukt: lock vrijgeven zodat een retry wél mag.
          await releaseMoneybirdShopifyInvoiceLock(sb!, creditLockKey);
        }
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Verwijder Moneybird-hoofdfactuur voor een Shopify-order.
 * Standaard alleen draft; met allowUnpaidSent ook onbetaalde verzonden facturen.
 */
export async function deleteSalesInvoiceForShopifyOrderId(
  shopifyOrderId: string,
  opts?: { allowUnpaidSent?: boolean }
): Promise<{ deleted: boolean; invoiceId?: string; skipped?: string; error?: string }> {
  if (!isMoneybirdConfigured()) {
    return { deleted: false, error: "moneybird_not_configured" };
  }
  const id = String(shopifyOrderId ?? "").trim();
  if (!id) return { deleted: false, error: "missing_shopify_order_id" };

  const existing = await findShopifyMainInvoice(id);
  if (!existing?.id) {
    return { deleted: false };
  }

  const full = (await fetchSalesInvoiceById(existing.id)) ?? existing;
  const allowUnpaidSent = Boolean(opts?.allowUnpaidSent);
  const okToDelete = isDraftMoneybirdInvoice(full)
    ? true
    : allowUnpaidSent && canDeleteUnpaidShopifyMainInvoice(full, true);

  if (!okToDelete) {
    console.info(
      "[moneybird] factuur niet verwijderd",
      full.id,
      full.state ?? "?",
      "voor",
      full.reference ?? id
    );
    return {
      deleted: false,
      invoiceId: full.id,
      skipped: `state_${full.state ?? "unknown"}`,
    };
  }

  try {
    await moneybirdFetch<unknown>(`/sales_invoices/${full.id}.json`, {
      method: "DELETE",
    });
    console.info(
      "[moneybird] factuur verwijderd",
      full.id,
      full.state ?? "?",
      "voor",
      full.reference ?? id
    );
    return { deleted: true, invoiceId: full.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[moneybird] factuur verwijderen mislukt", full.id, msg);
    return { deleted: false, invoiceId: full.id, error: msg };
  }
}

/**
 * Maakt een sales invoice in Moneybird voor een Shopify-order.
 * Kenmerk: Klarna/PAY. → Shopify Payment ID; anders shopify:{id}.
 * Koppeling blijft via moneybird_shopify_invoice_locks.
 *
 * Altijd als concept (ook €0 / naleveren / garantie — voor overzicht).
 * Definitief maken gebeurt apart bij fulfillment_status=fulfilled én totaal < €490
 * (€0 via Manual zonder klantmail; &gt;0 via e-mail).
 */
export async function createSalesInvoiceFromShopifyOrder(
  supabase: SupabaseClient,
  order: ShopifyOrder
): Promise<MoneybirdSalesInvoice | null> {
  if (!isMoneybirdConfigured()) {
    console.warn("[moneybird] niet geconfigureerd — factuur overgeslagen.");
    return null;
  }

  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return null;

  const reference = await resolveShopifyMainInvoiceReference(shopifyOrderId);
  let lock = await acquireMoneybirdShopifyInvoiceLock(supabase, shopifyOrderId);
  if (lock === "existing") {
    const existing = await findShopifyMainInvoiceWithRetry(
      shopifyOrderId,
      supabase,
      3,
      250,
      { cheap: true }
    );
    if (existing) {
      console.info(
        "[moneybird] factuur bestaat al (lock) voor",
        reference,
        "— skip create",
        existing.id
      );
      return existing;
    }

    const { data: lockRow } = await supabase
      .from("moneybird_shopify_invoice_locks")
      .select("created_at, moneybird_invoice_id")
      .eq("shopify_order_id", shopifyOrderId)
      .maybeSingle();

    const storedId = String(lockRow?.moneybird_invoice_id ?? "").trim();
    if (storedId) {
      try {
        const byId = await fetchSalesInvoiceById(storedId);
        if (byId) return byId;
      } catch (err) {
        if (!isMoneybirdRateLimitError(err)) throw err;
      }
      // Lock wijst al naar een factuur-id: NOOIT releasen/reclaimen.
      // Tijdelijke Moneybird-fetchfouten veroorzaakten anders een 2e hoofdfactuur
      // met hetzelfde Klarna/PAY-kenmerk (zie o.a. #6571 Heupner).
      console.warn(
        "[moneybird] lock heeft invoice-id maar fetch faalde — skip create (geen reclaim)",
        reference,
        storedId
      );
      return null;
    }

    const ageMs = lockRow?.created_at
      ? Date.now() - new Date(String(lockRow.created_at)).getTime()
      : 0;
    const STALE_LOCK_MS = 5 * 60 * 1000;

    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < STALE_LOCK_MS) {
      // Andere worker is waarschijnlijk nog bezig — niet stelen, langer wachten.
      const waited = await findShopifyMainInvoiceWithRetry(
        shopifyOrderId,
        supabase,
        10,
        500,
        { cheap: true }
      );
      if (waited) return waited;
      console.warn(
        "[moneybird] lock bezet zonder factuur (niet stale) — skip create",
        reference,
        `age=${Math.round(ageMs / 1000)}s`
      );
      return null;
    }

    // Lock ouder dan 5 min ZONDER invoice-id → reclaim (create crashte eerder).
    console.warn(
      "[moneybird] stale invoice lock zonder factuur-id — release + retry",
      reference,
      `age=${Math.round(ageMs / 1000)}s`
    );
    await releaseMoneybirdShopifyInvoiceLock(supabase, shopifyOrderId);
    lock = await acquireMoneybirdShopifyInvoiceLock(supabase, shopifyOrderId);
    if (lock === "existing") {
      const again = await findShopifyMainInvoice(shopifyOrderId, supabase, {
        cheap: true,
      });
      if (again) return again;
      console.warn(
        "[moneybird] lock opnieuw bezet zonder factuur — skip create",
        reference
      );
      return null;
    }
  }

  let created: MoneybirdSalesInvoice | null = null;
  try {
    // Alleen goedkoop zoeken (lock / shopify:{id} / Klarna-kenmerk).
    // Nooit de draft-ordernummer-scan hier: die burned 100+ MB-calls en 429't
    // structureel vóór de POST (orders/create → geen concept, zie #6766).
    if (lock !== "acquired") {
      const existing = await findShopifyMainInvoice(shopifyOrderId, supabase, {
        cheap: true,
      });
      if (existing) {
        console.info(
          "[moneybird] factuur bestaat al voor",
          existing.reference ?? reference,
          "— skip create",
          existing.id
        );
        created = existing;
        return existing;
      }
    }

    // Lock unavailable: korte pause + hercheck (voorkomt dubbele POST bij parallelle webhooks).
    if (lock === "unavailable") {
      await new Promise((r) => setTimeout(r, 750));
      const again = await findShopifyMainInvoice(shopifyOrderId, supabase, {
        cheap: true,
      });
      if (again) {
        console.info(
          "[moneybird] na lock-unavailable hercheck — factuur bestaat",
          again.id,
          again.reference ?? reference
        );
        created = again;
        return again;
      }
    }

    const contact = await findOrCreateContactForShopifyOrder(order);
    const orderName = String(order.name ?? shopifyOrderId).trim();

    let details = await buildInvoiceDetailsFromShopifyOrder(order);
    // Lege order / geen geprijsde regels: toch €0-concept voor overzicht (naleveren/garantie).
    if (!details || details.length === 0) {
      const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
      const { taxRateId } = resolveInvoiceTaxForTitle(orderName || "Order");
      details = [
        {
          description: `${orderName || "Order"} (€0)`,
          price: "0.00",
          amount: "1",
          tax_rate_id: taxRateId,
          ledger_account_id: ledgerAccountId,
        },
      ];
      console.info(
        "[moneybird] order zonder factuurregels — €0-conceptregel",
        shopifyOrderId,
        orderName
      );
    }

    const payload = {
      sales_invoice: {
        contact_id: contact.id,
        reference,
        currency: "EUR",
        prices_are_incl_tax: false,
        details_attributes: details,
      },
    };

    created = await moneybirdFetch<MoneybirdSalesInvoice>("/sales_invoices.json", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    // Race/Klarna: parallelle creates met hetzelfde kenmerk → houd oudste, wis rest-concepten.
    // Extra: shopify:{id} én Klarna/PAY-payment-id als kenmerk tegelijk → cross-ref dedupe.
    if (created?.id && reference) {
      created = await dedupeDraftInvoicesByReference(reference, created);
      created = await dedupeDraftInvoicesForShopifyOrder(
        shopifyOrderId,
        created,
        supabase
      );
    }

    // Verifieer dat alle Shopify-regels op de factuur staan (Moneybird/race kan regels droppen).
    const missingAfterCreate = shopifyLinesMissingFromInvoice(order, created.details);
    if (missingAfterCreate.length > 0 && created.id && details.length > 0) {
      console.warn(
        "[moneybird] concept mist Shopify-regels na create — herstel",
        created.id,
        missingAfterCreate.join(" | ")
      );
      created = await replaceMoneybirdInvoiceDetails({
        invoiceId: created.id,
        contactId: contact.id,
        details,
      });
    }

    const totalIncl = shopifyOrderBillableTotalIncl(order);
    console.info(
      "[moneybird] draft factuur aangemaakt",
      created.id,
      "voor Shopify",
      orderName,
      `kenmerk=${reference}`,
      Number.isFinite(totalIncl) ? `(totaal €${totalIncl.toFixed(2)})` : ""
    );

    // Direct na concept: Mollie tr_ als betaling zetten (Moneybird↔Mollie-aflettering).
    try {
      await registerMolliePaymentOnShopifyInvoice(shopifyOrderId, created.id, {
        orderName,
      });
    } catch (mollieErr) {
      console.error(
        "[moneybird] Mollie tr_ bij concept mislukt (later opnieuw bij sync/versturen):",
        shopifyOrderId,
        mollieErr instanceof Error ? mollieErr.message : mollieErr
      );
    }

    return created;
  } finally {
    if (created?.id) {
      if (lock === "acquired") {
        await storeMoneybirdShopifyInvoiceId(
          supabase,
          shopifyOrderId,
          created.id
        );
      } else {
        // Lock unavailable (RLS/netwerk) of race: mapping tóch best-effort zetten
        // zodat latere updates niet opnieuw creëren.
        try {
          await supabase.from("moneybird_shopify_invoice_locks").upsert(
            {
              shopify_order_id: shopifyOrderId,
              moneybird_invoice_id: created.id,
            },
            { onConflict: "shopify_order_id" }
          );
        } catch (mapErr) {
          console.warn(
            "[moneybird] lock mapping upsert mislukt",
            shopifyOrderId,
            mapErr instanceof Error ? mapErr.message : mapErr
          );
        }
      }
    } else if (lock === "acquired") {
      await releaseMoneybirdShopifyInvoiceLock(supabase, shopifyOrderId);
    }
  }
}

export type MoneybirdProduct = {
  id: string;
  identifier?: string | null;
  description?: string | null;
  title?: string | null;
  price?: string | null;
  currency?: string | null;
  tax_rate_id?: string | null;
  ledger_account_id?: string | null;
};

/** Zelfde conventie als bestaande Moneybird-catalogus: identifier = Shopify product-id. */
export function shopifyProductIdentifier(shopifyProductId: string | number): string {
  return String(shopifyProductId).trim();
}

export async function findProductByIdentifier(
  identifier: string
): Promise<MoneybirdProduct | null> {
  const enc = encodeURIComponent(identifier);
  try {
    return await moneybirdFetch<MoneybirdProduct>(`/products/identifier/${enc}.json`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404")) return null;
    throw err;
  }
}

export async function fetchMoneybirdProductById(
  productId: string
): Promise<MoneybirdProduct | null> {
  const id = String(productId ?? "").trim();
  if (!id) return null;
  try {
    return await moneybirdFetch<MoneybirdProduct>(`/products/${id}.json`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404")) return null;
    throw err;
  }
}

function firstVariantPrice(product: ShopifyAdminProduct): string {
  const raw = product.variants?.[0]?.price;
  const n = typeof raw === "string" ? parseFloat(raw) : Number(raw ?? 0);
  if (!Number.isFinite(n) || n < 0) return "0.00";
  return n.toFixed(2);
}

/**
 * Producten die in Moneybird op 9% btw moeten blijven (niet de standaard 21%).
 * Match op Shopify-/Moneybird-titel.
 */
export function isMoneybirdReducedVatProductTitle(title: string): boolean {
  const n = String(title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!n) return false;
  if (/^volledig rijklaar\b/.test(n)) return true;
  if (/^arbeidskosten\b/.test(n)) return true;
  // Eigen risico (verzekering): altijd 9%, net als arbeid.
  if (/^eigen risico\b/.test(n)) return true;
  if (n.includes("onderhoudspakket") && /(goud|zilver|brons|bronze)/.test(n)) {
    return true;
  }
  return false;
}

function moneybirdTaxRateIdForProductTitle(
  title: string,
  existingTaxRateId?: string | null
): string | null {
  const defaultId = process.env.MONEYBIRD_TAX_RATE_ID?.trim() || "";
  if (!isMoneybirdReducedVatProductTitle(title)) {
    return defaultId || null;
  }
  const ninePct = moneybirdNinePercentTaxRateId();
  if (ninePct) return ninePct;
  // Geen 9%-env: behoud bestaande rate bij update i.p.v. terugzetten naar 21%.
  const existing = String(existingTaxRateId ?? "").trim();
  if (existing) return existing;
  return null;
}

/**
 * Upsert Moneybird-product voor een actief Shopify-product.
 * Draft/archived → verwijderen/deactiveren.
 */
export async function upsertMoneybirdProductFromShopify(
  product: ShopifyAdminProduct
): Promise<{ action: "created" | "updated" | "removed" | "skipped"; productId?: string }> {
  if (!isMoneybirdConfigured()) {
    return { action: "skipped" };
  }

  const shopifyProductId = Number(product.id);
  if (!Number.isFinite(shopifyProductId) || shopifyProductId <= 0) {
    return { action: "skipped" };
  }

  if (!isShopifyProductActive(product)) {
    const removed = await removeMoneybirdProductForShopifyId(shopifyProductId);
    return {
      action: removed.removed ? "removed" : "skipped",
      productId: removed.productId,
    };
  }

  const identifier = shopifyProductIdentifier(shopifyProductId);
  const description = String(product.title ?? "").trim() || `Shopify ${identifier}`;
  const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
  const existing = await findProductByIdentifier(identifier);
  const taxRateId = moneybirdTaxRateIdForProductTitle(
    description,
    existing?.tax_rate_id
  );

  if (isMoneybirdReducedVatProductTitle(description) && !taxRateId) {
    console.warn(
      "[moneybird] 9% btw-product zonder MONEYBIRD_TAX_RATE_ID_9 en zonder bestaande tax_rate — tax_rate_id weggelaten:",
      description
    );
  }

  const productBody: Record<string, string> = {
    identifier,
    description,
    price: firstVariantPrice(product),
    currency: "EUR",
    ledger_account_id: ledgerAccountId,
  };
  if (taxRateId) {
    productBody.tax_rate_id = taxRateId;
  }

  const payload = { product: productBody };

  if (existing?.id) {
    const updated = await moneybirdFetch<MoneybirdProduct>(`/products/${existing.id}.json`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    console.info("[moneybird] product bijgewerkt", updated.id, identifier, description);
    return { action: "updated", productId: updated.id };
  }

  const created = await moneybirdFetch<MoneybirdProduct>("/products.json", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  console.info("[moneybird] product aangemaakt", created.id, identifier, description);
  return { action: "created", productId: created.id };
}

/** Verwijder/deactiveer Moneybird-product gekoppeld aan Shopify product-id. */
export async function removeMoneybirdProductForShopifyId(
  shopifyProductId: string | number
): Promise<{ removed: boolean; productId?: string }> {
  if (!isMoneybirdConfigured()) return { removed: false };

  const identifier = shopifyProductIdentifier(shopifyProductId);
  if (!identifier) return { removed: false };

  const existing = await findProductByIdentifier(identifier);
  if (!existing?.id) return { removed: false };

  try {
    await moneybirdFetch<unknown>(`/products/${existing.id}.json`, { method: "DELETE" });
    console.info("[moneybird] product verwijderd/gedeactiveerd", existing.id, identifier);
    return { removed: true, productId: existing.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Moneybird 404")) return { removed: false };
    throw err;
  }
}

/** Reference voor reparatie-orders (geen Shopify-id). */
export function reparatieReferenceForOrderId(orderId: string): string {
  return `reparatie:${String(orderId ?? "").trim()}`;
}

export function parseReparatieOrderIdFromReference(
  reference: string | null | undefined
): string | null {
  const raw = String(reference ?? "").trim();
  const m = raw.match(/^reparatie:([0-9a-f-]{36})\b/i);
  return m?.[1] ?? null;
}

export type ReparatieInvoiceContactInput = {
  email: string;
  firstname?: string;
  lastname?: string;
  phone?: string;
  address1?: string;
  zipcode?: string;
  city?: string;
};

export type ReparatieInvoiceLineInput = {
  description: string;
  /** Prijs incl. BTW. */
  priceIncl: number;
  quantity?: number;
  shopifyProductId?: number | null;
};

/**
 * Bouw Moneybird-factuurdetails vanuit reparatie-regels (mixed 9%/21%).
 */
export function buildInvoiceDetailsFromReparatieLines(
  lines: ReparatieInvoiceLineInput[],
  orderLabel: string
): MoneybirdInvoiceDetailPayload[] {
  const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
  const details: MoneybirdInvoiceDetailPayload[] = [];
  const label = String(orderLabel ?? "").trim() || "reparatie";

  for (const line of lines) {
    const description = String(line.description ?? "").trim();
    if (!description) continue;
    const qty = Math.max(1, Math.floor(Number(line.quantity ?? 1)));
    const unitIncl = Number(line.priceIncl);
    // €0 toegestaan (garantie / lege reparatie-factuur).
    if (!Number.isFinite(unitIncl) || unitIncl < 0) continue;
    const { taxRateId, vatMultiplier } = resolveInvoiceTaxForTitle(description);
    details.push({
      description: `${description} (${label})`,
      price: unitPriceExclApprox(unitIncl, vatMultiplier),
      amount: String(qty),
      tax_rate_id: taxRateId,
      ledger_account_id: ledgerAccountId,
    });
  }
  return details;
}

/**
 * Maak of update conceptfactuur voor een reparatie-order.
 * Reference = reparatie:{uuid}. Contant-pad: niet aanroepen / deleteReparatieInvoice.
 */
export async function upsertReparatieSalesInvoice(params: {
  orderId: string;
  orderNummer: string;
  contact: ReparatieInvoiceContactInput;
  lines: ReparatieInvoiceLineInput[];
  existingInvoiceId?: string | null;
}): Promise<MoneybirdSalesInvoice | null> {
  if (!isMoneybirdConfigured()) {
    console.warn("[moneybird] niet geconfigureerd — reparatie-factuur overgeslagen.");
    return null;
  }

  const orderId = String(params.orderId ?? "").trim();
  if (!orderId) return null;

  const details = buildInvoiceDetailsFromReparatieLines(
    params.lines,
    params.orderNummer || orderId
  );
  // Ook €0-factuur: lege details → één €0-regel zodat concept wel bestaat.
  if (details.length === 0) {
    const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
    const { taxRateId } = resolveInvoiceTaxForTitle("Reparatie");
    details.push({
      description: `Reparatie (${params.orderNummer || orderId})`,
      price: "0.00",
      amount: "1",
      tax_rate_id: taxRateId,
      ledger_account_id: ledgerAccountId,
    });
  }

  const contact = await findOrUpsertReparatieContact(params.contact);

  const reference = reparatieReferenceForOrderId(orderId);
  const existingId = String(params.existingInvoiceId ?? "").trim();
  let existing: MoneybirdSalesInvoice | null = null;
  if (existingId) {
    existing = await fetchSalesInvoiceById(existingId);
  }
  if (!existing) {
    existing = await findSalesInvoiceByReference(reference);
  }

  if (existing?.id) {
    const full = (await fetchSalesInvoiceById(existing.id)) ?? existing;
    if (!isDraftMoneybirdInvoice(full)) {
      console.info(
        "[moneybird] reparatie-factuur niet meer concept — skip update",
        full.id,
        full.state
      );
      return full;
    }

    // Vergelijk regels: bij gelijke inhoud geen PATCH (voorkomt dubbele regels),
    // behalve als contactgegevens zijn gewijzigd → die wel doorzetten op de factuur.
    const contactChanged =
      String(full.contact_id ?? "") !== String(contact.id ?? "");
    if (invoiceDetailsUnchanged(full.details, details) && !contactChanged) {
      // Contactnaam/-adres kan wel zijn bijgewerkt; forceer snapshot op de factuur.
      const refreshed = await moneybirdFetch<MoneybirdSalesInvoice>(
        `/sales_invoices/${full.id}.json`,
        {
          method: "PATCH",
          body: JSON.stringify({
            sales_invoice: {
              contact_id: contact.id,
              update_contact: true,
            },
          }),
        }
      );
      console.info(
        "[moneybird] reparatie conceptfactuur contact bijgewerkt",
        refreshed.id,
        reference
      );
      return refreshed;
    }

    // Oude regels vernietigen + nieuwe zetten (PATCH zonder _destroy voegt toe).
    const updated = await replaceMoneybirdInvoiceDetails({
      invoiceId: full.id,
      contactId: contact.id,
      reference,
      details,
      updateContact: true,
    });
    console.info("[moneybird] reparatie conceptfactuur bijgewerkt", updated.id, reference);
    return updated;
  }

  const created = await moneybirdFetch<MoneybirdSalesInvoice>("/sales_invoices.json", {
    method: "POST",
    body: JSON.stringify({
      sales_invoice: {
        contact_id: contact.id,
        reference,
        currency: "EUR",
        prices_are_incl_tax: false,
        details_attributes: details,
      },
    }),
  });
  console.info("[moneybird] reparatie conceptfactuur aangemaakt", created.id, reference);
  return created;
}

export async function deleteReparatieSalesInvoice(params: {
  orderId: string;
  invoiceId?: string | null;
}): Promise<{ deleted: boolean; invoiceId?: string; skipped?: string }> {
  if (!isMoneybirdConfigured()) {
    return { deleted: false, skipped: "moneybird_not_configured" };
  }
  const orderId = String(params.orderId ?? "").trim();
  const reference = reparatieReferenceForOrderId(orderId);
  let existing: MoneybirdSalesInvoice | null = null;
  const invId = String(params.invoiceId ?? "").trim();
  if (invId) existing = await fetchSalesInvoiceById(invId);
  if (!existing) existing = await findSalesInvoiceByReference(reference);
  if (!existing?.id) return { deleted: false };

  if (!isDraftMoneybirdInvoice(existing)) {
    return {
      deleted: false,
      invoiceId: existing.id,
      skipped: `state_${existing.state ?? "unknown"}`,
    };
  }

  await moneybirdFetch<unknown>(`/sales_invoices/${existing.id}.json`, {
    method: "DELETE",
  });
  console.info("[moneybird] reparatie conceptfactuur verwijderd", existing.id, reference);
  return { deleted: true, invoiceId: existing.id };
}

/**
 * Sync BP betaald/al_betaald/te_betalen vanuit een Shopify-orderpayload.
 * Enige bron voor die velden na Moneybird-betaling (niet MB-totalen).
 */
async function syncBezorgplannerPaymentFieldsFromShopifyOrder(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  order: ShopifyOrder
): Promise<number> {
  const payments = shopifyOrderPaymentAmounts(order);
  const { data: rows, error } = await supabase
    .from("orders")
    .select("id, betaald, al_betaald, te_betalen")
    .eq("source", "shopify")
    .eq("order_id", shopifyOrderId);

  if (error) {
    throw new Error(`Orders ophalen mislukt: ${error.message}`);
  }

  let updated = 0;
  for (const row of rows ?? []) {
    const same =
      Boolean(row.betaald) === payments.betaald &&
      Math.abs(Number(row.al_betaald ?? 0) - payments.alBetaald) < 0.01 &&
      Math.abs(Number(row.te_betalen ?? 0) - payments.teBetalen) < 0.01;
    if (same) continue;

    const { error: updErr } = await supabase
      .from("orders")
      .update({
        betaald: payments.betaald,
        al_betaald: payments.alBetaald,
        te_betalen: payments.teBetalen,
        bestelling_totaal_prijs: payments.totaal,
      })
      .eq("id", row.id);
    if (updErr) {
      console.error(
        "[moneybird] BP betaling vanuit Shopify sync mislukt",
        row.id,
        updErr.message
      );
      continue;
    }
    updated += 1;
  }
  return updated;
}

/**
 * Onbetaalde Shopify-orders in BP waarvan de Moneybird-hoofdfactuur al `paid` is:
 * Shopify markAsPaid → BP krijgt betaling uit Shopify.
 * Vangt gemiste Moneybird paid-webhooks op (cron).
 *
 * Rate-limit vriendelijk: alleen via lock→invoice-id (1 GET), stop bij 429,
 * kleine batches + korte pauze — webhooks krijgen voorrang op de MB-quota.
 */
export async function reconcileUnpaidShopifyOrdersWithMoneybirdPaid(
  supabase: SupabaseClient,
  opts?: { limit?: number; delayMs?: number }
): Promise<{
  checked: number;
  updated: number;
  shopifyMarked: number;
  errors: number;
  skippedNoLock: number;
  aborted429: boolean;
}> {
  const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 40);
  const delayMs = Math.min(Math.max(opts?.delayMs ?? 500, 0), 5_000);
  // Ruimer ophalen: veel onbetaalde orders hebben nog geen MB-lock.
  const fetchLimit = Math.min(limit * 4, 120);
  const { data: unpaid, error } = await supabase
    .from("orders")
    .select("id, order_id, order_nummer, te_betalen, betaald")
    .eq("source", "shopify")
    .or("betaald.eq.false,te_betalen.gt.0")
    .order("created_at", { ascending: false })
    .limit(fetchLimit);

  if (error) {
    throw new Error(`Unpaid orders ophalen mislukt: ${error.message}`);
  }

  let checked = 0;
  let updated = 0;
  let shopifyMarked = 0;
  let errors = 0;
  let skippedNoLock = 0;
  let aborted429 = false;
  const seen = new Set<string>();

  for (const row of unpaid ?? []) {
    if (checked >= limit) break;
    const shopifyOrderId = String(row.order_id ?? "").trim();
    if (!shopifyOrderId || seen.has(shopifyOrderId)) continue;
    seen.add(shopifyOrderId);

    try {
      // Geen dure findShopifyMainInvoice (meerdere MB-zoekcalls).
      // Zonder lock → geen bekende hoofdfactuur → skip (naloop maakt concept elders).
      const { data: lockRow } = await supabase
        .from("moneybird_shopify_invoice_locks")
        .select("moneybird_invoice_id")
        .eq("shopify_order_id", shopifyOrderId)
        .maybeSingle();
      const invoiceId = String(lockRow?.moneybird_invoice_id ?? "").trim();
      if (!invoiceId) {
        skippedNoLock += 1;
        continue;
      }

      checked += 1;
      const full = await fetchSalesInvoiceById(invoiceId);
      if (!full?.id) continue;
      if (String(full.state ?? "").toLowerCase() !== "paid") {
        if (delayMs > 0) await sleepMs(delayMs);
        continue;
      }

      const result = await markOrdersPaidFromMoneybirdShopifyInvoice(
        supabase,
        full
      );
      if (result.shopifyMarked) shopifyMarked += 1;
      if (result.updated > 0) {
        updated += result.updated;
        console.info(
          "[moneybird] reconcile MB-paid → Shopify → BP",
          row.order_nummer ?? shopifyOrderId,
          full.invoice_id ?? full.id
        );
      }
      if (delayMs > 0) await sleepMs(delayMs);
    } catch (err) {
      errors += 1;
      console.error(
        "[moneybird] reconcile unpaid failed",
        shopifyOrderId,
        err instanceof Error ? err.message : err
      );
      if (isMoneybirdRateLimitError(err)) {
        aborted429 = true;
        console.warn(
          "[moneybird] reconcile gestopt na 429 — webhooks ontzien, volgende cron pakt rest"
        );
        break;
      }
    }
  }

  return {
    checked,
    updated,
    shopifyMarked,
    errors,
    skippedNoLock,
    aborted429,
  };
}

/**
 * Naloop: Shopify-orders in BP zonder Moneybird-hoofdfactuur/lock → concept alsnog
 * aanmaken. Raakt géén voorraad/reserveringen (alleen createSalesInvoiceFromShopifyOrder).
 *
 * Dekt gemiste creates door Moneybird 429 (webhook catch + geen latere update).
 */
export async function backfillMissingShopifyDraftInvoices(
  supabase: SupabaseClient,
  opts?: {
    lookbackHours?: number;
    /** Max. nieuwe facturen per run (rate-limit vriendelijk). */
    maxCreates?: number;
    /** Pauze tussen creates (ms). */
    delayMs?: number;
  }
): Promise<{
  scanned: number;
  missing: number;
  created: number;
  skipped: number;
  errors: number;
  createdOrders: string[];
  errorOrders: Array<{ orderId: string; error: string }>;
}> {
  if (!isMoneybirdConfigured()) {
    return {
      scanned: 0,
      missing: 0,
      created: 0,
      skipped: 0,
      errors: 0,
      createdOrders: [],
      errorOrders: [],
    };
  }

  const lookbackHours = Math.min(
    Math.max(opts?.lookbackHours ?? 72, 1),
    24 * 14
  );
  const maxCreates = Math.min(Math.max(opts?.maxCreates ?? 5, 1), 15);
  const delayMs = Math.min(Math.max(opts?.delayMs ?? 2000, 0), 10_000);
  const sinceIso = new Date(
    Date.now() - lookbackHours * 60 * 60 * 1000
  ).toISOString();

  const { data: rows, error } = await supabase
    .from("orders")
    .select("id, order_id, order_nummer, status, created_at")
    .eq("source", "shopify")
    .gte("created_at", sinceIso)
    .not("order_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(200);

  if (error) {
    throw new Error(`Orders ophalen voor factuur-naloop mislukt: ${error.message}`);
  }

  let scanned = 0;
  let missing = 0;
  let created = 0;
  let skipped = 0;
  let errors = 0;
  const createdOrders: string[] = [];
  const errorOrders: Array<{ orderId: string; error: string }> = [];
  const seen = new Set<string>();

  for (const row of rows ?? []) {
    if (created >= maxCreates) break;
    const shopifyOrderId = String(row.order_id ?? "").trim();
    if (!shopifyOrderId || !/^\d+$/.test(shopifyOrderId)) continue;
    if (seen.has(shopifyOrderId)) continue;
    seen.add(shopifyOrderId);
    scanned += 1;

    const status = String(row.status ?? "").toLowerCase();
    if (status === "geannuleerd" || status === "cancelled") {
      skipped += 1;
      continue;
    }

    try {
      const { data: lockRow } = await supabase
        .from("moneybird_shopify_invoice_locks")
        .select("moneybird_invoice_id")
        .eq("shopify_order_id", shopifyOrderId)
        .maybeSingle();
      const lockedId = String(lockRow?.moneybird_invoice_id ?? "").trim();
      if (lockedId) {
        skipped += 1;
        continue;
      }

      // Geen lock → geen dure MB-zoekactie hier; create is idempotent
      // (vindt bestaande factuur / claimt lock zelf).
      missing += 1;
      const shopifyOrder = await fetchShopifyOrderById(shopifyOrderId);
      if (!shopifyOrder) {
        errors += 1;
        errorOrders.push({
          orderId: shopifyOrderId,
          error: "shopify_order_not_found",
        });
        continue;
      }
      if (shopifyOrder.cancelled_at) {
        skipped += 1;
        continue;
      }

      const inv = await createSalesInvoiceFromShopifyOrder(
        supabase,
        shopifyOrder
      );
      if (inv?.id) {
        created += 1;
        createdOrders.push(
          String(row.order_nummer ?? shopifyOrder.name ?? shopifyOrderId)
        );
        // Zet invoice-id ook op BP-orders (pakketjes/geschiedenis) zodat attach
        // geen dure MB-zoekactie meer nodig heeft.
        try {
          await supabase
            .from("orders")
            .update({ moneybird_invoice_id: String(inv.id) })
            .eq("source", "shopify")
            .eq("order_id", shopifyOrderId)
            .is("moneybird_invoice_id", null);
        } catch (linkErr) {
          console.warn(
            "[moneybird] naloop order.moneybird_invoice_id zetten mislukt",
            shopifyOrderId,
            linkErr instanceof Error ? linkErr.message : linkErr
          );
        }
        console.info(
          "[moneybird] naloop concept aangemaakt",
          row.order_nummer ?? shopifyOrderId,
          inv.id,
          inv.reference
        );
      } else {
        errors += 1;
        errorOrders.push({
          orderId: shopifyOrderId,
          error: "create_returned_null",
        });
      }

      if (delayMs > 0 && created < maxCreates) {
        await sleepMs(delayMs);
      }
    } catch (err) {
      errors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      errorOrders.push({ orderId: shopifyOrderId, error: msg });
      console.error(
        "[moneybird] naloop create mislukt",
        row.order_nummer ?? shopifyOrderId,
        msg
      );
      // Bij aanhoudende 429: stop deze run (webhooks ontzien).
      if (isMoneybirdRateLimitError(err)) {
        console.warn(
          "[moneybird] naloop gestopt na 429 — webhooks ontzien, volgende cron pakt rest"
        );
        break;
      }
    }
  }

  return {
    scanned,
    missing,
    created,
    skipped,
    errors,
    createdOrders,
    errorOrders,
  };
}

/**
 * Koppel ontbrekende moneybird_invoice_id op Shopify-orders via lock / cheap find.
 * Geen draft-scan; stopt bij 429.
 */
export async function linkMissingShopifyInvoiceIdsOnOrders(
  supabase: SupabaseClient,
  opts?: { lookbackHours?: number; limit?: number; delayMs?: number }
): Promise<{ checked: number; linked: number; errors: number; aborted429: boolean }> {
  if (!isMoneybirdConfigured()) {
    return { checked: 0, linked: 0, errors: 0, aborted429: false };
  }

  const lookbackHours = Math.min(Math.max(opts?.lookbackHours ?? 72, 1), 24 * 14);
  const limit = Math.min(Math.max(opts?.limit ?? 25, 1), 80);
  const delayMs = Math.min(Math.max(opts?.delayMs ?? 400, 0), 5_000);
  const sinceIso = new Date(
    Date.now() - lookbackHours * 60 * 60 * 1000
  ).toISOString();

  const { data: rows, error } = await supabase
    .from("orders")
    .select("id, order_id, order_nummer")
    .eq("source", "shopify")
    .is("moneybird_invoice_id", null)
    .not("order_id", "is", null)
    .gte("created_at", sinceIso)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);

  let checked = 0;
  let linked = 0;
  let errors = 0;
  let aborted429 = false;
  const seen = new Set<string>();

  for (const row of rows ?? []) {
    const shopifyOrderId = String(row.order_id ?? "").trim();
    if (!shopifyOrderId || seen.has(shopifyOrderId)) continue;
    seen.add(shopifyOrderId);
    checked += 1;
    try {
      const inv = await findShopifyMainInvoice(shopifyOrderId, supabase, {
        cheap: true,
      });
      const invoiceId = String(inv?.id ?? "").trim();
      if (!invoiceId) {
        if (delayMs > 0) await sleepMs(delayMs);
        continue;
      }
      await supabase
        .from("orders")
        .update({ moneybird_invoice_id: invoiceId })
        .eq("source", "shopify")
        .eq("order_id", shopifyOrderId)
        .is("moneybird_invoice_id", null);
      // Lock herstellen als die leeg was.
      await supabase.from("moneybird_shopify_invoice_locks").upsert(
        {
          shopify_order_id: shopifyOrderId,
          moneybird_invoice_id: invoiceId,
        },
        { onConflict: "shopify_order_id" }
      );
      linked += 1;
      if (delayMs > 0) await sleepMs(delayMs);
    } catch (err) {
      errors += 1;
      console.warn(
        "[moneybird] invoice-id link mislukt",
        row.order_nummer ?? shopifyOrderId,
        err instanceof Error ? err.message : err
      );
      if (isMoneybirdRateLimitError(err)) {
        aborted429 = true;
        break;
      }
    }
  }

  return { checked, linked, errors, aborted429 };
}

/**
 * Naloop: voorraadregels zonder Moneybird-product → product upsert + koppeling.
 * Dekt gemiste products/create|update door MB 429.
 */
export async function backfillMissingMoneybirdProductsForInventory(
  supabase: SupabaseClient,
  ownerEmail: string,
  opts?: { limit?: number; delayMs?: number }
): Promise<{
  checked: number;
  created: number;
  updated: number;
  linked: number;
  errors: number;
  aborted429: boolean;
}> {
  if (!isMoneybirdConfigured()) {
    return {
      checked: 0,
      created: 0,
      updated: 0,
      linked: 0,
      errors: 0,
      aborted429: false,
    };
  }

  const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 40);
  const delayMs = Math.min(Math.max(opts?.delayMs ?? 600, 0), 5_000);

  const { data: rows } = await supabase
    .from("inventory_products")
    .select("shopify_product_id, moneybird_product_ids")
    .eq("owner_email", ownerEmail)
    .not("shopify_product_id", "is", null)
    .order("updated_at", { ascending: false })
    .limit(200);

  const missingIds: number[] = [];
  const seen = new Set<number>();
  for (const row of rows ?? []) {
    const ids = Array.isArray(row.moneybird_product_ids)
      ? row.moneybird_product_ids
      : [];
    if (ids.length > 0) continue;
    const pid = Number(row.shopify_product_id);
    if (!Number.isFinite(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    missingIds.push(pid);
    if (missingIds.length >= limit) break;
  }

  let checked = 0;
  let created = 0;
  let updated = 0;
  let linked = 0;
  let errors = 0;
  let aborted429 = false;

  const { fetchShopifyProductById } = await import("@/lib/shopify-admin");
  const { attachMoneybirdProductIdToInventory } = await import("@/lib/inventory");

  for (const shopifyProductId of missingIds) {
    checked += 1;
    try {
      const product = await fetchShopifyProductById(shopifyProductId);
      if (!product) continue;
      const result = await upsertMoneybirdProductFromShopify(product);
      if (result.action === "created") created += 1;
      if (result.action === "updated") updated += 1;
      if (
        result.productId &&
        result.action !== "removed" &&
        result.action !== "skipped"
      ) {
        linked += await attachMoneybirdProductIdToInventory(
          supabase,
          ownerEmail,
          {
            moneybirdProductId: result.productId,
            shopifyProductId,
            shopifyVariantIds: (product.variants ?? [])
              .map((v) => Number(v.id))
              .filter((id) => Number.isFinite(id) && id > 0),
          }
        );
      }
      if (delayMs > 0) await sleepMs(delayMs);
    } catch (err) {
      errors += 1;
      console.warn(
        "[moneybird] product-naloop mislukt",
        shopifyProductId,
        err instanceof Error ? err.message : err
      );
      if (isMoneybirdRateLimitError(err)) {
        aborted429 = true;
        break;
      }
    }
  }

  return { checked, created, updated, linked, errors, aborted429 };
}

/**
 * Moneybird-hoofdfactuur betaald → Shopify markAsPaid → BP-betaling vanuit Shopify.
 * BP schrijft betaald/al_betaald/te_betalen niet vanuit MB-bedragen; alleen Shopify.
 */
export async function markOrdersPaidFromMoneybirdShopifyInvoice(
  supabase: SupabaseClient,
  invoice: MoneybirdSalesInvoice
): Promise<{
  updated: number;
  shopifyOrderId: string | null;
  shopifyMarked: boolean;
  skipped?: string;
  shopifyError?: string;
}> {
  const shopifyOrderId = await resolveShopifyOrderIdFromMoneybirdMainInvoice(
    supabase,
    invoice
  );
  if (!shopifyOrderId) {
    return {
      updated: 0,
      shopifyOrderId: null,
      shopifyMarked: false,
      skipped: "not_main_shopify_ref",
    };
  }

  const state = String(invoice.state ?? "").trim().toLowerCase();
  if (state && state !== "paid") {
    return {
      updated: 0,
      shopifyOrderId,
      shopifyMarked: false,
      skipped: `state_${state}`,
    };
  }

  // 1) Eerst Shopify — orders/updated webhook werkt BP bij vanuit Shopify.
  const shopifyResult = await markShopifyOrderAsPaid(shopifyOrderId);
  if (!shopifyResult.ok && shopifyResult.error) {
    console.error(
      "[moneybird] Shopify markAsPaid mislukt",
      shopifyOrderId,
      shopifyResult.error
    );
  } else if (shopifyResult.ok) {
    console.info(
      "[moneybird] Shopify-order als betaald gemarkeerd (na MB-factuur)",
      shopifyOrderId,
      shopifyResult.skipped ?? ""
    );
  }

  // 2) Direct BP sync vanuit Shopify (niet wachten op webhook; zelfde bron).
  let updated = 0;
  try {
    const { fetchShopifyOrderById } = await import("@/lib/shopify-admin");
    const shopifyOrder = await fetchShopifyOrderById(shopifyOrderId);
    if (shopifyOrder) {
      updated = await syncBezorgplannerPaymentFieldsFromShopifyOrder(
        supabase,
        shopifyOrderId,
        shopifyOrder
      );
    }
  } catch (syncErr) {
    console.error(
      "[moneybird] BP betaling sync vanuit Shopify mislukt (webhook kan alsnog)",
      shopifyOrderId,
      syncErr instanceof Error ? syncErr.message : syncErr
    );
  }

  console.info(
    "[moneybird] MB paid → Shopify → BP",
    shopifyOrderId,
    `shopifyMarked=${Boolean(shopifyResult.ok)}`,
    `bpUpdated=${updated}`,
    invoice.id
  );

  return {
    updated,
    shopifyOrderId,
    shopifyMarked: Boolean(shopifyResult.ok),
    skipped:
      !shopifyResult.ok && shopifyResult.skipped
        ? shopifyResult.skipped
        : updated === 0 && shopifyResult.skipped
          ? shopifyResult.skipped
          : undefined,
    shopifyError: shopifyResult.error,
  };
}

function isUsableInvoiceEmail(email: string | null | undefined): boolean {
  const e = String(email ?? "").trim().toLowerCase();
  if (!e.includes("@")) return false;
  if (e === "onbekend@koopjefatbike.nl") return false;
  return true;
}

/**
 * Verstuur reparatie-conceptfactuur (draft → open) per e-mail.
 * Retries kort na create (Moneybird is soms nog niet klaar).
 * No-op (skipped state_*) als factuur al geen concept meer is.
 */
export async function sendReparatieSalesInvoice(params: {
  orderId: string;
  invoiceId?: string | null;
  email?: string | null;
}): Promise<{ sent: boolean; invoiceId?: string; skipped?: string; error?: string }> {
  if (!isMoneybirdConfigured()) {
    return { sent: false, skipped: "moneybird_not_configured" };
  }
  const orderId = String(params.orderId ?? "").trim();
  if (!orderId) return { sent: false, skipped: "missing_order_id" };

  const reference = reparatieReferenceForOrderId(orderId);
  const invId = String(params.invoiceId ?? "").trim();
  const email = isUsableInvoiceEmail(params.email) ? String(params.email).trim() : null;

  const maxAttempts = 3;
  let lastError = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      let existing: MoneybirdSalesInvoice | null = null;
      if (invId) existing = await fetchSalesInvoiceById(invId);
      if (!existing) existing = await findSalesInvoiceByReference(reference);
      if (!existing?.id) {
        lastError = "no_invoice";
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350 * attempt));
          continue;
        }
        return { sent: false, skipped: "no_invoice" };
      }

      const full = (await fetchSalesInvoiceById(existing.id)) ?? existing;
      if (!isDraftMoneybirdInvoice(full)) {
        return {
          sent: false,
          invoiceId: full.id,
          skipped: `state_${String(full.state ?? "unknown").toLowerCase()}`,
        };
      }

      const sent = await sendSalesInvoiceByEmail(full.id, {
        emailAddress: email,
      });
      console.info(
        "[moneybird] reparatie factuur verzonden",
        sent.id ?? full.id,
        reference,
        attempt > 1 ? `(poging ${attempt})` : ""
      );
      return { sent: true, invoiceId: sent.id ?? full.id };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(
        "[moneybird] reparatie send poging mislukt",
        attempt,
        reference,
        lastError
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }
  }

  return {
    sent: false,
    skipped: "send_failed",
    error: lastError || "Factuur versturen mislukt",
  };
}

/** Zoek/maak Moneybird-contact voor reparatie (o.a. bij ophaal zonder factuur). */
export async function ensureReparatieContact(
  input: ReparatieInvoiceContactInput
): Promise<MoneybirdContact | null> {
  if (!isMoneybirdConfigured()) return null;
  return findOrUpsertReparatieContact(input);
}

export type MoneybirdEstimate = {
  id: string;
  estimate_id?: string | null;
  /** Alleen bij draft: Moneybird toont dit als concept-{n}. */
  draft_id?: number | string | null;
  state?: string | null;
  reference?: string | null;
  contact_id?: string | null;
  /** True = detail.price is al incl. BTW. */
  prices_are_incl_tax?: boolean | null;
  details?: MoneybirdSalesInvoiceDetail[] | null;
};

/** Zichtbaar offertenummer: estimate_id, of concept-{draft_id} bij drafts. */
export function moneybirdEstimateDisplayNumber(
  estimate: Pick<MoneybirdEstimate, "estimate_id" | "draft_id"> | null | undefined
): string | null {
  if (!estimate) return null;
  const numbered = String(estimate.estimate_id ?? "").trim();
  if (numbered) return numbered;
  const draft = estimate.draft_id;
  if (draft == null || String(draft).trim() === "") return null;
  return `concept-${String(draft).trim()}`;
}

export type ReparatieEstimateImportLine = {
  description: string;
  priceIncl: number;
  quantity: number;
};

export type ReparatieEstimateImport = {
  estimateId: string;
  estimateNumber: string;
  state: string | null;
  contact: {
    email: string;
    firstname: string;
    lastname: string;
    companyName: string;
    phone: string;
    address1: string;
    zipcode: string;
    city: string;
  };
  /** Productregels (excl. arbeid/voorrij). */
  lines: ReparatieEstimateImportLine[];
  arbeidIncl: number;
  voorrijIncl: number;
};

function detailPriceIncl(
  d: MoneybirdSalesInvoiceDetail,
  pricesAreInclTax: boolean
): number {
  const rawIncl =
    d.total_price_incl_tax_with_discount ?? d.total_price_incl_tax ?? null;
  if (rawIncl != null && String(rawIncl).trim() !== "") {
    const n = parseFloat(String(rawIncl).replace(",", "."));
    if (Number.isFinite(n)) return Math.round(n * 100) / 100;
  }
  const unit = parseFloat(String(d.price ?? "0").replace(",", ".")) || 0;
  const qty = Math.max(
    1,
    parseFloat(String(d.amount ?? "1").replace(",", ".")) || 1
  );
  // Moneybird-UI offertes: prijs is vaak al incl. — niet nog eens ×1,21.
  if (pricesAreInclTax) {
    return Math.round(unit * qty * 100) / 100;
  }
  const rawExcl =
    d.total_price_excl_tax_with_discount ?? d.total_price_excl_tax ?? null;
  if (rawExcl != null && String(rawExcl).trim() !== "") {
    const excl = parseFloat(String(rawExcl).replace(",", "."));
    if (Number.isFinite(excl)) {
      const title = String(d.description ?? "");
      const mult = isMoneybirdReducedVatProductTitle(title) ? 1.09 : 1.21;
      return Math.round(excl * mult * 100) / 100;
    }
  }
  const title = String(d.description ?? "");
  const mult = isMoneybirdReducedVatProductTitle(title) ? 1.09 : 1.21;
  return Math.round(unit * qty * mult * 100) / 100;
}

function isArbeidEstimateLine(description: string): boolean {
  return /^arbeid/i.test(description.trim());
}

function isVoorrijEstimateLine(description: string): boolean {
  return /voorrij/i.test(description.trim());
}

export async function fetchMoneybirdEstimateById(
  estimateId: string
): Promise<MoneybirdEstimate | null> {
  if (!isMoneybirdConfigured()) return null;
  const id = String(estimateId ?? "").trim();
  if (!id) return null;
  try {
    return await moneybirdFetch<MoneybirdEstimate>(`/estimates/${id}.json`);
  } catch {
    return null;
  }
}

/**
 * Zoek offerte op zichtbaar offertenummer (estimate_id, bijv. 2024-0042).
 * Gebruikt GET /estimates/find_by_estimate_id/{estimate_id} — list-filter
 * ondersteunt estimate_id niet.
 */
export async function findMoneybirdEstimateByNumber(
  nummer: string
): Promise<MoneybirdEstimate | null> {
  if (!isMoneybirdConfigured()) return null;
  const raw = String(nummer ?? "").trim().replace(/^#/, "");
  if (!raw) return null;

  const candidates = Array.from(
    new Set([
      raw,
      raw.replace(/\s+/g, ""),
      // Soms typen mensen 20240042 i.p.v. 2024-0042
      raw.includes("-") ? raw : raw.replace(/^(\d{4})(\d+)$/, "$1-$2"),
    ])
  );

  for (const c of candidates) {
    try {
      const found = await moneybirdFetch<MoneybirdEstimate>(
        `/estimates/find_by_estimate_id/${encodeURIComponent(c)}.json`
      );
      if (found?.id) return found;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 404 = dit kandidaatnummer bestaat niet; andere errors loggen
      if (!/Moneybird 404/i.test(msg)) {
        console.warn("[moneybird] estimate find_by_estimate_id mislukt", c, err);
      }
    }
  }

  // Fallback: intern Moneybird-id (lang numeriek)
  if (/^\d{10,}$/.test(raw)) {
    return fetchMoneybirdEstimateById(raw);
  }
  return null;
}

/** Offerte + contact omzetten naar invulbare terugbreng-gegevens. */
export async function importReparatieEstimateByNumber(
  nummer: string
): Promise<ReparatieEstimateImport | null> {
  let estimate = await findMoneybirdEstimateByNumber(nummer);
  if (!estimate?.id) return null;
  // Altijd volledige estimate ophalen (find_by mist soms totals / tax-flag).
  estimate = (await fetchMoneybirdEstimateById(estimate.id)) ?? estimate;

  const contactId = String(estimate.contact_id ?? "").trim();
  const contact = contactId ? await getMoneybirdContactById(contactId) : null;
  // Moneybird-administratie werkt vrijwel altijd met incl.-prijzen in de UI.
  // Alleen als de API expliciet false zet, rekenen we BTW bij (onze eigen
  // conceptoffertes). Ontbrekende flag → behandel als incl. (geen ×1,21).
  const pricesAreInclTax = estimate.prices_are_incl_tax !== false;

  const lines: ReparatieEstimateImportLine[] = [];
  let arbeidIncl = 0;
  let voorrijIncl = 0;

  for (const d of estimate.details ?? []) {
    const description = String(d.description ?? "").trim();
    if (!description) continue;
    // Strip eventuele " ( #REP… )" suffix die wij zelf toevoegen
    const clean = description.replace(/\s*\([^)]*#REP[^)]*\)\s*$/i, "").trim();
    const priceIncl = detailPriceIncl(d, pricesAreInclTax);
    const quantity = Math.max(
      1,
      Math.floor(parseFloat(String(d.amount ?? "1").replace(",", ".")) || 1)
    );

    if (isArbeidEstimateLine(clean) || isArbeidEstimateLine(description)) {
      arbeidIncl += priceIncl;
      continue;
    }
    if (isVoorrijEstimateLine(clean) || isVoorrijEstimateLine(description)) {
      voorrijIncl += priceIncl;
      continue;
    }
    lines.push({
      description: clean || description,
      priceIncl:
        quantity > 1
          ? Math.round((priceIncl / quantity) * 100) / 100
          : priceIncl,
      quantity,
    });
  }

  return {
    estimateId: estimate.id,
    estimateNumber:
      moneybirdEstimateDisplayNumber(estimate) ||
      String(nummer).trim() ||
      estimate.id,
    state: estimate.state != null ? String(estimate.state) : null,
    contact: {
      email: String(contact?.email ?? "").trim(),
      firstname: String(contact?.firstname ?? "").trim(),
      lastname: String(contact?.lastname ?? "").trim(),
      companyName: String(contact?.company_name ?? "").trim(),
      phone: String(contact?.phone ?? "").trim(),
      address1: String(contact?.address1 ?? "").trim(),
      zipcode: String(contact?.zipcode ?? "").trim(),
      city: String(contact?.city ?? "").trim(),
    },
    lines,
    arbeidIncl: Math.round(arbeidIncl * 100) / 100,
    voorrijIncl: Math.round(voorrijIncl * 100) / 100,
  };
}

export function reparatieEstimateReferenceForOrderId(orderId: string): string {
  return `reparatie-offerte:${String(orderId ?? "").trim()}`;
}

/**
 * Conceptofferte (estimate) voor winkelafhaal na ophalen.
 * Wordt als draft aangemaakt — niet verzonden.
 */
export async function createReparatieEstimate(params: {
  orderId: string;
  orderNummer: string;
  contact: ReparatieInvoiceContactInput;
  lines: ReparatieInvoiceLineInput[];
}): Promise<MoneybirdEstimate | null> {
  if (!isMoneybirdConfigured()) {
    console.warn("[moneybird] niet geconfigureerd — reparatie-offerte overgeslagen.");
    return null;
  }

  const orderId = String(params.orderId ?? "").trim();
  if (!orderId) return null;

  const details = buildInvoiceDetailsFromReparatieLines(
    params.lines,
    params.orderNummer || orderId
  );
  if (details.length === 0) {
    const ledgerAccountId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID!.trim();
    const { taxRateId } = resolveInvoiceTaxForTitle("Reparatie");
    details.push({
      description: `Reparatie (${params.orderNummer || orderId})`,
      price: "0.00",
      amount: "1",
      tax_rate_id: taxRateId,
      ledger_account_id: ledgerAccountId,
    });
  }

  const contact = await findOrUpsertReparatieContact(params.contact);
  const reference = reparatieEstimateReferenceForOrderId(orderId);

  // Geen send_estimate → blijft concept (draft) voor handmatige/latere facturatie.
  const created = await moneybirdFetch<MoneybirdEstimate>("/estimates.json", {
    method: "POST",
    body: JSON.stringify({
      estimate: {
        contact_id: contact.id,
        reference,
        currency: "EUR",
        prices_are_incl_tax: false,
        details_attributes: details,
      },
    }),
  });

  // Create-response mist soms estimate_id/draft_id — herladen voor zekerheid.
  let estimate = created;
  if (created?.id && !moneybirdEstimateDisplayNumber(created)) {
    const refreshed = await fetchMoneybirdEstimateById(String(created.id));
    if (refreshed) estimate = refreshed;
  }

  const displayNumber = moneybirdEstimateDisplayNumber(estimate);
  const state = String(estimate.state ?? "").trim().toLowerCase();
  if (state && state !== "draft") {
    console.warn(
      "[moneybird] reparatie-offerte onverwachte state (verwacht draft)",
      estimate.id,
      displayNumber,
      state,
      reference
    );
  } else {
    console.info(
      "[moneybird] reparatie conceptofferte aangemaakt (draft, niet verzonden)",
      estimate.id,
      displayNumber,
      state || "draft",
      reference
    );
  }
  return estimate;
}

/** Verwijder conceptofferte (alleen draft). */
export async function deleteReparatieEstimate(params: {
  orderId: string;
  estimateId?: string | null;
}): Promise<{ deleted: boolean; estimateId?: string; skipped?: string }> {
  if (!isMoneybirdConfigured()) {
    return { deleted: false, skipped: "moneybird_not_configured" };
  }
  const orderId = String(params.orderId ?? "").trim();
  const estimateId = String(params.estimateId ?? "").trim();
  let id = estimateId;
  if (!id && orderId) {
    const reference = reparatieEstimateReferenceForOrderId(orderId);
    try {
      const list = await moneybirdFetch<MoneybirdEstimate[]>(
        `/estimates.json?filter=reference:${encodeURIComponent(reference)}&per_page=10`
      );
      const match = (list ?? []).find(
        (e) =>
          String(e.reference ?? "").trim() === reference ||
          String(e.id) === estimateId
      );
      id = String(match?.id ?? "").trim();
      if (match && String(match.state ?? "").toLowerCase() !== "draft") {
        return {
          deleted: false,
          estimateId: match.id,
          skipped: `state_${String(match.state ?? "unknown").toLowerCase()}`,
        };
      }
    } catch (err) {
      console.warn("[moneybird] estimate zoeken mislukt", err);
    }
  }
  if (!id) return { deleted: false, skipped: "no_estimate" };

  try {
    const full = await moneybirdFetch<MoneybirdEstimate>(
      `/estimates/${id}.json`
    );
    const state = String(full.state ?? "").toLowerCase();
    if (state && state !== "draft") {
      return { deleted: false, estimateId: id, skipped: `state_${state}` };
    }
  } catch {
    /* delete proberen */
  }

  await moneybirdFetch<unknown>(`/estimates/${id}.json`, { method: "DELETE" });
  console.info("[moneybird] reparatie conceptofferte verwijderd", id, orderId);
  return { deleted: true, estimateId: id };
}

/**
 * Verwijder een Moneybird-offerte op id (ook open/accepted indien API dat toelaat).
 * Gebruikt bij terugbrengen met bestaande offerte + bevestiging "Offerte verwijderen?".
 */
export async function deleteMoneybirdEstimateById(
  estimateId: string
): Promise<{ deleted: boolean; estimateId?: string; skipped?: string; error?: string }> {
  if (!isMoneybirdConfigured()) {
    return { deleted: false, skipped: "moneybird_not_configured" };
  }
  const id = String(estimateId ?? "").trim();
  if (!id) return { deleted: false, skipped: "no_estimate" };

  try {
    const full = await moneybirdFetch<MoneybirdEstimate>(
      `/estimates/${id}.json`
    );
    const state = String(full.state ?? "").toLowerCase();
    // Al gefactureerd: niet verwijderen
    if (state === "billed") {
      return { deleted: false, estimateId: id, skipped: "state_billed" };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Moneybird 404/i.test(msg)) {
      return { deleted: false, estimateId: id, skipped: "not_found" };
    }
    // Toch delete proberen
  }

  try {
    await moneybirdFetch<unknown>(`/estimates/${id}.json`, {
      method: "DELETE",
    });
    console.info("[moneybird] offerte verwijderd (op verzoek)", id);
    return { deleted: true, estimateId: id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[moneybird] offerte verwijderen mislukt", id, message);
    return { deleted: false, estimateId: id, error: message };
  }
}
