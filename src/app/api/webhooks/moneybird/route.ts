import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { deductInventoryForMoneybirdInvoice } from "@/lib/inventory";
import {
  fetchSalesInvoiceById,
  markOrdersPaidFromMoneybirdShopifyInvoice,
  resolveShopifyOrderIdFromMoneybirdMainInvoice,
  registerMolliePaymentOnShopifyInvoice,
  verifyMoneybirdWebhookSignature,
  type MoneybirdSalesInvoice,
} from "@/lib/moneybird";
import {
  enqueueWinkelverkoopSurveyFromInvoice,
  isWinkelverkoopSurveySendAction,
} from "@/lib/winkelverkoop-survey";

export const dynamic = "force-dynamic";

type MoneybirdWebhookPayload = {
  action?: string;
  entity_type?: string;
  entity_id?: string;
  state?: string;
  entity?: MoneybirdSalesInvoice | null;
};

/** Events waarbij we voorraad mogen aftrekken (verzonden / open, niet concept). */
const DEDUCT_ACTIONS = new Set([
  "sales_invoice_state_changed_to_open",
  "sales_invoice_state_changed_to_scheduled",
  "sales_invoice_state_changed_to_pending_payment",
  "sales_invoice_state_changed_to_late",
  "sales_invoice_state_changed_to_reminded",
  "sales_invoice_state_changed_to_paid",
  "sales_invoice_send_email",
  "sales_invoice_send_manually",
  "sales_invoice_send_post",
  "sales_invoice_send_si",
]);

/** Events waarbij Shopify-order + ritjes als betaald moeten worden gezet. */
const PAID_ACTIONS = new Set([
  "sales_invoice_state_changed_to_paid",
]);

function isNonDraftState(state: string | null | undefined): boolean {
  const s = String(state ?? "").trim().toLowerCase();
  return Boolean(s) && s !== "draft";
}

function isPaidState(state: string | null | undefined): boolean {
  return String(state ?? "").trim().toLowerCase() === "paid";
}

function shouldDeductForAction(
  action: string,
  invoice: MoneybirdSalesInvoice | null | undefined,
  payloadState?: string
): boolean {
  if (DEDUCT_ACTIONS.has(action)) return true;
  // Aanmaken + meteen versturen: soms alleen sales_invoice_created met state al open.
  if (action === "sales_invoice_created") {
    return isNonDraftState(invoice?.state) || isNonDraftState(payloadState);
  }
  return false;
}

function shouldMarkPaidForAction(
  action: string,
  invoice?: MoneybirdSalesInvoice | null,
  payloadState?: string
): boolean {
  if (PAID_ACTIONS.has(action)) return true;
  // Defensief: als payload/entity al paid is bij een ander event (gemiste paid-event).
  return isPaidState(payloadState) || isPaidState(invoice?.state);
}

export async function GET() {
  return NextResponse.json({ ok: true });
}

export async function POST(request: NextRequest) {
  try {
    const raw = await request.text();
    const signature = request.headers.get("Moneybird-Signature");

    if (!verifyMoneybirdWebhookSignature(raw, signature)) {
      // Moneybird POSTet bij webhook-aanmaak een test en eist HTTP 200 (zoals Make).
      // Payload niet verwerken; 401 blokkeert registratie.
      console.warn("[webhooks/moneybird] signature ontbreekt/ongeldig — skip");
      return NextResponse.json({ ok: true, skipped: "invalid_signature" }, { status: 200 });
    }

    let payload: MoneybirdWebhookPayload;
    try {
      payload = JSON.parse(raw || "{}") as MoneybirdWebhookPayload;
    } catch {
      return NextResponse.json({ ok: true, skipped: "invalid_json" }, { status: 200 });
    }

    const action = String(payload.action ?? "").trim();
    const entityType = String(payload.entity_type ?? "").trim();

    // Altijd 200 voor onbekende events (Moneybird stopt anders met retries).
    if (entityType && entityType !== "SalesInvoice") {
      return NextResponse.json({ ok: true, skipped: "entity_type" });
    }

    let invoice = payload.entity ?? null;
    const entityId = String(payload.entity_id ?? invoice?.id ?? "").trim();

    if (!invoice?.id && !entityId) {
      return NextResponse.json({ ok: true, skipped: "no_entity" });
    }

    const wantsDeduct = shouldDeductForAction(action, invoice, payload.state);
    const wantsMarkPaid = shouldMarkPaidForAction(action, invoice, payload.state);
    const wantsSurvey = isWinkelverkoopSurveySendAction(action);

    if (!wantsDeduct && !wantsMarkPaid && !wantsSurvey) {
      return NextResponse.json({
        ok: true,
        skipped: "action_not_relevant",
        action: action || null,
        state: invoice?.state ?? payload.state ?? null,
      });
    }

    // Webhook-entity mist soms details/reference → full invoice uit API.
    if (
      (!invoice?.details?.length || !invoice?.reference || wantsMarkPaid || wantsSurvey) &&
      entityId
    ) {
      try {
        const full = await fetchSalesInvoiceById(entityId);
        if (full) invoice = full;
      } catch (fetchErr) {
        console.error("[webhooks/moneybird] fetch invoice:", fetchErr);
      }
    }

    if (!invoice?.id) {
      return NextResponse.json({ ok: true, skipped: "no_entity_after_fetch" });
    }

    const doDeduct = shouldDeductForAction(action, invoice, payload.state);
    // Na fetch: alleen markeren als factuur echt paid is.
    const doMarkPaid =
      wantsMarkPaid && (!invoice.state || isPaidState(invoice.state));
    // Ook bij voorraad/send-events: als factuur ondertussen paid is, BP bijwerken.
    const doMarkPaidDefensive = isPaidState(invoice.state);
    const doSurvey = wantsSurvey;

    if (!doDeduct && !doMarkPaid && !doMarkPaidDefensive && !doSurvey) {
      return NextResponse.json({
        ok: true,
        skipped: "action_not_relevant_after_fetch",
        action: action || null,
        state: invoice.state ?? null,
      });
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !serviceKey) {
      console.error("[webhooks/moneybird] Supabase niet geconfigureerd");
      return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
    }

    const supabase = createClient(supabaseUrl, serviceKey);

    let deducted = false;
    let skippedReason: string | null = null;
    if (doDeduct) {
      const result = await deductInventoryForMoneybirdInvoice(supabase, invoice);
      deducted = result.deducted;
      skippedReason = result.skippedReason ?? null;
    }

    let paidResult: Awaited<
      ReturnType<typeof markOrdersPaidFromMoneybirdShopifyInvoice>
    > | null = null;
    if (doMarkPaid || doMarkPaidDefensive) {
      try {
        paidResult = await markOrdersPaidFromMoneybirdShopifyInvoice(
          supabase,
          invoice
        );
      } catch (paidErr) {
        console.error("[webhooks/moneybird] mark paid:", paidErr);
      }
    }

    // Bij versturen/open van Shopify-factuur: Mollie tr_ alsnog zetten (o.a. ≥€490 handmatig).
    let molliePayment: Awaited<
      ReturnType<typeof registerMolliePaymentOnShopifyInvoice>
    > | null = null;
    if (doDeduct) {
      const shopifyOrderId = await resolveShopifyOrderIdFromMoneybirdMainInvoice(
        supabase,
        invoice
      );
      if (shopifyOrderId) {
        try {
          molliePayment = await registerMolliePaymentOnShopifyInvoice(
            shopifyOrderId,
            invoice.id
          );
        } catch (mollieErr) {
          console.error("[webhooks/moneybird] mollie payment:", mollieErr);
        }
      }
    }

    let surveyResult: Awaited<
      ReturnType<typeof enqueueWinkelverkoopSurveyFromInvoice>
    > | null = null;
    if (doSurvey) {
      try {
        surveyResult = await enqueueWinkelverkoopSurveyFromInvoice(
          supabase,
          invoice,
          { action }
        );
      } catch (surveyErr) {
        console.error("[webhooks/moneybird] winkelverkoop survey:", surveyErr);
        surveyResult = {
          enqueued: false,
          skipped:
            surveyErr instanceof Error ? surveyErr.message : "survey_error",
        };
      }
    }

    return NextResponse.json({
      ok: true,
      deducted,
      skippedReason,
      paid: paidResult
        ? {
            updated: paidResult.updated,
            shopifyOrderId: paidResult.shopifyOrderId,
            shopifyMarked: paidResult.shopifyMarked,
            skipped: paidResult.skipped ?? null,
            shopifyError: paidResult.shopifyError ?? null,
          }
        : null,
      molliePayment: molliePayment
        ? {
            registered: molliePayment.registered,
            skipped: molliePayment.skipped ?? null,
            molliePaymentId: molliePayment.molliePaymentId ?? null,
            error: molliePayment.error ?? null,
          }
        : null,
      winkelverkoopSurvey: surveyResult,
      invoiceId: String(invoice.id),
      action: action || null,
    });
  } catch (e) {
    console.error("[webhooks/moneybird]", e);
    // 200 zodat Moneybird niet eindeloos retriet op programmeerfouten.
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "Unknown error" },
      { status: 200 }
    );
  }
}
