import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getInventoryScanOwnerEmail } from "@/lib/account";
import {
  backfillMissingMoneybirdProductsForInventory,
  backfillMissingShopifyDraftInvoices,
  linkMissingShopifyInvoiceIdsOnOrders,
} from "@/lib/moneybird";
import { backfillBezorgdeOrderFacturen } from "@/lib/order-factuur";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Naloop na Moneybird 429 / gemiste webhooks:
 * - Shopify-orders zonder conceptfactuur → aanmaken
 * - Ontbrekende moneybird_invoice_id op orders → goedkoop koppelen
 * - Voorraadregels zonder MB-product → upsert + link
 * - Bezorgde orders zonder PDF-link → attach
 *
 * Auth: Authorization Bearer CRON_SECRET.
 */
function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return process.env.NODE_ENV === "development";
  }
  const auth = request.headers.get("authorization") ?? "";
  if (auth === `Bearer ${secret}`) return true;
  const q = request.nextUrl.searchParams.get("secret");
  return q === secret;
}

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json(
      { error: "Supabase niet geconfigureerd" },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, serviceKey);
  const lookbackHours = Number(
    request.nextUrl.searchParams.get("lookbackHours") ?? "72"
  );
  const maxCreates = Number(
    request.nextUrl.searchParams.get("maxCreates") ?? "5"
  );
  const ownerEmail = getInventoryScanOwnerEmail();

  try {
    const invoices = await backfillMissingShopifyDraftInvoices(supabase, {
      lookbackHours: Number.isFinite(lookbackHours) ? lookbackHours : 72,
      maxCreates: Number.isFinite(maxCreates) ? maxCreates : 5,
      delayMs: 2000,
    });

    const linkedIds = await linkMissingShopifyInvoiceIdsOnOrders(supabase, {
      lookbackHours: Number.isFinite(lookbackHours) ? lookbackHours : 72,
      limit: 25,
      delayMs: 400,
    });

    const products = await backfillMissingMoneybirdProductsForInventory(
      supabase,
      ownerEmail,
      { limit: 12, delayMs: 700 }
    );

    const facturen = await backfillBezorgdeOrderFacturen(supabase, ownerEmail, {
      limit: 10,
    });

    return NextResponse.json({
      ok: true,
      invoices,
      linkedIds,
      products,
      facturen,
    });
  } catch (e) {
    console.error("[cron/moneybird-missing-invoices]", e);
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}
