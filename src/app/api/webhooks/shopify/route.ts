import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  passesRitjesFilter,
  mapShopifyOrderToRitjesRow,
  qualifiesForPakketjes,
  shopifyOrderCreatedAt,
  ritjesShopifyRelevantFieldsEqual,
  pakketjesShopifyRelevantFieldsEqual,
  shopifyNoteSnapshot,
  buildShopifyRitjesUpdatePayload,
  buildShopifyLineSnapshot,
  parseShopifyLineSnapshot,
  shopifyOrderPaymentAmounts,
  type ShopifyOrder,
  type ShopifyLineSnapshot,
} from "@/lib/shopify-order";
import { buildPakketjesRow } from "@/lib/pakketjes-sync";
import { archiveFulfilledPakketjesForOwners } from "@/lib/pakketjes-order-history";
import {
  allAccountEmails,
  getInventoryScanOwnerEmail,
  shopifyWebhookOrderAppliesToOwner,
} from "@/lib/account";
import { loadProductDefaultItemsRules } from "@/lib/product-rules-server";
import {
  removeInventoryProductByShopifyId,
  syncInventoryProductFromShopify,
  syncInventoryForShopifyOrderUpdate,
  restoreInventoryForShopifyOrder,
  attachMoneybirdProductIdToInventory,
  detachMoneybirdProductIdFromInventory,
} from "@/lib/inventory";
import {
  reserveInventoryForShopifyOrder,
  syncReservationsForShopifyOrderUpdate,
  releaseReservationsForShopifyOrder,
  maybeCommitInventoryOnShopifyFulfilled,
} from "@/lib/inventory-reservations";
import {
  isMoneybirdConfigured,
  isMoneybirdRateLimitError,
  removeMoneybirdProductForShopifyId,
  syncSalesInvoiceFromShopifyOrder,
  creditSalesInvoiceForShopifyOrderFullRefund,
  syncCreditsFromShopifyRefunds,
  upsertMoneybirdProductFromShopify,
} from "@/lib/moneybird";
import { clearInventoryPendingProduct } from "@/lib/inventory-pending";
import {
  fetchShopifyOrderById,
  type ShopifyAdminProduct,
} from "@/lib/shopify-admin";
import type { ShopifyRefund } from "@/lib/shopify-order";
import {
  inferCompletedStatus,
  isOrderMarkedCompleted,
} from "@/lib/order-completion";

export const maxDuration = 60;

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

async function handleProductWebhook(
  topic: string,
  raw: string
): Promise<NextResponse> {
  const supabase = createClient(supabaseUrl, supabaseServiceKey);
  const ownerEmail = getInventoryScanOwnerEmail();
  const payload = JSON.parse(raw) as ShopifyAdminProduct & { id?: number };

  if (topic === "products/delete") {
    const productId = Number(payload.id);
    if (!Number.isFinite(productId) || productId <= 0) {
      return NextResponse.json({ ok: true, skipped: "missing_product_id" });
    }
    const removed = await removeInventoryProductByShopifyId(
      supabase,
      ownerEmail,
      productId,
      {
        title: typeof payload.title === "string" ? payload.title : null,
        variantIds: Array.isArray(payload.variants)
          ? payload.variants.map((v) => Number(v.id)).filter((id) => Number.isFinite(id) && id > 0)
          : [],
      }
    );
    try {
      await clearInventoryPendingProduct(supabase, ownerEmail, productId);
    } catch (pendingErr) {
      console.warn("[webhooks/shopify] clear pending on delete:", pendingErr);
    }
    let moneybird: { removed: boolean; productId?: string } | { error: string } = {
      removed: false,
    };
    if (isMoneybirdConfigured()) {
      try {
        const mb = await removeMoneybirdProductForShopifyId(productId);
        moneybird = { removed: mb.removed, productId: mb.productId };
        if (mb.productId) {
          await detachMoneybirdProductIdFromInventory(supabase, ownerEmail, mb.productId);
        }
      } catch (mbErr) {
        console.error("[webhooks/shopify] moneybird product delete:", mbErr);
        moneybird = {
          error: mbErr instanceof Error ? mbErr.message : "moneybird delete failed",
        };
      }
    }
    return NextResponse.json({ ok: true, topic, removed, ownerEmail, moneybird });
  }

  if (!payload.id || !payload.title) {
    return NextResponse.json({ ok: true, skipped: "invalid_product_payload" });
  }

  const product: ShopifyAdminProduct = {
    ...payload,
    variants: Array.isArray(payload.variants) ? payload.variants : [],
    status: String(payload.status ?? "active"),
    vendor: String(payload.vendor ?? ""),
    product_type: String(payload.product_type ?? ""),
    tags: String(payload.tags ?? ""),
    handle: String(payload.handle ?? ""),
  };

  const productEvent =
    topic === "products/create"
      ? ("create" as const)
      : topic === "products/update"
        ? ("update" as const)
        : ("sync" as const);
  const result = await syncInventoryProductFromShopify(
    supabase,
    ownerEmail,
    product,
    { event: productEvent }
  );

  let moneybird: Record<string, unknown> = { skipped: true };
  let moneybirdRateLimited = false;
  if (isMoneybirdConfigured()) {
    try {
      moneybird = await upsertMoneybirdProductFromShopify(product);
      const mbProductId =
        typeof moneybird.productId === "string" ? moneybird.productId : null;
      if (mbProductId && moneybird.action !== "removed" && moneybird.action !== "skipped") {
        const linked = await attachMoneybirdProductIdToInventory(supabase, ownerEmail, {
          moneybirdProductId: mbProductId,
          shopifyProductId: Number(product.id),
          shopifyVariantIds: (product.variants ?? [])
            .map((v) => Number(v.id))
            .filter((id) => Number.isFinite(id) && id > 0),
        });
        moneybird = { ...moneybird, inventoryLinked: linked };
      } else if (mbProductId && moneybird.action === "removed") {
        await detachMoneybirdProductIdFromInventory(supabase, ownerEmail, mbProductId);
      }
    } catch (mbErr) {
      console.error("[webhooks/shopify] moneybird product sync:", mbErr);
      moneybird = {
        error: mbErr instanceof Error ? mbErr.message : "moneybird sync failed",
      };
      if (isMoneybirdRateLimitError(mbErr)) moneybirdRateLimited = true;
    }
  }

  // Inventory is al bijgewerkt; 503 zodat Shopify product-webhook opnieuw probeert
  // (anders blijft Moneybird-catalogus structureel achter na 429).
  if (moneybirdRateLimited) {
    return NextResponse.json(
      {
        ok: false,
        retry: true,
        reason: "moneybird_rate_limited",
        topic,
        ...result,
        ownerEmail,
        moneybird,
      },
      { status: 503 }
    );
  }

  return NextResponse.json({ ok: true, topic, ...result, ownerEmail, moneybird });
}

/**
 * Verwijder Shopify-order uit ritjes/pakketjes.
 * Moneybird: onbetaald (concept of verzonden) → factuur weg + voorraad terug;
 * betaald → hoofdfactuur laten + full credit-concept.
 */
async function removeShopifyOrderEverywhere(
  supabase: SupabaseClient,
  shopifyOrderId: string,
  orderForInventory: ShopifyOrder | null
): Promise<void> {
  // orders/deleted stuurt vaak alleen { id }. Haal naam/line items/betaling uit DB.
  let orderPayload: ShopifyOrder | null = orderForInventory;
  let wasPaidFromDb = false;
  {
    const { data: dbOrder } = await supabase
      .from("orders")
      .select(
        "order_nummer, line_items_json, producten, betaald, al_betaald, te_betalen"
      )
      .eq("order_id", shopifyOrderId)
      .eq("source", "shopify")
      .limit(1)
      .maybeSingle();

    if (dbOrder) {
      const teBetalen = Number(dbOrder.te_betalen);
      const alBetaald = Number(dbOrder.al_betaald);
      wasPaidFromDb =
        Boolean(dbOrder.betaald) ||
        (Number.isFinite(alBetaald) && alBetaald >= 0.01) ||
        (Number.isFinite(teBetalen) && teBetalen < 0.01 && alBetaald > 0);

      if (!orderPayload?.name || !(orderPayload.line_items?.length)) {
        const synthetic: ShopifyOrder = {
          id: shopifyOrderId,
          name: String(dbOrder.order_nummer ?? shopifyOrderId),
          line_items: [],
        };
        try {
          const parsed = JSON.parse(String(dbOrder.line_items_json ?? "[]"));
          if (Array.isArray(parsed)) {
            synthetic.line_items = parsed.map(
              (li: { name?: string; quantity?: number }) => ({
                name: String(li.name ?? ""),
                quantity: Math.max(1, Number(li.quantity ?? 1) || 1),
              })
            );
          }
        } catch {
          // ignore
        }
        if (!synthetic.line_items?.length && dbOrder.producten) {
          synthetic.line_items = String(dbOrder.producten)
            .split("\n")
            .map((n) => n.trim())
            .filter(Boolean)
            .map((name) => ({ name, quantity: 1 }));
        }
        orderPayload = {
          ...synthetic,
          ...(orderForInventory ?? {}),
          id: shopifyOrderId,
          name: orderForInventory?.name ?? synthetic.name,
          line_items: orderForInventory?.line_items?.length
            ? orderForInventory.line_items
            : synthetic.line_items,
        };
      }
    }
  }

  const payments = orderForInventory
    ? shopifyOrderPaymentAmounts(orderForInventory)
    : null;
  const wasPaidFromShopify = Boolean(
    payments && (payments.betaald || payments.alBetaald >= 0.01)
  );
  const wasPaid = wasPaidFromShopify || wasPaidFromDb;

  // Reservering vrij + afschrijving terug (ook bij betaalde orders die gecrediteerd worden).
  // Concept-credit in Moneybird hoeft niet verzonden te zijn.
  if (orderPayload) {
    try {
      const { reverseShopifyOrderInventoryOnCreditOrCancel } = await import(
        "@/lib/inventory-reservations"
      );
      await reverseShopifyOrderInventoryOnCreditOrCancel(
        supabase,
        shopifyOrderId,
        orderPayload
      );
    } catch (invErr) {
      console.error("[webhooks/shopify] inventory reverse on cancel:", invErr);
      try {
        await releaseReservationsForShopifyOrder(supabase, orderPayload);
      } catch (relErr) {
        console.error("[webhooks/shopify] inventory reservations release:", relErr);
      }
      // Altijd restore proberen (ook betaald): restore is zelf idempotent via deduction-mark.
      try {
        await restoreInventoryForShopifyOrder(supabase, orderPayload);
      } catch (restErr) {
        console.error("[webhooks/shopify] inventory restore:", restErr);
      }
    }
  }

  if (isMoneybirdConfigured()) {
    try {
      // Lock blijft staan tot ná factuur-delete/credit, zodat Klarna/PAY-kenmerken
      // (of handmatig gewijzigde refs) nog via lock gevonden worden.
      await creditSalesInvoiceForShopifyOrderFullRefund(shopifyOrderId, {
        wasPaid,
      });
    } catch (mbErr) {
      console.error("[webhooks/shopify] moneybird invoice credit/delete:", mbErr);
    }
  }

  for (const ownerEmail of allAccountEmails()) {
    await supabase
      .from("pakketjes_orders")
      .delete()
      .eq("owner_email", ownerEmail)
      .eq("shopify_order_id", shopifyOrderId);
    await supabase
      .from("orders")
      .delete()
      .eq("owner_email", ownerEmail)
      .eq("order_id", shopifyOrderId)
      .eq("source", "shopify");
  }

  await supabase
    .from("moneybird_shopify_invoice_locks")
    .delete()
    .eq("shopify_order_id", shopifyOrderId);
}

type RitjesInsertRow = ReturnType<typeof mapShopifyOrderToRitjesRow> & {
  owner_email: string;
  shopify_note_snapshot?: string | null;
  shopify_line_snapshot?: ReturnType<typeof buildShopifyLineSnapshot> | null;
};

async function insertRitjesRow(
  supabase: SupabaseClient,
  insertRow: RitjesInsertRow
): Promise<string | null> {
  const { data: d1, error: e1 } = await supabase
    .from("orders")
    .insert(insertRow)
    .select("id")
    .single();

  if (!e1) return d1?.id ?? null;

  console.error("[webhooks/shopify] Supabase insert error:", e1.message);
  if (e1.message?.includes("line_items_json")) {
    const { line_items_json: _omit, ...rowWithoutJson } = insertRow;
    const { data: d2, error: e2 } = await supabase
      .from("orders")
      .insert(rowWithoutJson)
      .select("id")
      .single();
    if (e2) {
      console.error("[webhooks/shopify] Definitieve insert-fout:", e2);
      throw new Error(e2.message);
    }
    return d2?.id ?? null;
  }
  throw new Error(e1.message);
}

export async function POST(request: NextRequest) {
  try {
    const raw = await request.text();
    const topic = (request.headers.get("x-shopify-topic") ?? "").trim().toLowerCase();

    if (
      topic === "products/create" ||
      topic === "products/update" ||
      topic === "products/delete"
    ) {
      try {
        return await handleProductWebhook(topic, raw);
      } catch (prodErr) {
        console.error("[webhooks/shopify] product sync:", prodErr);
        return NextResponse.json(
          { ok: false, error: prodErr instanceof Error ? prodErr.message : "product sync failed" },
          { status: 200 }
        );
      }
    }

    // Optionele dedicated refund-webhook (naast orders/updated met refunds[]).
    if (topic === "refunds/create") {
      const refundPayload = JSON.parse(raw) as ShopifyRefund & {
        order_id?: string | number | null;
      };
      const orderId = String(refundPayload.order_id ?? "").trim();
      if (!orderId) {
        return NextResponse.json({ ok: true, skipped: "missing_order_id" });
      }
      const fullOrder = await fetchShopifyOrderById(orderId);
      if (!fullOrder) {
        return NextResponse.json({ ok: true, skipped: "order_fetch_failed", orderId });
      }
      // Zorg dat deze refund in de lijst staat (Admin order kan iets achterlopen).
      const refundId = String(refundPayload.id ?? "").trim();
      const existingRefunds = Array.isArray(fullOrder.refunds) ? fullOrder.refunds : [];
      if (
        refundId &&
        !existingRefunds.some((r) => String(r.id ?? "") === refundId)
      ) {
        fullOrder.refunds = [...existingRefunds, refundPayload];
      }
      const supabase = createClient(supabaseUrl, supabaseServiceKey);
      const financial = String(fullOrder.financial_status ?? "").toLowerCase();
      if (financial === "refunded" || financial === "voided") {
        await removeShopifyOrderEverywhere(supabase, orderId, fullOrder);
        return NextResponse.json({
          ok: true,
          deleted: true,
          reason: "refunded",
          shopifyOrderId: orderId,
          via: "refunds/create",
        });
      }

      // Factuurmutatie (concept-credit) — optioneel als Moneybird aan staat.
      let creditResult: Awaited<
        ReturnType<typeof syncCreditsFromShopifyRefunds>
      > | null = null;
      if (isMoneybirdConfigured()) {
        try {
          creditResult = await syncCreditsFromShopifyRefunds(fullOrder);
        } catch (mbErr) {
          console.error("[webhooks/shopify] refund credits:", mbErr);
        }
      }

      // Voorraad/reservering altijd meteen bijwerken (ook zonder Moneybird).
      // Refunds wijzigen current_quantity niet → netShopifyLineItemsForInventory.
      try {
        await syncReservationsForShopifyOrderUpdate(supabase, fullOrder);
        await syncInventoryForShopifyOrderUpdate(supabase, fullOrder);
      } catch (invErr) {
        console.error("[webhooks/shopify] inventory on partial refund:", invErr);
      }

      return NextResponse.json({
        ok: true,
        topic: "refunds/create",
        shopifyOrderId: orderId,
        ...(creditResult ?? { created: 0, skipped: 0 }),
      });
    }

    let order = JSON.parse(raw) as ShopifyOrder;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const shopifyOrderId = String(order.id ?? "").trim();
    const isCreate = topic === "orders/create";
    const isUpdate =
      topic === "orders/updated" || topic === "orders/edited";
    const isDelete = topic === "orders/deleted" || topic === "orders/delete";
    const isCancelledTopic = topic === "orders/cancelled";

    // Late Shopify retries van orders/create houden vaak de oude payload zonder
    // cancelled_at. Live status ophalen voorkomt dat een geannuleerde order
    // alsnog in ritjes/voorraad belandt (of opnieuw wordt gezet na cancel).
    if ((isCreate || isUpdate) && shopifyOrderId) {
      const live = await fetchShopifyOrderById(shopifyOrderId);
      if (live) {
        order = live;
      } else if (isCreate) {
        console.warn(
          "[webhooks/shopify] live order fetch mislukt bij create — payload blijft leidend",
          shopifyOrderId
        );
      }
    }

    const financial = String(order.financial_status ?? "").toLowerCase();
    // Volledige terugbetaling / void zonder aparte cancel: zelfde cleanup als annuleren.
    const isFullyRefunded =
      financial === "refunded" || financial === "voided";

    // Verwijderen / annuleren / volledig terugbetaald
    if (
      isDelete ||
      isCancelledTopic ||
      Boolean(order.cancelled_at) ||
      isFullyRefunded
    ) {
      if (!shopifyOrderId) {
        return NextResponse.json({ ok: true, skipped: "missing_order_id" }, { status: 200 });
      }
      await removeShopifyOrderEverywhere(
        supabase,
        shopifyOrderId,
        isDelete && !order.line_items ? null : order
      );
      return NextResponse.json(
        {
          ok: true,
          deleted: true,
          reason: isDelete
            ? "orders/deleted"
            : isFullyRefunded && !order.cancelled_at
              ? "refunded"
              : "cancelled",
          shopifyOrderId,
          refreshed: isCreate || isUpdate,
        },
        { status: 200 }
      );
    }

    if (!isCreate && !isUpdate) {
      return NextResponse.json({ ok: true, skipped: "unhandled_topic", topic }, { status: 200 });
    }

    // Moneybird eerst (conceptfactuur snel zichtbaar), daarna voorraad/ritjes.
    // Bij 429: rest van de webhook wél afronden, daarna 503 zodat Shopify opnieuw
    // probeert (eerder slikten we de error → 200 → geen concept tot een update).
    let moneybirdNeedsRetry = false;
    if (isMoneybirdConfigured()) {
      try {
        let previousSnapshot: ShopifyLineSnapshot[] | null = null;
        let previousTotal: number | null = null;
        if (isUpdate && shopifyOrderId) {
          const { data: snapRow } = await supabase
            .from("orders")
            .select("shopify_line_snapshot, bestelling_totaal_prijs")
            .eq("order_id", shopifyOrderId)
            .eq("source", "shopify")
            .limit(1)
            .maybeSingle();
          if (snapRow?.shopify_line_snapshot != null) {
            previousSnapshot = parseShopifyLineSnapshot(
              snapRow.shopify_line_snapshot
            );
          }
          if (
            snapRow?.bestelling_totaal_prijs != null &&
            Number.isFinite(Number(snapRow.bestelling_totaal_prijs))
          ) {
            previousTotal = Number(snapRow.bestelling_totaal_prijs);
          }
        }
        await syncSalesInvoiceFromShopifyOrder(supabase, order, topic, {
          previousSnapshot,
          previousTotal,
        });
      } catch (mbErr) {
        console.error("[webhooks/shopify] moneybird invoice:", mbErr);
        if (isMoneybirdRateLimitError(mbErr)) {
          moneybirdNeedsRetry = true;
        }
      }
    } else {
      console.warn(
        "[webhooks/shopify] Moneybird niet geconfigureerd — factuur overgeslagen (zet MONEYBIRD_ADMINISTRATION_ID, MONEYBIRD_API_TOKEN, MONEYBIRD_TAX_RATE_ID, MONEYBIRD_LEDGER_ACCOUNT_ID)."
      );
    }

    // Voorraad: create/update = reserveren; na factuur-aftrek = delta (tenzij afgehandeld);
    // fulfilled <€490 = afschrijven; delete/cancel = alleen reserveringen vrijgeven.
    try {
      if (isCreate) {
        await reserveInventoryForShopifyOrder(supabase, order);
      } else if (isUpdate) {
        await syncReservationsForShopifyOrderUpdate(supabase, order);
        // Al afgeschreven (verzonden factuur) + niet afgehandeld → producten terug/afschrijven.
        await syncInventoryForShopifyOrderUpdate(supabase, order);
      }
      await maybeCommitInventoryOnShopifyFulfilled(supabase, order);
    } catch (invErr) {
      console.error("[webhooks/shopify] inventory:", invErr);
    }

    // ── Pakketjes ──────────────────────────────────────────────────────────
    const { data: cutoffRows } = await supabase
      .from("pakketjes_owner_cutoff")
      .select("owner_email, ignore_shopify_created_before");
    const cutoffByOwner = new Map(
      (cutoffRows ?? []).map((r: { owner_email: string; ignore_shopify_created_before: string }) => [
        r.owner_email,
        r.ignore_shopify_created_before,
      ])
    );
    const orderCreatedMs = shopifyOrderCreatedAt(order).getTime();

    if (shopifyOrderId) {
      // Afgehandelde pakketjes (<€450 / garantie-nalevering) → klantgeschiedenis.
      // Onafhankelijk van pakketjes-cutoff (die alleen de open wachtrij raakt).
      try {
        await archiveFulfilledPakketjesForOwners(supabase, order);
      } catch (err) {
        console.error(
          "[webhooks/shopify] pakketjes → orderhistorie:",
          err instanceof Error ? err.message : err
        );
      }

      for (const ownerEmail of allAccountEmails()) {
        if (!shopifyWebhookOrderAppliesToOwner(ownerEmail, order.note)) {
          continue;
        }

        const cutoffIso = cutoffByOwner.get(ownerEmail);
        if (cutoffIso && orderCreatedMs < new Date(cutoffIso).getTime()) {
          continue;
        }

        let existingPakket: {
          id: string;
          order_nummer?: string | null;
          naam?: string | null;
          adres?: string | null;
          items?: unknown;
          totaal_prijs?: number | null;
          fulfillment_status?: string | null;
          shopify_created_at?: string | null;
        } | null = null;
        {
          const first = await supabase
            .from("pakketjes_orders")
            .select(
              "id, order_nummer, naam, adres, items, totaal_prijs, fulfillment_status, shopify_created_at"
            )
            .eq("owner_email", ownerEmail)
            .eq("shopify_order_id", shopifyOrderId)
            .maybeSingle();
          if (first.error?.message?.includes("shopify_created_at")) {
            const fallback = await supabase
              .from("pakketjes_orders")
              .select("id, order_nummer, naam, adres, items, totaal_prijs, fulfillment_status")
              .eq("owner_email", ownerEmail)
              .eq("shopify_order_id", shopifyOrderId)
              .maybeSingle();
            existingPakket = fallback.data;
          } else {
            existingPakket = first.data;
          }
        }

        if (qualifiesForPakketjes(order)) {
          const built = buildPakketjesRow(order, ownerEmail);
          if (!built) {
            if (existingPakket?.id) {
              await supabase.from("pakketjes_orders").delete().eq("id", existingPakket.id);
            }
            continue;
          }
          const row = built;

          // Create én update: upsert zodat gemiste creates (of latere kwalificatie) alsnog binnenkomen.
          if (
            existingPakket?.id &&
            pakketjesShopifyRelevantFieldsEqual(existingPakket, row)
          ) {
            continue;
          }
          let { error: pErr } = await supabase.from("pakketjes_orders").upsert(row, {
            onConflict: "owner_email,shopify_order_id",
          });
          if (pErr?.message?.includes("shopify_created_at")) {
            const { shopify_created_at: _c, ...withoutCreated } = row;
            ({ error: pErr } = await supabase.from("pakketjes_orders").upsert(withoutCreated, {
              onConflict: "owner_email,shopify_order_id",
            }));
          }
          if (pErr) console.error("[webhooks/shopify] pakketjes upsert:", pErr.message);
        } else if (existingPakket?.id) {
          // Voldoet niet meer → verwijderen (alleen als rij al bestond).
          await supabase.from("pakketjes_orders").delete().eq("id", existingPakket.id);
        }
      }
    }

    // ── Ritjes ─────────────────────────────────────────────────────────────
    const insertedOrUpdatedIds: string[] = [];

    for (const ownerEmail of allAccountEmails()) {
      if (!shopifyWebhookOrderAppliesToOwner(ownerEmail, order.note)) {
        continue;
      }

      const productRules = await loadProductDefaultItemsRules(supabase, ownerEmail);
      const row = mapShopifyOrderToRitjesRow(order, productRules);
      if (!row.order_id) continue;

      const { data: existing } = await supabase
        .from("orders")
        .select(
          "id, status, afgerond_at, mp_tags, order_nummer, type, naam, adres_url, bel_link, bezorgtijd_voorkeur, meenemen_in_planning, nieuw_appje_sturen, datum_opmerking, opmerkingen_klant, producten, bestelling_totaal_prijs, betaald, al_betaald, te_betalen, volledig_adres, telefoon_nummer, datum, aantal_fietsen, email, telefoon_e164, line_items_json, shopify_note_snapshot, shopify_line_snapshot"
        )
        .eq("owner_email", ownerEmail)
        .eq("order_id", row.order_id)
        .eq("source", "shopify")
        .maybeSingle();

      const noteSnap = shopifyNoteSnapshot(order);

      const insertRow: RitjesInsertRow = {
        owner_email: ownerEmail,
        source: row.source,
        type: row.type,
        status: row.status,
        order_nummer: row.order_nummer,
        naam: row.naam,
        adres_url: row.adres_url,
        bel_link: row.bel_link,
        bezorgtijd_voorkeur: row.bezorgtijd_voorkeur,
        meenemen_in_planning: row.meenemen_in_planning,
        nieuw_appje_sturen: row.nieuw_appje_sturen,
        datum_opmerking: row.datum_opmerking,
        opmerkingen_klant: row.opmerkingen_klant,
        producten: row.producten,
        bestelling_totaal_prijs: row.bestelling_totaal_prijs,
        betaald: row.betaald,
        al_betaald: row.al_betaald,
        te_betalen: row.te_betalen,
        volledig_adres: row.volledig_adres,
        telefoon_nummer: row.telefoon_nummer,
        order_id: row.order_id,
        datum: row.datum,
        aantal_fietsen: row.aantal_fietsen,
        email: row.email,
        telefoon_e164: row.telefoon_e164,
        model: row.model,
        serienummer: row.serienummer,
        mp_tags: row.mp_tags,
        line_items_json: row.line_items_json,
        shopify_note_snapshot: noteSnap,
        shopify_line_snapshot: buildShopifyLineSnapshot(order),
      };

      // UPDATE-pad: alleen als de order al in de bezorgplanner staat.
      if (isUpdate) {
        if (!existing) {
          continue;
        }
        if (isOrderMarkedCompleted(existing)) {
          if (String(existing.status ?? "") === "ritjes_vandaag" && existing.afgerond_at) {
            await supabase
              .from("orders")
              .update({ status: inferCompletedStatus(existing) })
              .eq("id", existing.id);
          }
          // Snapshot/totaal wél bijwerken zodat Moneybird later incrementeel blijft
          // (geen dubbele credits). Status/planning niet terugzetten.
          await supabase
            .from("orders")
            .update({
              shopify_line_snapshot: buildShopifyLineSnapshot(order),
              bestelling_totaal_prijs: row.bestelling_totaal_prijs,
              betaald: row.betaald,
              al_betaald: row.al_betaald,
              te_betalen: row.te_betalen,
              line_items_json: row.line_items_json,
              producten: row.producten,
            })
            .eq("id", existing.id);
          continue;
        }

        if (!passesRitjesFilter(order)) {
          // Voldoet niet meer → uit ritjes (planning_slots cascaden mee).
          // Reservering vrijgeven (geen aftrek) zodat sellable weer klopt.
          try {
            const shopifyOrderId = String(order.id ?? "").trim();
            if (shopifyOrderId) {
              const { clearReservationsForOrder } = await import(
                "@/lib/inventory-reservations"
              );
              await clearReservationsForOrder(
                supabase,
                ownerEmail,
                "shopify",
                shopifyOrderId,
                { skipAlerts: true }
              );
            }
          } catch (resErr) {
            console.error(
              "[webhooks/shopify] clear reservations on ritjes drop:",
              resErr
            );
          }
          await supabase.from("orders").delete().eq("id", existing.id);
          continue;
        }

        const { data: activeSlot } = await supabase
          .from("planning_slots")
          .select("id")
          .eq("owner_email", ownerEmail)
          .eq("order_id", existing.id)
          .neq("status", "afgerond")
          .limit(1)
          .maybeSingle();

        const includePlannerScheduleFields = !activeSlot?.id;
        const noteSnapshotChanged =
          String(existing.shopify_note_snapshot ?? "\u0001") !== noteSnap;
        if (
          ritjesShopifyRelevantFieldsEqual(existing, row, {
            includePlannerScheduleFields,
          }) &&
          !noteSnapshotChanged
        ) {
          continue;
        }

        const updatePayload = buildShopifyRitjesUpdatePayload({
          row,
          existing,
          order,
          hasActivePlanningSlot: Boolean(activeSlot?.id),
        });
        await supabase.from("orders").update(updatePayload).eq("id", existing.id);
        insertedOrUpdatedIds.push(existing.id);
        continue;
      }

      // CREATE-pad: nieuwe rij (of update als create-webhook opnieuw komt).
      if (!passesRitjesFilter(order)) {
        continue;
      }

      if (existing) {
        if (isOrderMarkedCompleted(existing)) continue;
        const { data: activeSlot } = await supabase
          .from("planning_slots")
          .select("id")
          .eq("owner_email", ownerEmail)
          .eq("order_id", existing.id)
          .neq("status", "afgerond")
          .limit(1)
          .maybeSingle();
        const updatePayload = buildShopifyRitjesUpdatePayload({
          row,
          existing,
          order,
          hasActivePlanningSlot: Boolean(activeSlot?.id),
        });
        await supabase.from("orders").update(updatePayload).eq("id", existing.id);
        insertedOrUpdatedIds.push(existing.id);
        continue;
      }

      const insertedId = await insertRitjesRow(supabase, insertRow);
      if (insertedId) insertedOrUpdatedIds.push(insertedId);
    }

    if (moneybirdNeedsRetry) {
      return NextResponse.json(
        {
          ok: false,
          retry: true,
          reason: "moneybird_rate_limited",
          topic,
          ids: insertedOrUpdatedIds,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { ok: true, topic, ids: insertedOrUpdatedIds },
      { status: 200 }
    );
  } catch (e) {
    console.error("[webhooks/shopify]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}
