"use client";

import { useEffect, useMemo, useState } from "react";
import GarantieFields from "@/components/GarantieFields";
import ProductAutocomplete from "@/components/ProductAutocomplete";
import {
  applyDraftOnderdeelGarantie,
  parseGarantieStatus,
  type GarantieStatus,
} from "@/lib/reparatie-garantie";
import {
  arbeidPrijsIncl,
  arbeidUrenFromPrijsIncl,
  buildReparatieLineItemsJson,
  buildReparatieProductenKolom,
  buildReparatieShopifyLineItems,
  expandReparatieRegelsFromInput,
  normalizeStandaardOnderdelen,
  parseStoredReparatieRegels,
  reparatieProductenKolomHead,
  standaardReparatieTotaalIncl,
  stripReparatieProductenPrefix,
  stripVoorrijFromRegels,
  sumLineItemsIncl,
  type ReparatieOnderdeel,
  type ReparatieRegelInput,
  type ReparatieSoort,
  type ReparatieStandaardItem,
} from "@/lib/reparaties";

type RegelMode = "standaard" | "custom" | "vrij";

type DraftOnderdeel = {
  key: string;
  naam: string;
  prijs_incl: string;
  prijs_orig?: string;
  shopify_product_id?: number | null;
  shopify_variant_id?: number | null;
};

type DraftRegel = {
  key: string;
  mode: RegelMode;
  standaard_id?: string;
  naam: string;
  onderdelen: DraftOnderdeel[];
  arbeid_uren: string;
  garantie?: boolean;
};

export type WinkelFactuurOrder = {
  id: string;
  type?: string | null;
  order_nummer?: string | null;
  naam?: string | null;
  model?: string | null;
  producten?: string | null;
  reparatie_regels_json?: unknown;
  moneybird_estimate_id?: string | null;
  moneybird_estimate_number?: string | null;
  bestelling_totaal_prijs?: number | string | null;
  klant_heeft_garantie?: string | null;
  garantie_niet_reden?: string | null;
};

function reparatieSoortFromOrder(type: string | null | undefined): ReparatieSoort {
  const t = String(type ?? "").trim();
  if (
    t === "reparatie_ophalen" ||
    t === "reparatie_deur" ||
    t === "reparatie_terugbrengen" ||
    t === "reparatie_winkel"
  ) {
    return t;
  }
  return "reparatie_winkel";
}

function mkKey() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function storedToDraft(raw: unknown): DraftRegel[] {
  return parseStoredReparatieRegels(raw).map((r) => {
    const onderGarantie = Boolean(r.onder_garantie);
    const onderdelenRaw =
      Array.isArray(r.onderdelen) && r.onderdelen.length > 0
        ? r.onderdelen
        : [
            {
              naam: String(r.onderdeel_naam ?? r.naam ?? ""),
              prijs_incl: Number(r.onderdeel_prijs_incl ?? 0) || 0,
              prijs_voor_garantie: null as number | null,
              shopify_product_id: r.shopify_product_id ?? null,
              shopify_variant_id: r.shopify_variant_id ?? null,
            },
          ];
    return {
      key: mkKey(),
      mode: (r.kind === "standaard" ? "standaard" : "custom") as RegelMode,
      standaard_id: r.standaard_id ?? undefined,
      naam: r.naam,
      garantie: onderGarantie,
      onderdelen: onderdelenRaw.map((o) => {
        const prijs = Number(o.prijs_incl ?? 0) || 0;
        const voor =
          o.prijs_voor_garantie != null &&
          Number.isFinite(Number(o.prijs_voor_garantie))
            ? Number(o.prijs_voor_garantie)
            : null;
        return {
          key: mkKey(),
          naam: String(o.naam ?? ""),
          prijs_incl: String(prijs),
          prijs_orig:
            onderGarantie && voor != null && voor > 0
              ? String(voor)
              : undefined,
          shopify_product_id: o.shopify_product_id ?? null,
          shopify_variant_id: o.shopify_variant_id ?? null,
        };
      }),
      arbeid_uren: String(r.arbeid_uren ?? 0),
    };
  });
}

function estimateLinesToDraft(
  lines: Array<{ description: string; priceIncl: number; quantity: number }>,
  arbeidIncl: number
): DraftRegel[] {
  const next: DraftRegel[] = [];
  for (const line of lines) {
    const qty = Math.max(1, Math.floor(Number(line.quantity) || 1));
    for (let i = 0; i < qty; i++) {
      next.push({
        key: mkKey(),
        mode: "vrij",
        naam: line.description,
        onderdelen: [
          {
            key: mkKey(),
            naam: line.description,
            prijs_incl: String(line.priceIncl ?? 0),
            shopify_product_id: null,
            shopify_variant_id: null,
          },
        ],
        arbeid_uren: "0",
      });
    }
  }
  if (arbeidIncl > 0 && next.length > 0) {
    const uren = arbeidUrenFromPrijsIncl(arbeidIncl);
    next[0] = {
      ...next[0]!,
      arbeid_uren: String(Math.round(uren * 10000) / 10000),
    };
  }
  return next;
}

function draftToPayload(
  regels: DraftRegel[],
  arbeidBedrag: number
): ReparatieRegelInput[] {
  const arbeidUren = arbeidUrenFromPrijsIncl(arbeidBedrag);
  return regels.map((r, i) => {
    const uren = i === 0 ? arbeidUren : 0;
    const onderGarantie = Boolean(r.garantie);
    const mapOnderdeel = (o: DraftOnderdeel) => {
      const prijs = parseFloat(o.prijs_incl.replace(",", ".")) || 0;
      const voor =
        o.prijs_orig != null
          ? parseFloat(o.prijs_orig.replace(",", ".")) || 0
          : null;
      return {
        naam: o.naam.trim(),
        prijs_incl: prijs,
        prijs_voor_garantie: onderGarantie
          ? voor != null && voor > 0
            ? voor
            : null
          : null,
        shopify_product_id: o.shopify_product_id ?? null,
        shopify_variant_id: o.shopify_variant_id ?? null,
      };
    };
    if (r.mode === "vrij") {
      const naam = r.naam.trim();
      const o0 = r.onderdelen[0];
      const mapped = o0
        ? mapOnderdeel({ ...o0, naam })
        : {
            naam,
            prijs_incl: 0,
            prijs_voor_garantie: null as number | null,
            shopify_product_id: null,
            shopify_variant_id: null,
          };
      return {
        kind: "custom" as const,
        naam,
        onderdeel_naam: naam,
        onderdeel_prijs_incl: mapped.prijs_incl,
        shopify_product_id: null,
        shopify_variant_id: null,
        onderdelen: [mapped],
        arbeid_uren: uren,
        onder_garantie: onderGarantie || null,
      };
    }
    const onderdelen = r.onderdelen
      .filter((o) => o.naam.trim())
      .map(mapOnderdeel);
    const onderdeelPrijs = onderdelen.reduce((s, o) => s + o.prijs_incl, 0);
    if (r.mode === "standaard") {
      return {
        kind: "standaard" as const,
        standaard_id: r.standaard_id,
        naam: r.naam,
        onderdeel_prijs_incl: onderdeelPrijs,
        onderdelen,
        arbeid_uren: uren,
        onder_garantie: onderGarantie || null,
      };
    }
    const first = onderdelen[0];
    return {
      kind: "custom" as const,
      naam: r.naam || first?.naam || "Reparatie",
      onderdeel_naam: first?.naam || r.naam || "Reparatie",
      onderdeel_prijs_incl: first?.prijs_incl ?? 0,
      shopify_product_id: first?.shopify_product_id ?? null,
      shopify_variant_id: first?.shopify_variant_id ?? null,
      onderdelen,
      arbeid_uren: uren,
      onder_garantie: onderGarantie || null,
    };
  });
}

type Props = {
  order: WinkelFactuurOrder;
  standaard: ReparatieStandaardItem[];
  /** Start direct in bewerkmodus (bijv. na offerte). */
  startEditing?: boolean;
  /** Direct offerte-invoer tonen. */
  startWithOfferte?: boolean;
  onClose: () => void;
  onSaved: (order: Record<string, unknown>) => void;
};

export default function WinkelReparatieFactuurModal({
  order,
  standaard,
  startEditing = false,
  startWithOfferte = false,
  onClose,
  onSaved,
}: Props) {
  const soort = reparatieSoortFromOrder(order.type);
  const [editing, setEditing] = useState(startEditing || startWithOfferte);
  const [regels, setRegels] = useState<DraftRegel[]>(() =>
    storedToDraft(order.reparatie_regels_json)
  );
  const [model, setModel] = useState(String(order.model ?? "").trim());
  /** Rest van de opgeslagen productenkolom (zonder type/model-prefix). */
  const [productenKolomTekst, setProductenKolomTekst] = useState(() =>
    stripReparatieProductenPrefix(
      order.producten,
      reparatieSoortFromOrder(order.type),
      order.model
    )
  );
  const [arbeidBedragStr, setArbeidBedragStr] = useState("");
  const [arbeidManual, setArbeidManual] = useState(false);
  const [garantieStatus, setGarantieStatus] = useState<GarantieStatus>(() =>
    parseGarantieStatus(order.klant_heeft_garantie)
  );
  const [garantieNietReden, setGarantieNietReden] = useState(
    String(order.garantie_niet_reden ?? "")
  );
  const [arbeidGarantie, setArbeidGarantie] = useState(false);
  const [arbeidPrijsOrig, setArbeidPrijsOrig] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showOfferte, setShowOfferte] = useState(startWithOfferte);
  const [offerteNummer, setOfferteNummer] = useState(
    String(order.moneybird_estimate_number ?? "").trim()
  );
  const [offerteLoading, setOfferteLoading] = useState(false);
  const [offerteError, setOfferteError] = useState<string | null>(null);
  const [estimateId, setEstimateId] = useState(
    String(order.moneybird_estimate_id ?? "").trim() || null
  );
  const [estimateNumber, setEstimateNumber] = useState(
    String(order.moneybird_estimate_number ?? "").trim() || null
  );

  const autoArbeid = useMemo(() => {
    const uren = regels.reduce(
      (sum, r) => sum + (parseFloat(r.arbeid_uren.replace(",", ".")) || 0),
      0
    );
    return arbeidPrijsIncl(uren);
  }, [regels]);

  useEffect(() => {
    if (arbeidManual) return;
    setArbeidBedragStr(autoArbeid > 0 ? autoArbeid.toFixed(2) : "");
  }, [autoArbeid, arbeidManual]);

  const arbeidBedrag = parseFloat(arbeidBedragStr.replace(",", ".")) || 0;
  const subtotaal = useMemo(() => {
    const producten = regels.reduce((sum, r) => {
      return (
        sum +
        r.onderdelen.reduce(
          (s, o) => s + (parseFloat(o.prijs_incl.replace(",", ".")) || 0),
          0
        )
      );
    }, 0);
    return producten + arbeidBedrag;
  }, [regels, arbeidBedrag]);

  const productenHead = reparatieProductenKolomHead(soort, model || "…");
  const defaultProductenKolom = useMemo(
    () =>
      buildReparatieProductenKolom({
        soort,
        modelnaam: model,
        vrijeTekst: productenKolomTekst || null,
        regels: productenKolomTekst
          ? []
          : regels.map((r) => ({
              naam: r.naam,
              onderdeel_naam: r.onderdelen
                .map((o) => o.naam)
                .filter(Boolean)
                .join(" + "),
            })),
      }),
    [soort, model, productenKolomTekst, regels]
  );

  function setArbeidBedrag(raw: string) {
    setArbeidManual(true);
    setArbeidBedragStr(raw);
    const bedrag = parseFloat(raw.replace(",", ".")) || 0;
    const uren = arbeidUrenFromPrijsIncl(bedrag);
    const urenStr = uren > 0 ? String(Math.round(uren * 10000) / 10000) : "0";
    setRegels((prev) => {
      if (prev.length === 0) return prev;
      return prev.map((r, i) =>
        i === 0 ? { ...r, arbeid_uren: urenStr } : { ...r, arbeid_uren: "0" }
      );
    });
  }

  function applyRegelGarantie(key: string, on: boolean) {
    setEditing(true);
    setRegels((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        if (Boolean(r.garantie) === on) return r;
        return {
          ...r,
          garantie: on,
          onderdelen: r.onderdelen.map((o) =>
            applyDraftOnderdeelGarantie(o, on)
          ),
        };
      })
    );
    if (on) setGarantieStatus("ja");
  }

  function applyArbeidGarantie(on: boolean) {
    setEditing(true);
    if (on === arbeidGarantie) return;
    if (on) {
      setArbeidPrijsOrig(arbeidBedragStr || "0");
      setArbeidGarantie(true);
      setGarantieStatus("ja");
      setArbeidBedrag("0");
    } else {
      const restore = arbeidPrijsOrig ?? "0";
      setArbeidGarantie(false);
      setArbeidPrijsOrig(null);
      setArbeidBedrag(restore);
    }
  }

  function applyGarantieAlles() {
    setEditing(true);
    setGarantieStatus("ja");
    setRegels((prev) =>
      prev.map((r) => ({
        ...r,
        garantie: true,
        onderdelen: r.onderdelen.map((o) =>
          applyDraftOnderdeelGarantie(o, true)
        ),
      }))
    );
    if (!arbeidGarantie) {
      setArbeidPrijsOrig(arbeidBedragStr || "0");
      setArbeidGarantie(true);
      setArbeidBedrag("0");
    }
  }

  function handleGarantieStatusChange(next: GarantieStatus) {
    setEditing(true);
    setGarantieStatus(next);
    if (next !== "nee") setGarantieNietReden("");
    if (next !== "ja") {
      setRegels((prev) =>
        prev.map((r) => ({
          ...r,
          garantie: false,
          onderdelen: r.onderdelen.map((o) =>
            applyDraftOnderdeelGarantie(o, false)
          ),
        }))
      );
      if (arbeidGarantie) {
        const restore = arbeidPrijsOrig ?? "0";
        setArbeidGarantie(false);
        setArbeidPrijsOrig(null);
        setArbeidBedrag(restore);
      }
    }
  }

  const garantieRegelToggles = useMemo(
    () =>
      regels
        .filter((r) => {
          if (r.mode === "vrij") return Boolean(r.naam.trim());
          return r.onderdelen.some((o) => o.naam.trim());
        })
        .map((r) => ({
          key: r.key,
          label:
            r.mode === "vrij"
              ? r.naam.trim()
              : r.onderdelen
                  .map((o) => o.naam.trim())
                  .filter(Boolean)
                  .join(" + ") || r.naam,
          garantie: Boolean(r.garantie),
        })),
    [regels]
  );

  function addStandaardRegel(id: string) {
    const s = standaard.find((i) => i.id === id);
    if (!s) return;
    const onderdelen = normalizeStandaardOnderdelen(s);
    setArbeidManual(false);
    setRegels((prev) => [
      ...prev,
      {
        key: mkKey(),
        mode: "standaard",
        standaard_id: s.id,
        naam: s.naam,
        onderdelen: (onderdelen.length
          ? onderdelen
          : [{ naam: s.naam, prijs_incl: 0 } as ReparatieOnderdeel]
        ).map((o) => ({
          key: mkKey(),
          naam: o.naam,
          prijs_incl: String(o.prijs_incl ?? 0),
          shopify_product_id: o.shopify_product_id ?? null,
          shopify_variant_id: o.shopify_variant_id ?? null,
        })),
        arbeid_uren: String(s.arbeid_uren ?? 0),
      },
    ]);
  }

  function addCustomRegel() {
    setRegels((prev) => [
      ...prev,
      {
        key: mkKey(),
        mode: "custom",
        naam: "",
        onderdelen: [
          {
            key: mkKey(),
            naam: "",
            prijs_incl: "",
            shopify_product_id: null,
            shopify_variant_id: null,
          },
        ],
        arbeid_uren: "0",
      },
    ]);
  }

  function addVrijeTekstRegel() {
    setRegels((prev) => [
      ...prev,
      {
        key: mkKey(),
        mode: "vrij",
        naam: "",
        onderdelen: [
          {
            key: mkKey(),
            naam: "",
            prijs_incl: "",
            shopify_product_id: null,
            shopify_variant_id: null,
          },
        ],
        arbeid_uren: "0",
      },
    ]);
  }

  function removeRegel(key: string) {
    setRegels((prev) => {
      const victim = prev.find((r) => r.key === key);
      const rest = prev.filter((r) => r.key !== key);
      if (!victim || rest.length === 0) return rest;
      const victimUren = parseFloat(victim.arbeid_uren.replace(",", ".")) || 0;
      if (victimUren <= 0) return rest;
      const othersHaveUren = rest.some(
        (r) => (parseFloat(r.arbeid_uren.replace(",", ".")) || 0) > 0
      );
      if (othersHaveUren) return rest;
      return rest.map((r, i) =>
        i === 0 ? { ...r, arbeid_uren: victim.arbeid_uren } : r
      );
    });
  }

  function patchOnderdeel(
    regelKey: string,
    onderdeelKey: string,
    patch: Partial<DraftOnderdeel>
  ) {
    setRegels((prev) =>
      prev.map((r) =>
        r.key !== regelKey
          ? r
          : {
              ...r,
              onderdelen: r.onderdelen.map((o) =>
                o.key === onderdeelKey ? { ...o, ...patch } : o
              ),
              ...(patch.naam != null && r.mode === "custom"
                ? { naam: patch.naam || r.naam }
                : {}),
            }
      )
    );
  }

  async function loadOfferte() {
    const nummer = offerteNummer.trim();
    if (!nummer) {
      setOfferteError("Vul een Moneybird-offertenummer in.");
      return;
    }
    setOfferteLoading(true);
    setOfferteError(null);
    try {
      const res = await fetch(
        `/api/moneybird/estimates?nummer=${encodeURIComponent(nummer)}&t=${Date.now()}`,
        { cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Offerte ophalen mislukt");
      const est = data.estimate as {
        estimateId: string;
        estimateNumber: string;
        lines: Array<{
          description: string;
          priceIncl: number;
          quantity: number;
        }>;
        arbeidIncl: number;
      };
      const next = estimateLinesToDraft(est.lines ?? [], est.arbeidIncl ?? 0);
      setRegels(next);
      setArbeidManual(true);
      setArbeidBedragStr(
        est.arbeidIncl > 0 ? est.arbeidIncl.toFixed(2) : ""
      );
      setEstimateId(est.estimateId);
      setEstimateNumber(est.estimateNumber);
      setOfferteNummer(est.estimateNumber);
      setEditing(true);
    } catch (e) {
      setOfferteError(
        e instanceof Error ? e.message : "Offerte ophalen mislukt"
      );
    } finally {
      setOfferteLoading(false);
    }
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      if (regels.some((r) => r.mode === "vrij" && !r.naam.trim())) {
        throw new Error("Vul een omschrijving in bij elke vrije tekstregel.");
      }
      const standaardById = new Map(standaard.map((s) => [s.id, s]));
      const raw = draftToPayload(regels, arbeidBedrag);
      const expanded = expandReparatieRegelsFromInput(raw, standaardById);
      const stored = stripVoorrijFromRegels(expanded);
      const lineItems = buildReparatieShopifyLineItems(expanded);
      const totaal = sumLineItemsIncl(lineItems);
      const producten = buildReparatieProductenKolom({
        soort,
        modelnaam: model.trim() || "Onbekend",
        vrijeTekst: productenKolomTekst.trim() || null,
        regels: productenKolomTekst.trim() ? [] : stored,
      });

      const res = await fetch(`/api/reparaties/winkelreparaties/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model.trim() || "Onbekend",
          producten,
          line_items_json: buildReparatieLineItemsJson(lineItems),
          reparatie_regels_json: stored,
          bestelling_totaal_prijs: Math.round(totaal * 100) / 100,
          te_betalen: Math.round(totaal * 100) / 100,
          moneybird_estimate_id: estimateId,
          moneybird_estimate_number: estimateNumber,
          klant_heeft_garantie: garantieStatus,
          garantie_niet_reden:
            garantieStatus === "nee"
              ? garantieNietReden.trim() || null
              : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Opslaan mislukt");
      onSaved((data.order ?? {}) as Record<string, unknown>);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-stone-100 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-400">
              Producten / factuur
            </p>
            <h2 className="truncate text-base font-semibold text-koopje-black">
              {order.naam || "Naamloos"}
              {order.order_nummer ? (
                <span className="ml-2 text-sm font-normal text-koopje-black/50">
                  {order.order_nummer}
                </span>
              ) : null}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
            aria-label="Sluiten"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          <div className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/60 p-3">
            <p className="text-xs font-medium uppercase tracking-wide text-koopje-black/45">
              Productenkolom
            </p>
            <p className="whitespace-pre-wrap break-words text-sm text-koopje-black">
              {defaultProductenKolom ||
                String(order.producten ?? "").trim() ||
                productenHead}
            </p>
            {editing ? (
              <label className="block text-sm text-koopje-black/70">
                Model fiets
                <input
                  className="mt-1 w-full rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="bijv. V20 Pro"
                />
              </label>
            ) : null}
          </div>

          {(showOfferte || estimateNumber) && (
            <div className="space-y-2 rounded-xl border border-koopje-orange/30 bg-koopje-orange-light/30 px-3 py-3">
              <p className="text-sm font-medium text-koopje-black">
                Order heeft al een offerte
              </p>
              <p className="text-xs text-koopje-black/60">
                Producten worden overgenomen. Voorraad wordt pas gereserveerd of
                afgeschreven bij Vervolg / factureren.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  className="min-w-[10rem] flex-1 rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm"
                  value={offerteNummer}
                  onChange={(e) => setOfferteNummer(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void loadOfferte();
                    }
                  }}
                  placeholder="Offertenummer, bijv. 2024-0042"
                  disabled={!editing && !showOfferte}
                />
                <button
                  type="button"
                  disabled={offerteLoading || !offerteNummer.trim()}
                  onClick={() => void loadOfferte()}
                  className="rounded-xl bg-koopje-orange px-3 py-2 text-sm font-medium text-white hover:bg-koopje-orange/90 disabled:opacity-50"
                >
                  {offerteLoading ? "Laden…" : "Offerte ophalen"}
                </button>
              </div>
              {offerteError && (
                <p className="text-xs text-red-600">{offerteError}</p>
              )}
              {estimateNumber && !offerteError && (
                <p className="text-xs text-green-700">
                  Offerte {estimateNumber} geladen.
                </p>
              )}
            </div>
          )}

          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-koopje-black">
                Factuur (concept)
              </h3>
              {!editing ? (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="rounded-lg border border-koopje-black/15 px-2.5 py-1 text-sm text-koopje-black hover:border-koopje-orange"
                >
                  Bewerken
                </button>
              ) : null}
            </div>

            {editing ? (
              <div className="flex flex-wrap items-center gap-2">
                <select
                  className="rounded-lg border border-koopje-black/20 px-2 py-1.5 text-sm"
                  defaultValue=""
                  disabled={standaard.length === 0}
                  onChange={(e) => {
                    if (e.target.value) {
                      addStandaardRegel(e.target.value);
                      e.target.value = "";
                    }
                  }}
                >
                  <option value="">
                    {standaard.length === 0
                      ? "Geen standaardreparaties"
                      : "+ Standaardreparatie…"}
                  </option>
                  {standaard.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.naam} — €{standaardReparatieTotaalIncl(s).toFixed(2)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={addCustomRegel}
                  className="rounded-lg border border-koopje-black/20 px-3 py-1.5 text-sm"
                >
                  + Shopify-product
                </button>
                <button
                  type="button"
                  onClick={addVrijeTekstRegel}
                  className="rounded-lg border border-koopje-black/20 px-3 py-1.5 text-sm"
                >
                  + Vrije tekstregel
                </button>
              </div>
            ) : null}

            <div className="overflow-hidden rounded-xl border border-koopje-black/15 bg-white">
              <div className="grid grid-cols-[1fr_auto] gap-3 border-b border-koopje-black/10 bg-stone-50 px-4 py-2 text-xs font-medium text-koopje-black/45">
                <span>Omschrijving</span>
                <span className="w-24 text-right">Bedrag</span>
              </div>
              <ul className="divide-y divide-stone-100">
                {regels.length === 0 && (
                  <li className="px-4 py-6 text-center text-sm text-koopje-black/40">
                    Nog geen factuurregels
                  </li>
                )}
                {regels.flatMap((r) => {
                  if (r.mode === "vrij") {
                    const o = r.onderdelen[0];
                    return [
                      <li
                        key={r.key}
                        className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm"
                      >
                        {editing ? (
                          <input
                            type="text"
                            className="min-w-0 border-0 bg-transparent p-0 text-sm outline-none"
                            value={r.naam}
                            placeholder="Omschrijving…"
                            onChange={(e) => {
                              const naam = e.target.value;
                              setRegels((prev) =>
                                prev.map((x) =>
                                  x.key !== r.key
                                    ? x
                                    : {
                                        ...x,
                                        naam,
                                        onderdelen: x.onderdelen.map((oo, i) =>
                                          i === 0 ? { ...oo, naam } : oo
                                        ),
                                      }
                                )
                              );
                            }}
                          />
                        ) : (
                          <span>{r.naam || "—"}</span>
                        )}
                        {editing ? (
                          <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                            <span className="text-koopje-black/40">€</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                              value={o?.prijs_incl ?? ""}
                              onChange={(e) => {
                                if (!o) return;
                                patchOnderdeel(r.key, o.key, {
                                  prijs_incl: e.target.value,
                                });
                              }}
                            />
                          </label>
                        ) : (
                          <span className="w-24 text-right tabular-nums">
                            €
                            {(
                              parseFloat(
                                (o?.prijs_incl ?? "0").replace(",", ".")
                              ) || 0
                            ).toFixed(2)}
                          </span>
                        )}
                        {editing ? (
                          <button
                            type="button"
                            className="text-koopje-black/30 hover:text-red-600"
                            onClick={() => removeRegel(r.key)}
                          >
                            ×
                          </button>
                        ) : (
                          <span className="w-4" />
                        )}
                      </li>,
                    ];
                  }

                  if (
                    editing &&
                    r.mode === "custom" &&
                    !r.onderdelen[0]?.shopify_product_id
                  ) {
                    return [
                      <li key={r.key} className="space-y-2 px-4 py-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <ProductAutocomplete
                              label="Product zoeken"
                              value={r.onderdelen[0]?.naam ?? ""}
                              searchSource="shopify"
                              productKind="extra"
                              onChange={(title, prijs, meta) => {
                                const oKey = r.onderdelen[0]?.key;
                                if (!oKey) return;
                                patchOnderdeel(r.key, oKey, {
                                  naam: title,
                                  ...(prijs != null
                                    ? { prijs_incl: prijs }
                                    : {}),
                                  ...(meta !== undefined
                                    ? {
                                        shopify_product_id:
                                          meta.shopify_product_id ?? null,
                                        shopify_variant_id:
                                          meta.shopify_variant_id ?? null,
                                      }
                                    : {}),
                                });
                                setRegels((prev) =>
                                  prev.map((x) =>
                                    x.key === r.key
                                      ? { ...x, naam: title || "Reparatie" }
                                      : x
                                  )
                                );
                              }}
                            />
                          </div>
                          <button
                            type="button"
                            className="mt-6 text-xs text-red-600 hover:underline"
                            onClick={() => removeRegel(r.key)}
                          >
                            ×
                          </button>
                        </div>
                      </li>,
                    ];
                  }

                  return r.onderdelen.map((o) => (
                    <li
                      key={`${r.key}-${o.key}`}
                      className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm"
                    >
                      <span className="min-w-0 text-koopje-black">
                        {o.naam || "—"}
                      </span>
                      {editing ? (
                        <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                          <span className="text-koopje-black/40">€</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                            value={o.prijs_incl}
                            onChange={(e) =>
                              patchOnderdeel(r.key, o.key, {
                                prijs_incl: e.target.value,
                              })
                            }
                          />
                        </label>
                      ) : (
                        <span className="w-24 text-right tabular-nums">
                          €
                          {(
                            parseFloat(o.prijs_incl.replace(",", ".")) || 0
                          ).toFixed(2)}
                        </span>
                      )}
                      {editing ? (
                        <button
                          type="button"
                          className="text-koopje-black/30 hover:text-red-600"
                          onClick={() => removeRegel(r.key)}
                        >
                          ×
                        </button>
                      ) : (
                        <span className="w-4" />
                      )}
                    </li>
                  ));
                })}

                {regels.length > 0 && (
                  <li className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm">
                    <span>Arbeidskosten</span>
                    {editing ? (
                      <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                        <span className="text-koopje-black/40">€</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                          value={arbeidBedragStr}
                          onChange={(e) => setArbeidBedrag(e.target.value)}
                        />
                      </label>
                    ) : (
                      <span className="w-24 text-right tabular-nums">
                        €{arbeidBedrag.toFixed(2)}
                      </span>
                    )}
                    <span className="w-4" />
                  </li>
                )}
              </ul>
              <div className="flex items-center justify-between border-t border-koopje-black/15 px-4 py-3 text-sm font-semibold text-koopje-black">
                <span>Totaal incl. btw</span>
                <span className="tabular-nums">€{subtotaal.toFixed(2)}</span>
              </div>
            </div>

            {editing ? (
              <label className="block text-sm text-koopje-black/70">
                Optioneel: andere tekst in productenkolom
                <input
                  className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2 text-sm"
                  value={productenKolomTekst}
                  onChange={(e) => setProductenKolomTekst(e.target.value)}
                  placeholder="leeg = automatisch uit factuurregels"
                />
              </label>
            ) : null}
          </section>

          <section className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/50 p-4">
            <h3 className="text-sm font-medium text-koopje-black">Garantie</h3>
            <GarantieFields
              status={garantieStatus}
              onStatusChange={handleGarantieStatusChange}
              nietReden={garantieNietReden}
              onNietRedenChange={(v) => {
                setEditing(true);
                setGarantieNietReden(v);
              }}
              regels={garantieRegelToggles}
              onToggleRegel={applyRegelGarantie}
              onToggleAlles={applyGarantieAlles}
              arbeidGarantie={arbeidGarantie}
              onToggleArbeid={
                regels.length > 0 ? applyArbeidGarantie : undefined
              }
              compact
            />
          </section>

          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-stone-100 px-4 py-3 sm:px-5">
          {!showOfferte && !estimateNumber ? (
            <button
              type="button"
              onClick={() => {
                setShowOfferte(true);
                setEditing(true);
              }}
              className="mr-auto rounded-lg border border-koopje-black/15 px-3 py-2 text-sm text-koopje-black hover:border-koopje-orange"
            >
              Offerte laden…
            </button>
          ) : (
            <span className="mr-auto" />
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-koopje-black/15 px-4 py-2 text-sm text-koopje-black hover:border-koopje-orange"
          >
            {editing ? "Annuleren" : "Sluiten"}
          </button>
          {editing ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void save()}
              className="rounded-xl bg-koopje-orange px-4 py-2 text-sm font-semibold text-white hover:bg-koopje-orange/90 disabled:opacity-60"
            >
              {saving ? "Opslaan…" : "Opslaan"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
