import {
  fetchActiveFatbikeProductsCached,
  fetchActiveShopifyProductsCached,
  fetchFatbikeCollectionProductIds,
  warmupShopifyOrderFormProductCaches,
  type ShopifyAdminProduct,
  type ShopifyAdminProductVariant,
} from "@/lib/shopify-admin";
import {
  matchesSearchQuery,
  scoreSearchMatch,
  tokenizeSearchQuery,
} from "@/lib/search-match";

export type ShopifyProductSearchResult = {
  shopify_product_id: number;
  shopify_variant_id: number;
  title: string;
  price: string | null;
  image_url: string | null;
};

/** fiets = alleen collectie alle-fatbikes; extra = alle actieve producten buiten die collectie. */
export type ShopifyProductSearchKind = "fiets" | "extra";

/** Zelfde naam als Shopify line items (producttitel + variant indien niet Default Title). */
export function buildShopifyLineItemTitle(
  product: ShopifyAdminProduct,
  variant: ShopifyAdminProductVariant
): string {
  const base = product.title.trim();
  const variantTitle = String(variant.title ?? "").trim();
  if (!variantTitle || /^default title$/i.test(variantTitle)) return base;
  return `${base} - ${variantTitle}`;
}

function productImageUrl(product: ShopifyAdminProduct): string | null {
  return product.image?.src?.trim() || null;
}

export { tokenizeSearchQuery, matchesSearchQuery as matchesAllSearchTokens };
export { warmupShopifyOrderFormProductCaches };

function productHaystack(product: ShopifyAdminProduct): string {
  return `${product.title} ${product.product_type} ${product.tags} ${product.vendor}`;
}

/**
 * Live Shopify-producten voor orderformulieren (MP e.d.).
 * Zoekt lokaal in een server-side cache (~5 min) i.p.v. meerdere sequentiële
 * Admin API title-searches per toetsaanslag.
 *
 * `kind`:
 * - fiets → alleen actieve producten in collectie "alle-fatbikes"
 * - extra → alle andere actieve producten (niet in die collectie)
 */
export async function searchShopifyProductsForOrderForm(
  query: string,
  limit = 25,
  kind?: ShopifyProductSearchKind
): Promise<ShopifyProductSearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  const tokens = tokenizeSearchQuery(q);
  if (tokens.length === 0) return [];

  let candidates: ShopifyAdminProduct[] = [];

  if (kind === "fiets") {
    // Alleen fatbike-collectie — sneller én minder ruis (ADO Ultra vs V8 Ultra).
    candidates = await fetchActiveFatbikeProductsCached();
  } else if (kind === "extra") {
    const [all, fatbikeIds] = await Promise.all([
      fetchActiveShopifyProductsCached(),
      fetchFatbikeCollectionProductIds(),
    ]);
    candidates = all.filter((p) => !fatbikeIds.has(p.id));
  } else {
    candidates = await fetchActiveShopifyProductsCached();
  }

  const matchedProducts = candidates.filter((p) =>
    matchesSearchQuery(productHaystack(p), q)
  );

  const results: ShopifyProductSearchResult[] = [];
  for (const product of matchedProducts) {
    const imageUrl = productImageUrl(product);
    const variants = product.variants ?? [];
    let added = 0;
    for (const variant of variants) {
      const title = buildShopifyLineItemTitle(product, variant);
      if (!matchesSearchQuery(title, q)) continue;
      results.push({
        shopify_product_id: product.id,
        shopify_variant_id: variant.id,
        title,
        price: variant.price ?? null,
        image_url: imageUrl,
      });
      added += 1;
    }
    // Product matcht (tags/type) maar varianttitels niet → toch tonen (Default Title e.d.).
    if (added === 0 && variants.length > 0) {
      const variant = variants[0]!;
      results.push({
        shopify_product_id: product.id,
        shopify_variant_id: variant.id,
        title: buildShopifyLineItemTitle(product, variant),
        price: variant.price ?? null,
        image_url: imageUrl,
      });
    }
  }

  results.sort((a, b) => {
    const sb = scoreSearchMatch(b.title, q);
    const sa = scoreSearchMatch(a.title, q);
    if (sb !== sa) return sb - sa;
    return a.title.localeCompare(b.title, "nl");
  });

  return results.slice(0, limit);
}
