/**
 * One-off: cancelled drafts weg, fulfilled drafts finaliseren of dubbel-concept wissen.
 * Run: DRY_RUN=1 npx tsx scripts/cleanup-mb-drafts.ts
 * Live: npx tsx scripts/cleanup-mb-drafts.ts
 */
import { createServerSupabaseClient } from "../src/lib/supabase.ts";
import {
  fetchShopifyOrderById,
  fetchShopifyOrderClearingPayment,
} from "../src/lib/shopify-admin.ts";
import {
  isDraftMoneybirdInvoice,
  sendSalesInvoiceManually,
  sendSalesInvoiceByEmail,
  deleteSalesInvoiceForShopifyOrderId,
  findShopifyMainInvoice,
} from "../src/lib/moneybird.ts";
import { commitShopifyReservationsFromMoneybirdInvoice } from "../src/lib/inventory-reservations.ts";

function invoiceEmailFromShopify(order: any): string | null {
  const raw = String(
    order?.email ?? order?.contact_email ?? order?.customer?.email ?? ""
  )
    .trim()
    .toLowerCase();
  if (!raw || !raw.includes("@") || raw === "onbekend@koopjefatbike.nl") {
    return null;
  }
  return raw;
}

async function mb(path: string, init?: RequestInit, attempt = 1): Promise<any> {
  const admin = process.env.MONEYBIRD_ADMINISTRATION_ID!.trim();
  const token = process.env.MONEYBIRD_API_TOKEN!.trim();
  const res = await fetch(`https://moneybird.com/api/v2/${admin}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
    cache: "no-store",
  });
  if (res.status === 429) {
    const wait = Math.min(120000, 5000 * attempt);
    console.error("429 wait", wait, "attempt", attempt);
    await new Promise((r) => setTimeout(r, wait));
    return mb(path, init, attempt + 1);
  }
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isMainRef(ref: string) {
  return /^shopify:\d+$/i.test(ref) || /^r[A-Za-z0-9_-]{10,}$/.test(ref);
}
function isCreditLike(ref: string, descs: string[] = []) {
  const blob = descs.join("\n").toLowerCase();
  return (
    /:credit:|:refund:|:correctie/i.test(ref) ||
    /creditfactuur/i.test(ref) ||
    /creditfactuur|^\*\*credit/i.test(blob)
  );
}

type Draft = {
  id: string;
  reference: string;
  total: number;
  paid: number;
  customer: string;
  created_at: string;
  shopifyId: string | null;
  descs: string[];
  orders: string[];
};

/** Alle mogelijke hoofdfacturen voor één Shopify-order (verschillende kenmerken). */
async function findSiblingMains(
  shopifyId: string,
  draftId: string,
  draftRef: string,
  supabase: ReturnType<typeof createServerSupabaseClient>
): Promise<{ all: any[]; nonDraftOthers: any[] }> {
  const byId = new Map<string, any>();

  const add = (inv: any | null | undefined) => {
    if (!inv?.id) return;
    if (isCreditLike(String(inv.reference ?? ""))) return;
    byId.set(String(inv.id), inv);
  };

  // 1) Library lookup (lock + shopify:id + Klarna + ordernummer-drafts)
  try {
    add(await findShopifyMainInvoice(shopifyId, supabase));
  } catch {}

  // 2) Exact reference shopify:{id}
  try {
    const batch = await mb(
      `/sales_invoices.json?filter=${encodeURIComponent(
        `reference:shopify:${shopifyId}`
      )}&per_page=50`
    );
    await sleep(400);
    if (Array.isArray(batch)) for (const i of batch) add(i);
  } catch {}

  // 3) Klarna/PAY payment id
  try {
    const clearing = await fetchShopifyOrderClearingPayment(shopifyId);
    if (clearing?.paymentId) {
      const batch = await mb(
        `/sales_invoices.json?filter=${encodeURIComponent(
          `reference:${clearing.paymentId}`
        )}&per_page=50`
      );
      await sleep(400);
      if (Array.isArray(batch)) for (const i of batch) add(i);
    }
  } catch {}

  // 4) Draft's own reference if different
  if (draftRef && !/^shopify:\d+$/i.test(draftRef)) {
    try {
      const batch = await mb(
        `/sales_invoices.json?filter=${encodeURIComponent(
          `reference:${draftRef}`
        )}&per_page=50`
      );
      await sleep(400);
      if (Array.isArray(batch)) for (const i of batch) add(i);
    } catch {}
  }

  // 5) Lock row (may point elsewhere)
  const { data: lock } = await supabase
    .from("moneybird_shopify_invoice_locks")
    .select("moneybird_invoice_id")
    .eq("shopify_order_id", shopifyId)
    .maybeSingle();
  if (lock?.moneybird_invoice_id) {
    try {
      const inv = await mb(`/sales_invoices/${lock.moneybird_invoice_id}.json`);
      await sleep(350);
      add(inv);
    } catch {}
  }

  const all = [...byId.values()];
  const nonDraftOthers = all.filter(
    (i) => String(i.id) !== draftId && !isDraftMoneybirdInvoice(i)
  );
  return { all, nonDraftOthers };
}

async function main() {
  const DRY = process.env.DRY_RUN === "1";
  const supabase = createServerSupabaseClient();
  console.error("DRY_RUN", DRY);

  const raw: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await mb(
      `/sales_invoices.json?filter=${encodeURIComponent(
        "state:draft"
      )}&per_page=100&page=${page}`
    );
    await sleep(700);
    if (!Array.isArray(batch) || !batch.length) break;
    raw.push(...batch);
    console.error("page", page, "total", raw.length);
    if (batch.length < 100) break;
  }

  const drafts: Draft[] = [];
  for (let i = 0; i < raw.length; i++) {
    const inv = raw[i];
    const ref = String(inv.reference ?? "");
    const need =
      isMainRef(ref) || /^shopify:\d+:/i.test(ref) || !ref || /credit/i.test(ref);
    let full = inv;
    let descs: string[] = [];
    if (need) {
      try {
        full = await mb(`/sales_invoices/${inv.id}.json`);
        await sleep(550);
        descs = (full.details ?? []).map((d: any) => String(d.description ?? ""));
      } catch (e) {
        if (String(e).includes("404")) {
          console.error("skip gone", inv.id, ref);
          continue;
        }
        throw e;
      }
    }
    const m = ref.match(/^shopify:(\d+)/i);
    drafts.push({
      id: String(full.id),
      reference: ref,
      total: parseFloat(String(full.total_price_incl_tax ?? 0)) || 0,
      paid: parseFloat(String(full.total_paid ?? 0)) || 0,
      customer:
        `${full.contact?.firstname ?? ""} ${full.contact?.lastname ?? ""}`.trim() ||
        String(full.contact?.company_name ?? ""),
      created_at: String(full.created_at ?? ""),
      shopifyId: m?.[1] ?? null,
      descs,
      orders: Array.from(
        new Set(
          [...descs.join("\n").matchAll(/#(\d{3,5})\b/g)].map((x) => `#${x[1]}`)
        )
      ),
    });
    if ((i + 1) % 25 === 0) console.error("enriched", i + 1, "/", raw.length);
  }
  console.error("drafts", drafts.length);

  // Resolve Klarna → shopify id
  for (const d of drafts) {
    if (d.shopifyId) continue;
    if (!/^r[A-Za-z0-9_-]{10,}$/.test(d.reference)) continue;
    const { data: lock } = await supabase
      .from("moneybird_shopify_invoice_locks")
      .select("shopify_order_id")
      .eq("moneybird_invoice_id", d.id)
      .maybeSingle();
    if (lock?.shopify_order_id) {
      d.shopifyId = String(lock.shopify_order_id);
      continue;
    }
    if (d.orders[0]) {
      const { data } = await supabase
        .from("inventory_reservations")
        .select("external_order_id")
        .eq("source", "shopify")
        .eq("order_nummer", d.orders[0])
        .limit(1);
      if (data?.[0]?.external_order_id) {
        d.shopifyId = String(data[0].external_order_id);
        continue;
      }
      const { data: ord } = await supabase
        .from("orders")
        .select("order_id")
        .eq("source", "shopify")
        .eq("order_nummer", d.orders[0])
        .limit(1)
        .maybeSingle();
      if (ord?.order_id) d.shopifyId = String(ord.order_id);
    }
  }

  const mains = drafts.filter((d) => d.shopifyId && isMainRef(d.reference));

  // Duplicate draft groups (same shopify id, multiple drafts)
  const bySid = new Map<string, Draft[]>();
  for (const d of mains) {
    const a = bySid.get(d.shopifyId!) || [];
    a.push(d);
    bySid.set(d.shopifyId!, a);
  }
  const dupGroups = [...bySid.entries()].filter(([, a]) => a.length > 1);

  const report: any = {
    dry: DRY,
    total_drafts: drafts.length,
    mains: mains.length,
    duplicate_draft_groups: dupGroups.map(([sid, arr]) => ({
      shopifyId: sid,
      drafts: arr.map((d) => ({
        id: d.id,
        ref: d.reference,
        total: d.total,
        created: d.created_at.slice(0, 10),
        orders: d.orders,
        customer: d.customer,
      })),
    })),
    actions: [] as any[],
    credits: [] as any[],
  };

  // Classify
  type Row = Draft & {
    bucket: string;
    shopify: any;
    hasReservation: boolean;
    bp: any;
    siblings: any[];
    nonDraftOthers: any[];
  };
  const rows: Row[] = [];

  for (let i = 0; i < mains.length; i++) {
    const d = mains[i];
    const sid = d.shopifyId!;
    const { count } = await supabase
      .from("inventory_reservations")
      .select("id", { count: "exact", head: true })
      .eq("source", "shopify")
      .eq("external_order_id", sid);
    const { data: bp } = await supabase
      .from("orders")
      .select("id,status,order_nummer")
      .eq("order_id", sid)
      .eq("source", "shopify")
      .limit(1);

    let shopify: any = null;
    try {
      shopify = await fetchShopifyOrderById(sid);
      await sleep(300);
    } catch (e) {
      shopify = { error: String(e) };
    }

    const { all, nonDraftOthers } = await findSiblingMains(
      sid,
      d.id,
      d.reference,
      supabase
    );

    let bucket = "open";
    if (!shopify || shopify.error) bucket = "shopify_missing";
    else if (shopify.cancelled_at) bucket = "cancelled";
    else if (["refunded", "voided"].includes(String(shopify.financial_status)))
      bucket = "cancelled";
    else if (String(shopify.fulfillment_status) === "fulfilled")
      bucket = "fulfilled_draft";
    else if (String(shopify.fulfillment_status) === "partial") bucket = "partial";

    rows.push({
      ...d,
      bucket,
      shopify: shopify
        ? {
            name: shopify.name,
            email: shopify.email || (shopify as any).contact_email,
            financial_status: shopify.financial_status,
            fulfillment_status: shopify.fulfillment_status,
            cancelled_at: shopify.cancelled_at ?? null,
            total: (shopify as any).current_total_price ?? shopify.total_price,
          }
        : null,
      hasReservation: (count ?? 0) > 0,
      bp: bp?.[0] ?? null,
      siblings: all.map((s) => ({
        id: String(s.id),
        ref: s.reference,
        state: s.state,
        total: s.total_price_incl_tax,
        paid: s.total_paid,
      })),
      nonDraftOthers,
    });
    if ((i + 1) % 15 === 0)
      console.error("classified", i + 1, "/", mains.length);
  }

  const cancelled = rows.filter((r) => r.bucket === "cancelled");
  const fulfilled = rows.filter((r) => r.bucket === "fulfilled_draft");
  report.bucket_counts = {
    cancelled: cancelled.length,
    fulfilled_draft: fulfilled.length,
    partial: rows.filter((r) => r.bucket === "partial").length,
    open: rows.filter((r) => r.bucket === "open").length,
  };
  console.error("buckets", report.bucket_counts);
  console.error("dup draft groups", dupGroups.length);

  // --- Within-draft duplicates: keep oldest, delete newer ---
  for (const [sid, arr] of dupGroups) {
    const sorted = [...arr].sort((a, b) =>
      a.created_at.localeCompare(b.created_at)
    );
    const keep = sorted[0];
    for (const d of sorted.slice(1)) {
      const action: any = {
        type: "delete_duplicate_draft_pair",
        shopifyId: sid,
        keep: keep.id,
        delete: d.id,
        ref: d.reference,
        total: d.total,
        customer: d.customer,
        orders: d.orders,
      };
      if (!DRY) {
        try {
          await mb(`/sales_invoices/${d.id}.json`, { method: "DELETE" });
          action.deleted = true;
          await sleep(400);
        } catch (e) {
          action.error = e instanceof Error ? e.message : String(e);
        }
      } else action.dry = true;
      report.actions.push(action);
      console.error("dup-pair", sid, d.id, action.error || "ok");
    }
  }

  // --- Cancelled: delete unpaid ---
  for (const c of cancelled) {
    const action: any = {
      type: "delete_cancelled",
      id: c.id,
      ref: c.reference,
      total: c.total,
      paid: c.paid,
      order: c.shopify?.name,
      customer: c.customer,
      hasReservation: c.hasReservation,
    };
    if (c.paid >= 0.01) {
      action.skipped = "has_payment";
      report.actions.push(action);
      continue;
    }
    if (DRY) {
      action.dry = true;
      report.actions.push(action);
      continue;
    }
    try {
      const del = await deleteSalesInvoiceForShopifyOrderId(c.shopifyId!, {
        allowUnpaidSent: true,
      });
      action.result = del;
      // Verify this draft gone; if not, hard-delete
      try {
        const still = await mb(`/sales_invoices/${c.id}.json`);
        if (still && isDraftMoneybirdInvoice(still)) {
          await mb(`/sales_invoices/${c.id}.json`, { method: "DELETE" });
          action.hard_deleted = true;
        }
      } catch (e: any) {
        // 404 = already gone
        if (!String(e).includes("404")) throw e;
      }
      await sleep(450);
    } catch (e) {
      action.error = e instanceof Error ? e.message : String(e);
    }
    report.actions.push(action);
    console.error("cancelled", action.order || c.reference, action.error || "ok");
  }

  // --- Fulfilled: duplicate→delete, else send ---
  // Skip drafts already deleted as dup-pair
  const deletedIds = new Set(
    report.actions
      .filter(
        (a: any) =>
          a.type === "delete_duplicate_draft_pair" && (a.deleted || a.dry)
      )
      .map((a: any) => a.delete)
  );

  for (const c of fulfilled) {
    if (deletedIds.has(c.id)) continue;
    const action: any = {
      type: "fulfilled_draft",
      id: c.id,
      ref: c.reference,
      total: c.total,
      order: c.shopify?.name,
      customer: c.customer,
      hasReservation: c.hasReservation,
      bp: c.bp?.status,
      siblings: c.siblings,
    };

    if (c.nonDraftOthers.length > 0) {
      action.decision = "delete_duplicate_draft";
      action.sent_sibling = c.nonDraftOthers.map((s) => ({
        id: String(s.id),
        ref: s.reference,
        state: s.state,
        total: s.total_price_incl_tax,
      }));
      if (!DRY) {
        try {
          await mb(`/sales_invoices/${c.id}.json`, { method: "DELETE" });
          action.deleted = true;
          const sent = c.nonDraftOthers[0];
          await supabase.from("moneybird_shopify_invoice_locks").upsert(
            {
              shopify_order_id: c.shopifyId!,
              moneybird_invoice_id: String(sent.id),
              updated_at: new Date().toISOString(),
            },
            { onConflict: "shopify_order_id" }
          );
          action.lock_updated_to = String(sent.id);

          if (c.hasReservation) {
            const { data: resRows } = await supabase
              .from("inventory_reservations")
              .select("id,status,sku,quantity")
              .eq("source", "shopify")
              .eq("external_order_id", c.shopifyId!);
            action.reservations = resRows;
            try {
              await commitShopifyReservationsFromMoneybirdInvoice(
                supabase,
                c.shopifyId!,
                String(sent.id),
                c.shopify?.name || c.orders[0] || c.shopifyId!
              );
              action.committed_reservations = true;
            } catch (commitErr) {
              action.commit_error =
                commitErr instanceof Error ? commitErr.message : String(commitErr);
            }
          }
        } catch (e) {
          action.error = e instanceof Error ? e.message : String(e);
        }
      } else action.dry = true;
      report.actions.push(action);
      console.error("dup-sent", action.order, action.error || "ok");
      await sleep(400);
      continue;
    }

    const total = Math.abs(c.total) < 0.01 ? 0 : c.total;
    if (total < 0) {
      action.decision = "skip_negative";
      report.actions.push(action);
      continue;
    }

    // Prefer Shopify billable total for €0 decision (MB draft may differ)
    const shopifyTotal = parseFloat(String(c.shopify?.total ?? total)) || total;
    const isZero = Math.abs(shopifyTotal) < 0.01 || Math.abs(total) < 0.01;

    if (isZero) {
      action.decision = "manual_send_zero";
      if (!DRY) {
        try {
          const r = await sendSalesInvoiceManually(c.id);
          action.result = { id: r?.id, state: r?.state };
        } catch (e) {
          action.error = e instanceof Error ? e.message : String(e);
        }
      } else action.dry = true;
    } else if (total < 490) {
      action.decision = "email_send";
      if (!DRY) {
        try {
          let order = null as any;
          if (c.shopifyId) {
            order = await fetchShopifyOrderById(c.shopifyId);
            await sleep(250);
          }
          const email = invoiceEmailFromShopify(order) || c.shopify?.email || null;
          if (!email) {
            action.decision = "manual_send_no_email";
            const r = await sendSalesInvoiceManually(c.id);
            action.result = { id: r?.id, state: r?.state };
          } else {
            const r = await sendSalesInvoiceByEmail(c.id, {
              emailAddress: email,
            });
            action.result = { id: r?.id, state: r?.state };
          }
        } catch (e) {
          action.error = e instanceof Error ? e.message : String(e);
        }
      } else action.dry = true;
    } else {
      action.decision = "skip_above_490";
    }
    report.actions.push(action);
    console.error(action.decision, action.order, total, action.error || "ok");
    await sleep(550);
  }

  // --- Credit drafts (Shopify aux) ---
  const creditDrafts = drafts.filter(
    (d) =>
      isCreditLike(d.reference, d.descs) || /:credit:|:refund:/i.test(d.reference)
  );
  for (const d of creditDrafts) {
    const entry: any = {
      id: d.id,
      ref: d.reference,
      total: d.total,
      customer: d.customer,
      orders: d.orders,
      descs: d.descs.slice(0, 2),
    };
    const sid =
      d.shopifyId || (d.reference.match(/^shopify:(\d+)/i) || [])[1] || null;
    if (!sid) {
      entry.decision = "keep_no_shopify";
      report.credits.push(entry);
      continue;
    }
    try {
      const o = await fetchShopifyOrderById(sid);
      await sleep(300);
      entry.shopify = o
        ? {
            name: (o as any).name,
            financial_status: o.financial_status,
            cancelled_at: o.cancelled_at,
            refunds: ((o as any).refunds || []).length,
          }
        : null;
      const ok =
        Boolean(o?.cancelled_at) ||
        ((o as any)?.refunds || []).length > 0 ||
        ["refunded", "partially_refunded", "voided"].includes(
          String(o?.financial_status)
        );
      entry.looks_valid = ok;
      if (!ok) {
        entry.decision = "delete_orphan_credit";
        if (!DRY) {
          await mb(`/sales_invoices/${d.id}.json`, { method: "DELETE" });
          entry.deleted = true;
          await sleep(400);
        } else entry.dry = true;
      } else entry.decision = "keep";
    } catch (e) {
      entry.decision = "keep_on_error";
      entry.error = String(e);
    }
    report.credits.push(entry);
    console.error("credit", entry.ref, entry.decision);
  }

  report.summary = {
    cancelled_deleted: report.actions.filter(
      (a: any) => a.type === "delete_cancelled" && !a.error && !a.skipped
    ).length,
    dup_pairs: report.actions.filter(
      (a: any) => a.type === "delete_duplicate_draft_pair" && !a.error
    ).length,
    fulfilled_dup_deleted: report.actions.filter(
      (a: any) =>
        a.type === "fulfilled_draft" &&
        a.decision === "delete_duplicate_draft" &&
        !a.error
    ).length,
    fulfilled_manual_zero: report.actions.filter(
      (a: any) =>
        a.type === "fulfilled_draft" &&
        a.decision === "manual_send_zero" &&
        !a.error
    ).length,
    fulfilled_email: report.actions.filter(
      (a: any) =>
        a.type === "fulfilled_draft" &&
        (a.decision === "email_send" || a.decision === "manual_send_no_email") &&
        !a.error
    ).length,
    fulfilled_skip_490: report.actions.filter(
      (a: any) =>
        a.type === "fulfilled_draft" && a.decision === "skip_above_490"
    ).length,
    errors: report.actions.filter((a: any) => a.error).length,
    credits_deleted: report.credits.filter((c: any) => c.deleted || (c.dry && c.decision === "delete_orphan_credit")).length,
    credits_kept: report.credits.filter((c: any) => c.decision === "keep").length,
  };

  const outPath = "/tmp/mb-draft-cleanup-report.json";
  const fs = await import("node:fs");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.error("wrote", outPath);
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(
    JSON.stringify(
      {
        duplicate_draft_groups: report.duplicate_draft_groups,
        bucket_counts: report.bucket_counts,
        sample_actions: report.actions.slice(0, 20),
        credits: report.credits,
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
