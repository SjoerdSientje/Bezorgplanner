/**
 * Shopify Admin API via Dev Dashboard client credentials (token verloopt na 24 uur).
 * @see https://shopify.dev/docs/apps/build/dev-dashboard/get-api-access-tokens
 */

import { matchesSearchQuery } from "@/lib/search-match";

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION?.trim() || "2025-01";
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export class ShopifyAdminError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: unknown
  ) {
    super(message);
    this.name = "ShopifyAdminError";
  }
}

type ShopifyAdminConfig = {
  shopDomain: string;
  clientId: string;
  clientSecret: string;
};

type TokenCache = {
  accessToken: string;
  scopes: string;
  expiresAt: number;
};

export type ShopifyAdminProductVariant = {
  id: number;
  title: string;
  sku: string | null;
  price: string;
  inventory_quantity?: number | null;
  option1?: string | null;
  option2?: string | null;
  option3?: string | null;
};

export type ShopifyAdminProductOption = {
  id?: number;
  name: string;
  position?: number;
  values: string[];
};

export type ShopifyProductStatus = "active" | "draft" | "archived";

export type ShopifyAdminProduct = {
  id: number;
  title: string;
  handle: string;
  status: string;
  vendor: string;
  product_type: string;
  tags: string;
  image?: { src?: string | null } | null;
  options?: ShopifyAdminProductOption[];
  variants: ShopifyAdminProductVariant[];
};

export function isShopifyProductActive(product: ShopifyAdminProduct): boolean {
  return String(product.status ?? "").toLowerCase() === "active";
}

let tokenCache: TokenCache | null = null;

function normalizeShopDomain(raw: string): string {
  const trimmed = raw.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!trimmed) return "";
  return trimmed.includes(".") ? trimmed : `${trimmed}.myshopify.com`;
}

function getShopifyAdminConfig(): ShopifyAdminConfig | null {
  const shopDomain = normalizeShopDomain(process.env.SHOPIFY_SHOP_DOMAIN ?? "");
  const clientId = process.env.SHOPIFY_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET?.trim() ?? "";
  if (!shopDomain || !clientId || !clientSecret) return null;
  return { shopDomain, clientId, clientSecret };
}

export function isShopifyAdminConfigured(): boolean {
  return getShopifyAdminConfig() !== null;
}

export function getShopifyAdminConfigStatus(): {
  configured: boolean;
  shopDomain: string | null;
  missing: string[];
} {
  const missing: string[] = [];
  if (!process.env.SHOPIFY_SHOP_DOMAIN?.trim()) missing.push("SHOPIFY_SHOP_DOMAIN");
  if (!process.env.SHOPIFY_CLIENT_ID?.trim()) missing.push("SHOPIFY_CLIENT_ID");
  if (!process.env.SHOPIFY_CLIENT_SECRET?.trim()) missing.push("SHOPIFY_CLIENT_SECRET");
  const config = getShopifyAdminConfig();
  return {
    configured: config !== null,
    shopDomain: config?.shopDomain ?? null,
    missing,
  };
}

function parseNextPageInfo(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/i);
    if (!match) continue;
    try {
      return new URL(match[1]).searchParams.get("page_info");
    } catch {
      return null;
    }
  }
  return null;
}

async function requestAccessToken(config: ShopifyAdminConfig): Promise<TokenCache> {
  const url = `https://${config.shopDomain}/admin/oauth/access_token`;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    cache: "no-store",
  });

  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    scope?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    const detail = data.error_description || data.error || data;
    throw new ShopifyAdminError(
      "Shopify access token ophalen mislukt. Controleer Client ID/Secret en of de app op de winkel is geïnstalleerd.",
      res.status,
      detail
    );
  }

  const expiresInSec = Number.isFinite(data.expires_in) ? Number(data.expires_in) : 86399;
  return {
    accessToken: data.access_token,
    scopes: data.scope ?? "",
    expiresAt: Date.now() + expiresInSec * 1000,
  };
}

export async function getShopifyAccessToken(): Promise<string> {
  const config = getShopifyAdminConfig();
  if (!config) {
    throw new ShopifyAdminError(
      "Shopify Admin API niet geconfigureerd. Zet SHOPIFY_SHOP_DOMAIN, SHOPIFY_CLIENT_ID en SHOPIFY_CLIENT_SECRET."
    );
  }

  if (tokenCache && Date.now() < tokenCache.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
    return tokenCache.accessToken;
  }

  tokenCache = await requestAccessToken(config);
  return tokenCache.accessToken;
}

export async function getShopifyAccessTokenInfo(): Promise<{
  scopes: string;
  expiresInSeconds: number;
}> {
  await getShopifyAccessToken();
  if (!tokenCache) {
    throw new ShopifyAdminError("Shopify token cache ontbreekt na ophalen.");
  }
  return {
    scopes: tokenCache.scopes,
    expiresInSeconds: Math.max(0, Math.floor((tokenCache.expiresAt - Date.now()) / 1000)),
  };
}

export async function shopifyAdminFetch(
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const config = getShopifyAdminConfig();
  if (!config) {
    throw new ShopifyAdminError(
      "Shopify Admin API niet geconfigureerd. Zet SHOPIFY_SHOP_DOMAIN, SHOPIFY_CLIENT_ID en SHOPIFY_CLIENT_SECRET."
    );
  }

  const accessToken = await getShopifyAccessToken();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `https://${config.shopDomain}/admin/api/${SHOPIFY_API_VERSION}${normalizedPath}`;

  const res = await fetch(url, {
    ...init,
    headers: {
      "X-Shopify-Access-Token": accessToken,
      Accept: "application/json",
      ...(init.headers ?? {}),
    },
    cache: "no-store",
  });

  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new ShopifyAdminError(
      `Shopify API-fout (${res.status}) voor ${normalizedPath}`,
      res.status,
      detail
    );
  }

  return res;
}

export async function shopifyAdminJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await shopifyAdminFetch(path, init);
  return (await res.json()) as T;
}

export async function shopifyAdminGraphql<T>(
  query: string,
  variables?: Record<string, unknown>
): Promise<T> {
  const body = await shopifyAdminJson<{
    data?: T;
    errors?: Array<{ message?: string }>;
  }>("/graphql.json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (body.errors?.length) {
    throw new ShopifyAdminError(
      body.errors.map((e) => e.message ?? "GraphQL-fout").join("; "),
      undefined,
      body.errors
    );
  }
  if (!body.data) {
    throw new ShopifyAdminError("Shopify GraphQL gaf geen data terug.");
  }
  return body.data;
}

/** Volledige Shopify-order (incl. refunds) via Admin REST. */
export async function fetchShopifyOrderById(
  shopifyOrderId: string
): Promise<import("@/lib/shopify-order").ShopifyOrder | null> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  if (!getShopifyAdminConfig()) return null;
  try {
    const data = await shopifyAdminJson<{
      order?: import("@/lib/shopify-order").ShopifyOrder;
    }>(`/orders/${id}.json`);
    return data.order ?? null;
  } catch (err) {
    if (err instanceof ShopifyAdminError && err.status === 404) return null;
    console.error(
      "[shopify-admin] order ophalen mislukt",
      id,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/** Één Shopify-product ophalen (volledig, voor voorraad-group_key e.d.). */
export async function fetchShopifyProductById(
  productId: number
): Promise<ShopifyAdminProduct | null> {
  const id = Number(productId);
  if (!Number.isFinite(id) || id <= 0) return null;
  try {
    const data = await shopifyAdminJson<{ product?: ShopifyAdminProduct }>(
      `/products/${id}.json`
    );
    return data.product ?? null;
  } catch (err) {
    if (err instanceof ShopifyAdminError && err.status === 404) return null;
    throw err;
  }
}

/** Producttitels ophalen op Shopify product-ids (REST ids=…). */
export async function fetchShopifyProductSummariesByIds(
  productIds: number[]
): Promise<Array<{ id: number; title: string; status: string }>> {
  const unique = Array.from(
    new Set(productIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
  );
  const out: Array<{ id: number; title: string; status: string }> = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const data = await shopifyAdminJson<{ products?: ShopifyAdminProduct[] }>(
      `/products.json?ids=${chunk.join(",")}&limit=${chunk.length}&fields=id,title,status`
    );
    for (const p of data.products ?? []) {
      out.push({
        id: Number(p.id),
        title: String(p.title ?? ""),
        status: String(p.status ?? ""),
      });
    }
  }
  return out;
}

/** Variant-ids → unieke Shopify product-ids (GraphQL nodes). */
export async function resolveShopifyProductIdsFromVariantIds(
  variantIds: number[]
): Promise<number[]> {
  const unique = Array.from(
    new Set(variantIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
  );
  const productIds = new Set<number>();

  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    const gids = chunk.map((id) => `gid://shopify/ProductVariant/${id}`);
    try {
      const data = await shopifyAdminGraphql<{
        nodes: Array<{ product?: { id?: string } | null } | null>;
      }>(
        `query InventoryVariantProducts($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant {
              product { id }
            }
          }
        }`,
        { ids: gids }
      );
      for (const node of data.nodes ?? []) {
        const gid = node?.product?.id;
        if (!gid) continue;
        const m = String(gid).match(/Product\/(\d+)/);
        if (m) productIds.add(Number(m[1]));
      }
    } catch {
      // Fallback: REST per variant (langzamer).
      for (const variantId of chunk) {
        try {
          const data = await shopifyAdminJson<{
            variant?: { product_id?: number };
          }>(`/variants/${variantId}.json?fields=product_id`);
          const pid = Number(data.variant?.product_id ?? 0);
          if (pid > 0) productIds.add(pid);
        } catch {
          // skip missing variant
        }
      }
    }
  }

  return Array.from(productIds);
}

export async function fetchShopifyProductsPage(options?: {
  limit?: number;
  pageInfo?: string | null;
  status?: ShopifyProductStatus;
}): Promise<{
  products: ShopifyAdminProduct[];
  nextPageInfo: string | null;
}> {
  const limit = Math.min(250, Math.max(1, options?.limit ?? 250));
  const params = new URLSearchParams({ limit: String(limit) });
  if (options?.pageInfo) {
    params.set("page_info", options.pageInfo);
  } else if (options?.status) {
    params.set("status", options.status);
  }

  const res = await shopifyAdminFetch(`/products.json?${params.toString()}`);
  const data = (await res.json()) as { products?: ShopifyAdminProduct[] };
  return {
    products: data.products ?? [],
    nextPageInfo: parseNextPageInfo(res.headers.get("link")),
  };
}

export async function fetchAllShopifyProducts(options?: {
  maxPages?: number;
  status?: ShopifyProductStatus;
}): Promise<ShopifyAdminProduct[]> {
  const maxPages = Math.max(1, options?.maxPages ?? 100);
  const all: ShopifyAdminProduct[] = [];
  let pageInfo: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const { products, nextPageInfo } = await fetchShopifyProductsPage({
      pageInfo,
      status: options?.status,
    });
    all.push(...products);
    if (!nextPageInfo || products.length === 0) break;
    pageInfo = nextPageInfo;
  }

  return all;
}

export async function searchShopifyProducts(
  query: string,
  limit = 20,
  options?: { status?: ShopifyProductStatus }
): Promise<ShopifyAdminProduct[]> {
  const q = query.trim();
  if (!q) return [];

  const params = new URLSearchParams({
    limit: String(Math.min(50, Math.max(1, limit))),
    title: q,
  });
  if (options?.status) {
    params.set("status", options.status);
  }

  const res = await shopifyAdminFetch(`/products.json?${params.toString()}`);
  const data = (await res.json()) as { products?: ShopifyAdminProduct[] };
  const products = (data.products ?? []).filter(isShopifyProductActive);

  if (products.length > 0) return products;

  // Fallback: lokale cataloguscache i.p.v. opnieuw alle pagina’s ophalen.
  const all = await fetchActiveShopifyProductsCached();
  return all
    .filter((p) =>
      matchesSearchQuery(`${p.title} ${p.product_type} ${p.tags} ${p.vendor}`, q)
    )
    .slice(0, limit);
}

export type ShopifyCustomCollection = {
  id: number;
  title: string;
  handle: string;
};

/** Shopify custom collection handles voor voorraadcategorieën. */
export const INVENTORY_FIETS_COLLECTION_HANDLE = "alle-fatbikes";
export const INVENTORY_ONDERDEEL_COLLECTION_HANDLE = "onderdelen";
export const INVENTORY_ACCESSOIRE_COLLECTION_HANDLE = "accessoires";

export async function fetchCustomCollections(): Promise<ShopifyCustomCollection[]> {
  const data = await shopifyAdminJson<{ custom_collections?: ShopifyCustomCollection[] }>(
    "/custom_collections.json?limit=250"
  );
  return data.custom_collections ?? [];
}

export async function fetchProductIdsInCollection(collectionId: number): Promise<number[]> {
  const ids: number[] = [];
  let pageInfo: string | null = null;

  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({
      limit: "250",
      collection_id: String(collectionId),
      fields: "id",
    });
    if (pageInfo) {
      params.delete("collection_id");
      params.set("page_info", pageInfo);
    }

    const res = await shopifyAdminFetch(`/products.json?${params.toString()}`);
    const data = (await res.json()) as { products?: { id: number }[] };
    for (const product of data.products ?? []) {
      ids.push(product.id);
    }

    const nextPageInfo = parseNextPageInfo(res.headers.get("link"));
    if (!nextPageInfo || (data.products ?? []).length === 0) break;
    pageInfo = nextPageInfo;
  }

  return ids;
}

/** Volledige productobjecten in een collectie (actief + draft; filter zelf). */
export async function fetchProductsInCollection(
  collectionId: number
): Promise<ShopifyAdminProduct[]> {
  const products: ShopifyAdminProduct[] = [];
  let pageInfo: string | null = null;

  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({
      limit: "250",
      collection_id: String(collectionId),
    });
    if (pageInfo) {
      params.delete("collection_id");
      params.set("page_info", pageInfo);
    }

    const res = await shopifyAdminFetch(`/products.json?${params.toString()}`);
    const data = (await res.json()) as { products?: ShopifyAdminProduct[] };
    for (const product of data.products ?? []) {
      products.push(product);
    }

    const nextPageInfo = parseNextPageInfo(res.headers.get("link"));
    if (!nextPageInfo || (data.products ?? []).length === 0) break;
    pageInfo = nextPageInfo;
  }

  return products;
}

export async function fetchSmartCollections(): Promise<ShopifyCustomCollection[]> {
  const data = await shopifyAdminJson<{ smart_collections?: ShopifyCustomCollection[] }>(
    "/smart_collections.json?limit=250"
  );
  return data.smart_collections ?? [];
}

/** Zoek collectie-id op handle in custom + smart collections. */
export async function findCollectionIdByHandle(handle: string): Promise<number | null> {
  const custom = await fetchCustomCollections();
  const hit = custom.find((c) => c.handle === handle);
  if (hit) return hit.id;
  const smart = await fetchSmartCollections();
  const smartHit = smart.find((c) => c.handle === handle);
  return smartHit?.id ?? null;
}

let fatbikeIdsCache: { ids: Set<number>; expiresAt: number } | null = null;
let fatbikeProductsCache: { products: ShopifyAdminProduct[]; expiresAt: number } | null =
  null;
let fatbikeProductsInflight: Promise<ShopifyAdminProduct[]> | null = null;
let allActiveProductsCache: {
  products: ShopifyAdminProduct[];
  expiresAt: number;
} | null = null;
let allActiveProductsInflight: Promise<ShopifyAdminProduct[]> | null = null;
const FATBIKE_IDS_CACHE_MS = 5 * 60 * 1000;
/** Genoeg pagina’s voor typische catalogus (250/pagina). */
const ALL_ACTIVE_PRODUCTS_MAX_PAGES = 40;

/** Product-IDs in de collectie "alle-fatbikes" (gecached ~5 min). */
export async function fetchFatbikeCollectionProductIds(): Promise<Set<number>> {
  const now = Date.now();
  if (fatbikeIdsCache && fatbikeIdsCache.expiresAt > now) {
    return fatbikeIdsCache.ids;
  }
  // Via productcache: één Shopify-rondje i.p.v. aparte id-fetch.
  const products = await fetchActiveFatbikeProductsCached();
  return new Set(products.map((p) => p.id));
}

/**
 * Actieve producten in "alle-fatbikes" (gecached ~5 min).
 * Voor lokale fiets-zoekfilters wanneer Shopify title-search ruis geeft (ADO Ultra e.d.).
 */
export async function fetchActiveFatbikeProductsCached(): Promise<
  ShopifyAdminProduct[]
> {
  const now = Date.now();
  if (fatbikeProductsCache && fatbikeProductsCache.expiresAt > now) {
    return fatbikeProductsCache.products;
  }
  if (fatbikeProductsInflight) return fatbikeProductsInflight;

  fatbikeProductsInflight = (async () => {
    const collectionId = await findCollectionIdByHandle(
      INVENTORY_FIETS_COLLECTION_HANDLE
    );
    const products = collectionId
      ? (await fetchProductsInCollection(collectionId)).filter(isShopifyProductActive)
      : [];
    const expiresAt = Date.now() + FATBIKE_IDS_CACHE_MS;
    fatbikeProductsCache = { products, expiresAt };
    fatbikeIdsCache = {
      ids: new Set(products.map((p) => p.id)),
      expiresAt,
    };
    return products;
  })().finally(() => {
    fatbikeProductsInflight = null;
  });

  return fatbikeProductsInflight;
}

/**
 * Alle actieve Shopify-producten (gecached ~5 min, gedeelde in-flight fetch).
 * Gebruikt voor snelle lokale zoekfilters i.p.v. herhaalde Admin API title-searches.
 */
export async function fetchActiveShopifyProductsCached(): Promise<
  ShopifyAdminProduct[]
> {
  const now = Date.now();
  if (allActiveProductsCache && allActiveProductsCache.expiresAt > now) {
    return allActiveProductsCache.products;
  }
  if (allActiveProductsInflight) return allActiveProductsInflight;

  allActiveProductsInflight = (async () => {
    const products = (
      await fetchAllShopifyProducts({
        maxPages: ALL_ACTIVE_PRODUCTS_MAX_PAGES,
        status: "active",
      })
    ).filter(isShopifyProductActive);
    allActiveProductsCache = {
      products,
      expiresAt: Date.now() + FATBIKE_IDS_CACHE_MS,
    };
    return products;
  })().finally(() => {
    allActiveProductsInflight = null;
  });

  return allActiveProductsInflight;
}

/** Warm fatbike- + cataloguscache (voor MP/reparatie-formulieren). */
export async function warmupShopifyOrderFormProductCaches(): Promise<void> {
  await Promise.all([
    fetchActiveFatbikeProductsCached(),
    fetchActiveShopifyProductsCached(),
  ]);
}

export async function fetchInventoryCollectionProductIds(): Promise<{
  fietsProductIds: Set<number>;
  onderdeelProductIds: Set<number>;
  accessoireProductIds: Set<number>;
}> {
  const collections = await fetchCustomCollections();
  const fatbikes = collections.find((c) => c.handle === INVENTORY_FIETS_COLLECTION_HANDLE);
  const onderdelen = collections.find((c) => c.handle === INVENTORY_ONDERDEEL_COLLECTION_HANDLE);
  const accessoires = collections.find(
    (c) => c.handle === INVENTORY_ACCESSOIRE_COLLECTION_HANDLE
  );

  const [fietsIds, onderdeelIds, accessoireIds] = await Promise.all([
    fatbikes ? fetchProductIdsInCollection(fatbikes.id) : Promise.resolve([]),
    onderdelen ? fetchProductIdsInCollection(onderdelen.id) : Promise.resolve([]),
    accessoires ? fetchProductIdsInCollection(accessoires.id) : Promise.resolve([]),
  ]);

  return {
    fietsProductIds: new Set(fietsIds),
    onderdeelProductIds: new Set(onderdeelIds),
    accessoireProductIds: new Set(accessoireIds),
  };
}

export type ShopifyMolliePayment = {
  transactionId: string;
  /** Volledige Mollie payment-id, bv. tr_5B8cwPMGnU6qLbRvo7qEZo */
  molliePaymentId: string;
  amount: number;
  processedAt: string | null;
  gateway: string;
};

function collectStringsDeep(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value == null) return;
  if (typeof value === "string" || typeof value === "number") {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsDeep(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectStringsDeep(v, out, depth + 1);
    }
  }
}

function isMollieGateway(gateway: string): boolean {
  const g = gateway.toLowerCase();
  return g.includes("mollie");
}

/**
 * Shopify Payment ID voor clearing-gateways (Klarna, PAY.).
 * Staat in Klarna/Pay. clearing als merchant_reference — niet het Shopify order-id.
 */
export type ShopifyClearingPayment = {
  transactionId: string;
  paymentId: string;
  amount: number;
  processedAt: string | null;
  gateway: string;
};

/** @deprecated gebruik ShopifyClearingPayment */
export type ShopifyKlarnaPayment = ShopifyClearingPayment;

function isKlarnaGateway(gateway: string): boolean {
  const g = gateway.toLowerCase();
  return g.includes("klarna");
}

/**
 * PAY. (pay.nl) in Shopify, bv. "PAY. - in3", "PAY. - SprayPay".
 * Expliciet geen PayPal.
 */
export function isPayGateway(gateway: string): boolean {
  const g = gateway.toLowerCase().trim();
  if (!g || g.includes("paypal")) return false;
  return g.includes("pay.") || g.includes("paynl") || g === "pay";
}

/** Gateways waarbij Moneybird-kenmerk = Shopify Payment ID moet zijn. */
export function isClearingPaymentIdGateway(gateway: string): boolean {
  return isKlarnaGateway(gateway) || isPayGateway(gateway);
}

/** Haal Shopify Payment ID uit Klarna/PAY.-transactie (receipt.payment_id e.d.). */
function extractClearingShopifyPaymentId(tx: Record<string, unknown>): string | null {
  const receipt =
    tx.receipt && typeof tx.receipt === "object"
      ? (tx.receipt as Record<string, unknown>)
      : null;
  const paymentDetails =
    tx.payment_details && typeof tx.payment_details === "object"
      ? (tx.payment_details as Record<string, unknown>)
      : null;

  // Shopify Admin “Payment ID” → meestal receipt.payment_id / tx.payment_id.
  const preferred = [
    receipt?.payment_id,
    receipt?.paymentId,
    receipt?.PaymentId,
    paymentDetails?.payment_id,
    tx.payment_id,
  ];
  for (const raw of preferred) {
    const s = String(raw ?? "").trim();
    if (!s || /^tr_/i.test(s) || /^shopify:/i.test(s)) continue;
    if (s.length >= 8) return s;
  }

  const blobs: string[] = [];
  collectStringsDeep(tx.receipt, blobs);
  collectStringsDeep(tx.payment_details, blobs);
  for (const s of blobs) {
    const t = s.trim();
    if (!t || /^tr_/i.test(t) || /^shopify:/i.test(t)) continue;
    // Typische Shopify/Klarna/PAY. payment ids: UUID of lange hex/base64-achtig.
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t) ||
      /^[0-9a-f]{16,}$/i.test(t) ||
      /^[A-Za-z0-9_-]{12,}$/.test(t)
    ) {
      return t;
    }
  }
  return null;
}

/**
 * Zoek succesvolle Klarna- of PAY.-betaling + Shopify Payment ID op een order.
 * (Voor Moneybird-kenmerk / clearing-koppeling.)
 */
export async function fetchShopifyOrderClearingPayment(
  shopifyOrderId: string
): Promise<ShopifyClearingPayment | null> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  if (!getShopifyAdminConfig()) return null;

  try {
    const data = await shopifyAdminJson<{
      transactions?: Array<Record<string, unknown>>;
    }>(`/orders/${id}/transactions.json`);

    const txs = Array.isArray(data.transactions) ? data.transactions : [];
    const candidates: ShopifyClearingPayment[] = [];

    for (const tx of txs) {
      const gateway = String(tx.gateway ?? "");
      if (!isClearingPaymentIdGateway(gateway)) continue;
      const status = String(tx.status ?? "").toLowerCase();
      if (status && status !== "success" && status !== "pending") continue;
      const kind = String(tx.kind ?? "").toLowerCase();
      if (kind && !["sale", "capture", "authorization"].includes(kind)) continue;

      const paymentId = extractClearingShopifyPaymentId(tx);
      if (!paymentId) continue;

      const amountRaw =
        typeof tx.amount === "number"
          ? tx.amount
          : parseFloat(String(tx.amount ?? "0").replace(",", "."));
      const amount = Number.isFinite(amountRaw) ? amountRaw : 0;
      candidates.push({
        transactionId: String(tx.id ?? ""),
        paymentId,
        amount,
        processedAt: tx.processed_at != null ? String(tx.processed_at) : null,
        gateway,
      });
    }

    if (candidates.length === 0) return null;
    // Prefer capture/sale over authorization; then highest amount.
    candidates.sort((a, b) => b.amount - a.amount);
    return candidates[0]!;
  } catch (err) {
    console.error(
      "[shopify-admin] Klarna/PAY. payment-id ophalen mislukt",
      id,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/** @deprecated gebruik fetchShopifyOrderClearingPayment */
export async function fetchShopifyOrderKlarnaPayment(
  shopifyOrderId: string
): Promise<ShopifyKlarnaPayment | null> {
  return fetchShopifyOrderClearingPayment(shopifyOrderId);
}

/**
 * Mollie-betaling (tr_…) voor een Shopify-order.
 *
 * Shopify wordt alleen gebruikt om te zien of de gateway Mollie is (+ bedrag/datum/ordernaam).
 * De tr_ komt altijd uit de Mollie API (Shopify Mollie-app zet geen tr_ in transactions).
 */
export async function fetchShopifyOrderMolliePayment(
  shopifyOrderId: string,
  opts?: { orderName?: string | null }
): Promise<ShopifyMolliePayment | null> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  if (!getShopifyAdminConfig()) return null;

  try {
    const data = await shopifyAdminJson<{
      transactions?: Array<Record<string, unknown>>;
    }>(`/orders/${id}/transactions.json`);

    const txs = Array.isArray(data.transactions) ? data.transactions : [];
    let mollieGatewayTx: {
      transactionId: string;
      amount: number;
      processedAt: string | null;
      gateway: string;
    } | null = null;

    for (const tx of txs) {
      const gateway = String(tx.gateway ?? "");
      if (!isMollieGateway(gateway)) continue;
      const status = String(tx.status ?? "").toLowerCase();
      if (status && status !== "success") continue;
      const kind = String(tx.kind ?? "").toLowerCase();
      if (kind && !["sale", "capture"].includes(kind)) continue;

      const amountRaw =
        typeof tx.amount === "number"
          ? tx.amount
          : parseFloat(String(tx.amount ?? "0").replace(",", "."));
      const amount = Number.isFinite(amountRaw) ? amountRaw : 0;
      const processedAt = tx.processed_at != null ? String(tx.processed_at) : null;
      const transactionId = String(tx.id ?? "");

      if (!mollieGatewayTx || amount > mollieGatewayTx.amount) {
        mollieGatewayTx = { transactionId, amount, processedAt, gateway };
      }
    }

    // Geen Mollie-gateway → geen Mollie-koppeling nodig (Klarna/PAY./PayPal/etc.).
    if (!mollieGatewayTx) return null;

    const { findMolliePaymentForShopifyOrder, isMollieApiConfigured } = await import(
      "@/lib/mollie"
    );
    if (!isMollieApiConfigured()) {
      console.warn(
        "[shopify-admin] Mollie-order — MOLLIE_API_KEY ontbreekt, kan tr_ niet ophalen",
        id,
        mollieGatewayTx.gateway
      );
      return null;
    }

    let orderName =
      opts?.orderName != null ? String(opts.orderName).trim() || null : null;
    if (!orderName) {
      try {
        const orderData = await shopifyAdminJson<{
          order?: { name?: string | null };
        }>(`/orders/${id}.json?fields=id,name`);
        orderName =
          orderData.order?.name != null ? String(orderData.order.name) : null;
      } catch {
        // match kan nog via metadata.shopify_order_id
      }
    }

    const matched = await findMolliePaymentForShopifyOrder({
      shopifyOrderId: id,
      orderName,
      amount: mollieGatewayTx.amount,
      aroundIso: mollieGatewayTx.processedAt,
    });
    if (!matched) {
      console.warn(
        "[shopify-admin] Mollie API: geen tr_ voor Shopify-order",
        id,
        orderName
      );
      return null;
    }

    console.info(
      "[shopify-admin] Mollie tr_ opgehaald",
      id,
      orderName,
      matched.molliePaymentId
    );
    return {
      transactionId: mollieGatewayTx.transactionId,
      molliePaymentId: matched.molliePaymentId,
      amount: matched.amount > 0.009 ? matched.amount : mollieGatewayTx.amount,
      processedAt:
        matched.paidAt || matched.createdAt || mollieGatewayTx.processedAt,
      gateway: mollieGatewayTx.gateway,
    };
  } catch (err) {
    console.error(
      "[shopify-admin] Mollie-betaling ophalen mislukt",
      id,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/**
 * Markeer Shopify-order als afgehandeld (alle open fulfillment orders fulfilled).
 * Idempotent als er niets meer openstaat. Geen klantnotificatie.
 */
export async function markShopifyOrderAsFulfilled(
  shopifyOrderId: string
): Promise<{ ok: boolean; fulfilled: number; skipped?: string; error?: string }> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, fulfilled: 0, skipped: "invalid_order_id" };
  }
  if (!getShopifyAdminConfig()) {
    return { ok: false, fulfilled: 0, skipped: "shopify_not_configured" };
  }

  try {
    const orderData = await shopifyAdminGraphql<{
      order?: {
        id?: string | null;
        displayFulfillmentStatus?: string | null;
        fulfillmentOrders?: {
          nodes?: Array<{
            id: string;
            status?: string | null;
          }> | null;
        } | null;
      } | null;
    }>(
      `query orderFulfillmentOrders($id: ID!) {
        order(id: $id) {
          id
          displayFulfillmentStatus
          fulfillmentOrders(first: 20) {
            nodes { id status }
          }
        }
      }`,
      { id: `gid://shopify/Order/${id}` }
    );

    if (!orderData.order?.id) {
      return { ok: false, fulfilled: 0, skipped: "order_not_found" };
    }

    const status = String(orderData.order.displayFulfillmentStatus ?? "").toUpperCase();
    if (status === "FULFILLED") {
      return { ok: true, fulfilled: 0, skipped: "already_fulfilled" };
    }

    const openStatuses = new Set(["OPEN", "IN_PROGRESS", "SCHEDULED"]);
    const openOrders = (orderData.order.fulfillmentOrders?.nodes ?? []).filter((fo) =>
      openStatuses.has(String(fo.status ?? "").toUpperCase())
    );

    if (openOrders.length === 0) {
      return { ok: true, fulfilled: 0, skipped: "no_open_fulfillment_orders" };
    }

    let fulfilled = 0;
    const errors: string[] = [];
    for (const fo of openOrders) {
      const result = await shopifyAdminGraphql<{
        fulfillmentCreate?: {
          fulfillment?: { id?: string | null } | null;
          userErrors?: Array<{ message?: string | null }> | null;
        };
      }>(
        `mutation fulfillmentCreate($fulfillment: FulfillmentInput!) {
          fulfillmentCreate(fulfillment: $fulfillment) {
            fulfillment { id }
            userErrors { field message }
          }
        }`,
        {
          fulfillment: {
            notifyCustomer: false,
            lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id }],
          },
        }
      );

      const userErrors = result.fulfillmentCreate?.userErrors ?? [];
      if (userErrors.length > 0) {
        const msg = userErrors.map((e) => e.message ?? "").filter(Boolean).join("; ");
        if (/already|fulfilled|nothing/i.test(msg)) {
          continue;
        }
        errors.push(msg || "fulfillmentCreate userErrors");
        continue;
      }
      if (result.fulfillmentCreate?.fulfillment?.id) fulfilled += 1;
    }

    if (errors.length > 0 && fulfilled === 0) {
      return { ok: false, fulfilled: 0, error: errors.join(" | ") };
    }
    return {
      ok: true,
      fulfilled,
      skipped: fulfilled === 0 ? "nothing_fulfilled" : undefined,
      error: errors.length ? errors.join(" | ") : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      fulfilled: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Markeer Shopify-order als betaald (outstanding → 0).
 * Idempotent: al-betaalde orders geven userErrors die we negeren.
 */
export async function markShopifyOrderAsPaid(
  shopifyOrderId: string
): Promise<{ ok: boolean; skipped?: string; error?: string }> {
  const id = String(shopifyOrderId ?? "").trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, skipped: "invalid_order_id" };
  }
  if (!getShopifyAdminConfig()) {
    return { ok: false, skipped: "shopify_not_configured" };
  }

  try {
    const data = await shopifyAdminGraphql<{
      orderMarkAsPaid?: {
        order?: { id?: string | null } | null;
        userErrors?: Array<{ message?: string | null }> | null;
      };
    }>(
      `mutation orderMarkAsPaid($input: OrderMarkAsPaidInput!) {
        orderMarkAsPaid(input: $input) {
          order { id }
          userErrors { field message }
        }
      }`,
      { input: { id: `gid://shopify/Order/${id}` } }
    );

    const errors = data.orderMarkAsPaid?.userErrors ?? [];
    if (errors.length > 0) {
      const msg = errors.map((e) => e.message ?? "").filter(Boolean).join("; ");
      // Al betaald / niets openstaand → geen fout voor onze flow.
      if (/already paid|nothing to|no outstanding|paid/i.test(msg)) {
        return { ok: true, skipped: "already_paid" };
      }
      return { ok: false, error: msg || "orderMarkAsPaid userErrors" };
    }
    if (!data.orderMarkAsPaid?.order?.id) {
      return { ok: false, error: "orderMarkAsPaid gaf geen order terug" };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Bekend product-id Onderhoudspakket Bronze (override via SHOPIFY_BRONZE_PRODUCT_ID). */
const DEFAULT_BRONZE_PRODUCT_ID = 9015822319883;

function bronzePackageProductGid(): string {
  const fromEnv = String(process.env.SHOPIFY_BRONZE_PRODUCT_ID ?? "").trim();
  const id = /^\d+$/.test(fromEnv) ? fromEnv : String(DEFAULT_BRONZE_PRODUCT_ID);
  return `gid://shopify/Product/${id}`;
}

/**
 * Maakt een eenmalige Shopify-kortingscode: 100% korting op Onderhoudspakket Bronze.
 * Vereist app-scope `write_discounts`.
 */
export async function createBronzePackageDiscountCode(input: {
  code: string;
  endsAt: Date | string;
  title?: string;
}): Promise<{ ok: true; discountGid: string } | { ok: false; error: string }> {
  if (!isShopifyAdminConfigured()) {
    return { ok: false, error: "Shopify Admin API niet geconfigureerd" };
  }

  const code = String(input.code ?? "").trim().toUpperCase();
  if (!code) return { ok: false, error: "Lege kortingscode" };

  const endsAt =
    typeof input.endsAt === "string"
      ? input.endsAt
      : input.endsAt.toISOString();
  const startsAt = new Date().toISOString();
  const title =
    String(input.title ?? "").trim() ||
    `Winkelenquête Bronzen Pakket (${code})`;
  const productGid = bronzePackageProductGid();

  const mutation = `
    mutation CreateBronzeDiscount($basicCodeDiscount: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
        codeDiscountNode { id }
        userErrors { field message code }
      }
    }
  `;

  const basicCodeDiscount = {
    title,
    code,
    startsAt,
    endsAt,
    usageLimit: 1,
    appliesOncePerCustomer: true,
    customerSelection: { all: true },
    customerGets: {
      value: { percentage: 1.0 },
      items: {
        products: {
          productsToAdd: [productGid],
        },
      },
    },
  };

  try {
    const data = await shopifyAdminGraphql<{
      discountCodeBasicCreate?: {
        codeDiscountNode?: { id?: string | null } | null;
        userErrors?: Array<{
          field?: string[] | null;
          message?: string | null;
          code?: string | null;
        }>;
      };
    }>(mutation, { basicCodeDiscount });

    const payload = data.discountCodeBasicCreate;
    const errors = payload?.userErrors ?? [];
    if (errors.length > 0) {
      // Nieuwere API's willen `context` i.p.v. `customerSelection`.
      const msg = errors.map((e) => e.message ?? "").join("; ");
      if (/context|customerSelection|customer selection/i.test(msg)) {
        const retryDiscount = {
          title,
          code,
          startsAt,
          endsAt,
          usageLimit: 1,
          appliesOncePerCustomer: true,
          context: { all: "ALL" as const },
          customerGets: basicCodeDiscount.customerGets,
        };
        const retry = await shopifyAdminGraphql<{
          discountCodeBasicCreate?: {
            codeDiscountNode?: { id?: string | null } | null;
            userErrors?: Array<{ message?: string | null }>;
          };
        }>(mutation, { basicCodeDiscount: retryDiscount });
        const retryErrors = retry.discountCodeBasicCreate?.userErrors ?? [];
        if (retryErrors.length > 0) {
          return {
            ok: false,
            error: retryErrors.map((e) => e.message ?? "").filter(Boolean).join("; ") ||
              "discountCodeBasicCreate userErrors",
          };
        }
        const gid = String(retry.discountCodeBasicCreate?.codeDiscountNode?.id ?? "").trim();
        if (!gid) return { ok: false, error: "Geen discount-id terug van Shopify" };
        return { ok: true, discountGid: gid };
      }
      return { ok: false, error: msg || "discountCodeBasicCreate userErrors" };
    }

    const gid = String(payload?.codeDiscountNode?.id ?? "").trim();
    if (!gid) return { ok: false, error: "Geen discount-id terug van Shopify" };
    return { ok: true, discountGid: gid };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/access|scope|permission|forbidden|401|403/i.test(message)) {
      return {
        ok: false,
        error:
          "Shopify-app mist scope write_discounts. Voeg die toe in Dev Dashboard en herinstalleer de app.",
      };
    }
    return { ok: false, error: message };
  }
}
