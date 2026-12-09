/**
 * Herstel: verzonden MB-hoofdfactuur + openstaande Shopify-reservering → committen.
 * En: credit-concept aanwezig → reservering/aftrek terugdraaien.
 *
 * node --env-file=.env.local scripts/fix-stuck-reservations.mjs
 * node --env-file=.env.local scripts/fix-stuck-reservations.mjs --apply
 */
import { createClient } from "@supabase/supabase-js";

const APPLY = process.argv.includes("--apply");
const mbAdmin = process.env.MONEYBIRD_ADMINISTRATION_ID;
const mbToken = process.env.MONEYBIRD_API_TOKEN;
const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

async function mb(path) {
  const r = await fetch(`https://moneybird.com/api/v2/${mbAdmin}${path}`, {
    headers: { Authorization: `Bearer ${mbToken}`, Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`MB ${r.status} ${path} ${await r.text()}`);
  return r.json();
}

async function loadReservations() {
  const { data, error } = await sb
    .from("inventory_reservations")
    .select("external_order_id, order_nummer, customer_name, owner_email, source")
    .eq("source", "shopify");
  if (error) throw error;
  const byOrder = new Map();
  for (const row of data ?? []) {
    const id = String(row.external_order_id);
    if (!byOrder.has(id)) {
      byOrder.set(id, {
        shopifyOrderId: id,
        orderNummer: row.order_nummer,
        customerName: row.customer_name,
        ownerEmail: row.owner_email,
        count: 0,
      });
    }
    byOrder.get(id).count += 1;
  }
  return Array.from(byOrder.values());
}

async function mainInvoiceForOrder(shopifyOrderId) {
  const { data: lock } = await sb
    .from("moneybird_shopify_invoice_locks")
    .select("moneybird_invoice_id")
    .eq("shopify_order_id", shopifyOrderId)
    .maybeSingle();
  const invoiceId = String(lock?.moneybird_invoice_id ?? "").trim();
  if (invoiceId) {
    try {
      return await mb(`/sales_invoices/${invoiceId}.json`);
    } catch {
      /* fall through */
    }
  }
  try {
    return await mb(
      `/sales_invoices/find_by_reference/${encodeURIComponent(`shopify:${shopifyOrderId}`)}.json`
    );
  } catch {
    return null;
  }
}

async function hasCredit(shopifyOrderId, main) {
  const refs = [
    `shopify:${shopifyOrderId}:credit:full`,
  ];
  if (main?.invoice_id) {
    refs.push(`correctie factuur ${main.invoice_id}`);
  }
  for (const ref of refs) {
    try {
      const inv = await mb(
        `/sales_invoices/find_by_reference/${encodeURIComponent(ref)}.json`
      );
      if (inv?.id) return inv;
    } catch {
      /* 404 */
    }
  }
  // Legacy bug: credit deelde shopify:{id} kenmerk met hoofdfactuur (negatief totaal).
  try {
    const filter = encodeURIComponent(
      `reference:shopify:${shopifyOrderId},period:this_year`
    );
    const list = await mb(`/sales_invoices.json?filter=${filter}&per_page=25`);
    const credit = (list || []).find((i) => {
      const total = parseFloat(String(i.total_price_incl_tax ?? "0"));
      return i.id !== main?.id && (i.state === "draft" || total < 0);
    });
    return credit ?? null;
  } catch {
    return null;
  }
}

async function commitInvoice(invoice) {
  // Inline minimale commit via REST mirrors: call Next isn't available.
  // We use dynamic import of built code — not possible. Use supabase + same SQL path.
  // Instead: POST to local? Prefer importing from dist. Simplest: use child_process tsx.
  const { deductInventoryForMoneybirdInvoice } = await import(
    "../src/lib/inventory.ts"
  ).catch(() => ({ deductInventoryForMoneybirdInvoice: null }));
  if (!deductInventoryForMoneybirdInvoice) {
    throw new Error("Cannot import inventory.ts — run via tsx or apply in app");
  }
  return deductInventoryForMoneybirdInvoice(sb, invoice);
}

console.log(APPLY ? "APPLY mode" : "DRY-RUN (pass --apply to write)");

const reserved = await loadReservations();
console.log("Shopify orders with reservations:", reserved.length);

const report = { commit: [], reverse: [], skip: [] };

for (const row of reserved) {
  const main = await mainInvoiceForOrder(row.shopifyOrderId);
  if (!main?.id) {
    report.skip.push({ ...row, reason: "no_main_invoice" });
    continue;
  }
  const state = String(main.state ?? "").toLowerCase();
  const credit = await hasCredit(row.shopifyOrderId, main);

  if (credit?.id) {
    report.reverse.push({
      ...row,
      invoiceId: main.id,
      invoiceState: state,
      creditId: credit.id,
      creditRef: credit.reference,
      creditState: credit.state,
    });
    continue;
  }

  if (state && state !== "draft") {
    report.commit.push({
      ...row,
      invoiceId: main.id,
      invoiceState: state,
      invoiceNumber: main.invoice_id,
      reference: main.reference,
    });
    continue;
  }

  report.skip.push({ ...row, reason: `main_still_${state || "unknown"}` });
}

console.log("\n=== COMMIT (verzonden factuur, nog gereserveerd) ===", report.commit.length);
for (const r of report.commit.slice(0, 30)) {
  console.log(
    `- ${r.orderNummer} ${r.customerName} res=${r.count} inv=${r.invoiceNumber} state=${r.invoiceState}`
  );
}
console.log("\n=== REVERSE (credit bestaat, nog gereserveerd) ===", report.reverse.length);
for (const r of report.reverse.slice(0, 30)) {
  console.log(
    `- ${r.orderNummer} ${r.customerName} res=${r.count} credit=${r.creditId} ref=${r.creditRef}`
  );
}
console.log("\n=== SKIP ===", report.skip.length);

if (!APPLY) {
  console.log("\nDry-run klaar. Run met --apply om te herstellen.");
  process.exit(0);
}

// Apply via fetching the Next-less path: spawn node with tsx if present
const { spawnSync } = await import("child_process");
const payload = JSON.stringify({ commit: report.commit, reverse: report.reverse });
const applyScript = `
import { createClient } from '@supabase/supabase-js';
import { deductInventoryForMoneybirdInvoice } from './src/lib/inventory.ts';
import { reverseShopifyOrderInventoryOnCreditOrCancel } from './src/lib/inventory-reservations.ts';

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const data = ${payload};

async function mb(path) {
  const r = await fetch('https://moneybird.com/api/v2/' + process.env.MONEYBIRD_ADMINISTRATION_ID + path, {
    headers: { Authorization: 'Bearer ' + process.env.MONEYBIRD_API_TOKEN, Accept: 'application/json' }
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

let ok = 0, fail = 0;
for (const row of data.commit) {
  try {
    const inv = await mb('/sales_invoices/' + row.invoiceId + '.json');
    const result = await deductInventoryForMoneybirdInvoice(sb, inv);
    console.log('COMMIT', row.orderNummer, result);
    ok++;
  } catch (e) {
    console.error('COMMIT FAIL', row.orderNummer, e.message || e);
    fail++;
  }
}
for (const row of data.reverse) {
  try {
    await reverseShopifyOrderInventoryOnCreditOrCancel(sb, row.shopifyOrderId);
    console.log('REVERSE', row.orderNummer);
    ok++;
  } catch (e) {
    console.error('REVERSE FAIL', row.orderNummer, e.message || e);
    fail++;
  }
}
console.log('done ok=' + ok + ' fail=' + fail);
`;

const r = spawnSync("npx", ["tsx", "--env-file=.env.local", "-e", applyScript], {
  cwd: process.cwd(),
  encoding: "utf8",
  maxBuffer: 10 * 1024 * 1024,
});
console.log(r.stdout);
if (r.stderr) console.error(r.stderr);
process.exit(r.status ?? 1);
