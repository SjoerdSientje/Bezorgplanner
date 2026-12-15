import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { reconcileUnpaidShopifyOrdersWithMoneybirdPaid } from "@/lib/moneybird";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Vangnet: MB-factuur paid → Shopify markAsPaid → BP betaling vanuit Shopify.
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
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json({ error: "Supabase niet geconfigureerd" }, { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  try {
    // Klein + traag: voorkom dat deze cron de Moneybird-quota opeet
    // waardoor Shopify-webhooks geen conceptfactuur meer kunnen maken (Berry-casus).
    const result = await reconcileUnpaidShopifyOrdersWithMoneybirdPaid(supabase, {
      limit: 15,
      delayMs: 500,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    console.error("[cron/moneybird-paid-sync]", e);
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "Unknown error" },
      { status: 500 }
    );
  }
}
