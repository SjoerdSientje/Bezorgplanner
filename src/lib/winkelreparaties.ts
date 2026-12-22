/**
 * Winkelreparaties werkplaats: lijst, status, vervolg.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Order,
  TerugbrengenIntentie,
  WinkelStatus,
  WinkelWachtReden,
} from "@/types/database";

export const WINKEL_STATUSES: WinkelStatus[] = [
  "nieuw",
  "wachtend",
  "claim_goedgekeurd",
  "klaar",
];

export const WINKEL_WACHT_REDENEN: WinkelWachtReden[] = [
  "onderdeel",
  "goedkeuring",
  "schadeclaim",
];

export const TERUGBRENGEN_INTENTIES: TerugbrengenIntentie[] = [
  "onbekend",
  "ja",
  "nee",
];

export function winkelStatusLabel(status: WinkelStatus | null | undefined): string {
  switch (status) {
    case "wachtend":
      return "Wachtend";
    case "claim_goedgekeurd":
      return "Claim goedgekeurd";
    case "klaar":
      return "Klaar";
    case "nieuw":
    default:
      return "Nieuw";
  }
}

export function winkelWachtRedenLabel(
  reden: WinkelWachtReden | null | undefined
): string {
  switch (reden) {
    case "onderdeel":
      return "Wachten op onderdeel";
    case "goedkeuring":
      return "Wachten op goedkeuring klant";
    case "schadeclaim":
      return "Wachten op schadeclaim";
    default:
      return "";
  }
}

export function isOpenWinkelreparatie(order: Pick<Order, "type" | "status" | "ophalen_afgehandeld_via">): boolean {
  if (order.type === "reparatie_winkel") {
    return order.status !== "bezorgd";
  }
  if (order.type === "reparatie_ophalen") {
    return (
      order.status === "opgehaald" &&
      (order.ophalen_afgehandeld_via == null ||
        order.ophalen_afgehandeld_via === undefined)
    );
  }
  return false;
}

/** Open winkelafhaal: al vervolgd, nog niet cash-afgerond of gefactureerd. */
export function isOpenWinkelafhaalOrder(
  order: Pick<
    Order,
    | "type"
    | "status"
    | "ophalen_afgehandeld_via"
    | "afgerond_at"
    | "moneybird_estimate_id"
    | "moneybird_invoice_id"
  >
): boolean {
  const type = String(order.type ?? "");
  if (type !== "reparatie_ophalen" && type !== "reparatie_winkel") return false;
  if (String(order.status ?? "") !== "bezorgd") return false;
  if (String(order.ophalen_afgehandeld_via ?? "") !== "winkelafhaal") return false;
  if (order.afgerond_at == null) return true;
  const hasEstimate = Boolean(String(order.moneybird_estimate_id ?? "").trim());
  const hasInvoice = Boolean(String(order.moneybird_invoice_id ?? "").trim());
  return hasEstimate && !hasInvoice;
}

export function opgehaaldJaNee(
  order: Pick<Order, "type">
): "ja" | "nee" {
  return order.type === "reparatie_ophalen" ? "ja" : "nee";
}

/** Open werkplaatsorders voor één account. */
export async function listOpenWinkelreparaties(
  supabase: SupabaseClient,
  ownerEmail: string
): Promise<Order[]> {
  const { data: winkel, error: wErr } = await supabase
    .from("orders")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("source", "reparatie")
    .eq("type", "reparatie_winkel")
    .neq("status", "bezorgd")
    .order("created_at", { ascending: true });
  if (wErr) throw new Error(wErr.message);

  const { data: ophaal, error: oErr } = await supabase
    .from("orders")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("source", "reparatie")
    .eq("type", "reparatie_ophalen")
    .eq("status", "opgehaald")
    .is("ophalen_afgehandeld_via", null)
    .order("opgehaald_at", { ascending: true });
  if (oErr) throw new Error(oErr.message);

  // Oud → nieuw (nieuwste onderaan), zodat monteurs van boven naar beneden werken.
  const merged = [...(winkel ?? []), ...(ophaal ?? [])] as Order[];
  merged.sort((a, b) => {
    const ta = String(a.opgehaald_at ?? a.created_at ?? "");
    const tb = String(b.opgehaald_at ?? b.created_at ?? "");
    return ta.localeCompare(tb);
  });
  return merged;
}

export async function listAfgerondeReparaties(
  supabase: SupabaseClient,
  ownerEmail: string,
  limit = 200
): Promise<Order[]> {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("owner_email", ownerEmail)
    .eq("source", "reparatie")
    .eq("status", "bezorgd")
    .order("afgerond_at", { ascending: false, nullsFirst: false })
    .limit(Math.max(limit * 2, 400));
  if (error) throw new Error(error.message);
  // Open winkelafhaal (nog niet gefactureerd/cash-afgerond) hoort bij
  // "Winkelafhaal orders", niet bij afgeronde reparaties.
  const filtered = ((data ?? []) as Order[]).filter((o) => {
    const via = String(o.ophalen_afgehandeld_via ?? "");
    if (via !== "winkelafhaal") return true;
    if (o.afgerond_at == null) return false;
    const hasEstimate = Boolean(String(o.moneybird_estimate_id ?? "").trim());
    const hasInvoice = Boolean(String(o.moneybird_invoice_id ?? "").trim());
    if (hasEstimate && !hasInvoice) return false;
    return true;
  });
  return filtered.slice(0, limit);
}

export function parseWinkelStatus(raw: unknown): WinkelStatus | null {
  const s = String(raw ?? "").trim();
  return WINKEL_STATUSES.includes(s as WinkelStatus)
    ? (s as WinkelStatus)
    : null;
}

export function parseWinkelWachtReden(raw: unknown): WinkelWachtReden | null {
  const s = String(raw ?? "").trim();
  return WINKEL_WACHT_REDENEN.includes(s as WinkelWachtReden)
    ? (s as WinkelWachtReden)
    : null;
}

export function parseTerugbrengenIntentie(
  raw: unknown
): TerugbrengenIntentie | null {
  const s = String(raw ?? "").trim();
  return TERUGBRENGEN_INTENTIES.includes(s as TerugbrengenIntentie)
    ? (s as TerugbrengenIntentie)
    : null;
}
