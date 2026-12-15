import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { backfillMissingShopifyDraftInvoices } from "@/lib/moneybird";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Naloop: Shopify-orders zonder Moneybird-concept → alsnog aanmaken.
 * Auth: Authorization Bearer CRON_SECRET.
 * Raakt geen voorraad (alleen factuur + lock).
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

  try {
    const result = await backfillMissingShopifyDraftInvoices(supabase, {
      lookbackHours: Number.isFinite(lookbackHours) ? lookbackHours : 72,
      maxCreates: Number.isFinite(maxCreates) ? maxCreates : 5,
      delayMs: 2000,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    console.error("[cron/moneybird-missing-invoices]", e);
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}
