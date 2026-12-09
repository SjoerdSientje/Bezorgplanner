import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  getSurveyByToken,
  submitWinkelverkoopSurvey,
} from "@/lib/winkelverkoop-survey";

export const dynamic = "force-dynamic";

function serviceClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !serviceKey) return null;
  return createClient(supabaseUrl, serviceKey);
}

type Ctx = { params: Promise<{ token: string }> };

/** Publieke status voor de enquête-pagina (geen antwoorden lekken). */
export async function GET(_request: NextRequest, context: Ctx) {
  const { token } = await context.params;
  const supabase = serviceClient();
  if (!supabase) {
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }

  const row = await getSurveyByToken(supabase, token);
  if (!row) {
    return NextResponse.json({ error: "Enquête niet gevonden." }, { status: 404 });
  }

  return NextResponse.json({
    ok: true,
    firstname: row.customer_firstname || "klant",
    completed: Boolean(row.completed_at),
    bronzeCode: row.completed_at ? row.bronze_code : null,
    validUntil: row.completed_at ? row.bronze_code_valid_until : null,
  });
}

export async function POST(request: NextRequest, context: Ctx) {
  const { token } = await context.params;
  const supabase = serviceClient();
  if (!supabase) {
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ongeldige JSON." }, { status: 400 });
  }

  const result = await submitWinkelverkoopSurvey(supabase, token, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json({
    ok: true,
    bronzeCode: result.bronzeCode,
    validUntil: result.validUntil,
    alreadyCompleted: result.alreadyCompleted ?? false,
  });
}
