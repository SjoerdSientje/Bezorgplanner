/**
 * Bestaande Moneybird-facturen met kenmerk "winkelverkoop" → survey enqueue
 * (analytics push) + enquête-mail als die nog niet verstuurd is.
 *
 * npx tsx --env-file=.env.local scripts/backfill-winkelverkoop-surveys.mts
 */
import { createClient } from "@supabase/supabase-js";
import {
  enqueueWinkelverkoopSurveyFromInvoice,
  isWinkelverkoopKenmerk,
  processDueWinkelverkoopSurveyEmails,
} from "../src/lib/winkelverkoop-survey.ts";
import {
  fetchSalesInvoiceById,
  isMoneybirdConfigured,
  type MoneybirdSalesInvoice,
} from "../src/lib/moneybird.ts";

const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);
const mbAdmin = process.env.MONEYBIRD_ADMINISTRATION_ID!;
const mbToken = process.env.MONEYBIRD_API_TOKEN!;

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function mbList(page: number): Promise<MoneybirdSalesInvoice[]> {
  const r = await fetch(
    `https://moneybird.com/api/v2/${mbAdmin}/sales_invoices.json?per_page=100&page=${page}`,
    {
      headers: {
        Authorization: `Bearer ${mbToken}`,
        Accept: "application/json",
      },
    }
  );
  if (!r.ok) throw new Error(`MB ${r.status}: ${await r.text()}`);
  return r.json();
}

async function main() {
  if (!isMoneybirdConfigured()) {
    throw new Error("Moneybird niet geconfigureerd");
  }

  const matches: MoneybirdSalesInvoice[] = [];
  for (let page = 1; page <= 30; page++) {
    const list = await mbList(page);
    if (!list.length) break;
    for (const inv of list) {
      if (isWinkelverkoopKenmerk(inv.reference)) {
        matches.push(inv);
      }
    }
    console.log(`page ${page}: ${list.length} invoices, matches ${matches.length}`);
    if (list.length < 100) break;
    await sleep(200);
  }

  console.log(`Gevonden winkelverkoop-facturen: ${matches.length}`);
  let enqueued = 0;
  let skipped = 0;
  const skipReasons: Record<string, number> = {};

  // mailedue: plan e-mail alsof factuur net is verstuurd → T+2m al voorbij
  const sentAt = new Date(Date.now() - 5 * 60 * 1000);

  for (const inv of matches) {
    const state = String(inv.state ?? "").toLowerCase();
    if (state === "draft") {
      skipped += 1;
      skipReasons.draft = (skipReasons.draft ?? 0) + 1;
      console.log("SKIP draft", inv.id, inv.invoice_id, inv.reference);
      continue;
    }

    const full = (await fetchSalesInvoiceById(String(inv.id))) ?? inv;
    const result = await enqueueWinkelverkoopSurveyFromInvoice(sb, full, {
      sentAt,
    });
    console.log(
      result.enqueued ? "ENQUEUE" : "SKIP",
      full.invoice_id ?? full.id,
      full.reference,
      result.enqueued ? result.surveyId : result.skipped
    );
    if (result.enqueued) enqueued += 1;
    else {
      skipped += 1;
      const reason = result.skipped ?? "unknown";
      skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
    }
    await sleep(150);
  }

  // Mails die nu due zijn (incl. net geënqueued)
  const mail = await processDueWinkelverkoopSurveyEmails(sb, { limit: 50 });
  console.log({ enqueued, skipped, skipReasons, mail });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
