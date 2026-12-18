/**
 * Garantie bij reparatie-orders: orderstatus + per factuurregel.
 */

export type GarantieStatus = "ja" | "nee" | "onbekend";

export const GARANTIE_STATUS_OPTIES: Array<{
  value: GarantieStatus;
  label: string;
}> = [
  { value: "ja", label: "Ja" },
  { value: "nee", label: "Nee" },
  { value: "onbekend", label: "Nog niet duidelijk" },
];

export function parseGarantieStatus(raw: unknown): GarantieStatus {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "ja" || s === "true" || s === "1") return "ja";
  if (s === "nee" || s === "false" || s === "0") return "nee";
  return "onbekend";
}

export function garantieStatusLabel(status: GarantieStatus): string {
  switch (status) {
    case "ja":
      return "Ja";
    case "nee":
      return "Nee";
    default:
      return "Nog niet bekend";
  }
}

/** Korte label voor gegevens-overzicht. */
export function garantieGegevensLabel(status: GarantieStatus): string {
  return `Klant heeft (deels) garantie: ${garantieStatusLabel(status)}`;
}

/** Alleen opslaan bij status=nee; anders wissen. */
export function normalizeGarantieNietReden(
  status: GarantieStatus,
  reden: string | null | undefined
): string | null {
  if (status !== "nee") return null;
  const t = String(reden ?? "").trim();
  return t || null;
}

export type GarantieRegelToggle = {
  key: string;
  label: string;
  garantie: boolean;
};

/**
 * Zet prijs op 0 bij garantie aan; herstel bij uit.
 * Bewaart origineel in prijs_orig (draft-string) / prijs_voor_garantie (opslag).
 */
export function applyDraftOnderdeelGarantie<
  T extends { prijs_incl: string; prijs_orig?: string },
>(o: T, on: boolean): T {
  if (on) {
    const orig = o.prijs_orig ?? o.prijs_incl;
    return { ...o, prijs_orig: orig, prijs_incl: "0" };
  }
  return {
    ...o,
    prijs_incl: o.prijs_orig ?? o.prijs_incl,
    prijs_orig: undefined,
  };
}

export function orderHasGarantieClaim(order: {
  klant_heeft_garantie?: string | null;
  reparatie_regels_json?: unknown;
}): boolean {
  if (parseGarantieStatus(order.klant_heeft_garantie) === "ja") return true;
  const raw = order.reparatie_regels_json;
  if (!Array.isArray(raw)) return false;
  return raw.some(
    (r) =>
      r &&
      typeof r === "object" &&
      Boolean((r as { onder_garantie?: unknown }).onder_garantie)
  );
}

export function orderHasVerzekeringClaim(order: {
  vergoeding_via_verzekering?: boolean | null;
  eigen_risico_pct?: number | string | null;
}): boolean {
  if (Boolean(order.vergoeding_via_verzekering)) return true;
  if (order.eigen_risico_pct == null || order.eigen_risico_pct === "") {
    return false;
  }
  return Number.isFinite(Number(order.eigen_risico_pct));
}
