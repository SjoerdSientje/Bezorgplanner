/**
 * Winkelverkoop-enquête: na Moneybird-factuur met kenmerk "winkelverkoop"
 * → T+2m e-mail → optioneel T+5d herinnering → bij invullen analytics-webhook + Bronzen Pakket-code (12 mnd).
 */

import { randomBytes } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";
import {
  fetchSalesInvoiceById,
  getMoneybirdContactById,
  type MoneybirdSalesInvoice,
  type MoneybirdSalesInvoiceDetail,
} from "@/lib/moneybird";
import { createBronzePackageDiscountCode } from "@/lib/shopify-admin";
import {
  SURVEY_Q1_OPTIONS,
  SURVEY_Q3_OPTIONS,
  WINKELVERKOOP_KENMERK,
  type SurveyAnswers,
  type SurveyProductLine,
} from "@/lib/winkelverkoop-survey-shared";

export {
  SURVEY_Q1_OPTIONS,
  SURVEY_Q3_OPTIONS,
  WINKELVERKOOP_KENMERK,
  type SurveyAnswers,
  type SurveyProductLine,
} from "@/lib/winkelverkoop-survey-shared";

export type WinkelverkoopSurveyRow = {
  id: string;
  moneybird_invoice_id: string;
  invoice_number: string | null;
  reference: string | null;
  customer_email: string;
  customer_firstname: string | null;
  customer_name: string | null;
  products_json: SurveyProductLine[];
  total_price: number | null;
  invoice_sent_at: string;
  token: string;
  email_scheduled_at: string;
  email_sent_at: string | null;
  reminder_scheduled_at: string;
  reminder_sent_at: string | null;
  completed_at: string | null;
  answers_json: SurveyAnswers | null;
  bronze_code: string | null;
  bronze_code_valid_until: string | null;
  shopify_discount_gid: string | null;
  analytics_pushed_at: string | null;
  analytics_push_error: string | null;
};

const SEND_ACTIONS = new Set([
  "sales_invoice_send_email",
  "sales_invoice_send_manually",
  "sales_invoice_send_post",
  "sales_invoice_send_si",
  "sales_invoice_state_changed_to_open",
]);

export function isWinkelverkoopKenmerk(
  reference: string | null | undefined
): boolean {
  return (
    String(reference ?? "").trim().toLowerCase() === WINKELVERKOOP_KENMERK
  );
}

export function isWinkelverkoopSurveySendAction(action: string): boolean {
  return SEND_ACTIONS.has(String(action ?? "").trim());
}

function appBaseUrl(): string {
  const fromEnv = String(process.env.NEXT_PUBLIC_APP_URL ?? "").trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const vercel = String(process.env.VERCEL_URL ?? "").trim();
  if (vercel) return `https://${vercel.replace(/\/$/, "")}`;
  return "http://localhost:3000";
}

function isLocalAppUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url);
}

/** Base URL for links in klantmails — nooit localhost. */
function surveyMailBaseUrl(): string {
  const fromEnv = String(process.env.NEXT_PUBLIC_APP_URL ?? "").trim().replace(
    /\/$/,
    ""
  );
  if (fromEnv && !isLocalAppUrl(fromEnv)) return fromEnv;
  const vercel = String(process.env.VERCEL_URL ?? "").trim();
  if (vercel && !vercel.includes("localhost")) {
    return `https://${vercel.replace(/\/$/, "")}`;
  }
  return "https://bezorgplanner.vercel.app";
}

export function surveyUrlForToken(token: string): string {
  return `${surveyMailBaseUrl()}/enquete/${encodeURIComponent(token)}`;
}

function newToken(): string {
  return randomBytes(24).toString("base64url");
}

function generateBronzeCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(10);
  let out = "";
  for (let i = 0; i < 10; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return `BRONS-${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 10)}`;
}

function parseMoney(raw: string | number | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const n = parseFloat(String(raw).replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function firstNameFrom(
  firstname: string | null | undefined,
  fullName: string | null | undefined
): string {
  const first = String(firstname ?? "").trim();
  if (first) return first;
  const full = String(fullName ?? "").trim();
  if (!full) return "klant";
  return full.split(/\s+/)[0] || "klant";
}

function contactDisplayName(contact: {
  firstname?: string | null;
  lastname?: string | null;
  company_name?: string | null;
}): string {
  const person = [contact.firstname, contact.lastname]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" ");
  if (person) return person;
  return String(contact.company_name ?? "").trim() || "Klant";
}

function mapProducts(
  details: MoneybirdSalesInvoiceDetail[] | null | undefined
): SurveyProductLine[] {
  if (!Array.isArray(details)) return [];
  return details
    .map((d) => {
      const description = String(d.description ?? "").trim();
      if (!description) return null;
      const price =
        parseMoney(d.total_price_incl_tax_with_discount) ??
        parseMoney(d.total_price_incl_tax) ??
        parseMoney(d.price);
      return {
        description,
        amount: d.amount != null ? String(d.amount) : null,
        price,
      } satisfies SurveyProductLine;
    })
    .filter((x): x is SurveyProductLine => x != null);
}

function invoiceTotal(invoice: MoneybirdSalesInvoice): number | null {
  const extended = invoice as MoneybirdSalesInvoice & {
    total_price_incl_tax?: string | number | null;
    total_price_incl_tax_base?: string | number | null;
  };
  return (
    parseMoney(extended.total_price_incl_tax) ??
    parseMoney(extended.total_price_incl_tax_base) ??
    parseMoney(invoice.price_total)
  );
}

function invoiceNumber(invoice: MoneybirdSalesInvoice): string | null {
  const n = String(invoice.invoice_id ?? "").trim();
  return n || null;
}

async function resolveCustomer(
  invoice: MoneybirdSalesInvoice
): Promise<{
  email: string;
  firstname: string;
  name: string;
} | null> {
  const embedded = (
    invoice as MoneybirdSalesInvoice & {
      contact?: {
        email?: string | null;
        firstname?: string | null;
        lastname?: string | null;
        company_name?: string | null;
        send_invoices_to_email?: string | null;
      } | null;
    }
  ).contact;

  let contact = embedded ?? null;
  if ((!contact?.email && !contact?.send_invoices_to_email) && invoice.contact_id) {
    contact = await getMoneybirdContactById(String(invoice.contact_id));
  }
  if (!contact) return null;

  const email = String(
    contact.send_invoices_to_email ?? contact.email ?? ""
  )
    .trim()
    .toLowerCase();
  if (!email || !email.includes("@")) return null;

  const name = contactDisplayName(contact);
  return {
    email,
    firstname: firstNameFrom(contact.firstname, name),
    name,
  };
}

/**
 * Idempotent: bij send-event van factuur met kenmerk winkelverkoop → survey-rij aanmaken.
 */
export async function enqueueWinkelverkoopSurveyFromInvoice(
  supabase: SupabaseClient,
  invoiceInput: MoneybirdSalesInvoice,
  options?: { action?: string; sentAt?: Date }
): Promise<{
  enqueued: boolean;
  skipped?: string;
  surveyId?: string;
}> {
  let invoice = invoiceInput;
  const id = String(invoice.id ?? "").trim();
  if (!id) return { enqueued: false, skipped: "no_invoice_id" };

  if (!isWinkelverkoopKenmerk(invoice.reference)) {
    // Webhook-entity mist soms reference → opnieuw ophalen.
    try {
      const full = await fetchSalesInvoiceById(id);
      if (full) invoice = full;
    } catch {
      /* ignore */
    }
  }

  if (!isWinkelverkoopKenmerk(invoice.reference)) {
    return { enqueued: false, skipped: "not_winkelverkoop" };
  }

  if (!invoice.details?.length) {
    try {
      const full = await fetchSalesInvoiceById(id);
      if (full) invoice = { ...invoice, ...full };
    } catch {
      /* ignore */
    }
  }

  const customer = await resolveCustomer(invoice);
  if (!customer) {
    console.warn(
      "[winkelverkoop-survey] geen e-mail voor factuur",
      id,
      invoice.invoice_id
    );
    return { enqueued: false, skipped: "no_customer_email" };
  }

  const sentAt = options?.sentAt ?? new Date();
  const emailAt = new Date(sentAt.getTime() + 2 * 60 * 1000);
  const remindAt = new Date(sentAt.getTime() + 5 * 24 * 60 * 60 * 1000);

  const row = {
    moneybird_invoice_id: id,
    invoice_number: invoiceNumber(invoice),
    reference: String(invoice.reference ?? "").trim() || WINKELVERKOOP_KENMERK,
    customer_email: customer.email,
    customer_firstname: customer.firstname,
    customer_name: customer.name,
    products_json: mapProducts(invoice.details),
    total_price: invoiceTotal(invoice),
    invoice_sent_at: sentAt.toISOString(),
    token: newToken(),
    email_scheduled_at: emailAt.toISOString(),
    reminder_scheduled_at: remindAt.toISOString(),
  };

  const { data, error } = await supabase
    .from("winkelverkoop_surveys")
    .upsert(row, {
      onConflict: "moneybird_invoice_id",
      ignoreDuplicates: true,
    })
    .select("id")
    .maybeSingle();

  if (error) {
    // Unique conflict zonder return → al bestaat
    if (String(error.code) === "23505") {
      return { enqueued: false, skipped: "already_exists" };
    }
    console.error("[winkelverkoop-survey] enqueue:", error);
    return { enqueued: false, skipped: error.message };
  }

  if (!data?.id) {
    return { enqueued: false, skipped: "already_exists" };
  }

  // Factuur meteen naar analytics (enquête later = zelfde invoiceNumber = update).
  const { data: fullRow } = await supabase
    .from("winkelverkoop_surveys")
    .select("*")
    .eq("id", data.id)
    .maybeSingle();
  if (fullRow) {
    await pushStoreSalesForSurveyRow(
      supabase,
      fullRow as WinkelverkoopSurveyRow
    );
  }

  return { enqueued: true, surveyId: String(data.id) };
}

async function sendSurveyMail(opts: {
  to: string;
  firstname: string;
  surveyUrl: string;
  kind: "initial" | "reminder";
}): Promise<void> {
  const gmailUser = process.env.GMAIL_FROM;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  if (!gmailUser || !gmailPass) {
    throw new Error("GMAIL_FROM of GMAIL_APP_PASSWORD niet ingesteld.");
  }

  const voornaam = opts.firstname || "klant";
  const isReminder = opts.kind === "reminder";

  const subject = isReminder
    ? "⏰ Vergeten? Je gratis Bronzen Pakket ligt nog klaar"
    : "🎁 Je Bronzen Pakket staat klaar – claim het in 30 seconden";

  const preheader = isReminder
    ? "Nog 3 vragen, 30 seconden – dan is het van jou."
    : "3 snelle vragen en hij is van jou. Echt gratis.";

  const body = isReminder
    ? `
      <p>Hoi ${escapeHtml(voornaam)},</p>
      <p>Je gratis Bronzen Pakket ligt nog voor je klaar! Beantwoord 3 korte vragen en hij is van jou. Het duurt maar 30 seconden.</p>
      <p style="margin:28px 0;">
        <a href="${opts.surveyUrl}" style="display:inline-block;background:#F7941D;color:#000;font-weight:700;text-decoration:none;padding:14px 22px;border-radius:8px;">
          Claim mijn Bronzen Pakket
        </a>
      </p>
      <p>Groetjes,<br>Team Koopjefatbike</p>
    `
    : `
      <p>Hoi ${escapeHtml(voornaam)},</p>
      <p>Bedankt voor je aankoop bij Koopjefatbike in De Bilt! Hoe heb je ons gevonden? Beantwoord 3 korte vragen (30 seconden) en krijg gratis ons Bronzen Pakket.</p>
      <p style="margin:28px 0;">
        <a href="${opts.surveyUrl}" style="display:inline-block;background:#F7941D;color:#000;font-weight:700;text-decoration:none;padding:14px 22px;border-radius:8px;">
          Claim mijn Bronzen Pakket
        </a>
      </p>
      <p>Je code voor het Bronzen Pakket zie je direct na het invullen (12 maanden geldig, eenmalig te gebruiken).</p>
      <p>Groetjes,<br>Team Koopjefatbike</p>
    `;

  const html = `
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">
      ${escapeHtml(preheader)}
    </div>
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#111;max-width:560px;">
      ${body}
    </div>
  `;

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: gmailUser, pass: gmailPass },
  });

  await transporter.sendMail({
    from: `Koopjefatbike <${gmailUser}>`,
    to: opts.to,
    subject,
    html,
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function processDueWinkelverkoopSurveyEmails(
  supabase: SupabaseClient,
  options?: { limit?: number; now?: Date }
): Promise<{ sent: number; reminded: number; errors: string[] }> {
  const now = options?.now ?? new Date();
  const limit = options?.limit ?? 40;
  const errors: string[] = [];
  let sent = 0;
  let reminded = 0;
  const isoNow = now.toISOString();

  const { data: dueInitial, error: err1 } = await supabase
    .from("winkelverkoop_surveys")
    .select("*")
    .is("email_sent_at", null)
    .lte("email_scheduled_at", isoNow)
    .order("email_scheduled_at", { ascending: true })
    .limit(limit);

  if (err1) {
    errors.push(`initial_query: ${err1.message}`);
  } else {
    for (const row of (dueInitial ?? []) as WinkelverkoopSurveyRow[]) {
      try {
        await sendSurveyMail({
          to: row.customer_email,
          firstname: row.customer_firstname || "klant",
          surveyUrl: surveyUrlForToken(row.token),
          kind: "initial",
        });
        const { error: updErr } = await supabase
          .from("winkelverkoop_surveys")
          .update({ email_sent_at: new Date().toISOString() })
          .eq("id", row.id)
          .is("email_sent_at", null);
        if (updErr) throw new Error(updErr.message);
        sent += 1;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(`initial ${row.id}: ${msg}`);
        console.error("[winkelverkoop-survey] initial mail:", row.id, e);
      }
    }
  }

  const { data: dueReminders, error: err2 } = await supabase
    .from("winkelverkoop_surveys")
    .select("*")
    .not("email_sent_at", "is", null)
    .is("reminder_sent_at", null)
    .is("completed_at", null)
    .lte("reminder_scheduled_at", isoNow)
    .order("reminder_scheduled_at", { ascending: true })
    .limit(limit);

  if (err2) {
    errors.push(`reminder_query: ${err2.message}`);
  } else {
    for (const row of (dueReminders ?? []) as WinkelverkoopSurveyRow[]) {
      try {
        await sendSurveyMail({
          to: row.customer_email,
          firstname: row.customer_firstname || "klant",
          surveyUrl: surveyUrlForToken(row.token),
          kind: "reminder",
        });
        const { error: updErr } = await supabase
          .from("winkelverkoop_surveys")
          .update({ reminder_sent_at: new Date().toISOString() })
          .eq("id", row.id)
          .is("reminder_sent_at", null)
          .is("completed_at", null);
        if (updErr) throw new Error(updErr.message);
        reminded += 1;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(`reminder ${row.id}: ${msg}`);
        console.error("[winkelverkoop-survey] reminder mail:", row.id, e);
      }
    }
  }

  return { sent, reminded, errors };
}

export async function getSurveyByToken(
  supabase: SupabaseClient,
  token: string
): Promise<WinkelverkoopSurveyRow | null> {
  const t = String(token ?? "").trim();
  if (!t) return null;
  const { data, error } = await supabase
    .from("winkelverkoop_surveys")
    .select("*")
    .eq("token", t)
    .maybeSingle();
  if (error) {
    console.error("[winkelverkoop-survey] get by token:", error);
    return null;
  }
  return (data as WinkelverkoopSurveyRow | null) ?? null;
}

function normalizeAnswers(raw: unknown): SurveyAnswers | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const q1 = String(o.q1 ?? "").trim();
  const q2 = String(o.q2 ?? "").trim();
  const q3 = String(o.q3 ?? "").trim();
  if (!q1 || !q2 || !q3) return null;

  const q1Ok = (SURVEY_Q1_OPTIONS as readonly string[]).includes(q1);
  const q3Ok = (SURVEY_Q3_OPTIONS as readonly string[]).includes(q3);
  if (!q1Ok || !q3Ok) return null;

  const q1Anders = String(o.q1_anders ?? "").trim();
  const q3Anders = String(o.q3_anders ?? "").trim();
  if (q1 === "Anders, namelijk" && !q1Anders) return null;
  if (q3 === "Anders, namelijk" && !q3Anders) return null;
  if (q2.length < 2) return null;

  return {
    q1,
    q1_anders: q1 === "Anders, namelijk" ? q1Anders : null,
    q2,
    q3,
    q3_anders: q3 === "Anders, namelijk" ? q3Anders : null,
  };
}

type StoreSalesSurveyAnswer = {
  key: string;
  label: string;
  value: string;
  type: "choice" | "text";
};

type StoreSalesWebhookPayload = {
  invoiceNumber: string;
  invoiceName: string;
  shipDate: string;
  totalPrice: number;
  currency: "EUR";
  products: Array<{
    title: string;
    quantity: number;
    unitPrice: number | null;
  }>;
  surveyAnswers: StoreSalesSurveyAnswer[];
};

function shipDateFromIso(iso: string | null | undefined): string {
  const raw = String(iso ?? "").trim();
  if (!raw) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Amsterdam",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Amsterdam",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function parseQuantity(amount: string | null | undefined): number {
  const raw = String(amount ?? "").trim();
  if (!raw) return 1;
  const m = raw.replace(",", ".").match(/-?\d+(?:\.\d+)?/);
  if (!m) return 1;
  const n = Number(m[0]);
  return Number.isFinite(n) && n !== 0 ? n : 1;
}

function mapProductsForWebhook(
  products: SurveyProductLine[] | null | undefined
): StoreSalesWebhookPayload["products"] {
  if (!Array.isArray(products)) return [];
  return products.map((p) => {
    const quantity = parseQuantity(p.amount);
    const lineTotal = p.price;
    const unitPrice =
      lineTotal != null && quantity !== 0
        ? Math.round((lineTotal / quantity) * 100) / 100
        : lineTotal;
    return {
      title: p.description,
      quantity,
      unitPrice: unitPrice ?? null,
    };
  });
}

function mapSurveyAnswersForWebhook(
  answers: SurveyAnswers | null | undefined
): StoreSalesSurveyAnswer[] {
  if (!answers) return [];
  const out: StoreSalesSurveyAnswer[] = [];
  const q1Value =
    answers.q1 === "Anders, namelijk" && answers.q1_anders
      ? answers.q1_anders
      : answers.q1;
  out.push({
    key: "how_found",
    label: "Hoe heb je ons voor het eerst gevonden?",
    value: q1Value,
    type: answers.q1 === "Anders, namelijk" ? "text" : "choice",
  });
  out.push({
    key: "decisive_reason",
    label: "Wat gaf de doorslag om naar de winkel te komen?",
    value: answers.q2,
    type: "text",
  });
  const q3Value =
    answers.q3 === "Anders, namelijk" && answers.q3_anders
      ? answers.q3_anders
      : answers.q3;
  out.push({
    key: "for_whom",
    label: "Voor wie is de fiets?",
    value: q3Value,
    type: answers.q3 === "Anders, namelijk" ? "text" : "choice",
  });
  return out;
}

function buildStoreSalesPayload(
  row: Pick<
    WinkelverkoopSurveyRow,
    | "invoice_number"
    | "customer_name"
    | "invoice_sent_at"
    | "total_price"
    | "products_json"
    | "answers_json"
    | "moneybird_invoice_id"
  >
): StoreSalesWebhookPayload {
  const invoiceNumber =
    String(row.invoice_number ?? "").trim() ||
    `mb-${row.moneybird_invoice_id}`;
  return {
    invoiceNumber,
    invoiceName: String(row.customer_name ?? "").trim() || "Klant",
    shipDate: shipDateFromIso(row.invoice_sent_at),
    totalPrice:
      typeof row.total_price === "number" && Number.isFinite(row.total_price)
        ? row.total_price
        : Number(row.total_price ?? 0) || 0,
    currency: "EUR",
    products: mapProductsForWebhook(row.products_json),
    surveyAnswers: mapSurveyAnswersForWebhook(row.answers_json),
  };
}

async function pushStoreSalesWebhook(
  payload: StoreSalesWebhookPayload
): Promise<{ ok: boolean; error?: string }> {
  const url = String(
    process.env.STORE_SALES_WEBHOOK_URL ??
      process.env.WINKELVERKOOP_ANALYTICS_WEBHOOK_URL ??
      ""
  ).trim();
  if (!url) {
    return { ok: false, error: "STORE_SALES_WEBHOOK_URL ontbreekt" };
  }

  const secret = String(process.env.STORE_SALES_WEBHOOK_SECRET ?? "").trim();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (secret) {
    headers.Authorization = `Bearer ${secret}`;
    headers["X-Store-Sales-Secret"] = secret;
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        ok: false,
        error: `webhook ${res.status}: ${text.slice(0, 300)}`,
      };
    }
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function pushStoreSalesForSurveyRow(
  supabase: SupabaseClient,
  row: WinkelverkoopSurveyRow
): Promise<{ ok: boolean; error?: string }> {
  const payload = buildStoreSalesPayload(row);
  const push = await pushStoreSalesWebhook(payload);
  await supabase
    .from("winkelverkoop_surveys")
    .update({
      analytics_pushed_at: push.ok ? new Date().toISOString() : null,
      analytics_push_error: push.ok ? null : push.error ?? "unknown",
    })
    .eq("id", row.id);
  if (!push.ok) {
    console.error("[winkelverkoop-survey] store-sales webhook:", push.error);
  }
  return push;
}

export async function submitWinkelverkoopSurvey(
  supabase: SupabaseClient,
  token: string,
  rawAnswers: unknown
): Promise<
  | {
      ok: true;
      bronzeCode: string;
      validUntil: string;
      alreadyCompleted?: boolean;
    }
  | { ok: false; error: string; status: number }
> {
  const answers = normalizeAnswers(rawAnswers);
  if (!answers) {
    return { ok: false, error: "Ongeldige of incomplete antwoorden.", status: 400 };
  }

  const row = await getSurveyByToken(supabase, token);
  if (!row) {
    return { ok: false, error: "Enquête niet gevonden.", status: 404 };
  }

  if (row.completed_at && row.bronze_code) {
    return {
      ok: true,
      bronzeCode: row.bronze_code,
      validUntil: row.bronze_code_valid_until ?? "",
      alreadyCompleted: true,
    };
  }

  const bronzeCode = generateBronzeCode();
  const validUntilDate = new Date();
  validUntilDate.setFullYear(validUntilDate.getFullYear() + 1);
  const validUntil = validUntilDate.toISOString();
  const completedAt = new Date().toISOString();

  // Eerst echte Shopify-code aanmaken, pas daarna enquête afronden.
  const shopify = await createBronzePackageDiscountCode({
    code: bronzeCode,
    endsAt: validUntil,
    title: `Winkelenquête ${row.invoice_number || row.customer_name || bronzeCode}`,
  });
  if (!shopify.ok) {
    console.error("[winkelverkoop-survey] shopify discount:", shopify.error);
    return {
      ok: false,
      error:
        "Je antwoorden zijn ontvangen, maar de webshop-code kon niet worden aangemaakt. Probeer het zo opnieuw of neem contact op met de winkel.",
      status: 503,
    };
  }

  const { data: updated, error: updErr } = await supabase
    .from("winkelverkoop_surveys")
    .update({
      completed_at: completedAt,
      answers_json: answers,
      bronze_code: bronzeCode,
      bronze_code_valid_until: validUntil,
      shopify_discount_gid: shopify.discountGid,
    })
    .eq("id", row.id)
    .is("completed_at", null)
    .select("*")
    .maybeSingle();

  if (updErr) {
    return { ok: false, error: updErr.message, status: 500 };
  }

  // Race: iemand anders was net sneller
  if (!updated) {
    const again = await getSurveyByToken(supabase, token);
    if (again?.completed_at && again.bronze_code) {
      return {
        ok: true,
        bronzeCode: again.bronze_code,
        validUntil: again.bronze_code_valid_until ?? "",
        alreadyCompleted: true,
      };
    }
    return { ok: false, error: "Kon antwoorden niet opslaan.", status: 500 };
  }

  const finalRow = updated as WinkelverkoopSurveyRow;
  await pushStoreSalesForSurveyRow(supabase, finalRow);

  return {
    ok: true,
    bronzeCode,
    validUntil,
  };
}
