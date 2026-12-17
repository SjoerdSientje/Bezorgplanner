import type { SupabaseClient } from "@supabase/supabase-js";
import {
  fetchAllShopifyProducts,
  fetchInventoryCollectionProductIds,
  fetchShopifyProductSummariesByIds,
  isShopifyProductActive,
  resolveShopifyProductIdsFromVariantIds,
  type ShopifyAdminProduct,
  type ShopifyAdminProductVariant,
} from "@/lib/shopify-admin";
import type { ShopifyLineItem, ShopifyOrder, LineItemForJson } from "@/lib/shopify-order";
import {
  buildStructuredLineItems,
  netShopifyLineItemsForInventory,
} from "@/lib/shopify-order";
import { allAccountEmails, getInventoryScanOwnerEmail, shopifyWebhookOrderAppliesToOwner } from "@/lib/account";
import { normalizeEmail } from "@/lib/auth-shared";
import { getAmsterdamCalendarDate, getAmsterdamDayUtcRange } from "@/lib/planning-date";
import {
  buildInventoryStockKeyInfo,
  isInventoryMarketingOverlayTitle,
  type InventoryStockKeyInfo,
} from "@/lib/inventory-stock-key";
import type { ProductDefaultItemsRulesV2 } from "@/lib/product-default-items-rules";
import { getResolvedDefaultItemsForFiets } from "@/lib/product-default-items-rules";
import { loadProductDefaultItemsRules } from "@/lib/product-rules-server";
import {
  fetchMoneybirdProductById,
  findProductByIdentifier,
  isMoneybirdConfigured,
  shopifyProductIdentifier,
} from "@/lib/moneybird";
import {
  isExcludedFromInventory,
  resolveBundleDeduction,
  shouldSkipInventoryDeductionLineItem,
} from "@/lib/inventory-rules";
import {
  clearInventoryPendingProduct,
  enqueueInventoryPendingProduct,
  isShopifyProductLinkedToInventory,
} from "@/lib/inventory-pending";
import { isOrderMarkedCompleted } from "@/lib/order-completion";
import { scoreSearchMatch } from "@/lib/search-match";
import { findInventoryStockPool } from "@/lib/inventory-stock-pools";

export type InventoryCategory = "fiets" | "onderdeel" | "accessoire" | "overig";
export type InventorySource =
  | "shopify"
  | "marktplaats"
  | "winkel"
  | "handmatig"
  | "moneybird"
  | "reparatie";
export type InventoryMutationType = "inkomend" | "uitgaand" | "correctie";

export const LOW_STOCK_THRESHOLD = 3;
export const INITIAL_STOCK = 10;

/**
 * PostgREST `.contains()` op jsonb-kolommen (shopify_variant_ids, moneybird_product_ids)
 * vereist een JSON-string. Een JS-array geeft "invalid input syntax for type json"
 * en de lookup faalt stil — Combi-Deal-varianten matchen dan niet op de voorraadregel.
 */
function jsonbContains(values: Array<string | number>): string {
  return JSON.stringify(values);
}

/** Effectieve drempel: per-regel waarde, anders globale default (3). */
export function effectiveLowStockThreshold(
  threshold: number | null | undefined
): number {
  if (threshold == null || !Number.isFinite(Number(threshold))) {
    return LOW_STOCK_THRESHOLD;
  }
  return Math.max(0, Math.floor(Number(threshold)));
}

export type InventoryProductRow = {
  id: string;
  owner_email: string;
  shopify_product_id: number;
  shopify_variant_id: number;
  title: string;
  variant_title: string | null;
  product_type: string | null;
  vendor: string | null;
  tags: string | null;
  category: InventoryCategory;
  stock_quantity: number;
  image_url: string | null;
  group_key: string;
  model_name: string | null;
  color_name: string | null;
  shopify_variant_ids: number[];
  /** Moneybird product ids gekoppeld aan deze voorraadrij (via Shopify product sync). */
  moneybird_product_ids: string[];
  levertijd: string | null;
  /** YYYY-MM-DD; toekomstige restock → toont als levertijd in de lijst. */
  restock_datum: string | null;
  opmerking: string | null;
  /**
   * Drempel voor het "voorraad laag"-WhatsApp-appje (verkoopbaar ≤ deze waarde).
   * NULL = standaard (LOW_STOCK_THRESHOLD). 0 = geen laag-appje.
   * Uitverkocht-appje (verkoopbaar ≤ 0) gaat altijd, ongeacht deze waarde.
   */
  low_stock_threshold: number | null;
  /** Alleen in API-responses: som van openstaande reserveringen. */
  reserved_quantity?: number;
  /** Alleen in API-responses: stock − reserved (mag negatief). */
  sellable_quantity?: number;
  /**
   * Gedeeld totaal waar deze regel onder hangt. De eigen stock_quantity blijft
   * de onderliggende voorraad; het totaal in de lijst is de som van de groep.
   */
  stock_pool_id?: string | null;
  stock_pool_title?: string | null;
  last_mutation_source: InventorySource | null;
  created_at: string;
  updated_at: string;
};

export type InventoryMutationRow = {
  id: string;
  product_id: string;
  mutation_type: InventoryMutationType;
  quantity: number;
  stock_before: number;
  stock_after: number;
  source: InventorySource;
  note: string | null;
  order_reference: string | null;
  order_producten: string | null;
  created_at: string;
};

export type LineItemForDeduction = {
  name?: string | null;
  quantity?: number | null;
  product_id?: string | number | null;
  variant_id?: string | number | null;
  /** Directe koppeling naar inventory_products.id (standaard-inbegrepen met voorraadregel). */
  inventory_product_id?: string | null;
  /** Moneybird product id (factuurregel) → inventory_products.moneybird_product_ids. */
  moneybird_product_id?: string | null;
};

type InventoryGroup = {
  stockInfo: InventoryStockKeyInfo;
  entries: Array<{ product: ShopifyAdminProduct; variant: ShopifyAdminProductVariant }>;
};

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export type InventoryCategoryMap = {
  fietsProductIds: Set<number>;
  onderdeelProductIds: Set<number>;
  accessoireProductIds: Set<number>;
};

export function classifyInventoryCategory(
  product: ShopifyAdminProduct,
  categoryMap: InventoryCategoryMap
): InventoryCategory {
  if (categoryMap.fietsProductIds.has(product.id)) return "fiets";
  // Accessoires wint van onderdelen als product in beide collecties staat.
  if (categoryMap.accessoireProductIds?.has(product.id)) return "accessoire";
  if (categoryMap.onderdeelProductIds.has(product.id)) return "onderdeel";
  return "overig";
}

function productImageUrl(product: ShopifyAdminProduct): string | null {
  const img = product.image?.src;
  return img ?? null;
}

function buildInventoryGroups(products: ShopifyAdminProduct[]): Map<string, InventoryGroup> {
  const groups = new Map<string, InventoryGroup>();

  for (const product of products) {
    if (isExcludedFromInventory(product)) continue;

    for (const variant of product.variants ?? []) {
      const stockInfo = buildInventoryStockKeyInfo(product, variant);
      const existing = groups.get(stockInfo.groupKey);
      if (existing) {
        existing.entries.push({ product, variant });
      } else {
        groups.set(stockInfo.groupKey, { stockInfo, entries: [{ product, variant }] });
      }
    }
  }

  return groups;
}

function pickRepresentativeEntry(group: InventoryGroup): {
  product: ShopifyAdminProduct;
  variant: ShopifyAdminProductVariant;
} {
  // Fysieke fiets (niet combi/family/basic deal) heeft voorrang als voorraadrij-identiteit.
  const physical = group.entries.filter(
    (e) => !isInventoryMarketingOverlayTitle(e.product.title)
  );
  const pool = physical.length > 0 ? physical : group.entries;
  const withImage = pool.find((e) => e.product.image?.src);
  return withImage ?? pool[0];
}

function unionVariantIds(...lists: Array<Iterable<number>>): number[] {
  const set = new Set<number>();
  for (const list of lists) {
    for (const id of Array.from(list)) {
      const n = Number(id);
      if (Number.isFinite(n) && n > 0) set.add(n);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

function variantIdsForGroup(group: InventoryGroup): number[] {
  return Array.from(new Set(group.entries.map((e) => e.variant.id))).sort((a, b) => a - b);
}

function groupKeyModelToken(groupKey: string): string {
  return String(groupKey ?? "")
    .toLowerCase()
    .replace(/^product:/, "")
    .split("|")[0] ?? "";
}

/** Voorkom merge van fysiek onverenigbare fietsen (bijv. skinny vs fatbike). */
function isIncompatibleInventoryGroupKeys(a: string, b: string): boolean {
  const ta = groupKeyModelToken(a);
  const tb = groupKeyModelToken(b);
  if (!ta || !tb) return false;
  const skinnyA = /\bskinny/.test(ta) || ta.includes("skinnybike");
  const skinnyB = /\bskinny/.test(tb) || tb.includes("skinnybike");
  if (skinnyA !== skinnyB) return true;
  return false;
}

function rowMatchesGroup(
  row: InventoryProductRow,
  groupKey: string,
  variantIds: Set<number>
): boolean {
  if (row.group_key === groupKey) return true;
  const sharesVariant =
    variantIds.has(row.shopify_variant_id) ||
    (row.shopify_variant_ids ?? []).some((id) => variantIds.has(id));
  if (!sharesVariant) return false;
  // Vervuilde variant-ids van een eerdere foute merge mogen geen skinny↔fat merge triggeren.
  if (isIncompatibleInventoryGroupKeys(String(row.group_key ?? ""), groupKey)) {
    return false;
  }
  return true;
}

function pickPrimaryRow(
  matches: InventoryProductRow[],
  groupKey: string
): InventoryProductRow {
  return [...matches].sort((a, b) => {
    if (a.group_key === groupKey && b.group_key !== groupKey) return -1;
    if (b.group_key === groupKey && a.group_key !== groupKey) return 1;
    return a.created_at.localeCompare(b.created_at);
  })[0];
}

async function mergeDuplicateRows(
  supabase: SupabaseClient,
  primaryId: string,
  duplicates: InventoryProductRow[]
): Promise<void> {
  for (const dup of duplicates) {
    await supabase.from("inventory_mutations").update({ product_id: primaryId }).eq("product_id", dup.id);
    await supabase.from("inventory_products").delete().eq("id", dup.id);
  }
}

async function upsertInventoryGroups(
  supabase: SupabaseClient,
  ownerEmail: string,
  groups: Map<string, InventoryGroup>,
  categoryMap: InventoryCategoryMap,
  existingRows: InventoryProductRow[],
  options?: { createIfMissing?: boolean }
): Promise<{ inserted: number; updated: number; existingRows: InventoryProductRow[]; variantCount: number }> {
  let inserted = 0;
  let updated = 0;
  let variantCount = 0;
  let rows = existingRows;
  const createIfMissing = options?.createIfMissing === true;

  for (const group of Array.from(groups.values())) {
    variantCount += group.entries.length;

    const { product, variant } = pickRepresentativeEntry(group);
    const { stockInfo } = group;
    const incomingVariantIds = variantIdsForGroup(group);
    const variantIdSet = new Set(incomingVariantIds);
    const category = classifyInventoryCategory(product, categoryMap);
    const imageUrl = productImageUrl(product);
    const incomingIsOverlay = isInventoryMarketingOverlayTitle(product.title);

    const matches = rows.filter((row) =>
      rowMatchesGroup(row, stockInfo.groupKey, variantIdSet)
    );

    const mergedVariantIds = unionVariantIds(
      incomingVariantIds,
      ...matches.map((row) => [
        row.shopify_variant_id,
        ...(row.shopify_variant_ids ?? []),
      ])
    );

    // Marketing-deal op bestaande fysieke groep: alleen variant-ids koppelen.
    // Geen match (bijv. "LT5000 Combideal" terwijl LT5000 nog niet bestaat) → wél nieuwe
    // voorraadrij op de schoongemaakte group_key; latere base-fiets merge't daarop.
    if (matches.length > 0 && incomingIsOverlay) {
      const primary = pickPrimaryRow(matches, stockInfo.groupKey);
      const duplicates = matches.filter((row) => row.id !== primary.id);
      if (duplicates.length > 0) {
        await mergeDuplicateRows(supabase, primary.id, duplicates);
        const duplicateIds = new Set(duplicates.map((row) => row.id));
        rows = rows.filter((row) => !duplicateIds.has(row.id));
      }

      const { error } = await supabase
        .from("inventory_products")
        .update({
          shopify_variant_ids: mergedVariantIds,
          group_key: stockInfo.groupKey,
        })
        .eq("id", primary.id);

      if (!error) {
        updated++;
        rows = rows.map((row) =>
          row.id === primary.id
            ? ({
                ...row,
                shopify_variant_ids: mergedVariantIds,
                group_key: stockInfo.groupKey,
              } as InventoryProductRow)
            : row
        );
      }
      continue;
    }

    const payload = {
      shopify_product_id: product.id,
      shopify_variant_id: variant.id,
      shopify_variant_ids: mergedVariantIds,
      group_key: stockInfo.groupKey,
      title: stockInfo.displayTitle,
      variant_title: stockInfo.trimLabel,
      model_name: stockInfo.modelName,
      color_name: stockInfo.colorName,
      product_type: product.product_type || null,
      vendor: product.vendor || null,
      tags: product.tags || null,
      category,
      image_url: imageUrl,
    };

    if (matches.length > 0) {
      const primary = pickPrimaryRow(matches, stockInfo.groupKey);
      const duplicates = matches.filter((row) => row.id !== primary.id);
      if (duplicates.length > 0) {
        await mergeDuplicateRows(supabase, primary.id, duplicates);
        const duplicateIds = new Set(duplicates.map((row) => row.id));
        rows = rows.filter((row) => !duplicateIds.has(row.id));
      }

      const stockQuantity = Math.max(
        primary.stock_quantity,
        ...matches.map((row) => row.stock_quantity)
      );

      // Onderliggende voorraad in een kabel-groep houdt zijn eigen naam.
      const updatePayload: Record<string, unknown> = { ...payload, stock_quantity: stockQuantity };
      if (
        findInventoryStockPool(primary.group_key) ||
        findInventoryStockPool(payload.group_key)
      ) {
        delete updatePayload.title;
        delete updatePayload.color_name;
      }

      const { error } = await supabase
        .from("inventory_products")
        .update(updatePayload)
        .eq("id", primary.id);

      if (!error) {
        updated++;
        rows = rows.map((row) =>
          row.id === primary.id
            ? ({ ...row, ...updatePayload, stock_quantity: stockQuantity } as InventoryProductRow)
            : row
        );
      }
      continue;
    }

    if (!createIfMissing) {
      continue;
    }

    const { data: insertedRow, error } = await supabase
      .from("inventory_products")
      .insert({
        owner_email: ownerEmail,
        ...payload,
        stock_quantity: INITIAL_STOCK,
      })
      .select("*")
      .single();

    if (!error && insertedRow) {
      inserted++;
      rows.push(insertedRow as InventoryProductRow);
    }
  }

  return { inserted, updated, existingRows: rows, variantCount };
}

/**
 * Ontkoppel of verwijder een Shopify-product uit voorraad.
 * - Marketing-deal (combi/family/basic): nooit de fysieke voorraadrij wissen; alleen variant-ids loskoppelen.
 * - Fysiek product: rij verwijderen als dit de eigenaar is, anders alleen variant-ids strippen.
 */
export async function removeInventoryProductByShopifyId(
  supabase: SupabaseClient,
  ownerEmail: string,
  shopifyProductId: number,
  options?: {
    variantIds?: number[];
    title?: string | null;
  }
): Promise<number> {
  const variantIds = unionVariantIds(options?.variantIds ?? []);
  const titleHint = String(options?.title ?? "").trim();
  const incomingIsOverlay =
    titleHint.length > 0 ? isInventoryMarketingOverlayTitle(titleHint) : false;

  let touched = 0;

  // Altijd: strip bekende variant-ids uit alle rijen (deal loskoppelen onder V8).
  if (variantIds.length > 0) {
    const { data: candidatesRaw } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail);

    for (const row of (candidatesRaw ?? []) as InventoryProductRow[]) {
      const current = unionVariantIds([
        row.shopify_variant_id,
        ...(row.shopify_variant_ids ?? []),
      ]);
      const remaining = current.filter((id) => !variantIds.includes(id));
      if (remaining.length === current.length) continue;

      // Deal-ontkoppeling: voorraadrij blijft, aantallen blijven.
      if (remaining.length === 0 && row.shopify_product_id === shopifyProductId && !incomingIsOverlay) {
        const { error } = await supabase.from("inventory_products").delete().eq("id", row.id);
        if (!error) touched++;
        continue;
      }

      const nextPrimaryVariant = remaining[0] ?? row.shopify_variant_id;
      const { error } = await supabase
        .from("inventory_products")
        .update({
          shopify_variant_ids: remaining.length > 0 ? remaining : current,
          shopify_variant_id: nextPrimaryVariant,
        })
        .eq("id", row.id);
      if (!error) touched++;
    }
  }

  const { data: ownedRowsRaw } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("shopify_product_id", shopifyProductId);

  const ownedRows = (ownedRowsRaw ?? []) as InventoryProductRow[];

  for (const row of ownedRows) {
    // Marketing-overlay (combi/family/basic): voorraad niet aanpassen.
    if (incomingIsOverlay) {
      continue;
    }

    // products/delete stuurt vaak alleen { id }. Geen titel → niet wissen als de
    // rij duidelijk een gedeelde groep is (meerdere variant-ids): voorkomt dat een
    // oude deal-eigenaar de V8-voorraad weggooit.
    if (titleHint.length === 0 && variantIds.length === 0) {
      const shared = (row.shopify_variant_ids?.length ?? 0) > 1;
      if (shared) continue;
    }

    const { error } = await supabase.from("inventory_products").delete().eq("id", row.id);
    if (!error) touched++;
  }

  return touched;
}

/**
 * Incrementele sync van één Shopify-product (create/update/status-change).
 * - Combi/family/basic deal → onderliggende groep (zelfde model+kleur), geen aparte voorraadrij.
 * - Nieuw model of kleur → nieuwe voorraadrij.
 * - Inactive/excluded → ontkoppelen (deal) of rij verwijderen (fysiek product).
 *
 * Wachtrij (“Nieuwe producten”):
 * - create / sync → enqueue als actief + nog niet gekoppeld
 * - update → draft→active, of actief zonder pending-rij (gemiste draft-webhook);
 *   al-actieve pending alleen metadata bijwerken
 */
export async function syncInventoryProductFromShopify(
  supabase: SupabaseClient,
  ownerEmail: string,
  product: ShopifyAdminProduct,
  opts?: { event?: "create" | "update" | "sync" }
): Promise<{ inserted: number; updated: number; removed: number; enqueued?: boolean }> {
  const event = opts?.event ?? "sync";
  const shopifyProductId = Number(product.id);
  if (!Number.isFinite(shopifyProductId) || shopifyProductId <= 0) {
    return { inserted: 0, updated: 0, removed: 0 };
  }

  const variantIds = (product.variants ?? [])
    .map((v) => Number(v.id))
    .filter((id) => Number.isFinite(id) && id > 0);

  if (!isShopifyProductActive(product) || isExcludedFromInventory(product)) {
    const removed = await removeInventoryProductByShopifyId(
      supabase,
      ownerEmail,
      shopifyProductId,
      { variantIds, title: product.title }
    );
    // Bewaar pending met niet-active status (verborgen in UI) zodat draft→active
    // later wél weer in de wachtrij kan; wis niet hard.
    try {
      const { markInventoryPendingInactive } = await import("@/lib/inventory-pending");
      await markInventoryPendingInactive(supabase, ownerEmail, product);
    } catch {
      await clearInventoryPendingProduct(supabase, ownerEmail, shopifyProductId);
    }
    return { inserted: 0, updated: 0, removed };
  }

  const linked = await isShopifyProductLinkedToInventory(
    supabase,
    ownerEmail,
    shopifyProductId,
    variantIds
  );

  // Nog niet gekoppeld: create/sync enqueue; update alleen bij draft/andere → active.
  if (!linked) {
    if (event === "update") {
      const { touchInventoryPendingOnUpdate } = await import("@/lib/inventory-pending");
      const touched = await touchInventoryPendingOnUpdate(
        supabase,
        ownerEmail,
        product
      );
      return {
        inserted: 0,
        updated: 0,
        removed: 0,
        enqueued: touched.enqueued,
      };
    }
    const { enqueued } = await enqueueInventoryPendingProduct(
      supabase,
      ownerEmail,
      product
    );
    return { inserted: 0, updated: 0, removed: 0, enqueued };
  }

  await clearInventoryPendingProduct(supabase, ownerEmail, shopifyProductId);

  const categoryMap = await fetchInventoryCollectionProductIds();

  // Onderdelen/accessoires die al gekoppeld zijn: metadata niet via fiets-grouping forceren.
  if (isPartsCollectionProduct(shopifyProductId, categoryMap)) {
    return { inserted: 0, updated: 0, removed: 0 };
  }

  const groups = buildInventoryGroups([product]);
  const keepGroupKeys = new Set(groups.keys());
  const groupKeys = Array.from(keepGroupKeys);

  let existingRows: InventoryProductRow[] = [];
  if (groupKeys.length > 0) {
    const { data: byGroup } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .in("group_key", groupKeys);
    existingRows = (byGroup ?? []) as InventoryProductRow[];
  }

  const { data: byProduct } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("shopify_product_id", shopifyProductId);

  const seen = new Set(existingRows.map((r) => r.id));
  for (const row of (byProduct ?? []) as InventoryProductRow[]) {
    if (!seen.has(row.id)) {
      existingRows.push(row);
      seen.add(row.id);
    }
  }

  if (variantIds.length > 0) {
    const { data: allRows } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail);
    for (const row of (allRows ?? []) as InventoryProductRow[]) {
      if (seen.has(row.id)) continue;
      const ids = new Set(
        unionVariantIds([row.shopify_variant_id, ...(row.shopify_variant_ids ?? [])])
      );
      if (variantIds.some((id) => ids.has(id))) {
        existingRows.push(row as InventoryProductRow);
        seen.add(row.id);
      }
    }
  }

  // Alleen updaten van bestaande groepen — nooit nieuwe insert via webhook.
  if (existingRows.length === 0) {
    if (event === "update") {
      const { touchInventoryPendingOnUpdate } = await import("@/lib/inventory-pending");
      const touched = await touchInventoryPendingOnUpdate(
        supabase,
        ownerEmail,
        product
      );
      return {
        inserted: 0,
        updated: 0,
        removed: 0,
        enqueued: touched.enqueued,
      };
    }
    const { enqueued } = await enqueueInventoryPendingProduct(
      supabase,
      ownerEmail,
      product
    );
    return { inserted: 0, updated: 0, removed: 0, enqueued };
  }

  const { inserted, updated, existingRows: afterUpsert } = await upsertInventoryGroups(
    supabase,
    ownerEmail,
    groups,
    categoryMap,
    existingRows,
    { createIfMissing: false }
  );

  const orphanIds = afterUpsert
    .filter(
      (row) =>
        row.shopify_product_id === shopifyProductId &&
        !keepGroupKeys.has(row.group_key) &&
        !isInventoryMarketingOverlayTitle(product.title)
    )
    .map((row) => row.id);

  let removed = 0;
  if (orphanIds.length > 0) {
    const { data: deletedRows, error } = await supabase
      .from("inventory_products")
      .delete()
      .in("id", orphanIds)
      .select("id");
    if (!error) removed = deletedRows?.length ?? 0;
  }

  return { inserted, updated, removed };
}

function isPartsCollectionProduct(
  productId: number,
  categoryMap: InventoryCategoryMap
): boolean {
  return (
    categoryMap.onderdeelProductIds.has(productId) ||
    categoryMap.accessoireProductIds.has(productId)
  );
}

export async function syncInventoryFromShopify(
  supabase: SupabaseClient,
  ownerEmail: string
): Promise<{
  inserted: number;
  updated: number;
  removed: number;
  total: number;
  enqueued: number;
}> {
  const allProducts = await fetchAllShopifyProducts();
  const categoryMap = await fetchInventoryCollectionProductIds();

  // Fietsen e.d.: alleen bestaande groepen bijwerken (geen auto-insert nieuwe regels).
  const bikeProducts = allProducts.filter((product) => {
    if (!isShopifyProductActive(product) || isExcludedFromInventory(product)) return false;
    if (isPartsCollectionProduct(product.id, categoryMap)) return false;
    return true;
  });
  const groups = buildInventoryGroups(bikeProducts);

  const { data: existingRowsRaw } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail);

  const existingRows = (existingRowsRaw ?? []) as InventoryProductRow[];

  const { inserted, updated, variantCount } = await upsertInventoryGroups(
    supabase,
    ownerEmail,
    groups,
    categoryMap,
    existingRows,
    { createIfMissing: false }
  );

  const keepGroupKeys = new Set(groups.keys());
  // Behoud parts:-keys en onderdeel/accessoire via prune-filter.
  const removed = await pruneInventoryProductsOutsideGroupKeys(
    supabase,
    ownerEmail,
    keepGroupKeys
  );

  const { data: excludedByTitle, error: titleDeleteErr } = await supabase
    .from("inventory_products")
    .delete()
    .eq("owner_email", ownerEmail)
    .or(
      "title.ilike.%onderhoudspakket%,title.ilike.%2x anti-lekbanden + montage%,title.eq.Volledig rijklaar,title.ilike.%graag verzekeren%,title.ilike.%Range Rover Velar%"
    )
    .select("id");

  let removedTotal = removed;
  if (!titleDeleteErr) {
    removedTotal += excludedByTitle?.length ?? 0;
  }

  // Vangnet: actieve producten zonder voorraadkoppeling → Nieuwe producten-wachtrij.
  let enqueued = 0;
  for (const product of allProducts) {
    if (!isShopifyProductActive(product) || isExcludedFromInventory(product)) {
      await clearInventoryPendingProduct(supabase, ownerEmail, Number(product.id));
      continue;
    }
    const vids = (product.variants ?? [])
      .map((v) => Number(v.id))
      .filter((id) => Number.isFinite(id) && id > 0);
    const linked = await isShopifyProductLinkedToInventory(
      supabase,
      ownerEmail,
      Number(product.id),
      vids
    );
    if (linked) {
      await clearInventoryPendingProduct(supabase, ownerEmail, Number(product.id));
      continue;
    }
    try {
      const result = await enqueueInventoryPendingProduct(supabase, ownerEmail, product);
      if (result.enqueued) enqueued++;
    } catch (err) {
      console.warn(
        "[inventory] enqueue pending failed",
        product.id,
        err instanceof Error ? err.message : err
      );
    }
  }

  try {
    const links = await backfillMoneybirdProductLinksForOwner(supabase, ownerEmail);
    if (links.linked > 0) {
      console.info(
        "[inventory] moneybird product links backfill",
        links.checked,
        "checked,",
        links.linked,
        "rows linked"
      );
    }
  } catch (err) {
    console.warn(
      "[inventory] moneybird link backfill failed:",
      err instanceof Error ? err.message : err
    );
  }

  return {
    inserted,
    updated,
    removed: removedTotal,
    total: variantCount,
    enqueued,
  };
}

/**
 * Verwijder voorraadrijen waarvan de group_key niet meer in de actieve Shopify-catalogus zit.
 * Zo verdwijnen draft/archief/verwijderde producten (visueel) uit voorraadbeheer.
 */
export async function pruneInventoryProductsOutsideGroupKeys(
  supabase: SupabaseClient,
  ownerEmail: string,
  keepGroupKeys: Set<string>
): Promise<number> {
  const { data: rows, error } = await supabase
    .from("inventory_products")
    .select("id, group_key, category")
    .eq("owner_email", ownerEmail);

  if (error) {
    console.error("[inventory] prune list error:", error.message);
    return 0;
  }

  const orphanIds = (rows ?? [])
    .filter((row) => {
      const groupKey = String(row.group_key ?? "");
      if (groupKey.startsWith("parts:")) return false;
      const category = String(row.category ?? "");
      if (category === "onderdeel" || category === "accessoire") return false;
      return !keepGroupKeys.has(groupKey);
    })
    .map((row) => row.id as string);

  if (orphanIds.length === 0) return 0;

  let removed = 0;
  const chunkSize = 100;
  for (let i = 0; i < orphanIds.length; i += chunkSize) {
    const chunk = orphanIds.slice(i, i + chunkSize);
    const { data: deletedRows, error: deleteErr } = await supabase
      .from("inventory_products")
      .delete()
      .in("id", chunk)
      .select("id");
    if (!deleteErr) removed += deletedRows?.length ?? 0;
  }
  return removed;
}

/**
 * Actieve Shopify-catalogus → group_keys → prune inactieve/ontbrekende voorraadrijen.
 * Bruikbaar voor dagelijkse cron zonder volledige upsert.
 */
export async function pruneInactiveInventoryProducts(
  supabase: SupabaseClient,
  ownerEmail: string
): Promise<number> {
  const categoryMap = await fetchInventoryCollectionProductIds();
  const products = (await fetchAllShopifyProducts({ status: "active" })).filter((product) => {
    if (isExcludedFromInventory(product)) return false;
    if (isPartsCollectionProduct(product.id, categoryMap)) return false;
    return true;
  });
  const groups = buildInventoryGroups(products);
  return pruneInventoryProductsOutsideGroupKeys(
    supabase,
    ownerEmail,
    new Set(groups.keys())
  );
}

/** Stats uit al geladen producten + reserved-map (geen extra product-query). */
export function computeInventoryStatsFromRows(
  rows: Array<{
    id: string;
    stock_quantity: number;
    low_stock_threshold?: number | null;
  }>,
  reservedMap: Map<string, number>,
  mutationsToday: number
): {
  totalProducts: number;
  lowStock: number;
  outOfStock: number;
  mutationsToday: number;
} {
  let outOfStock = 0;
  let lowStock = 0;
  for (const p of rows) {
    const stock = Math.floor(Number(p.stock_quantity) || 0);
    const reserved = Math.max(0, Math.floor(reservedMap.get(String(p.id)) ?? 0));
    const sellable = stock - reserved;
    const threshold = effectiveLowStockThreshold(p.low_stock_threshold);
    if (sellable <= 0) outOfStock++;
    else if (threshold > 0 && sellable <= threshold) lowStock++;
  }
  return {
    totalProducts: rows.length,
    lowStock,
    outOfStock,
    mutationsToday,
  };
}

export async function getInventoryStats(
  supabase: SupabaseClient,
  ownerEmail: string
): Promise<{
  totalProducts: number;
  lowStock: number;
  outOfStock: number;
  mutationsToday: number;
}> {
  const today = getAmsterdamCalendarDate(0);
  const { startUtcIso, endUtcIsoExclusive } = getAmsterdamDayUtcRange(today);

  const [{ data: products }, { count }] = await Promise.all([
    supabase
      .from("inventory_products")
      .select("id, stock_quantity, low_stock_threshold")
      .eq("owner_email", ownerEmail),
    supabase
      .from("inventory_mutations")
      .select("id", { count: "exact", head: true })
      .eq("owner_email", ownerEmail)
      .gte("created_at", startUtcIso)
      .lt("created_at", endUtcIsoExclusive),
  ]);

  const rows = products ?? [];
  const { getReservedQuantitiesByProductIds } = await import(
    "@/lib/inventory-reservations"
  );
  const reservedMap = await getReservedQuantitiesByProductIds(
    supabase,
    ownerEmail,
    rows.map((p) => String(p.id))
  );

  return computeInventoryStatsFromRows(rows, reservedMap, count ?? 0);
}

export type InventoryLinkedShopifyProduct = {
  shopifyProductId: number;
  title: string;
  status: string;
  /** hoofd = representative shopify_product_id op de voorraadrij */
  role: "hoofd" | "gekoppeld" | "aftrek";
  /** Bij composition/unit-map: hoeveel stuks per bestelling van dit Shopify-product. */
  deductQuantity: number | null;
  note: string | null;
};

/**
 * Alle Shopify-producten die aan deze voorraadregel hangen:
 * - representative + variant_ids (fietsen/deals)
 * - inventory_shopify_deductions die naar deze rij wijzen (onderdelen/sets)
 */
export async function getInventoryLinkedShopifyProducts(
  supabase: SupabaseClient,
  ownerEmail: string,
  inventoryProductId: string
): Promise<InventoryLinkedShopifyProduct[]> {
  const { data: row, error } = await supabase
    .from("inventory_products")
    .select("id, shopify_product_id, shopify_variant_id, shopify_variant_ids")
    .eq("owner_email", ownerEmail)
    .eq("id", inventoryProductId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!row) throw new Error("Voorraadregel niet gevonden.");

  const productIds = new Set<number>();
  const headId = Number(row.shopify_product_id ?? 0);
  if (headId > 0) productIds.add(headId);

  const variantIds = unionVariantIds([
    Number(row.shopify_variant_id ?? 0),
    ...(row.shopify_variant_ids ?? []),
  ]);
  if (variantIds.length > 0) {
    const fromVariants = await resolveShopifyProductIdsFromVariantIds(variantIds);
    for (const id of fromVariants) productIds.add(id);
  }

  const { data: deductionRows } = await supabase
    .from("inventory_shopify_deductions")
    .select("shopify_product_id, quantity, note, kind")
    .eq("owner_email", ownerEmail)
    .eq("inventory_product_id", inventoryProductId)
    .eq("kind", "deduct");

  const deductByProduct = new Map<
    number,
    { quantity: number; note: string | null }
  >();
  for (const d of deductionRows ?? []) {
    const pid = Number(d.shopify_product_id ?? 0);
    if (!(pid > 0)) continue;
    productIds.add(pid);
    deductByProduct.set(pid, {
      quantity: Math.max(1, Math.floor(Number(d.quantity ?? 1))),
      note: d.note != null ? String(d.note) : null,
    });
  }

  const summaries = await fetchShopifyProductSummariesByIds(Array.from(productIds));
  const byId = new Map(summaries.map((s) => [s.id, s] as const));

  const links: InventoryLinkedShopifyProduct[] = [];
  for (const pid of Array.from(productIds).sort((a, b) => a - b)) {
    const summary = byId.get(pid);
    const deduct = deductByProduct.get(pid) ?? null;
    let role: InventoryLinkedShopifyProduct["role"] = "gekoppeld";
    if (pid === headId) role = "hoofd";
    else if (deduct) role = "aftrek";

    links.push({
      shopifyProductId: pid,
      title: summary?.title || `Shopify product #${pid}`,
      status: summary?.status || "unknown",
      role,
      deductQuantity: deduct?.quantity ?? null,
      note: deduct?.note ?? null,
    });
  }

  links.sort((a, b) => {
    const rank = (r: InventoryLinkedShopifyProduct["role"]) =>
      r === "hoofd" ? 0 : r === "gekoppeld" ? 1 : 2;
    const d = rank(a.role) - rank(b.role);
    if (d !== 0) return d;
    return a.title.localeCompare(b.title, "nl");
  });

  return links;
}

async function findProductByTitleContains(
  supabase: SupabaseClient,
  ownerEmail: string,
  needle: string
): Promise<InventoryProductRow | null> {
  const { data } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .ilike("title", `%${needle}%`)
    .order("stock_quantity", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!data) return null;
  return (
    (await resolveCanonicalInventoryProduct(
      supabase,
      ownerEmail,
      data as InventoryProductRow
    )) ?? (data as InventoryProductRow)
  );
}

async function findProductForLineItem(
  supabase: SupabaseClient,
  ownerEmail: string,
  item: LineItemForDeduction
): Promise<InventoryProductRow | null> {
  const inventoryProductId = String(item.inventory_product_id ?? "").trim();
  if (inventoryProductId) {
    const { data } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .eq("id", inventoryProductId)
      .maybeSingle();
    if (data) {
      return (
        (await resolveCanonicalInventoryProduct(
          supabase,
          ownerEmail,
          data as InventoryProductRow
        )) ?? (data as InventoryProductRow)
      );
    }
  }

  const moneybirdProductId = String(item.moneybird_product_id ?? "").trim();
  if (moneybirdProductId) {
    const { data: byMb } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .contains("moneybird_product_ids", jsonbContains([moneybirdProductId]))
      .order("stock_quantity", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (byMb) {
      return (
        (await resolveCanonicalInventoryProduct(
          supabase,
          ownerEmail,
          byMb as InventoryProductRow
        )) ?? (byMb as InventoryProductRow)
      );
    }
  }

  const variantId = item.variant_id != null ? Number(item.variant_id) : NaN;
  if (Number.isFinite(variantId) && variantId > 0) {
    const { data, error: variantContainsErr } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .contains("shopify_variant_ids", jsonbContains([variantId]))
      .maybeSingle();
    if (variantContainsErr) {
      console.warn(
        "[inventory] shopify_variant_ids contains lookup:",
        variantContainsErr.message,
        variantId
      );
    }
    if (data) return data as InventoryProductRow;

    const { data: legacy } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .eq("shopify_variant_id", variantId)
      .maybeSingle();
    if (legacy) return legacy as InventoryProductRow;
  }

  const productId = item.product_id != null ? Number(item.product_id) : NaN;
  if (Number.isFinite(productId) && productId > 0) {
    const { data } = await supabase
      .from("inventory_products")
      .select("*")
      .eq("owner_email", ownerEmail)
      .eq("shopify_product_id", productId)
      .order("stock_quantity", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data) return data as InventoryProductRow;
  }

  const lookupName =
    normalizeDeductionName(String(item.name ?? "")) === "telefoonhouder met opbergtasje" &&
    !normalizeName(String(item.name ?? "")).includes("telefoonhouder")
      ? "Telefoonhouder met Opbergtasje"
      : String(item.name ?? "");
  const name = normalizeName(lookupName);
  if (!name) return null;

  const { data: byTitle } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .ilike("title", `%${lookupName.trim()}%`)
    .limit(5);

  const exact = (byTitle ?? []).find((p) => normalizeName(p.title) === name);
  const found = (exact ?? byTitle?.[0] ?? null) as InventoryProductRow | null;
  if (!found) return null;
  return (await resolveCanonicalInventoryProduct(supabase, ownerEmail, found)) ?? found;
}

async function resolveCanonicalInventoryProduct(
  supabase: SupabaseClient,
  ownerEmail: string,
  row: InventoryProductRow
): Promise<InventoryProductRow | null> {
  const canonicalId = await resolveCanonicalInventoryProductId(supabase, ownerEmail, row.id);
  if (!canonicalId || canonicalId === row.id) return row;
  const { data } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("id", canonicalId)
    .maybeSingle();
  return (data as InventoryProductRow | null) ?? row;
}

function normalizeMoneybirdProductIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    const id = String(v ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Koppel een Moneybird-product-id aan alle voorraadrijen die bij dit Shopify-product horen
 * (op shopify_product_id én/of gedeelde variant-ids, o.a. family/combi-overlays).
 */
export async function attachMoneybirdProductIdToInventory(
  supabase: SupabaseClient,
  ownerEmail: string,
  params: {
    moneybirdProductId: string;
    shopifyProductId: number;
    shopifyVariantIds?: number[];
  }
): Promise<number> {
  const mbId = String(params.moneybirdProductId ?? "").trim();
  if (!mbId) return 0;

  const rowsById = new Map<string, { id: string; moneybird_product_ids: string[] }>();

  const { data: byProduct } = await supabase
    .from("inventory_products")
    .select("id, moneybird_product_ids")
    .eq("owner_email", ownerEmail)
    .eq("shopify_product_id", params.shopifyProductId);

  for (const row of byProduct ?? []) {
    rowsById.set(String(row.id), {
      id: String(row.id),
      moneybird_product_ids: normalizeMoneybirdProductIds(row.moneybird_product_ids),
    });
  }

  const variantIds = (params.shopifyVariantIds ?? []).filter(
    (id) => Number.isFinite(id) && id > 0
  );
  for (const variantId of variantIds) {
    const { data } = await supabase
      .from("inventory_products")
      .select("id, moneybird_product_ids")
      .eq("owner_email", ownerEmail)
      .contains("shopify_variant_ids", jsonbContains([variantId]));
    for (const row of data ?? []) {
      const id = String(row.id);
      if (rowsById.has(id)) continue;
      rowsById.set(id, {
        id,
        moneybird_product_ids: normalizeMoneybirdProductIds(row.moneybird_product_ids),
      });
    }
  }

  let updated = 0;
  for (const row of Array.from(rowsById.values())) {
    if (row.moneybird_product_ids.includes(mbId)) continue;
    const next = [...row.moneybird_product_ids, mbId];
    const { error } = await supabase
      .from("inventory_products")
      .update({ moneybird_product_ids: next })
      .eq("id", row.id)
      .eq("owner_email", ownerEmail);
    if (!error) updated++;
  }
  return updated;
}

export async function detachMoneybirdProductIdFromInventory(
  supabase: SupabaseClient,
  ownerEmail: string,
  moneybirdProductId: string
): Promise<number> {
  const mbId = String(moneybirdProductId ?? "").trim();
  if (!mbId) return 0;

  const { data } = await supabase
    .from("inventory_products")
    .select("id, moneybird_product_ids")
    .eq("owner_email", ownerEmail)
    .contains("moneybird_product_ids", jsonbContains([mbId]));

  let updated = 0;
  for (const row of data ?? []) {
    const current = normalizeMoneybirdProductIds(row.moneybird_product_ids);
    const next = current.filter((id) => id !== mbId);
    if (next.length === current.length) continue;
    const { error } = await supabase
      .from("inventory_products")
      .update({ moneybird_product_ids: next })
      .eq("id", row.id)
      .eq("owner_email", ownerEmail);
    if (!error) updated++;
  }
  return updated;
}

/**
 * Backfill: Moneybird-producten (identifier = Shopify product-id) koppelen aan voorraadrijen
 * die nog geen moneybird_product_ids hebben.
 * Alleen ontbrekende links — anders timeout bij volledige voorraad-sync (~250+ API-calls).
 */
export async function backfillMoneybirdProductLinksForOwner(
  supabase: SupabaseClient,
  ownerEmail: string
): Promise<{ checked: number; linked: number; skipped: number }> {
  if (!isMoneybirdConfigured()) return { checked: 0, linked: 0, skipped: 0 };

  const { data: rows } = await supabase
    .from("inventory_products")
    .select("shopify_product_id, shopify_variant_ids, moneybird_product_ids")
    .eq("owner_email", ownerEmail);

  const shopifyIds = new Set<number>();
  let skipped = 0;
  for (const row of rows ?? []) {
    const existing = normalizeMoneybirdProductIds(row.moneybird_product_ids);
    if (existing.length > 0) {
      skipped++;
      continue;
    }
    const pid = Number(row.shopify_product_id);
    if (Number.isFinite(pid) && pid > 0) shopifyIds.add(pid);
  }

  let checked = 0;
  let linked = 0;
  // Hard limiet per sync-run: voorkomt Vercel/gateway-timeouts.
  const MAX_LOOKUPS = 40;
  for (const shopifyProductId of Array.from(shopifyIds).slice(0, MAX_LOOKUPS)) {
    checked++;
    try {
      const mb = await findProductByIdentifier(shopifyProductIdentifier(shopifyProductId));
      if (!mb?.id) continue;
      const n = await attachMoneybirdProductIdToInventory(supabase, ownerEmail, {
        moneybirdProductId: mb.id,
        shopifyProductId,
      });
      linked += n;
    } catch (err) {
      console.warn(
        "[inventory] moneybird link backfill",
        shopifyProductId,
        err instanceof Error ? err.message : err
      );
    }
  }
  return { checked, linked, skipped };
}

/** Eén canoniek product per group_key (voorkomt mutaties op dubbele rijen). */
export async function resolveCanonicalInventoryProductId(
  supabase: SupabaseClient,
  ownerEmail: string,
  productId: string
): Promise<string | null> {
  const { data: row } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("id", productId)
    .maybeSingle();

  if (!row) return null;

  const groupKey = row.group_key as string;
  const { data: matches } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("group_key", groupKey);

  const rows = (matches ?? []) as InventoryProductRow[];
  if (rows.length <= 1) return productId;
  return pickPrimaryRow(rows, groupKey).id;
}

function normalizeDeductionName(name: string): string {
  const n = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (/\btelefoontasje/.test(n) && !n.includes("telefoonhouder")) {
    return "telefoonhouder met opbergtasje";
  }
  return n;
}

function mergeDeductionLineItems(items: LineItemForDeduction[]): LineItemForDeduction[] {
  const map = new Map<string, LineItemForDeduction>();

  for (const item of items) {
    const name = String(item.name ?? "").trim();
    if (!name && !item.inventory_product_id && !item.moneybird_product_id) continue;
    const key = item.inventory_product_id
      ? `id:${item.inventory_product_id}`
      : item.moneybird_product_id
        ? `mb:${item.moneybird_product_id}`
        : normalizeDeductionName(name);
    const qty = Math.max(1, Math.floor(Number(item.quantity ?? 1)));
    const existing = map.get(key);

    if (!existing) {
      map.set(key, { ...item, name, quantity: qty });
      continue;
    }

    existing.quantity = Math.max(1, Math.floor(Number(existing.quantity ?? 1))) + qty;
    if (!existing.variant_id && item.variant_id) {
      existing.product_id = item.product_id;
      existing.variant_id = item.variant_id;
    }
    if (!existing.inventory_product_id && item.inventory_product_id) {
      existing.inventory_product_id = item.inventory_product_id;
    }
    if (!existing.moneybird_product_id && item.moneybird_product_id) {
      existing.moneybird_product_id = item.moneybird_product_id;
    }
  }

  return Array.from(map.values());
}

function appendBikeDeductionItems(
  out: LineItemForDeduction[],
  row: {
    name: string;
    quantity: number;
    product_id?: string | number | null;
    variant_id?: string | number | null;
    defaultItems: string[];
  },
  explicitOrderNames?: Set<string>,
  resolvedDefaults?: { label: string; inventoryProductId: string | null }[]
): void {
  out.push({
    name: row.name,
    quantity: row.quantity,
    product_id: row.product_id ?? undefined,
    variant_id: row.variant_id ?? undefined,
  });

  const defaults =
    resolvedDefaults ??
    row.defaultItems.map((label) => ({ label, inventoryProductId: null as string | null }));

  for (const d of defaults) {
    const defaultName = d.label;
    if (!d.inventoryProductId && shouldSkipInventoryDeductionLineItem(defaultName)) continue;
    if (explicitOrderNames?.has(normalizeDeductionName(defaultName))) continue;
    out.push({
      name: defaultName,
      quantity: 1,
      inventory_product_id: d.inventoryProductId,
    });
  }
}

/** Bouw volledige aftreklijst: fiets + standaardproducten + family-deal + extra's. */
export function buildInventoryDeductionLineItems(
  lineItems: ShopifyLineItem[],
  rules: ProductDefaultItemsRulesV2
): LineItemForDeduction[] {
  if (!lineItems.length) return [];

  const structured = buildStructuredLineItems({ line_items: lineItems }, rules);
  const explicitOrderNames = new Set(
    structured
      .filter((row) => !row.isFiets && !shouldSkipInventoryDeductionLineItem(row.name))
      .map((row) => normalizeDeductionName(row.name))
  );
  const out: LineItemForDeduction[] = [];

  for (const row of structured) {
    if (shouldSkipInventoryDeductionLineItem(row.name)) continue;

    if (row.isFiets) {
      const resolved = getResolvedDefaultItemsForFiets(
        row.name,
        row.properties ?? [],
        rules
      );
      appendBikeDeductionItems(out, row, explicitOrderNames, resolved);
    } else {
      out.push({
        name: row.name,
        quantity: row.quantity,
        product_id: row.product_id ?? undefined,
        variant_id: row.variant_id ?? undefined,
      });
    }
  }

  return mergeDeductionLineItems(out);
}

function buildInventoryDeductionFromStructuredJson(
  structured: LineItemForJson[]
): LineItemForDeduction[] {
  const out: LineItemForDeduction[] = [];

  for (const row of structured) {
    if (shouldSkipInventoryDeductionLineItem(row.name)) continue;

    if (row.isFiets) {
      appendBikeDeductionItems(out, {
        name: row.name,
        quantity: 1,
        defaultItems: row.defaultItems,
      });
    } else {
      out.push({ name: row.name, quantity: 1 });
    }
  }

  return mergeDeductionLineItems(out);
}

export async function applyInventoryMutation(
  supabase: SupabaseClient,
  params: {
    ownerEmail: string;
    productId: string;
    mutationType: InventoryMutationType;
    quantity: number;
    source: InventorySource;
    note?: string | null;
    orderReference?: string | null;
    orderProducten?: string | null;
    /** Geen WhatsApp (bv. commit waarbij reservering tegelijk vrijvalt). */
    skipStockAlert?: boolean;
    /**
     * Geen direct fiets-aanvul-appje; caller batcht (bv. inkomende levering).
     * bikeRestock wordt wel teruggegeven.
     */
    skipBikeRestockAlert?: boolean;
  }
): Promise<
  | { ok: true; stockAfter: number; bikeRestock?: { productTitle: string; quantityAdded: number } }
  | { ok: false; error: string }
> {
  const qty = Math.max(0, Math.floor(params.quantity));
  if (qty <= 0 && params.mutationType !== "correctie") {
    return { ok: false, error: "Aantal moet groter dan 0 zijn." };
  }

  const { data: product, error: fetchErr } = await supabase
    .from("inventory_products")
    .select("*")
    .eq("owner_email", params.ownerEmail)
    .eq("id", params.productId)
    .maybeSingle();

  if (fetchErr || !product) {
    return { ok: false, error: "Product niet gevonden." };
  }

  const before = product.stock_quantity as number;
  let after = before;

  if (params.mutationType === "inkomend") {
    after = before + qty;
  } else if (params.mutationType === "uitgaand") {
    after = Math.max(0, before - qty);
  } else {
    after = Math.max(0, qty);
  }

  if (after === before && params.mutationType !== "correctie") {
    return { ok: true, stockAfter: before };
  }

  const { error: updateErr } = await supabase
    .from("inventory_products")
    .update({
      stock_quantity: after,
      last_mutation_source: params.source,
    })
    .eq("id", product.id);

  if (updateErr) {
    return { ok: false, error: updateErr.message };
  }

  const loggedQty =
    params.mutationType === "correctie"
      ? Math.abs(after - before)
      : params.mutationType === "uitgaand"
        ? before - after
        : after - before;

  const { error: logErr } = await supabase.from("inventory_mutations").insert({
    owner_email: params.ownerEmail,
    product_id: product.id,
    mutation_type: params.mutationType,
    quantity: loggedQty,
    stock_before: before,
    stock_after: after,
    source: params.source,
    note: params.note?.trim() || null,
    order_reference: params.orderReference?.trim() || null,
    order_producten: params.orderProducten?.trim() || null,
  });

  if (logErr) {
    return { ok: false, error: logErr.message };
  }

  const variant = String(product.variant_title ?? "").trim();
  const productTitle = variant
    ? `${String(product.title ?? "").trim()} (${variant})`
    : String(product.title ?? "").trim();

  // Appje op verkoopbare voorraad (stock − reserveringen).
  // Ook: restock_datum → vandaag als we van uitverkocht weer voorraad krijgen.
  try {
    const { sumReservedForProduct, sellableFrom, maybeNotifySellableStockAlert } =
      await import("@/lib/inventory-reservations");
    const reserved = await sumReservedForProduct(
      supabase,
      params.ownerEmail,
      String(product.id)
    );
    const beforeSellable = sellableFrom(before, reserved);
    const afterSellable = sellableFrom(after, reserved);

    if (beforeSellable <= 0 && afterSellable > 0) {
      try {
        const { stampRestockDatumOnSellableRecovery } = await import(
          "@/lib/inventory-levertijd"
        );
        await stampRestockDatumOnSellableRecovery(supabase, params.ownerEmail, {
          productId: String(product.id),
          beforeSellable,
          afterSellable,
          levertijd: (product as { levertijd?: string | null }).levertijd ?? null,
          shopifyProductId: Number(product.shopify_product_id) || null,
        });
      } catch (e) {
        console.warn("[inventory] restock_datum stamp bij aanvullen fout:", e);
      }
    }

    if (!params.skipStockAlert) {
      await maybeNotifySellableStockAlert({
        productTitle: productTitle || "Product",
        beforeSellable,
        afterSellable,
        threshold: effectiveLowStockThreshold(
          (product as { low_stock_threshold?: number | null }).low_stock_threshold
        ),
        ownerEmail: params.ownerEmail,
      });
    }
  } catch (e) {
    console.warn("[inventory] voorraad-alert/restock (sellable) fout:", e);
  }

  let bikeRestock: { productTitle: string; quantityAdded: number } | undefined;
  const category = String(product.category ?? "");
  const quantityAdded = after - before;
  if (category === "fiets" && quantityAdded > 0) {
    bikeRestock = {
      productTitle: productTitle || "Fiets",
      quantityAdded,
    };
    if (!params.skipBikeRestockAlert) {
      try {
        const { notifyInventoryBikeRestockAlert } = await import("@/lib/whatsapp");
        const wa = await notifyInventoryBikeRestockAlert([bikeRestock], {
          ownerEmail: params.ownerEmail,
        });
        if (!wa.ok) {
          console.warn("[inventory] fiets-aanvul WhatsApp mislukt:", wa.error);
        }
      } catch (e) {
        console.warn("[inventory] fiets-aanvul WhatsApp fout:", e);
      }
    }
  }

  return { ok: true, stockAfter: after, bikeRestock };
}

export type InventoryMutationDetail = {
  id: string;
  productTitle: string;
  mutationType: InventoryMutationType;
  quantity: number;
  stockBefore: number;
  stockAfter: number;
  source: InventorySource;
  note: string | null;
  createdAt: string;
};

export type InventoryMutationGroup = {
  orderReference: string | null;
  orderProducten: string | null;
  firstMutationAt: string;
  mutations: InventoryMutationDetail[];
};

/**
 * Mutaties van één Amsterdam-kalenderdag, gegroepeerd per order ("order",
 * "producten in order" uit de snapshot, en "werkelijke mutaties" die daarbij
 * zijn toegepast). Mutaties zonder order (handmatig/scan) krijgen elk hun
 * eigen groep met `orderReference: null`.
 */
export async function getInventoryMutationsForDay(
  supabase: SupabaseClient,
  ownerEmail: string,
  dateStr: string
): Promise<InventoryMutationGroup[]> {
  const { startUtcIso, endUtcIsoExclusive } = getAmsterdamDayUtcRange(dateStr);

  const { data: mutations } = await supabase
    .from("inventory_mutations")
    .select("*")
    .eq("owner_email", ownerEmail)
    .gte("created_at", startUtcIso)
    .lt("created_at", endUtcIsoExclusive)
    .order("created_at", { ascending: true });

  const rows = (mutations ?? []) as InventoryMutationRow[];
  if (rows.length === 0) return [];

  const productIds = Array.from(new Set(rows.map((m) => m.product_id)));
  const { data: products } = await supabase
    .from("inventory_products")
    .select("id, title, variant_title")
    .in("id", productIds);

  const productTitleById = new Map<string, string>();
  for (const p of (products ?? []) as Array<{ id: string; title: string; variant_title: string | null }>) {
    const title =
      p.variant_title && p.variant_title !== "Default Title" ? `${p.title} — ${p.variant_title}` : p.title;
    productTitleById.set(p.id, title);
  }

  const groups = new Map<string, InventoryMutationGroup>();
  for (const m of rows) {
    const orderReference = m.order_reference?.trim() || null;
    const key = orderReference ?? `__geen_order_${m.id}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        orderReference,
        orderProducten: m.order_producten?.trim() || null,
        firstMutationAt: m.created_at,
        mutations: [],
      };
      groups.set(key, group);
    }
    if (!group.orderProducten && m.order_producten) {
      group.orderProducten = m.order_producten.trim() || null;
    }
    group.mutations.push({
      id: m.id,
      productTitle: productTitleById.get(m.product_id) ?? "Onbekend product",
      mutationType: m.mutation_type,
      quantity: m.quantity,
      stockBefore: m.stock_before,
      stockAfter: m.stock_after,
      source: m.source,
      note: m.note,
      createdAt: m.created_at,
    });
  }

  return Array.from(groups.values()).sort((a, b) => b.firstMutationAt.localeCompare(a.firstMutationAt));
}

export type InventoryProductMutation = {
  id: string;
  mutationType: InventoryMutationType;
  quantity: number;
  stockBefore: number;
  stockAfter: number;
  source: InventorySource;
  note: string | null;
  orderReference: string | null;
  orderProducten: string | null;
  createdAt: string;
};

/** Mutaties voor één voorraadregel over de laatste N Amsterdam-kalenderdagen (nieuwste eerst). */
export async function getInventoryMutationsForProductLastDays(
  supabase: SupabaseClient,
  ownerEmail: string,
  productId: string,
  days = 7
): Promise<InventoryProductMutation[]> {
  const id = String(productId ?? "").trim();
  if (!id) return [];
  const span = Math.max(1, Math.min(90, Math.floor(days)));
  const startDate = getAmsterdamCalendarDate(-(span - 1));
  const { startUtcIso } = getAmsterdamDayUtcRange(startDate);
  const endExclusiveDate = getAmsterdamCalendarDate(1);
  const { startUtcIso: endUtcIsoExclusive } =
    getAmsterdamDayUtcRange(endExclusiveDate);

  const { data: mutations, error } = await supabase
    .from("inventory_mutations")
    .select(
      "id, mutation_type, quantity, stock_before, stock_after, source, note, order_reference, order_producten, created_at"
    )
    .eq("owner_email", ownerEmail)
    .eq("product_id", id)
    .gte("created_at", startUtcIso)
    .lt("created_at", endUtcIsoExclusive)
    .order("created_at", { ascending: false })
    .limit(200);

  if (error) {
    console.error("[inventory] product mutations error:", error.message);
    return [];
  }

  return ((mutations ?? []) as InventoryMutationRow[]).map((m) => ({
    id: m.id,
    mutationType: m.mutation_type,
    quantity: m.quantity,
    stockBefore: m.stock_before,
    stockAfter: m.stock_after,
    source: m.source,
    note: m.note,
    orderReference: m.order_reference,
    orderProducten: m.order_producten,
    createdAt: m.created_at,
  }));
}

export async function markOrderDeducted(
  supabase: SupabaseClient,
  ownerEmail: string,
  source: "shopify" | "marktplaats" | "moneybird" | "reparatie",
  externalOrderId: string
): Promise<boolean> {
  const { error } = await supabase.from("inventory_order_deductions").insert({
    owner_email: ownerEmail,
    source,
    external_order_id: externalOrderId,
  });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[inventory] deduction mark error:", error.message);
  return false;
}

export async function hasOrderDeduction(
  supabase: SupabaseClient,
  ownerEmail: string,
  source: "shopify" | "marktplaats" | "moneybird" | "reparatie",
  externalOrderId: string
): Promise<boolean> {
  const { data } = await supabase
    .from("inventory_order_deductions")
    .select("external_order_id")
    .eq("owner_email", ownerEmail)
    .eq("source", source)
    .eq("external_order_id", externalOrderId)
    .maybeSingle();
  return Boolean(data);
}

export async function clearOrderDeduction(
  supabase: SupabaseClient,
  ownerEmail: string,
  source: "shopify" | "marktplaats" | "moneybird" | "reparatie",
  externalOrderId: string
): Promise<void> {
  const { error } = await supabase
    .from("inventory_order_deductions")
    .delete()
    .eq("owner_email", ownerEmail)
    .eq("source", source)
    .eq("external_order_id", externalOrderId);
  if (error) {
    console.error("[inventory] clear deduction mark error:", error.message);
  }
}

async function resolveShopifyDeductionTargets(
  supabase: SupabaseClient,
  ownerEmail: string,
  item: LineItemForDeduction
): Promise<
  | { type: "exclude" }
  | { type: "deduct"; targets: { inventoryProductId: string; quantity: number }[] }
  | { type: "none" }
> {
  const productId = item.product_id != null ? Number(item.product_id) : NaN;
  if (!Number.isFinite(productId) || productId <= 0) return { type: "none" };

  const variantId = item.variant_id != null ? Number(item.variant_id) : NaN;

  let query = supabase
    .from("inventory_shopify_deductions")
    .select("kind, inventory_product_id, quantity, shopify_variant_id")
    .eq("owner_email", ownerEmail)
    .eq("shopify_product_id", productId);

  const { data, error } = await query;
  if (error) {
    console.warn("[inventory] shopify deductions lookup:", error.message);
    return { type: "none" };
  }
  const rows = data ?? [];
  if (rows.length === 0) return { type: "none" };

  if (rows.some((r) => r.kind === "exclude")) return { type: "exclude" };

  const deductRows = rows.filter((r) => r.kind === "deduct" && r.inventory_product_id);
  if (deductRows.length === 0) return { type: "none" };

  // Prefer variant-specific rows when present; else product-level (variant null).
  const variantSpecific =
    Number.isFinite(variantId) && variantId > 0
      ? deductRows.filter((r) => Number(r.shopify_variant_id) === variantId)
      : [];
  const productLevel = deductRows.filter(
    (r) => r.shopify_variant_id == null || r.shopify_variant_id === 0
  );
  const chosen = variantSpecific.length > 0 ? variantSpecific : productLevel;
  if (chosen.length === 0) return { type: "none" };

  const lineQty = Math.max(1, Math.floor(Number(item.quantity ?? 1)));
  return {
    type: "deduct",
    targets: chosen.map((r) => ({
      inventoryProductId: String(r.inventory_product_id),
      quantity: Math.max(1, Math.floor(Number(r.quantity ?? 1))) * lineQty,
    })),
  };
}

/** Shopify-mapping → bundelregel → titel/variant-match. */
async function resolveLineItemDeductionTargets(
  supabase: SupabaseClient,
  ownerEmail: string,
  item: LineItemForDeduction
): Promise<{ inventoryProductId: string; quantity: number }[]> {
  const mapped = await resolveShopifyDeductionTargets(supabase, ownerEmail, item);
  if (mapped.type === "exclude") return [];
  if (mapped.type === "deduct") return mapped.targets;

  const bundle = resolveBundleDeduction(item);
  if (bundle) {
    const product = await findProductByTitleContains(
      supabase,
      ownerEmail,
      bundle.targetTitleContains
    );
    if (!product) return [];
    const canonical =
      (await resolveCanonicalInventoryProduct(supabase, ownerEmail, product)) ?? product;
    return [{ inventoryProductId: canonical.id, quantity: bundle.quantity }];
  }

  const qty = Math.max(1, Math.floor(Number(item.quantity ?? 1)));
  const product = await findProductForLineItem(supabase, ownerEmail, item);
  if (!product) return [];
  return [{ inventoryProductId: product.id, quantity: qty }];
}

async function applyOutgoingMutationsForLineItems(
  supabase: SupabaseClient,
  params: {
    ownerEmail: string;
    source: InventorySource;
    orderReference: string;
    lineItems: LineItemForDeduction[];
  }
): Promise<void> {
  const orderProducten = formatLineItemsForSnapshot(params.lineItems);

  for (const item of params.lineItems) {
    const targets = await resolveLineItemDeductionTargets(
      supabase,
      params.ownerEmail,
      item
    );
    for (const target of targets) {
      await applyInventoryMutation(supabase, {
        ownerEmail: params.ownerEmail,
        productId: target.inventoryProductId,
        mutationType: "uitgaand",
        quantity: target.quantity,
        source: params.source,
        note:
          targets.length > 1
            ? `Automatische aftrek (${item.name}) order ${params.orderReference}`
            : `Automatische aftrek order ${params.orderReference}`,
        orderReference: params.orderReference,
        orderProducten,
      });
    }
  }
}

async function applyIncomingMutationsForLineItems(
  supabase: SupabaseClient,
  params: {
    ownerEmail: string;
    source: InventorySource;
    orderReference: string;
    lineItems: LineItemForDeduction[];
  }
): Promise<void> {
  const orderProducten = formatLineItemsForSnapshot(params.lineItems);

  for (const item of params.lineItems) {
    const targets = await resolveLineItemDeductionTargets(
      supabase,
      params.ownerEmail,
      item
    );
    for (const target of targets) {
      await applyInventoryMutation(supabase, {
        ownerEmail: params.ownerEmail,
        productId: target.inventoryProductId,
        mutationType: "inkomend",
        quantity: target.quantity,
        source: params.source,
        note:
          targets.length > 1
            ? `Terugboeking annulering (${item.name}) order ${params.orderReference}`
            : `Terugboeking annulering order ${params.orderReference}`,
        orderReference: params.orderReference,
        orderProducten,
      });
    }
  }
}

export async function deductInventoryForLineItems(
  supabase: SupabaseClient,
  params: {
    ownerEmail: string;
    source: "shopify" | "marktplaats" | "reparatie";
    externalOrderId: string;
    orderReference: string;
    lineItems: LineItemForDeduction[];
  }
): Promise<void> {
  const isNew = await markOrderDeducted(
    supabase,
    params.ownerEmail,
    params.source,
    params.externalOrderId
  );
  if (!isNew) return;

  await applyOutgoingMutationsForLineItems(supabase, {
    ownerEmail: params.ownerEmail,
    source: params.source,
    orderReference: params.orderReference,
    lineItems: params.lineItems,
  });
}

function formatLineItemsForSnapshot(lineItems: LineItemForDeduction[]): string {
  return lineItems
    .map((item) => {
      const qty = Math.max(1, Math.floor(Number(item.quantity ?? 1)));
      const name = (item.name ?? "").trim() || "Onbekend product";
      return `${qty}x ${name}`;
    })
    .join("\n");
}

export async function deductInventoryForShopifyOrder(
  supabase: SupabaseClient,
  order: ShopifyOrder
): Promise<void> {
  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return;

  const rawItems = netShopifyLineItemsForInventory(order);
  if (rawItems.length === 0) return;

  for (const ownerEmail of allAccountEmails()) {
    if (!shopifyWebhookOrderAppliesToOwner(ownerEmail, order.note)) continue;

    const rules = await loadProductDefaultItemsRules(supabase, ownerEmail);
    const lineItems = buildInventoryDeductionLineItems(rawItems, rules);

    await deductInventoryForLineItems(supabase, {
      ownerEmail,
      source: "shopify",
      externalOrderId: shopifyOrderId,
      orderReference: String(order.name ?? shopifyOrderId),
      lineItems,
    });
  }
}

/**
 * Zet voorraad terug na Shopify-annulering.
 * Alleen als er eerder een shopify-aftrek-mark was; mark wordt daarna gewist (idempotent).
 */
export async function restoreInventoryForShopifyOrder(
  supabase: SupabaseClient,
  order: ShopifyOrder
): Promise<void> {
  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return;

  const orderReference = String(order.name ?? shopifyOrderId);

  // Alle owners met een aftrek-mark — niet alleen note-match (synthetic/cancel payloads
  // missen vaak note; anders blijft afgeschreven voorraad hangen).
  for (const ownerEmail of allAccountEmails()) {
    const hadDeduction = await hasOrderDeduction(
      supabase,
      ownerEmail,
      "shopify",
      shopifyOrderId
    );
    if (!hadDeduction) continue;

    // Bij voorkeur netto mutaties terugdraaien (klopt ook na product-wijzigingen via update).
    const reversed = await reverseNetShopifyDeductionsForOrder(
      supabase,
      ownerEmail,
      orderReference,
      "Terugboeking annulering/verwijdering"
    );

    if (!reversed) {
      // Fallback: oorspronkelijke (pre-refund) line items — volledige cancel/restore.
      const rawItems = order.line_items ?? [];
      if (rawItems.length > 0) {
        const rules = await loadProductDefaultItemsRules(supabase, ownerEmail);
        const lineItems = buildInventoryDeductionLineItems(rawItems, rules);
        await applyIncomingMutationsForLineItems(supabase, {
          ownerEmail,
          source: "shopify",
          orderReference,
          lineItems,
        });
      }
    }

    await clearOrderDeduction(supabase, ownerEmail, "shopify", shopifyOrderId);
    console.info(
      "[inventory] Shopify annulering/verwijdering — voorraad teruggeboekt",
      orderReference,
      "owner",
      ownerEmail
    );
  }
}

async function netShopifyDeductionsByProduct(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderReference: string
): Promise<Map<string, number>> {
  const netByProduct = new Map<string, number>();
  const ref = String(orderReference ?? "").trim();
  if (!ref) return netByProduct;

  const { data: muts, error } = await supabase
    .from("inventory_mutations")
    .select("product_id, mutation_type, quantity")
    .eq("owner_email", ownerEmail)
    .eq("source", "shopify")
    .eq("order_reference", ref);

  if (error || !muts?.length) return netByProduct;

  for (const m of muts) {
    const productId = String(m.product_id ?? "").trim();
    if (!productId) continue;
    const qty = Math.max(0, Math.floor(Number(m.quantity ?? 0)));
    if (qty <= 0) continue;
    const type = String(m.mutation_type ?? "");
    const delta = type === "uitgaand" ? qty : type === "inkomend" ? -qty : 0;
    if (delta === 0) continue;
    netByProduct.set(productId, (netByProduct.get(productId) ?? 0) + delta);
  }
  return canonicalizeDeductionMap(supabase, ownerEmail, netByProduct);
}

async function canonicalizeDeductionMap(
  supabase: SupabaseClient,
  ownerEmail: string,
  input: Map<string, number>
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const [productId, qty] of Array.from(input.entries())) {
    if (qty === 0) continue;
    const canonicalId =
      (await resolveCanonicalInventoryProductId(supabase, ownerEmail, productId)) ?? productId;
    out.set(canonicalId, (out.get(canonicalId) ?? 0) + qty);
  }
  return out;
}

export async function desiredDeductionByProduct(
  supabase: SupabaseClient,
  ownerEmail: string,
  lineItems: LineItemForDeduction[]
): Promise<Map<string, number>> {
  const desired = new Map<string, number>();
  for (const item of lineItems) {
    const targets = await resolveLineItemDeductionTargets(supabase, ownerEmail, item);
    for (const target of targets) {
      desired.set(
        target.inventoryProductId,
        (desired.get(target.inventoryProductId) ?? 0) + target.quantity
      );
    }
  }
  return desired;
}

/**
 * Alleen het verschil toepassen. Nooit alles terugboeken + opnieuw aftrekken:
 * extra's met voorraad 0 zitten wél in "gewenst" maar krijgen geen mutatie,
 * waardoor reverse+her-aftrek de fiets eindeloos 7→8→7 zette.
 */
async function applyShopifyInventoryDeltas(
  supabase: SupabaseClient,
  params: {
    ownerEmail: string;
    orderReference: string;
    lineItems: LineItemForDeduction[];
    currentNet: Map<string, number>;
    desired: Map<string, number>;
  }
): Promise<{ applied: number; skipped: boolean }> {
  const { ownerEmail, orderReference, lineItems, currentNet, desired } = params;
  const orderProducten = formatLineItemsForSnapshot(lineItems);
  const productIds = new Set([...Array.from(currentNet.keys()), ...Array.from(desired.keys())]);

  type Planned = { productId: string; mutationType: "uitgaand" | "inkomend"; quantity: number };
  const planned: Planned[] = [];

  for (const productId of Array.from(productIds)) {
    const want = desired.get(productId) ?? 0;
    const have = currentNet.get(productId) ?? 0;
    const delta = want - have;
    if (delta > 0) planned.push({ productId, mutationType: "uitgaand", quantity: delta });
    else if (delta < 0) planned.push({ productId, mutationType: "inkomend", quantity: -delta });
  }

  if (planned.length === 0) {
    return { applied: 0, skipped: true };
  }

  const actionable: Planned[] = [];
  for (const step of planned) {
    if (step.mutationType === "inkomend") {
      actionable.push(step);
      continue;
    }
    const { data: row } = await supabase
      .from("inventory_products")
      .select("stock_quantity")
      .eq("owner_email", ownerEmail)
      .eq("id", step.productId)
      .maybeSingle();
    if ((row?.stock_quantity ?? 0) <= 0) continue;
    actionable.push(step);
  }

  if (actionable.length === 0) {
    return { applied: 0, skipped: true };
  }

  for (const step of actionable) {
    await applyInventoryMutation(supabase, {
      ownerEmail,
      productId: step.productId,
      mutationType: step.mutationType,
      quantity: step.quantity,
      source: "shopify",
      note:
        step.mutationType === "uitgaand"
          ? `Automatische aftrek order ${orderReference}`
          : `Correctie na orderwijziging ${orderReference}`,
      orderReference,
      orderProducten,
    });
  }

  return { applied: actionable.length, skipped: false };
}

/**
 * Draai netto shopify-mutaties voor een order_reference terug (uitgaand − inkomend per product).
 * @returns true als er mutaties waren om terug te boeken.
 */
async function reverseNetShopifyDeductionsForOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderReference: string,
  notePrefix: string
): Promise<boolean> {
  const ref = String(orderReference ?? "").trim();
  if (!ref) return false;

  const netByProduct = await netShopifyDeductionsByProduct(
    supabase,
    ownerEmail,
    ref
  );
  if (netByProduct.size === 0) return false;

  let didAnything = false;
  for (const [productId, net] of Array.from(netByProduct.entries())) {
    if (net > 0) {
      await applyInventoryMutation(supabase, {
        ownerEmail,
        productId,
        mutationType: "inkomend",
        quantity: net,
        source: "shopify",
        note: `${notePrefix} order ${ref}`,
        orderReference: ref,
      });
      didAnything = true;
    } else if (net < 0) {
      await applyInventoryMutation(supabase, {
        ownerEmail,
        productId,
        mutationType: "uitgaand",
        quantity: -net,
        source: "shopify",
        note: `${notePrefix} correctie order ${ref}`,
        orderReference: ref,
      });
      didAnything = true;
    }
  }
  return didAnything;
}

/**
 * orders/updated: voorraad-delta na eerdere afschrijving (factuur verzonden e.d.).
 * Alleen verschil (inkomend voor verwijderd, uitgaand voor nieuw).
 * Skip als order afgehandeld is (bezorgd/mp_orders) — dan geen terug-/afschrijven.
 * Zonder eerdere aftrek: niets (reserveringen regelen dat pad).
 */
export async function syncInventoryForShopifyOrderUpdate(
  supabase: SupabaseClient,
  order: ShopifyOrder
): Promise<void> {
  const shopifyOrderId = String(order.id ?? "").trim();
  if (!shopifyOrderId) return;

  const orderReference = String(order.name ?? shopifyOrderId);
  // Netto na order-edit + refunds (refunds updaten current_quantity niet).
  const rawItems = netShopifyLineItemsForInventory(order);

  for (const ownerEmail of allAccountEmails()) {
    const hadDeduction = await hasOrderDeduction(
      supabase,
      ownerEmail,
      "shopify",
      shopifyOrderId
    );
    if (!hadDeduction) continue;
    // Note-filter overslaan als er al afgeschreven is (cancel/refund payloads missen note).

    const { data: existingOrder } = await supabase
      .from("orders")
      .select("id, status, afgerond_at")
      .eq("owner_email", ownerEmail)
      .eq("order_id", shopifyOrderId)
      .eq("source", "shopify")
      .maybeSingle();

    if (
      existingOrder &&
      isOrderMarkedCompleted({
        status: existingOrder.status as string | null,
        afgerond_at: existingOrder.afgerond_at as string | null,
      })
    ) {
      console.info(
        "[inventory] Shopify update — order afgehandeld, geen voorraad-delta",
        orderReference,
        ownerEmail
      );
      continue;
    }

    if (rawItems.length === 0) {
      await reverseNetShopifyDeductionsForOrder(
        supabase,
        ownerEmail,
        orderReference,
        "Terugboeking order update (geen line items)"
      );
      await clearOrderDeduction(supabase, ownerEmail, "shopify", shopifyOrderId);
      console.info(
        "[inventory] Shopify update — geen line items, aftrek gewist",
        orderReference,
        ownerEmail
      );
      continue;
    }

    const rules = await loadProductDefaultItemsRules(supabase, ownerEmail);
    const lineItems = buildInventoryDeductionLineItems(rawItems, rules);
    const currentNet = await netShopifyDeductionsByProduct(
      supabase,
      ownerEmail,
      orderReference
    );
    const desired = await desiredDeductionByProduct(
      supabase,
      ownerEmail,
      lineItems
    );
    const result = await applyShopifyInventoryDeltas(supabase, {
      ownerEmail,
      orderReference,
      lineItems,
      currentNet,
      desired,
    });
    if (result.skipped) {
      console.info(
        "[inventory] Shopify update — voorraad al in sync, skip",
        orderReference,
        ownerEmail
      );
    } else {
      console.info(
        "[inventory] Shopify update — delta toegepast",
        orderReference,
        "stappen",
        result.applied,
        "owner",
        ownerEmail
      );
    }
  }
}

function parseMoneybirdAmount(amount: string | null | undefined): number {
  const raw = String(amount ?? "1").trim();
  const m = raw.match(/(\d+(?:[.,]\d+)?)/);
  if (!m) return 1;
  const n = parseFloat(m[1]!.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : 1;
}

type MoneybirdInvoiceDetailInput = {
  description?: string | null;
  amount?: string | null;
  product_id?: string | null;
};

type MoneybirdInvoiceInput = {
  id?: string | null;
  invoice_id?: string | null;
  reference?: string | null;
  details?: MoneybirdInvoiceDetailInput[] | null;
};

/** Alleen hoofdfactuur `shopify:{id}` — add/credit/correctie committen geen voorraad. */
function parseShopifyOrderIdFromInvoiceReference(
  reference: string | null | undefined
): string | null {
  const raw = String(reference ?? "").trim();
  const m = raw.match(/^shopify:(\d+)$/i);
  return m?.[1] ?? null;
}

/** Klarna/PAY.-hoofdfactuur heeft payment-id als kenmerk → order-id via lock. */
async function resolveShopifyOrderIdForInventoryDeduct(
  supabase: SupabaseClient,
  invoice: MoneybirdInvoiceInput
): Promise<string | null> {
  const fromRef = parseShopifyOrderIdFromInvoiceReference(invoice.reference);
  if (fromRef) return fromRef;

  const raw = String(invoice.reference ?? "").trim();
  if (/^shopify:\d+:/i.test(raw)) return null;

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

function moneybirdDetailsToLineItems(
  details: MoneybirdInvoiceDetailInput[] | null | undefined
): LineItemForDeduction[] {
  const out: LineItemForDeduction[] = [];
  for (const d of details ?? []) {
    // Vrije tekst (geen Moneybird-product) → nooit voorraad aftrekken.
    const mbProductId = String(d.product_id ?? "").trim();
    if (!mbProductId) continue;

    const name = String(d.description ?? "").trim();
    if (!name) continue;
    // Strip " (#1234)" / " (orderName)" suffix we add when creating from Shopify.
    const cleanName = name.replace(/\s*\([^)]*\)\s*$/, "").trim() || name;
    out.push({
      name: cleanName,
      quantity: parseMoneybirdAmount(d.amount),
      moneybird_product_id: mbProductId,
    });
  }
  return mergeDeductionLineItems(out);
}

/**
 * Als moneybird_product_ids nog niet op de voorraadrij staan: haal Moneybird-product op
 * (identifier = Shopify product-id) en koppel + vul product_id.
 */
async function enrichMoneybirdLineItemsForInventory(
  supabase: SupabaseClient,
  ownerEmail: string,
  lineItems: LineItemForDeduction[]
): Promise<LineItemForDeduction[]> {
  if (!isMoneybirdConfigured()) return lineItems;

  const out: LineItemForDeduction[] = [];
  for (const item of lineItems) {
    const mbId = String(item.moneybird_product_id ?? "").trim();
    // Zonder Moneybird-product nooit aftrekken (ook geen titel-fallback).
    if (!mbId) continue;

    const { data: existing } = await supabase
      .from("inventory_products")
      .select("id")
      .eq("owner_email", ownerEmail)
      .contains("moneybird_product_ids", jsonbContains([mbId]))
      .limit(1)
      .maybeSingle();

    if (existing) {
      out.push(item);
      continue;
    }

    try {
      const mbProduct = await fetchMoneybirdProductById(mbId);
      const identifier = String(mbProduct?.identifier ?? "").trim();
      const shopifyProductId = Number(identifier);
      if (Number.isFinite(shopifyProductId) && shopifyProductId > 0) {
        await attachMoneybirdProductIdToInventory(supabase, ownerEmail, {
          moneybirdProductId: mbId,
          shopifyProductId,
        });
        out.push({
          ...item,
          product_id: item.product_id ?? shopifyProductId,
        });
        continue;
      }
    } catch (err) {
      console.warn(
        "[inventory] moneybird product resolve",
        mbId,
        err instanceof Error ? err.message : err
      );
    }
    out.push(item);
  }
  return out;
}

function moneybirdInvoiceOwnerEmail(): string {
  const fromEnv = process.env.MONEYBIRD_INVOICE_OWNER_EMAIL?.trim();
  if (fromEnv) return normalizeEmail(fromEnv);
  return getInventoryScanOwnerEmail();
}

/**
 * Voorraadaftrek voor een Moneybird-factuur (aanroepen na verzenden, niet bij concept).
 * Shopify-orders: altijd via source=shopify (+ optioneel factuurregels als fallback).
 * Nooit een tweede aftrek onder source=moneybird voor dezelfde Shopify-order.
 * Niet-Shopify facturen: idempotent op invoice-id.
 */
export async function deductInventoryForMoneybirdInvoice(
  supabase: SupabaseClient,
  invoice: MoneybirdInvoiceInput
): Promise<{ deducted: boolean; skippedReason?: string }> {
  const invoiceId = String(invoice.id ?? "").trim();
  if (!invoiceId) return { deducted: false, skippedReason: "missing_invoice_id" };

  const ownerEmail = moneybirdInvoiceOwnerEmail();
  const orderReference =
    String(invoice.reference ?? "").trim() ||
    String(invoice.invoice_id ?? "").trim() ||
    `moneybird:${invoiceId}`;

  // Credit/add/refund-concepten mogen NOOIT als aftrek tellen (ook niet via
  // moneybird-regels fallback wanneer shopify-order-id niet resolved).
  if (
    /^shopify:\d+:/i.test(orderReference) ||
    /^correctie factuur/i.test(orderReference)
  ) {
    return { deducted: false, skippedReason: "credit_or_auxiliary_invoice" };
  }
  const totalRaw =
    (invoice as { total_price_incl_tax?: string | number | null })
      .total_price_incl_tax ?? null;
  if (totalRaw != null) {
    const total = parseFloat(String(totalRaw));
    if (Number.isFinite(total) && total < 0) {
      return { deducted: false, skippedReason: "credit_invoice_negative_total" };
    }
  }

  const shopifyOrderId = await resolveShopifyOrderIdForInventoryDeduct(
    supabase,
    invoice
  );

  const lineItems = await enrichMoneybirdLineItemsForInventory(
    supabase,
    ownerEmail,
    moneybirdDetailsToLineItems(invoice.details)
  );

  if (shopifyOrderId) {
    const { commitShopifyReservationsFromMoneybirdInvoice } = await import(
      "@/lib/inventory-reservations"
    );
    const result = await commitShopifyReservationsFromMoneybirdInvoice(
      supabase,
      shopifyOrderId,
      invoiceId,
      orderReference || `shopify:${shopifyOrderId}`,
      lineItems.length > 0 ? lineItems : undefined
    );
    if (result.committed) {
      return { deducted: true };
    }
    if (result.skippedReason === "shopify_already_deducted") {
      return { deducted: false, skippedReason: "shopify_already_deducted" };
    }
    // Geen reserveringen én geen matchbare factuurregels: wel markeren zodat
    // latere webhooks niet alsnog via moneybird-lines dubbel aftrekken.
    await markOrderDeducted(supabase, ownerEmail, "shopify", shopifyOrderId);
    await markOrderDeducted(supabase, ownerEmail, "moneybird", invoiceId);
    return {
      deducted: false,
      skippedReason: result.skippedReason ?? "nothing_to_commit",
    };
  }

  // Alleen niet-Shopify Moneybird-facturen (losse/reparatie e.d.).
  if (lineItems.length === 0) {
    return { deducted: false, skippedReason: "no_line_items" };
  }

  const isNew = await markOrderDeducted(supabase, ownerEmail, "moneybird", invoiceId);
  if (!isNew) {
    return { deducted: false, skippedReason: "already_processed" };
  }

  await applyOutgoingMutationsForLineItems(supabase, {
    ownerEmail,
    source: "moneybird",
    orderReference,
    lineItems,
  });

  return { deducted: true };
}

export async function deductInventoryForMpOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string,
  orderNummer: string,
  lineItemsJson: string | null,
  productenText: string | null,
  deductionLineItems?: LineItemForDeduction[]
): Promise<void> {
  let lineItems: LineItemForDeduction[] = deductionLineItems ?? [];

  if (lineItems.length === 0 && lineItemsJson) {
    try {
      const parsed = JSON.parse(lineItemsJson) as LineItemForJson[];
      if (Array.isArray(parsed)) {
        lineItems = buildInventoryDeductionFromStructuredJson(parsed);
      }
    } catch {
      // fallback below
    }
  }

  if (lineItems.length === 0 && productenText) {
    lineItems = productenText
      .split("\n")
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => ({ name, quantity: 1 }));
  }

  if (lineItems.length === 0) return;

  await deductInventoryForLineItems(supabase, {
    ownerEmail,
    source: "marktplaats",
    externalOrderId: orderId,
    orderReference: orderNummer,
    lineItems,
  });
}

/** Alleen Shopify-onderdelen van reparatie-orders (geen arbeid/voorrij). */
export function reparatieLineItemsForInventoryDeduction(
  items: Array<{
    name?: string | null;
    price?: string | number | null;
    quantity?: number | null;
    product_id?: string | number | null;
    variant_id?: string | number | null;
  }>
): LineItemForDeduction[] {
  const out: LineItemForDeduction[] = [];
  for (const li of items) {
    const name = String(li.name ?? "").trim();
    const lower = name.toLowerCase();
    if (!name) continue;
    if (lower.startsWith("arbeidskosten")) continue;
    if (lower.includes("voorrijkosten")) continue;
    if (lower.includes("producten nog niet bekend")) continue;
    if (lower.startsWith("vrije tekst")) continue;
    const productId = li.product_id != null ? Number(li.product_id) : null;
    const variantId = li.variant_id != null ? Number(li.variant_id) : null;
    if (!productId && !variantId) continue;
    out.push({
      name,
      quantity: Math.max(1, Math.floor(Number(li.quantity ?? 1)) || 1),
      product_id: productId,
      variant_id: variantId,
    });
  }
  return out;
}

export async function deductInventoryForReparatieOrder(
  supabase: SupabaseClient,
  ownerEmail: string,
  orderId: string,
  orderNummer: string,
  lineItems: LineItemForDeduction[]
): Promise<void> {
  if (!lineItems.length) return;
  await deductInventoryForLineItems(supabase, {
    ownerEmail,
    source: "reparatie",
    externalOrderId: orderId,
    orderReference: orderNummer || orderId,
    lineItems,
  });
}

export type ShopifySearchResult = {
  shopify_product_id: number;
  shopify_variant_id: number;
  title: string;
  variant_title: string | null;
  image_url: string | null;
  price: string | null;
  stock_quantity: number | null;
  inventory_product_id: string | null;
};

export async function searchProductsForInventory(
  supabase: SupabaseClient,
  ownerEmail: string,
  query: string
): Promise<ShopifySearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  // Alleen lokale voorraadregels — filter in JS (spaties/streepjes/typos/woordvolgorde).
  const { data: localRows } = await supabase
    .from("inventory_products")
    .select(
      "id, title, stock_quantity, group_key, shopify_product_id, shopify_variant_id, image_url, model_name, color_name, category"
    )
    .eq("owner_email", ownerEmail)
    .order("title", { ascending: true })
    .limit(800);

  // Rank alleen op zoekscore — geen voorkeur voor parts:/onderdelen.
  // (Eerder kwamen parts: altijd bovenaan, waardoor fietsen e.d. uit de top
  // verdwenen bij "Koppelen aan bestaande" in Nieuwe producten.)
  const matched = (localRows ?? [])
    .map((row) => {
      const hay = `${row.title} ${row.model_name ?? ""} ${row.color_name ?? ""} ${row.category ?? ""}`;
      const score = scoreSearchMatch(hay, q);
      return { row, score };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(a.row.title).localeCompare(String(b.row.title), "nl");
    });

  const results: ShopifySearchResult[] = [];
  const seenGroupKeys = new Set<string>();
  const seenShopifyProductIds = new Set<number>();
  const seenInventoryIds = new Set<string>();

  for (const { row } of matched) {
    const id = row.id as string;
    if (seenInventoryIds.has(id)) continue;
    const groupKey = String(row.group_key ?? "");
    const shopifyProductId = Number(row.shopify_product_id);
    if (groupKey && seenGroupKeys.has(groupKey)) continue;
    if (Number.isFinite(shopifyProductId) && shopifyProductId > 0) {
      if (seenShopifyProductIds.has(shopifyProductId)) continue;
      seenShopifyProductIds.add(shopifyProductId);
    }
    if (groupKey) seenGroupKeys.add(groupKey);
    seenInventoryIds.add(id);
    results.push({
      shopify_product_id: row.shopify_product_id as number,
      shopify_variant_id: row.shopify_variant_id as number,
      title: row.title as string,
      variant_title: null,
      image_url: (row.image_url as string | null) ?? null,
      price: null,
      stock_quantity: row.stock_quantity as number,
      inventory_product_id: id,
    });
    if (results.length >= 25) break;
  }

  return results;
}
