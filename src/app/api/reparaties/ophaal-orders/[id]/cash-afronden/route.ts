import { NextRequest, NextResponse } from "next/server";
import { requireAccountEmail } from "@/lib/account";
import { createServerSupabaseClient } from "@/lib/supabase";
import { afrondenCashWinkelafhaal } from "@/lib/ophalen-vervolg";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Contante winkelafhaal: voorraad afschrijven + definitief afronden. */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    const ownerEmail = requireAccountEmail(request);
    const { id } = await ctx.params;
    const result = await afrondenCashWinkelafhaal(
      createServerSupabaseClient(),
      ownerEmail,
      String(id ?? "").trim()
    );
    return NextResponse.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Cash afronden mislukt.";
    console.error("[ophaal-orders/cash-afronden]", e);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
