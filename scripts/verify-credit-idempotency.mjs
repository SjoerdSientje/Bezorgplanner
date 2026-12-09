/**
 * Bewijs dat parallelle full-credits geen 2e concept maken.
 *
 * Scenario A (Julio-achtig): bestaande order met credit → 2 parallelle calls
 *   → beide moeten credit_exists of lock teruggeven, 0 nieuwe credits.
 *
 * Scenario B (verse race): tijdelijke hoofdfactuur → 2 parallelle credits
 *   → exact 1 credit met machine-ref, daarna opruimen.
 *
 * Run: node --env-file=.env.local scripts/verify-credit-idempotency.mjs
 */
import { createClient } from "@supabase/supabase-js";

const mbAdmin = process.env.MONEYBIRD_ADMINISTRATION_ID;
const mbToken = process.env.MONEYBIRD_API_TOKEN;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!mbAdmin || !mbToken || !supabaseUrl || !serviceKey) {
  console.error("Missing Moneybird/Supabase env");
  process.exit(1);
}

const sb = createClient(supabaseUrl, serviceKey);

async function mb(method, path, body) {
  const res = await fetch(
    `https://moneybird.com/api/v2/${mbAdmin}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${mbToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body != null ? JSON.stringify(body) : undefined,
    }
  );
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error(`Moneybird ${res.status} ${path}: ${text.slice(0, 400)}`);
  }
  return data;
}

function fullCreditRef(shopifyOrderId) {
  return `shopify:${shopifyOrderId}:credit:full`;
}

async function countByReference(reference) {
  const filter = encodeURIComponent(`reference:${reference},period:this_year`);
  const list = await mb(
    "GET",
    `/sales_invoices.json?filter=${filter}&per_page=25`
  );
  const exact = (Array.isArray(list) ? list : []).filter(
    (inv) => String(inv.reference ?? "") === reference
  );
  return exact;
}

/** Minimale herimplementatie van de fail-closed credit-lock + create. */
async function raceSafeFullCredit(shopifyOrderId, mainInvoiceId) {
  const machineCreditRef = fullCreditRef(shopifyOrderId);
  const creditLockKey = `${shopifyOrderId}__credit_full`;

  const existing = await countByReference(machineCreditRef);
  if (existing.length > 0) {
    return { skipped: "credit_exists", creditInvoiceId: existing[0].id };
  }

  const { error } = await sb.from("moneybird_shopify_invoice_locks").insert({
    shopify_order_id: creditLockKey,
  });
  if (error?.code === "23505") {
    return { skipped: "credit_lock_busy" };
  }
  if (error) {
    return { skipped: "credit_lock_unavailable", error: error.message };
  }

  try {
    const again = await countByReference(machineCreditRef);
    if (again.length > 0) {
      await sb
        .from("moneybird_shopify_invoice_locks")
        .update({ moneybird_invoice_id: again[0].id })
        .eq("shopify_order_id", creditLockKey);
      return { skipped: "credit_exists", creditInvoiceId: again[0].id };
    }

    const duplicated = await mb(
      "PATCH",
      `/sales_invoices/${mainInvoiceId}/duplicate_creditinvoice.json`,
      {}
    );
    const updated = await mb("PATCH", `/sales_invoices/${duplicated.id}.json`, {
      sales_invoice: { reference: machineCreditRef },
    });

    // Dedupe drafts with same ref
    const all = await countByReference(machineCreditRef);
    const sorted = [...all].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const keep = sorted.find((i) => i.state !== "draft") ?? sorted[0];
    for (const extra of all) {
      if (extra.id === keep.id) continue;
      if (extra.state !== "draft") continue;
      await mb("DELETE", `/sales_invoices/${extra.id}.json`);
    }

    await sb
      .from("moneybird_shopify_invoice_locks")
      .update({ moneybird_invoice_id: keep.id })
      .eq("shopify_order_id", creditLockKey);

    return { credited: true, creditInvoiceId: keep.id, updatedId: updated.id };
  } catch (e) {
    await sb
      .from("moneybird_shopify_invoice_locks")
      .delete()
      .eq("shopify_order_id", creditLockKey);
    throw e;
  }
}

async function scenarioA_existingJulio() {
  const shopifyOrderId = "8754817106187";
  const ref = fullCreditRef(shopifyOrderId);
  const before = await countByReference(ref);
  console.log("\n=== A: Julio parallel retry (credit bestaat al) ===");
  console.log("before count", before.length, before.map((i) => [i.id, i.state]));

  const mainId = "505350825528263960";
  const [r1, r2] = await Promise.all([
    raceSafeFullCredit(shopifyOrderId, mainId),
    raceSafeFullCredit(shopifyOrderId, mainId),
  ]);
  const after = await countByReference(ref);
  console.log("results", r1, r2);
  console.log("after count", after.length);

  if (after.length !== 1) {
    throw new Error(`FAIL A: expected 1 credit, got ${after.length}`);
  }
  if (r1.credited || r2.credited) {
    throw new Error("FAIL A: should not create new credit when one exists");
  }
  console.log("PASS A");
}

async function scenarioB_freshRace() {
  console.log("\n=== B: verse parallelle credit-race ===");
  // Tiny throwaway contact + draft invoice
  const contact = await mb("POST", "/contacts.json", {
    contact: {
      firstname: "Idempotency",
      lastname: `Test ${Date.now()}`,
      email: `idempotency-test-${Date.now()}@koopjefatbike.nl`,
    },
  });
  const fakeShopifyId = `9${String(Date.now()).slice(-12)}`;
  const taxRateId = process.env.MONEYBIRD_TAX_RATE_ID;
  const ledgerId = process.env.MONEYBIRD_LEDGER_ACCOUNT_ID;
  const main = await mb("POST", "/sales_invoices.json", {
    sales_invoice: {
      contact_id: contact.id,
      reference: `shopify:${fakeShopifyId}`,
      currency: "EUR",
      prices_are_incl_tax: true,
      details_attributes: [
        {
          description: "Idempotency race test — veilig verwijderen",
          price: "10.00",
          amount: "1",
          ...(taxRateId ? { tax_rate_id: taxRateId } : {}),
          ...(ledgerId ? { ledger_account_id: ledgerId } : {}),
        },
      ],
    },
  });
  console.log("main", main.id, "shopify", fakeShopifyId);

  // Credit mag alleen op niet-concept → handmatig "verzenden" zonder e-mail.
  await mb("PATCH", `/sales_invoices/${main.id}/send_invoice.json`, {
    sales_invoice_sending: {
      delivery_method: "Manual",
    },
  });
  console.log("main sent (manual)");

  const [r1, r2, r3] = await Promise.all([
    raceSafeFullCredit(fakeShopifyId, main.id),
    raceSafeFullCredit(fakeShopifyId, main.id),
    raceSafeFullCredit(fakeShopifyId, main.id),
  ]);
  console.log("parallel results", r1, r2, r3);

  const ref = fullCreditRef(fakeShopifyId);
  const credits = await countByReference(ref);
  console.log(
    "credits",
    credits.length,
    credits.map((c) => [c.id, c.state, c.reference])
  );

  const createdCount = [r1, r2, r3].filter((r) => r.credited).length;
  let ok = credits.length === 1 && createdCount === 1;

  // Cleanup
  for (const c of credits) {
    try {
      await mb("DELETE", `/sales_invoices/${c.id}.json`);
    } catch {
      /* paid? */
    }
  }
  try {
    await mb("DELETE", `/sales_invoices/${main.id}.json`);
  } catch {
    /* ignore */
  }
  await sb
    .from("moneybird_shopify_invoice_locks")
    .delete()
    .eq("shopify_order_id", `${fakeShopifyId}__credit_full`);
  await sb
    .from("moneybird_shopify_invoice_locks")
    .delete()
    .eq("shopify_order_id", fakeShopifyId);

  if (!ok) {
    throw new Error(
      `FAIL B: expected 1 credit created exactly once; credits=${credits.length} createdFlags=${createdCount}`
    );
  }
  console.log("PASS B");
}

const failed = [];
try {
  await scenarioA_existingJulio();
} catch (e) {
  console.error(e);
  failed.push("A");
}
try {
  await scenarioB_freshRace();
} catch (e) {
  console.error(e);
  failed.push("B");
}

if (failed.length) {
  console.error("\nFAILED:", failed.join(", "));
  process.exit(1);
}
console.log("\nAll idempotency checks passed.");
