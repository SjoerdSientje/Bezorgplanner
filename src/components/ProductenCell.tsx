"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import {
  DEFAULT_PRODUCT_RULES_V2,
  getDefaultItemsForFiets,
  normalizeProductDefaultItemsRules,
  type ProductDefaultItemsRulesV2,
} from "@/lib/product-default-items-rules";

/** Toon line_items_json zoals opgeslagen (geen MP-dummy 999→0 meer). */
function effectiveLineItemsJson(
  json: string | null | undefined,
  _orderTotal?: number | null
): string | null | undefined {
  return json;
}

interface LineItem {
  name: string;
  price: number;
  isFiets: boolean;
  properties: { name: string; value: string }[];
  defaultItems?: string[];
}

interface EditRow {
  _id: string;
  name: string;
  price: string; // string zodat gebruiker vrij kan typen
  isFiets: boolean;
  properties: { name: string; value: string }[];
  defaultItems?: string[];
}

interface Props {
  value: string;
  lineItemsJson?: string | null;
  bestellingTotaalPrijs?: number | null;
  /** Simpele tekst-save (legacy, wordt niet meer gebruikt in ritjes-vandaag) */
  onSave?: (value: string) => void;
  /** Multi-field save: producten + line_items_json + bestelling_totaal_prijs (= som regelprijzen) */
  onSaveMulti?: (fields: Record<string, unknown>) => Promise<void>;
  /** Optioneel: verzekeringsvergoeding + eigen risico % (winkelreparaties). */
  eigenRisicoPct?: number | null;
  onSaveInsurance?: (fields: {
    eigen_risico_pct: number | null;
  }) => Promise<void>;
}

type LeveringOption = "Volledig rijklaar" | "In doos";
type MountedExtra = "achterzitje" | "voorrekje";
const RIJKLAAR_SURCHARGE_NAME = "Volledig rijklaar";
const RIJKLAAR_SURCHARGE_PRICE = "50";

let sharedProductRulesPromise: Promise<ProductDefaultItemsRulesV2> | null = null;

function loadSharedProductRules(): Promise<ProductDefaultItemsRulesV2> {
  if (!sharedProductRulesPromise) {
    sharedProductRulesPromise = fetch(`/api/product-rules?t=${Date.now()}`, {
      cache: "no-store",
    })
      .then((res) => res.json().catch(() => ({})))
      .then((data) => {
        if (data?.rules) {
          return normalizeProductDefaultItemsRules(data.rules);
        }
        return DEFAULT_PRODUCT_RULES_V2;
      })
      .catch(() => DEFAULT_PRODUCT_RULES_V2);
  }
  return sharedProductRulesPromise;
}

let idCounter = 0;
function genId() { return String(++idCounter); }

function parseToEditRows(
  lineItemsJson: string | null | undefined,
  fallbackText: string,
  orderTotal?: number | null
): EditRow[] {
  if (lineItemsJson) {
    try {
      const raw = effectiveLineItemsJson(lineItemsJson, orderTotal) ?? lineItemsJson;
      const items = JSON.parse(raw) as LineItem[];
      return normalizeRowsForEdit(items
        .map((item) => ({
          _id: genId(),
          name: item.name ?? "",
          price: item.price != null ? String(item.price) : "0",
          isFiets: item.isFiets ?? false,
          properties: item.properties ?? [],
          defaultItems: item.defaultItems ?? [],
        }))
        .map(normalizeRowMountedTitle));
    } catch { /* fall through */ }
  }
  if (fallbackText) {
    return fallbackText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({ _id: genId(), name, price: "0", isFiets: false, properties: [], defaultItems: [] }));
  }
  return [];
}

function buildLineItemsJsonFromRows(rows: EditRow[]): string {
  const items: LineItem[] = rows.map(({ _id: _, price, ...rest }) => ({
    ...rest,
    price: parseFloat(price) || 0,
  }));
  return JSON.stringify(items);
}

function sumRowPrices(rows: EditRow[]): number {
  return rows.reduce((sum, r) => {
    const n = parseFloat(r.price);
    return sum + (Number.isFinite(n) ? n : 0);
  }, 0);
}

function sumLineItemPrices(items: LineItem[]): number {
  return items.reduce((sum, i) => {
    const n = Number(i.price);
    return sum + (Number.isFinite(n) ? n : 0);
  }, 0);
}

function normalizeLeveringValue(v: string): LeveringOption | null {
  const n = String(v ?? "").trim().toLowerCase();
  if (n === "volledig rijklaar" || n === "rijklaar") return "Volledig rijklaar";
  if (n === "in doos") return "In doos";
  return null;
}

function getLeveringValue(properties: { name: string; value: string }[]): LeveringOption | null {
  const p = properties.find((prop) => String(prop.name ?? "").trim().toLowerCase() === "levering");
  return normalizeLeveringValue(p?.value ?? "");
}

function withLeveringProperty(
  properties: { name: string; value: string }[],
  levering: LeveringOption
): { name: string; value: string }[] {
  let found = false;
  const next = properties.map((p) => {
    if (String(p.name ?? "").trim().toLowerCase() !== "levering") return p;
    found = true;
    return { ...p, value: levering };
  });
  if (!found) next.push({ name: "Levering", value: levering });
  return next;
}

function parseMountedExtrasFromText(text: string): Set<MountedExtra> {
  const out = new Set<MountedExtra>();
  const t = String(text ?? "").toLowerCase();
  if (t.includes("achterzitje gemonteerd")) out.add("achterzitje");
  if (t.includes("voorrekje gemonteerd")) out.add("voorrekje");
  return out;
}

function parseMountedExtrasFromProperties(
  properties: { name: string; value: string }[]
): Set<MountedExtra> {
  const out = new Set<MountedExtra>();
  for (const p of properties ?? []) {
    if (String(p.name ?? "").trim().toLowerCase() !== "montage") continue;
    const found = parseMountedExtrasFromText(String(p.value ?? ""));
    found.forEach((x) => out.add(x));
  }
  return out;
}

function appendMountedToTitle(baseName: string, mounted: Set<MountedExtra>): string {
  const cleanBase = String(baseName ?? "")
    .replace(/\s*\+\s*achterzitje\s+gemonteerd/gi, "")
    .replace(/\s*\+\s*voorrekje\s+gemonteerd/gi, "")
    .trim();
  const suffix: string[] = [];
  if (mounted.has("achterzitje")) suffix.push("achterzitje gemonteerd");
  if (mounted.has("voorrekje")) suffix.push("voorrekje gemonteerd");
  if (suffix.length === 0) return cleanBase;
  return `${cleanBase} + ${suffix.join(" + ")}`;
}

function removeMountedFromMontageProperties(
  properties: { name: string; value: string }[]
): { cleaned: { name: string; value: string }[]; mounted: Set<MountedExtra> } {
  const mounted = new Set<MountedExtra>();
  const cleaned: { name: string; value: string }[] = [];
  for (const p of properties ?? []) {
    if (String(p.name ?? "").trim().toLowerCase() !== "montage") {
      cleaned.push(p);
      continue;
    }
    const raw = String(p.value ?? "");
    const found = parseMountedExtrasFromText(raw);
    found.forEach((x) => mounted.add(x));
    const nextValue = raw
      .replace(/(^|\+)\s*achterzitje\s+gemonteerd\s*(?=\+|$)/gi, "")
      .replace(/(^|\+)\s*voorrekje\s+gemonteerd\s*(?=\+|$)/gi, "")
      .replace(/\+\s*\+/g, "+")
      .replace(/^\s*\+\s*|\s*\+\s*$/g, "")
      .trim();
    if (nextValue) cleaned.push({ ...p, value: nextValue });
  }
  return { cleaned, mounted };
}

function mergeMountedSets(...sets: Set<MountedExtra>[]): Set<MountedExtra> {
  const out = new Set<MountedExtra>();
  for (const s of sets) {
    s.forEach((v) => out.add(v));
  }
  return out;
}

function normalizeRowMountedTitle(row: EditRow): EditRow {
  if (!row.isFiets) return row;
  const levering = getLeveringValue(row.properties ?? []);
  const fromTitle = parseMountedExtrasFromText(row.name);
  const fromProps = parseMountedExtrasFromProperties(row.properties ?? []);
  const mounted = mergeMountedSets(fromTitle, fromProps);
  if (mounted.size === 0) return row;
  if (levering === "In doos") {
    return { ...row, name: appendMountedToTitle(row.name, new Set()) };
  }
  return { ...row, name: appendMountedToTitle(row.name, mounted) };
}

function normalizeRowsForEdit(rows: EditRow[]): EditRow[] {
  const next = rows.map((r) => normalizeRowMountedTitle({ ...r }));
  const existingExtras = new Set(
    next
      .filter((r) => !r.isFiets)
      .map((r) => String(r.name ?? "").trim().toLowerCase())
  );

  for (const row of next) {
    if (!row.isFiets) continue;
    const levering = getLeveringValue(row.properties ?? []);
    if (levering !== "In doos") continue;

    const mountedInTitle = parseMountedExtrasFromText(row.name);
    const removed = removeMountedFromMontageProperties(row.properties ?? []);
    const mounted = mergeMountedSets(mountedInTitle, removed.mounted);
    if (mounted.size === 0) continue;

    row.name = appendMountedToTitle(row.name, new Set());
    row.properties = removed.cleaned;

    mounted.forEach((extra) => {
      if (!existingExtras.has(extra)) {
        next.push({
          _id: genId(),
          name: extra,
          price: "0",
          isFiets: false,
          properties: [],
          defaultItems: [],
        });
        existingExtras.add(extra);
      }
    });
  }

  return next;
}

function insuranceSplit(totaal: number, pct: number) {
  const eigen =
    Math.round(((Math.max(0, totaal) * Math.min(100, Math.max(0, pct))) / 100) * 100) /
    100;
  const verzekering = Math.round((Math.max(0, totaal) - eigen) * 100) / 100;
  return { eigen, verzekering };
}

export default function ProductenCell({
  value,
  lineItemsJson,
  bestellingTotaalPrijs,
  onSave,
  onSaveMulti,
  eigenRisicoPct = null,
  onSaveInsurance,
}: Props) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<EditRow[]>([]);
  const [newName, setNewName] = useState("");
  const [newPrice, setNewPrice] = useState("0");
  const [saving, setSaving] = useState(false);
  const [insuranceSaving, setInsuranceSaving] = useState(false);
  const [verzekeringOn, setVerzekeringOn] = useState(
    eigenRisicoPct != null && Number.isFinite(eigenRisicoPct)
  );
  const [eigenRisicoStr, setEigenRisicoStr] = useState(
    eigenRisicoPct != null && Number.isFinite(eigenRisicoPct)
      ? String(eigenRisicoPct)
      : ""
  );
  const [productRules, setProductRules] = useState<ProductDefaultItemsRulesV2>(DEFAULT_PRODUCT_RULES_V2);
  const ref = useRef<HTMLDivElement>(null);

  // Lokale display-state — wordt direct na opslaan bijgewerkt zodat de cel
  // meteen de nieuwe producten en prijs toont, onafhankelijk van parent-state.
  const [localValue, setLocalValue] = useState(value);
  const [localLineItemsJson, setLocalLineItemsJson] = useState(lineItemsJson);

  // Sync van props bij externe update (bijv. initieel laden of verversen)
  useEffect(() => { setLocalValue(value); }, [value]);
  useEffect(() => { setLocalLineItemsJson(lineItemsJson); }, [lineItemsJson]);
  useEffect(() => {
    const on = eigenRisicoPct != null && Number.isFinite(eigenRisicoPct);
    setVerzekeringOn(on);
    setEigenRisicoStr(on ? String(eigenRisicoPct) : "");
  }, [eigenRisicoPct]);

  // Sluit paneel als buiten geklikt
  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        if (editing) return; // niet sluiten terwijl aan het bewerken
        setPanelOpen(false);
      }
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [editing]);

  useEffect(() => {
    let cancelled = false;
    // Gedeelde fetch: 30 cellen → 1 request i.p.v. 30 identieke calls.
    void loadSharedProductRules()
      .then((rules) => {
        if (cancelled) return;
        setProductRules(rules);
      })
      .catch(() => {
        // Fallback blijft DEFAULT_PRODUCT_RULES_V2.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Lees producten uit JSON/tekst bij openen
  function openPanel() {
    setRows(normalizeRowsForEdit(parseToEditRows(localLineItemsJson, localValue, bestellingTotaalPrijs)));
    setEditing(false);
    setPanelOpen(true);
  }

  function startEditing() {
    const parsed = normalizeRowsForEdit(parseToEditRows(localLineItemsJson, localValue, bestellingTotaalPrijs));

    // Retroactieve fix: als alle items €0 zijn maar bestelling_totaal_prijs wel gevuld is,
    // zet het totaal op de eerste fiets zodat de editor direct een zinnige waarde toont.
    const allZero = parsed.length > 0 && parsed.every((r) => parseFloat(r.price) === 0);
    const hasTotal =
      typeof bestellingTotaalPrijs === "number" &&
      Number.isFinite(bestellingTotaalPrijs) &&
      bestellingTotaalPrijs > 0;

    if (allZero && hasTotal) {
      const fietsIdx = parsed.findIndex((r) => r.isFiets);
      const targetIdx = fietsIdx >= 0 ? fietsIdx : 0;
      parsed[targetIdx] = { ...parsed[targetIdx], price: String(bestellingTotaalPrijs) };
    }

    setRows(parsed);
    setNewName("");
    setNewPrice("0");
    setEditing(true);
  }

  function cancelEditing() {
    setEditing(false);
    setRows(normalizeRowsForEdit(parseToEditRows(localLineItemsJson, localValue, bestellingTotaalPrijs)));
  }

  function updateRow(id: string, patch: Partial<EditRow>) {
    setRows((prev) => prev.map((r) => r._id === id ? { ...r, ...patch } : r));
  }

  function removeRow(id: string) {
    setRows((prev) => prev.filter((r) => r._id !== id));
  }

  function addProduct() {
    const name = newName.trim();
    if (!name) return;
    setRows((prev) => [
      ...prev,
      { _id: genId(), name, price: newPrice || "0", isFiets: false, properties: [], defaultItems: [] },
    ]);
    setNewName("");
    setNewPrice("0");
  }

  function updateLevering(id: string, levering: LeveringOption) {
    setRows((prev) => {
      const next = prev.map((r) => ({ ...r }));
      const idx = next.findIndex((r) => r._id === id);
      if (idx < 0) return prev;
      const target = next[idx];
      if (!target.isFiets) return prev;

      let properties = withLeveringProperty(target.properties ?? [], levering);
      let name = target.name;
      const mountedInTitle = parseMountedExtrasFromText(name);
      const mountedInProps = parseMountedExtrasFromProperties(properties);
      const mounted = mergeMountedSets(mountedInTitle, mountedInProps);

      if (levering === "In doos" && mounted.size > 0) {
        name = appendMountedToTitle(name, new Set());
        const removed = removeMountedFromMontageProperties(properties);
        properties = removed.cleaned;

        const existingExtras = new Set(
          next
            .filter((r) => !r.isFiets)
            .map((r) => String(r.name ?? "").trim().toLowerCase())
        );
        mounted.forEach((extra) => {
          if (!existingExtras.has(extra)) {
            next.push({
              _id: genId(),
              name: extra,
              price: "0",
              isFiets: false,
              properties: [],
              defaultItems: [],
            });
            existingExtras.add(extra);
          }
        });
      } else if (levering === "Volledig rijklaar" && mounted.size > 0) {
        name = appendMountedToTitle(name, mounted);
      }

      const defaultItems = getDefaultItemsForFiets(name ?? "", properties, productRules);
      next[idx] = { ...target, name, properties, defaultItems };

      // Levering-tarief als losse productregel synchroniseren met de gekozen levering.
      const isRijklaarSurcharge = (r: EditRow) =>
        !r.isFiets &&
        String(r.name ?? "").trim().toLowerCase() === RIJKLAAR_SURCHARGE_NAME.toLowerCase();

      if (levering === "Volledig rijklaar") {
        const hasSurcharge = next.some(isRijklaarSurcharge);
        if (!hasSurcharge) {
          next.push({
            _id: genId(),
            name: RIJKLAAR_SURCHARGE_NAME,
            price: RIJKLAAR_SURCHARGE_PRICE,
            isFiets: false,
            properties: [],
            defaultItems: [],
          });
        }
      } else if (levering === "In doos") {
        // Bij terugzetten naar In doos hoort dit losse rijklaar-product niet meer.
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (isRijklaarSurcharge(next[i])) next.splice(i, 1);
        }
      }

      return next;
    });
  }

  const rowSum = sumRowPrices(rows);

  async function persistInsurance(nextOn: boolean, nextPctStr: string) {
    if (!onSaveInsurance) return;
    setInsuranceSaving(true);
    try {
      if (!nextOn) {
        await onSaveInsurance({ eigen_risico_pct: null });
        return;
      }
      const pct = parseFloat(nextPctStr.replace(",", "."));
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new Error("Eigen risico moet tussen 0 en 100% liggen.");
      }
      await onSaveInsurance({ eigen_risico_pct: Math.round(pct * 100) / 100 });
    } finally {
      setInsuranceSaving(false);
    }
  }

  const saveEdits = useCallback(async () => {
    setSaving(true);
    try {
      // Als er nog een product in het invoerveld staat, neem het mee zonder dat de + nodig was.
      const pendingName = newName.trim();
      const finalRows = pendingName
        ? [...rows, { _id: genId(), name: pendingName, price: newPrice || "0", isFiets: false as const, properties: [] as { name: string; value: string }[], defaultItems: [] as string[] }]
        : rows;
      if (pendingName) {
        setNewName("");
        setNewPrice("0");
      }
      const newLineItemsJson = buildLineItemsJsonFromRows(finalRows);
      const newProductenText = finalRows.map((r) => r.name).filter(Boolean).join("\n");
      const hasUsableLineItemsJson = (() => {
        if (!localLineItemsJson) return false;
        try {
          const raw = effectiveLineItemsJson(localLineItemsJson, bestellingTotaalPrijs) ?? localLineItemsJson;
          const parsed = JSON.parse(raw) as unknown;
          return Array.isArray(parsed) && parsed.length > 0;
        } catch {
          return false;
        }
      })();
      const finalRowSum = sumRowPrices(finalRows);
      const existingTotal =
        typeof bestellingTotaalPrijs === "number" && Number.isFinite(bestellingTotaalPrijs)
          ? bestellingTotaalPrijs
          : 0;
      const totalForSave =
        !hasUsableLineItemsJson && finalRowSum === 0 && existingTotal > 0
          ? existingTotal
          : finalRowSum;

      // Meteen de lokale display bijwerken — cel toont nieuwe producten direct.
      setLocalValue(newProductenText);
      setLocalLineItemsJson(newLineItemsJson);

      if (onSaveMulti) {
        await onSaveMulti({
          producten: newProductenText || null,
          line_items_json: newLineItemsJson,
          bestelling_totaal_prijs: totalForSave,
        });
      } else if (onSave) {
        onSave(newProductenText);
      }
      setEditing(false);
      setPanelOpen(false);
    } finally {
      setSaving(false);
    }
  }, [rows, newName, newPrice, onSaveMulti, onSave, localLineItemsJson, bestellingTotaalPrijs]);

  // Platte weergavetekst — gebruikt lokale state zodat wijzigingen direct zichtbaar zijn
  let displayItems: LineItem[] = [];
  if (localLineItemsJson) {
    try {
      const raw = effectiveLineItemsJson(localLineItemsJson, bestellingTotaalPrijs) ?? localLineItemsJson;
      displayItems = JSON.parse(raw) as LineItem[];
    } catch { /* ignore */ }
  }
  const hasStructured = displayItems.length > 0;
  const displayText = localValue || "—";
  /** Onderaan de popup: altijd de som van de regelprijzen (zelfde als bij opslaan in bestelling_totaal_prijs). */
  const displaySum = sumLineItemPrices(displayItems);
  const insuranceBaseTotal = editing
    ? rowSum
    : displaySum > 0
      ? displaySum
      : typeof bestellingTotaalPrijs === "number" && Number.isFinite(bestellingTotaalPrijs)
        ? bestellingTotaalPrijs
        : 0;
  const insurancePctParsed = parseFloat(eigenRisicoStr.replace(",", "."));
  const showInsuranceSplit =
    Boolean(onSaveInsurance) &&
    verzekeringOn &&
    Number.isFinite(insurancePctParsed) &&
    insuranceBaseTotal > 0;
  const split = showInsuranceSplit
    ? insuranceSplit(insuranceBaseTotal, insurancePctParsed)
    : null;

  return (
    <div ref={ref} className="relative">
      {/* Cel-inhoud */}
      <button
        type="button"
        onClick={openPanel}
        className="w-full px-2 py-1.5 text-left text-sm text-stone-700 hover:bg-koopje-orange-light/40"
      >
        <span className="line-clamp-2 leading-snug">{displayText}</span>
        <span className="ml-1 inline-block align-middle text-[10px] text-koopje-orange opacity-70">▾</span>
      </button>

      {/* Paneel */}
      {panelOpen && (
        <div
          data-disable-grid-arrows="true"
          className="absolute left-0 top-full z-50 mt-1 w-96 rounded-xl border border-stone-200 bg-white shadow-2xl"
          style={{ minWidth: "22rem" }}
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-stone-100 px-3 py-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-400">
              {editing ? "Producten bewerken" : "Productoverzicht"}
            </p>
            <div className="flex gap-1">
              {!editing && (onSaveMulti || onSave) && (
                <button
                  type="button"
                  onClick={startEditing}
                  title="Bewerken"
                  className="rounded p-1 text-stone-400 hover:bg-stone-100 hover:text-koopje-orange"
                >
                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                  </svg>
                </button>
              )}
              <button
                type="button"
                onClick={() => { setPanelOpen(false); setEditing(false); }}
                className="rounded p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-600"
              >
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          <div className="max-h-80 overflow-y-auto p-3">
            {editing ? (
              /* ── Edit mode ── */
              <div className="space-y-1.5">
                {rows.map((row) => (
                  <div
                    key={row._id}
                    className={`flex items-center gap-1.5 rounded-lg border px-2 py-1.5 ${
                      row.isFiets ? "border-koopje-orange/30 bg-orange-50" : "border-stone-200 bg-stone-50"
                    }`}
                  >
                    {row.isFiets && <span className="shrink-0 text-[10px]">🚲</span>}
                    <input
                      type="text"
                      value={row.name}
                      onChange={(e) => updateRow(row._id, { name: e.target.value })}
                      className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-stone-700 focus:border-koopje-orange/40 focus:bg-white focus:outline-none"
                      placeholder="Productnaam"
                    />
                    <div className="flex shrink-0 items-center gap-0.5">
                      <span className="text-xs text-stone-400">€</span>
                      <input
                        type="number"
                        value={row.price}
                        onChange={(e) => updateRow(row._id, { price: e.target.value })}
                        className="w-16 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-stone-700 focus:border-koopje-orange/40 focus:bg-white focus:outline-none"
                        step="0.01"
                        min="0"
                      />
                    </div>
                    {row.isFiets && (
                      <select
                        value={getLeveringValue(row.properties ?? []) ?? ""}
                        onChange={(e) => {
                          const v = normalizeLeveringValue(e.target.value);
                          if (!v) return;
                          updateLevering(row._id, v);
                        }}
                        className="shrink-0 rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] text-stone-700 focus:border-koopje-orange focus:outline-none"
                        title="Levering"
                      >
                        <option value="">Levering…</option>
                        <option value="Volledig rijklaar">Volledig rijklaar</option>
                        <option value="In doos">In doos</option>
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={() => removeRow(row._id)}
                      className="shrink-0 rounded p-0.5 text-stone-300 hover:bg-red-50 hover:text-red-500"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}

                {/* Nieuw product toevoegen */}
                <div className="flex items-center gap-1.5 rounded-lg border border-dashed border-stone-300 px-2 py-1.5">
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addProduct(); } }}
                    className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-stone-500 placeholder:text-stone-300 focus:border-koopje-orange/40 focus:bg-white focus:outline-none"
                    placeholder="Nieuw product…"
                  />
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="text-xs text-stone-400">€</span>
                    <input
                      type="number"
                      value={newPrice}
                      onChange={(e) => setNewPrice(e.target.value)}
                      className="w-16 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-stone-500 focus:border-koopje-orange/40 focus:bg-white focus:outline-none"
                      step="0.01"
                      min="0"
                    />
                  </div>
                </div>

                {/* Zelfde bedrag als bestelling_totaal_prijs na opslaan */}
                <div className="flex items-center justify-between rounded-lg bg-stone-100 px-2 py-1.5 text-xs">
                  <span className="font-medium text-stone-500">Bestelling totaal</span>
                  <span className="font-semibold text-stone-700">€ {rowSum.toFixed(2)}</span>
                </div>
              </div>
            ) : (
              /* ── View mode ── */
              <div className="space-y-2">
                {hasStructured ? (
                  displayItems.map((item, i) => {
                    // Herbereken defaultItems altijd vanuit actuele rules zodat ook
                    // bestaande orders met verouderde opgeslagen data kloppen.
                    const liveDefaultItems = item.isFiets
                      ? getDefaultItemsForFiets(item.name, item.properties, productRules)
                      : [];
                    return (
                    <div
                      key={i}
                      className={`rounded-lg border px-3 py-2 ${
                        item.isFiets ? "border-koopje-orange/30 bg-orange-50" : "border-stone-200 bg-stone-50"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className={`text-sm font-semibold leading-snug ${item.isFiets ? "text-koopje-orange" : "text-stone-700"}`}>
                          {item.isFiets && <span className="mr-1 text-[10px]">🚲</span>}
                          {item.name}
                        </span>
                        <span className="shrink-0 whitespace-nowrap text-xs text-stone-400">
                          €{Number.isFinite(item.price) ? item.price.toFixed(2) : "0.00"}
                        </span>
                      </div>
                      {item.properties.length > 0 && (
                        <ul className="mt-1.5 space-y-0.5 border-t border-stone-200 pt-1.5">
                          {item.properties.map((p, j) => (
                            <li key={j} className="flex gap-1.5 text-xs text-stone-600">
                              <span className="font-medium text-stone-500">{p.name}:</span>
                              <span>{p.value}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {liveDefaultItems.length > 0 && (
                        <div className="mt-1.5 border-t border-dashed border-stone-200 pt-1.5">
                          <p className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-stone-400">Standaard inbegrepen</p>
                          <ul className="space-y-0.5">
                            {liveDefaultItems.map((d, j) => (
                              <li key={j} className="flex items-center gap-1.5 text-xs text-stone-500">
                                <span className="text-[10px]">📦</span>{d}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                    );
                  })
                ) : (
                  <div className="whitespace-pre-wrap rounded-lg bg-stone-50 px-3 py-2 text-sm text-stone-700">
                    {value || "—"}
                  </div>
                )}
                {hasStructured && (
                  <div className="flex items-center justify-between rounded-lg bg-stone-100 px-3 py-2 text-xs">
                    <span className="font-medium text-stone-500">Bestelling totaal</span>
                    <span className="font-semibold text-stone-700">€ {displaySum.toFixed(2)}</span>
                  </div>
                )}
              </div>
            )}

            {onSaveInsurance && (
              <div className="mt-3 space-y-2 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2.5">
                <label className="flex items-center gap-2 text-xs text-stone-700">
                  <input
                    type="checkbox"
                    className="accent-koopje-orange"
                    checked={verzekeringOn}
                    disabled={insuranceSaving}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setVerzekeringOn(on);
                      if (!on) {
                        setEigenRisicoStr("");
                        void persistInsurance(false, "");
                      }
                    }}
                  />
                  Vergoeding via verzekering
                </label>
                {verzekeringOn && (
                  <label className="block text-xs text-stone-600">
                    Eigen risico (%)
                    <input
                      type="text"
                      inputMode="decimal"
                      value={eigenRisicoStr}
                      disabled={insuranceSaving}
                      onChange={(e) => setEigenRisicoStr(e.target.value)}
                      onBlur={() => void persistInsurance(true, eigenRisicoStr)}
                      placeholder="bijv. 10"
                      className="mt-1 w-full rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-sm outline-none focus:border-koopje-orange"
                    />
                  </label>
                )}
                {split && (
                  <div className="space-y-1 rounded-lg border border-orange-200 bg-orange-50 px-2.5 py-2 text-xs text-stone-700">
                    <p className="font-medium text-stone-800">Factuurverdeling</p>
                    <p>
                      Klant (eigen risico):{" "}
                      <span className="font-semibold tabular-nums">
                        €{split.eigen.toFixed(2)}
                      </span>
                    </p>
                    <p>
                      Verzekering:{" "}
                      <span className="font-semibold tabular-nums">
                        €{split.verzekering.toFixed(2)}
                      </span>
                    </p>
                  </div>
                )}
                {insuranceSaving ? (
                  <p className="text-[10px] text-stone-400">Opslaan…</p>
                ) : null}
              </div>
            )}
          </div>

          {/* Footer knoppen (alleen edit mode) */}
          {editing && (
            <div className="flex gap-2 border-t border-stone-100 px-3 py-2">
              <button
                type="button"
                onClick={cancelEditing}
                disabled={saving}
                className="flex-1 rounded-lg border border-stone-200 py-1.5 text-xs font-medium text-stone-500 hover:bg-stone-50 disabled:opacity-50"
              >
                Annuleren
              </button>
              <button
                type="button"
                onClick={saveEdits}
                disabled={saving}
                className="flex-1 rounded-lg bg-koopje-orange py-1.5 text-xs font-medium text-white hover:bg-koopje-orange-dark disabled:opacity-50"
              >
                {saving ? "Opslaan…" : "Opslaan"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
