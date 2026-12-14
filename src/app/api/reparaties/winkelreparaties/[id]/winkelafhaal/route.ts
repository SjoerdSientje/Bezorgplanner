import { NextRequest, NextResponse } from "next/server";
import { getInventoryOwnerEmail, requireAccountEmail } from "@/lib/account";
import { completeWinkelafhaalFromOphalen } from "@/lib/ophalen-vervolg";
import { createServerSupabaseClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    requireAccountEmail(request);
    const ownerEmail = getInventoryOwnerEmail(request);
    const { id } = await context.params;
    const body = (await request.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const supabase = createServerSupabaseClient();
    const result = await completeWinkelafhaalFromOphalen(
      supabase,
      ownerEmail,
      String(id ?? "").trim(),
      body
    );
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Winkelafhaal mislukt." },
      { status: 400 }
    );
  }
}
