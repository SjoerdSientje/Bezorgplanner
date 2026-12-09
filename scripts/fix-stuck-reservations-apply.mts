/**
 * Apply stuck reservation fixes (commit sent invoices / reverse credited).
 *
 * npx tsx --env-file=.env.local scripts/fix-stuck-reservations-apply.mts
 */
import { createClient } from "@supabase/supabase-js";
import { deductInventoryForMoneybirdInvoice } from "../src/lib/inventory";
import { reverseShopifyOrderInventoryOnCreditOrCancel } from "../src/lib/inventory-reservations";

const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);
const mbAdmin = process.env.MONEYBIRD_ADMINISTRATION_ID!;
const mbToken = process.env.MONEYBIRD_API_TOKEN!;

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function mb(path: string, attempt = 0): Promise<any> {
  const r = await fetch(`https://moneybird.com/api/v2/${mbAdmin}${path}`, {
    headers: { Authorization: `Bearer ${mbToken}`, Accept: "application/json" },
  });
  if (r.status === 429 || (r.status >= 500 && r.status < 600)) {
    if (attempt >= 6) throw new Error(`MB ${r.status}: ${await r.text()}`);
    await sleep(400 * Math.pow(2, attempt));
    return mb(path, attempt + 1);
  }
  if (!r.ok) throw new Error(`MB ${r.status}: ${await r.text()}`);
  return r.json();
}

function isCreditLike(inv: any, mainId?: string): boolean {
  if (!inv?.id) return false;
  if (mainId && String(inv.id) === String(mainId)) return false;
  const ref = String(inv.reference ?? "");
  if (/^shopify:\d+:/i.test(ref)) return true;
  if (/correctie factuur/i.test(ref)) return true;
  const total = parseFloat(String(inv.total_price_incl_tax ?? "0"));
  if (Number.isFinite(total) && total < 0) return true;
  // Concept met zelfde kenmerk als verzonden hoofd = typische mislukte credit-ref
  return false;
}

async function main() {
  const { data: reservations, error } = await sb
    .from("inventory_reservations")
    .select("external_order_id, order_nummer, customer_name")
    .eq("source", "shopify");
  if (error) throw error;

  const byOrder = new Map<
    string,
    { orderNummer: string | null; customerName: string | null }
  >();
  for (const row of reservations ?? []) {
    const id = String(row.external_order_id);
    if (!byOrder.has(id)) {
      byOrder.set(id, {
        orderNummer: row.order_nummer,
        customerName: row.customer_name,
      });
    }
  }

  let committed = 0;
  let reversed = 0;
  let skipped = 0;

  for (const [shopifyOrderId, meta] of byOrder) {
    await sleep(120);

    const { data: lock } = await sb
      .from("moneybird_shopify_invoice_locks")
      .select("moneybird_invoice_id")
      .eq("shopify_order_id", shopifyOrderId)
      .maybeSingle();

    let main: any = null;
    const invoiceId = String(lock?.moneybird_invoice_id ?? "").trim();
    if (invoiceId) {
      try {
        main = await mb(`/sales_invoices/${invoiceId}.json`);
      } catch {
        main = null;
      }
    }
    if (!main) {
      try {
        const filter = encodeURIComponent(
          `reference:shopify:${shopifyOrderId},period:this_year`
        );
        const list = await mb(
          `/sales_invoices.json?filter=${filter}&per_page=25`
        );
        const exact = (list || []).filter(
          (i: any) =>
            String(i.reference ?? "") === `shopify:${shopifyOrderId}`
        );
        // Verkies niet-concept / niet-negatief
        main = [...exact].sort((a: any, b: any) => {
          const aNeg = parseFloat(String(a.total_price_incl_tax ?? "0")) < 0 ? 1 : 0;
          const bNeg = parseFloat(String(b.total_price_incl_tax ?? "0")) < 0 ? 1 : 0;
          if (aNeg !== bNeg) return aNeg - bNeg;
          const aDraft = String(a.state) === "draft" ? 1 : 0;
          const bDraft = String(b.state) === "draft" ? 1 : 0;
          if (aDraft !== bDraft) return aDraft - bDraft;
          return String(a.id).localeCompare(String(b.id));
        })[0];
      } catch {
        skipped++;
        continue;
      }
    }
    if (!main) {
      skipped++;
      continue;
    }

    const state = String(main.state ?? "").toLowerCase();

    // Credit?
    let credit: any = null;
    for (const ref of [
      `shopify:${shopifyOrderId}:credit:full`,
      main.invoice_id ? `correctie factuur ${main.invoice_id}` : "",
    ].filter(Boolean)) {
      try {
        credit = await mb(
          `/sales_invoices/find_by_reference/${encodeURIComponent(ref)}.json`
        );
        if (credit?.id) break;
      } catch {
        credit = null;
      }
    }
    if (!credit) {
      try {
        const filter = encodeURIComponent(
          `reference:shopify:${shopifyOrderId},period:this_year`
        );
        const list = await mb(
          `/sales_invoices.json?filter=${filter}&per_page=25`
        );
        credit = (list || []).find((i: any) => {
          if (String(i.id) === String(main.id)) return false;
          if (isCreditLike(i, main.id)) return true;
          // Sibling draft while main is sent = credit that kept shopify:id (Bjorn)
          return (
            state !== "draft" && String(i.state).toLowerCase() === "draft"
          );
        });
      } catch {
        /* ignore */
      }
    }

    if (credit?.id) {
      await reverseShopifyOrderInventoryOnCreditOrCancel(sb, shopifyOrderId);
      console.log(
        "REVERSE",
        meta.orderNummer,
        meta.customerName,
        "credit",
        credit.id
      );
      reversed++;
      continue;
    }

    if (state && state !== "draft") {
      const result = await deductInventoryForMoneybirdInvoice(sb, main);
      console.log(
        "COMMIT",
        meta.orderNummer,
        meta.customerName,
        main.invoice_id,
        result
      );
      committed++;
      continue;
    }

    skipped++;
  }

  console.log({ committed, reversed, skipped, totalOrders: byOrder.size });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
