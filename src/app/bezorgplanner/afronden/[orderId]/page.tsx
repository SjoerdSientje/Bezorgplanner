"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Header from "@/components/Header";
import {
  DEFAULT_PRODUCT_RULES_V2,
  getDefaultItemsForFiets,
  normalizeProductDefaultItemsRules,
  type ProductDefaultItemsRulesV2,
} from "@/lib/product-default-items-rules";
import ProductAutocomplete from "@/components/ProductAutocomplete";
import ArbeidUrenInput from "@/components/ArbeidUrenInput";
import {
  ARBEID_UUR_PRIJS_INCL,
  arbeidPrijsIncl,
  normalizeStandaardOnderdelen,
  parseStoredReparatieRegels,
  type ReparatieOnderdeel,
  type ReparatieStandaardItem,
} from "@/lib/reparaties";
import {
  OPHAAL_MEEGENOMEN_ITEMS,
  ophaalMeegenomenAantalOpties,
  ophaalMeegenomenEntryLabel,
  parseOphalenMeegenomenJson,
  type OphaalMeegenomenAantal,
  type OphaalMeegenomenAntwoord,
  type OphaalMeegenomenEntry,
  type OphaalMeegenomenItemId,
} from "@/lib/ophalen-meegenomen";

type PaymentOption =
  | "Was al betaald"
  | "Factuur betaling aan deur"
  | "Contant aan deur"
  | "Opgehaald"
  | "Garantie"
  | "Anders";

interface LineItemFromJson {
  name: string;
  isFiets: boolean;
  properties?: { name: string; value: string }[];
  defaultItems?: string[];
}

type OrderDetail = {
  id: string;
  source?: string | null;
  type?: string | null;
  order_nummer?: string | null;
  volledig_adres?: string | null;
  producten?: string | null;
  line_items_json?: string | null;
  producten_nog_niet_bekend?: boolean | null;
  reparatie_betaalwijze?: string | null;
  reparatie_regels_json?: unknown;
  voorrij_bedrag?: number | null;
  bestelling_totaal_prijs?: number | null;
  al_betaald?: number | null;
  te_betalen?: number | null;
  naam?: string | null;
  email?: string | null;
  telefoon_nummer?: string | null;
  moneybird_invoice_id?: string | null;
  geen_garantie?: boolean | null;
  achtergrondverhaal?: string | null;
  gekoppeld_ophalen_order_id?: string | null;
  ophalen_meegenomen_json?: unknown;
};

type ReparatieDraftRegel = {
  key: string;
  mode: "standaard" | "custom";
  standaard_id?: string;
  naam?: string;
  onderdeel_naam: string;
  onderdeel_prijs_incl: string;
  shopify_product_id?: number | null;
  shopify_variant_id?: number | null;
  arbeid_uren: string;
  onderdelen?: ReparatieOnderdeel[];
};

function mkRegelKey() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function emptyReparatieRegel(): ReparatieDraftRegel {
  return {
    key: mkRegelKey(),
    mode: "custom",
    onderdeel_naam: "",
    onderdeel_prijs_incl: "",
    arbeid_uren: "1",
  };
}

function draftRegelsToApiPayload(regels: ReparatieDraftRegel[]) {
  const out: Array<{
    kind: "custom";
    naam: string;
    onderdeel_naam: string;
    onderdeel_prijs_incl: number;
    shopify_product_id: number | null;
    shopify_variant_id: number | null;
    arbeid_uren: number;
  }> = [];

  for (const r of regels) {
    if (r.mode === "standaard") {
      const onderdelen =
        r.onderdelen && r.onderdelen.length > 0
          ? r.onderdelen
          : r.onderdeel_naam.trim()
            ? [
                {
                  naam: r.onderdeel_naam.trim(),
                  prijs_incl:
                    parseFloat(r.onderdeel_prijs_incl.replace(",", ".")) || 0,
                  shopify_product_id: r.shopify_product_id ?? null,
                  shopify_variant_id: r.shopify_variant_id ?? null,
                },
              ]
            : [];
      for (const o of onderdelen) {
        out.push({
          kind: "custom",
          naam: r.naam || o.naam || "Reparatie",
          onderdeel_naam: o.naam,
          onderdeel_prijs_incl: Number(o.prijs_incl) || 0,
          shopify_product_id: o.shopify_product_id ?? null,
          shopify_variant_id: o.shopify_variant_id ?? null,
          arbeid_uren: 0,
        });
      }
      const uren = parseFloat(r.arbeid_uren.replace(",", ".")) || 0;
      if (uren > 0) {
        out.push({
          kind: "custom",
          naam: r.naam || "Reparatie",
          onderdeel_naam: "",
          onderdeel_prijs_incl: 0,
          shopify_product_id: null,
          shopify_variant_id: null,
          arbeid_uren: uren,
        });
      }
      continue;
    }

    out.push({
      kind: "custom",
      naam: r.onderdeel_naam || r.naam || "Reparatie",
      onderdeel_naam: r.onderdeel_naam,
      onderdeel_prijs_incl:
        parseFloat(r.onderdeel_prijs_incl.replace(",", ".")) || 0,
      shopify_product_id: r.shopify_product_id ?? null,
      shopify_variant_id: r.shopify_variant_id ?? null,
      arbeid_uren: parseFloat(r.arbeid_uren.replace(",", ".")) || 0,
    });
  }

  return out;
}

function shouldIgnoreAfrondenChecklistItem(label: string): boolean {
  const n = label.trim().toLowerCase();
  if (!n) return true;
  // Alleen echte producten; geen levering/montage labels
  if (n === "volledig rijklaar") return true;
  if (n === "rijklaar") return true;
  if (n === "in doos") return true;
  return false;
}

function parseChecklist(
  order: OrderDetail,
  rules: ProductDefaultItemsRulesV2
): Array<{ label: string; count: number }> {
  const counts = new Map<string, number>();
  const add = (s: string) => {
    const key = s.trim();
    if (!key) return;
    if (shouldIgnoreAfrondenChecklistItem(key)) return;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };

  const raw = order.line_items_json;
  if (raw) {
    try {
      const items = JSON.parse(raw) as LineItemFromJson[];
      for (const item of items) {
        if (item.isFiets) {
          add(item.name);
          // Herbereken live vanuit actuele rules i.p.v. opgeslagen defaultItems
          const computed = getDefaultItemsForFiets(item.name, item.properties ?? [], rules);
          for (const d of computed) add(d);
        } else {
          add(item.name);
        }
      }
    } catch {
      // fall through to producten text
    }
  }

  if (counts.size === 0 && order.producten) {
    // Fallback: newline-separated producten
    for (const line of String(order.producten).split("\n")) add(line);
  }

  return Array.from(counts.entries())
    .sort(([a], [b]) => a.localeCompare(b, "nl"))
    .map(([label, count]) => ({ label, count }));
}

export default function AfrondenVragenlijstPage({
  params,
}: {
  params: { orderId: string };
}) {
  const router = useRouter();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [productRules, setProductRules] = useState<ProductDefaultItemsRulesV2>(DEFAULT_PRODUCT_RULES_V2);

  useEffect(() => {
    fetch(`/api/product-rules?t=${Date.now()}`, { cache: "no-store" })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        if (d?.rules) setProductRules(normalizeProductDefaultItemsRules(d.rules));
      })
      .catch(() => {});
  }, []);

  const BEZORGER_OPTIES = ["Tristan", "Eef", "Silas", "Joe", "Hugo"] as const;
  const [bezorgerKeuze, setBezorgerKeuze] = useState<string>("");
  const [bezorgerAnders, setBezorgerAnders] = useState("");
  const bezorgerNaam =
    bezorgerKeuze === "Anders" ? bezorgerAnders.trim() : bezorgerKeuze;
  const [betaalOptie, setBetaalOptie] = useState<PaymentOption | "">("");
  const [betaalAnders, setBetaalAnders] = useState("");
  const [betaalBedrag, setBetaalBedrag] = useState<string>("");
  const [serienummer, setSerienummer] = useState<string>("");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [reparatieRegels, setReparatieRegels] = useState<ReparatieDraftRegel[]>([]);
  const [reparatieRegelsLoaded, setReparatieRegelsLoaded] = useState(false);
  const [convertToOphalen, setConvertToOphalen] = useState(false);
  const [convertToReparatieDeur, setConvertToReparatieDeur] = useState(false);
  const [reparatieFactuur, setReparatieFactuur] = useState<"factuur" | "contant" | "">(
    ""
  );
  const [standaard, setStandaard] = useState<ReparatieStandaardItem[]>([]);
  const [standaardLoading, setStandaardLoading] = useState(false);
  const [showAchtergrondToevoegen, setShowAchtergrondToevoegen] = useState(false);
  const [achtergrondToevoeging, setAchtergrondToevoeging] = useState("");
  const [ophalenMeegenomen, setOphalenMeegenomen] = useState<
    Partial<Record<OphaalMeegenomenItemId, OphaalMeegenomenAntwoord>>
  >({});
  const [ophalenMeegenomenAantal, setOphalenMeegenomenAantal] = useState<
    Partial<Record<OphaalMeegenomenItemId, OphaalMeegenomenAantal>>
  >({});
  const [meegenomenTerug, setMeegenomenTerug] = useState<Record<string, boolean>>(
    {}
  );
  const [meegenomenVanOphaal, setMeegenomenVanOphaal] = useState<
    OphaalMeegenomenEntry[]
  >([]);

  const isReparatieDeur = order?.type === "reparatie_deur";
  const isReparatieOphalen = order?.type === "reparatie_ophalen";
  const isReparatieTerugbrengen = order?.type === "reparatie_terugbrengen";
  const goesToOphaalWachtkamer =
    (isReparatieOphalen && !convertToReparatieDeur) || convertToOphalen;
  /** Zelfde producten/factuur-UI als reparatie aan huis (aanmaken / afronden). */
  const showReparatieFactuurForm =
    (isReparatieDeur && !convertToOphalen) ||
    (isReparatieOphalen && convertToReparatieDeur);
  const isReparatieOrder =
    String(order?.source ?? "").toLowerCase() === "reparatie" ||
    String(order?.type ?? "").startsWith("reparatie_");
  const productenNogNietBekend = Boolean(order?.producten_nog_niet_bekend);

  const fetchOrder = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${params.orderId}?t=${Date.now()}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Ophalen mislukt");
      setOrder(data.order as OrderDetail);
      setReparatieRegelsLoaded(false);
    } catch (e) {
      setOrder(null);
      setError(e instanceof Error ? e.message : "Ophalen mislukt");
    } finally {
      setLoading(false);
    }
  }, [params.orderId]);

  useEffect(() => {
    fetchOrder();
  }, [fetchOrder]);

  // Meegenomen items voor terugbreng-afronden (van order of gekoppelde ophaal).
  useEffect(() => {
    if (!order || !isReparatieTerugbrengen) {
      setMeegenomenVanOphaal([]);
      return;
    }
    let cancelled = false;
    const local = parseOphalenMeegenomenJson(order.ophalen_meegenomen_json);
    if (local.length > 0) {
      setMeegenomenVanOphaal(local);
      return;
    }
    const gekoppeld = String(order.gekoppeld_ophalen_order_id ?? "").trim();
    if (!gekoppeld) {
      setMeegenomenVanOphaal([]);
      return;
    }
    fetch(`/api/orders/${gekoppeld}?t=${Date.now()}`, { cache: "no-store" })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        if (cancelled) return;
        setMeegenomenVanOphaal(
          parseOphalenMeegenomenJson(d?.order?.ophalen_meegenomen_json)
        );
      })
      .catch(() => {
        if (!cancelled) setMeegenomenVanOphaal([]);
      });
    return () => {
      cancelled = true;
    };
  }, [order, isReparatieTerugbrengen]);

  useEffect(() => {
    setMeegenomenTerug({});
  }, [meegenomenVanOphaal]);

  const loadStandaard = useCallback(async () => {
    setStandaardLoading(true);
    try {
      const res = await fetch(`/api/reparaties/prijslijst?t=${Date.now()}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) setStandaard(Array.isArray(data.items) ? data.items : []);
    } catch {
      /* negeren — custom regels blijven mogelijk */
    } finally {
      setStandaardLoading(false);
    }
  }, []);

  useEffect(() => {
    if (showReparatieFactuurForm || isReparatieDeur || isReparatieOphalen) {
      void loadStandaard();
    }
  }, [showReparatieFactuurForm, isReparatieDeur, isReparatieOphalen, loadStandaard]);

  // Prefill factuurkeuze vanuit de order (deur) of default factuur bij ophaal→deur.
  useEffect(() => {
    if (!order) return;
    if (order.type === "reparatie_deur") {
      setReparatieFactuur(
        order.reparatie_betaalwijze === "contant" ? "contant" : "factuur"
      );
      return;
    }
    if (order.type === "reparatie_ophalen" && convertToReparatieDeur) {
      setReparatieFactuur((prev) => prev || "factuur");
    }
  }, [order?.id, order?.type, order?.reparatie_betaalwijze, convertToReparatieDeur]);

  // Prefill "Bedrag" met nog te betalen (voorkomt handmatig alleen fietsprijs invullen).
  useEffect(() => {
    if (!order) return;
    const te =
      order.te_betalen != null && Number.isFinite(Number(order.te_betalen))
        ? Number(order.te_betalen)
        : order.bestelling_totaal_prijs != null &&
            Number.isFinite(Number(order.bestelling_totaal_prijs))
          ? Number(order.bestelling_totaal_prijs)
          : null;
    if (te == null || te < 0.01) return;
    setBetaalBedrag((prev) => (prev.trim() ? prev : String(Math.round(te * 100) / 100)));
  }, [order?.id, order?.te_betalen, order?.bestelling_totaal_prijs]);

  // Prefill producten/arbeid voor reparatie aan huis (of na omzetting vanaf ophalen).
  useEffect(() => {
    if (!order || reparatieRegelsLoaded) return;
    if (order.type === "reparatie_deur") {
      if (Boolean(order.producten_nog_niet_bekend)) {
        setReparatieRegels([emptyReparatieRegel()]);
      } else {
        const stored = parseStoredReparatieRegels(order.reparatie_regels_json);
        if (stored.length > 0) {
          setReparatieRegels(
            stored.map((r) => ({
              key: mkRegelKey(),
              mode: "custom" as const,
              naam: r.naam,
              onderdeel_naam: String(r.onderdeel_naam || r.naam || ""),
              onderdeel_prijs_incl:
                r.onderdeel_prijs_incl != null && Number(r.onderdeel_prijs_incl) > 0
                  ? String(r.onderdeel_prijs_incl)
                  : "",
              shopify_product_id: r.shopify_product_id ?? null,
              shopify_variant_id: r.shopify_variant_id ?? null,
              arbeid_uren: String(r.arbeid_uren ?? 0),
            }))
          );
        } else {
          setReparatieRegels([emptyReparatieRegel()]);
        }
      }
      setReparatieRegelsLoaded(true);
      return;
    }
    if (order.type === "reparatie_ophalen" && convertToReparatieDeur) {
      setReparatieRegels([emptyReparatieRegel()]);
      setReparatieRegelsLoaded(true);
    }
  }, [order, reparatieRegelsLoaded, convertToReparatieDeur]);

  // Bij aanvinken ophaal→deur: lege factuurregels klaarzetten.
  useEffect(() => {
    if (!isReparatieOphalen || !convertToReparatieDeur) return;
    setReparatieRegels((prev) => (prev.length > 0 ? prev : [emptyReparatieRegel()]));
    setReparatieRegelsLoaded(true);
  }, [isReparatieOphalen, convertToReparatieDeur]);

  function addStandaardRegel(id: string) {
    const s = standaard.find((i) => i.id === id);
    if (!s) return;
    const onderdelen = normalizeStandaardOnderdelen(s);
    const prijs = onderdelen.reduce((sum, o) => sum + (o.prijs_incl || 0), 0);
    setReparatieRegels((prev) => [
      ...prev.filter(
        (r) =>
          !(
            r.mode === "custom" &&
            !r.onderdeel_naam.trim() &&
            !(parseFloat(r.arbeid_uren.replace(",", ".")) || 0)
          )
      ),
      {
        key: mkRegelKey(),
        mode: "standaard",
        standaard_id: s.id,
        naam: s.naam,
        onderdeel_naam: onderdelen.map((o) => o.naam).join(" + ") || s.naam,
        onderdeel_prijs_incl: String(prijs),
        shopify_product_id: onderdelen[0]?.shopify_product_id ?? null,
        shopify_variant_id: onderdelen[0]?.shopify_variant_id ?? null,
        arbeid_uren: String(s.arbeid_uren),
        onderdelen,
      },
    ]);
  }

  const showProductChecklist =
    Boolean(order) && !showReparatieFactuurForm && !goesToOphaalWachtkamer;
  const checklist = useMemo(
    () => (showProductChecklist && order ? parseChecklist(order, productRules) : []),
    [order, productRules, showProductChecklist]
  );

  // Init checked-state zodra checklist binnen is
  useEffect(() => {
    if (!checklist.length) return;
    setChecked((prev) => {
      const next = { ...prev };
      for (const item of checklist) {
        if (next[item.label] === undefined) next[item.label] = false;
      }
      return next;
    });
  }, [checklist]);

  const isMpOrder =
    order?.source === "mp" || /^#mp/i.test(String(order?.order_nummer ?? "").trim());
  const geenGarantie = Boolean(order?.geen_garantie);

  const allChecked =
    !showProductChecklist || checklist.every((i) => checked[i.label]);
  const ophalenMeegenomenOk =
    !goesToOphaalWachtkamer ||
    OPHAAL_MEEGENOMEN_ITEMS.every((item) => {
      const antw = ophalenMeegenomen[item.id];
      if (antw === "nvt") return true;
      if (antw === "ja") {
        const n = ophalenMeegenomenAantal[item.id];
        return n === 1 || n === 2;
      }
      return false;
    });
  const meegenomenTerugOk =
    !isReparatieTerugbrengen ||
    meegenomenVanOphaal.every((e) => Boolean(meegenomenTerug[e.id]));
  const needsBedrag = betaalOptie === "Factuur betaling aan deur" || betaalOptie === "Contant aan deur";
  const parsedBedrag = parseFloat(betaalBedrag.trim().replace(",", "."));
  const bedragOk = !needsBedrag || (betaalBedrag.trim().length > 0 && !Number.isNaN(parsedBedrag));
  const paymentOk =
    Boolean(betaalOptie) && (betaalOptie !== "Anders" || betaalAnders.trim().length > 0) && bedragOk;
  // Bij geen garantie is serienummer optioneel (geen aankoopbewijs).
  const serienummerOk = !isMpOrder || geenGarantie || serienummer.trim().length > 0;

  const reparatieSubtotaal = useMemo(() => {
    if (!showReparatieFactuurForm) return 0;
    return reparatieRegels.reduce((sum, r) => {
      const prijs = parseFloat(r.onderdeel_prijs_incl.replace(",", ".")) || 0;
      const uren = parseFloat(r.arbeid_uren.replace(",", ".")) || 0;
      return sum + prijs + arbeidPrijsIncl(uren);
    }, 0);
  }, [showReparatieFactuurForm, reparatieRegels]);

  const voorrijBedrag =
    showReparatieFactuurForm && order?.voorrij_bedrag != null
      ? Number(order.voorrij_bedrag)
      : 0;
  const reparatieTotaalInclVoorrij =
    Math.round((reparatieSubtotaal + (Number.isFinite(voorrijBedrag) ? voorrijBedrag : 0)) * 100) /
    100;

  const reparatieProductsOk =
    !showReparatieFactuurForm ||
    reparatieRegels.some((r) => {
      if (r.mode === "standaard") {
        return (
          (r.onderdelen?.length ?? 0) > 0 ||
          r.onderdeel_naam.trim().length > 0 ||
          (parseFloat(r.arbeid_uren.replace(",", ".")) || 0) > 0
        );
      }
      return (
        r.onderdeel_naam.trim() ||
        (parseFloat(r.arbeid_uren.replace(",", ".")) || 0) > 0
      );
    });
  const reparatieFactuurOk = !showReparatieFactuurForm || Boolean(reparatieFactuur);
  const canSubmit =
    bezorgerNaam.trim().length > 0 &&
    paymentOk &&
    allChecked &&
    ophalenMeegenomenOk &&
    meegenomenTerugOk &&
    serienummerOk &&
    reparatieProductsOk &&
    reparatieFactuurOk &&
    !saving;

  const submit = useCallback(async () => {
    if (!order) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/afronden", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: order.id,
          bezorger_naam: bezorgerNaam,
          betaal_optie: betaalOptie,
          betaal_anders: betaalAnders,
          betaal_bedrag: needsBedrag ? parseFloat(betaalBedrag.trim().replace(",", ".")) : undefined,
          serienummer: isMpOrder ? serienummer.trim() : undefined,
          convert_to_ophalen: isReparatieDeur ? convertToOphalen : undefined,
          convert_to_reparatie_deur: isReparatieOphalen
            ? convertToReparatieDeur
            : undefined,
          reparatie_betaalwijze: showReparatieFactuurForm
            ? reparatieFactuur
            : undefined,
          reparatie_regels: showReparatieFactuurForm
            ? draftRegelsToApiPayload(reparatieRegels)
            : undefined,
          achtergrondverhaal_toevoeging:
            isReparatieOrder && showAchtergrondToevoegen
              ? achtergrondToevoeging.trim() || undefined
              : undefined,
          ophalen_meegenomen: goesToOphaalWachtkamer
            ? ophalenMeegenomen
            : undefined,
          ophalen_meegenomen_aantal: goesToOphaalWachtkamer
            ? ophalenMeegenomenAantal
            : undefined,
          ophalen_meegenomen_teruggegeven:
            isReparatieTerugbrengen && meegenomenVanOphaal.length > 0
              ? meegenomenVanOphaal
                  .filter((e) => meegenomenTerug[e.id])
                  .map((e) => e.id)
              : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error ?? "Afronden mislukt");
      if (data?.whatsapp?.ok === false) {
        throw new Error(`Order afgerond, maar WhatsApp mislukt: ${data?.whatsapp?.error ?? "onbekende fout"}`);
      }
      if (data?.aankoopbewijsError) {
        throw new Error(`Order afgerond, maar aankoopbewijs versturen mislukt: ${data.aankoopbewijsError}`);
      }

      console.log("[afronden] API response debug:", data?.debug);
      if (data?.nextStatus === "opgehaald") {
        window.location.href = "/reparaties/ophaal-orders";
      } else {
        window.location.href = "/bezorgplanner/planning";
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Afronden mislukt");
    } finally {
      setSaving(false);
    }
  }, [
    order,
    bezorgerNaam,
    betaalOptie,
    betaalAnders,
    betaalBedrag,
    serienummer,
    isMpOrder,
    needsBedrag,
    isReparatieDeur,
    isReparatieOphalen,
    convertToOphalen,
    convertToReparatieDeur,
    showReparatieFactuurForm,
    reparatieFactuur,
    reparatieRegels,
    isReparatieOrder,
    showAchtergrondToevoegen,
    achtergrondToevoeging,
    goesToOphaalWachtkamer,
    ophalenMeegenomen,
    ophalenMeegenomenAantal,
    isReparatieTerugbrengen,
    meegenomenVanOphaal,
    meegenomenTerug,
  ]);

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">
        <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-12">
          <div className="mb-6 flex items-center gap-4">
            <Link
              href="/bezorgplanner/planning"
              className="text-koopje-black/60 transition hover:text-koopje-black"
              aria-label="Terug naar Planning"
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </Link>
            <h1 className="text-xl font-semibold text-koopje-black sm:text-2xl">
              Order afronden
            </h1>
          </div>

          {loading ? (
            <p className="text-sm text-koopje-black/60">Laden…</p>
          ) : !order ? (
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error ?? "Order niet gevonden."}
            </div>
          ) : (
            <div className="space-y-6">
              <p className="text-koopje-black/80">
                Je handelt nu de order af voor{" "}
                <span className="font-semibold text-koopje-black">
                  {order.volledig_adres || "onbekend adres"}
                </span>
              </p>

              {goesToOphaalWachtkamer && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  Na afronden verdwijnt deze ophaalrit uit de planning en komt hij
                  onder <span className="font-semibold">Ophaal orders</span>{" "}
                  (niet bij afgeronde/bezorgde orders).
                </div>
              )}

              {error && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                  {error}
                </div>
              )}

              {(isReparatieDeur || isReparatieOphalen) && (
                <div
                  className={`rounded-2xl border p-5 shadow-sm ${
                    productenNogNietBekend && showReparatieFactuurForm
                      ? "border-amber-200 bg-amber-50"
                      : "border-stone-200 bg-white"
                  }`}
                >
                  {isReparatieDeur && (
                    <label className="mb-4 flex cursor-pointer items-start gap-3 rounded-xl border border-stone-200 bg-white px-3 py-3 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-koopje-orange"
                        checked={convertToOphalen}
                        onChange={(e) => setConvertToOphalen(e.target.checked)}
                      />
                      <span>
                        <span className="font-semibold text-koopje-black">
                          Omzetten naar ophalen-order
                        </span>
                        <span className="mt-0.5 block text-xs text-koopje-black/60">
                          Geen reparatie uitgevoerd — bike opgehaald. Gaat naar
                          Ophaal orders (niet naar afgeronde orders). Conceptfactuur
                          {order.reparatie_betaalwijze === "contant"
                            ? " (n.v.t. bij contant)"
                            : " wordt verwijderd uit Moneybird"}
                          .
                        </span>
                      </span>
                    </label>
                  )}

                  {isReparatieOphalen && (
                    <label
                      className={`flex cursor-pointer items-start gap-3 rounded-xl border border-stone-200 bg-white px-3 py-3 text-sm ${
                        convertToReparatieDeur ? "mb-4" : ""
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-koopje-orange"
                        checked={convertToReparatieDeur}
                        onChange={(e) =>
                          setConvertToReparatieDeur(e.target.checked)
                        }
                      />
                      <span>
                        <span className="font-semibold text-koopje-black">
                          Toch aan huis gerepareerd
                        </span>
                        <span className="mt-0.5 block text-xs text-koopje-black/60">
                          Omzetten naar reparatie aan huis: producten/arbeid
                          toevoegen (zelfde factuurvorm) en afronden als gewone
                          deur-reparatie — niet naar Ophaal orders.
                        </span>
                      </span>
                    </label>
                  )}

                  {showReparatieFactuurForm && (
                    <>
                      <div className="mb-4">
                        <p className="mb-2 text-sm font-semibold text-koopje-black">
                          Factuur
                        </p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {(
                            [
                              ["factuur", "Factuur versturen"],
                              ["contant", "Geen factuur"],
                            ] as const
                          ).map(([value, label]) => (
                            <label
                              key={value}
                              className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-sm ${
                                reparatieFactuur === value
                                  ? "border-koopje-orange bg-koopje-orange-light/60 text-koopje-black"
                                  : "border-stone-200 bg-white text-koopje-black/80 hover:bg-stone-50"
                              }`}
                            >
                              <input
                                type="radio"
                                name="reparatie-factuur"
                                className="accent-koopje-orange"
                                checked={reparatieFactuur === value}
                                onChange={() => setReparatieFactuur(value)}
                              />
                              <span>
                                <span className="font-medium">{label}</span>
                                <span className="mt-0.5 block text-xs text-koopje-black/55">
                                  {value === "factuur"
                                    ? "Conceptfactuur bijwerken en versturen"
                                    : "Conceptfactuur (indien aanwezig) verwijderen"}
                                </span>
                              </span>
                            </label>
                          ))}
                        </div>
                      </div>

                      <p className="mb-2 text-sm font-semibold text-koopje-black">
                        {productenNogNietBekend
                          ? "Vrije tekst — vul nu in wat er is gedaan"
                          : "Producten en arbeid controleren"}
                      </p>
                      <p className="mb-3 text-xs text-koopje-black/60">
                        {productenNogNietBekend
                          ? `Onderdelen via Shopify (21% BTW, geen fatbikes). Arbeid: uren × €${ARBEID_UUR_PRIJS_INCL} incl. 9%.`
                          : "Pas regels aan of verwijder ze indien nodig. Wijzigingen worden vóór verzending op de factuur gezet."}
                      </p>

                      <div className="mb-3 flex flex-wrap items-center gap-2">
                        <select
                          key={`standaard-${standaard.map((s) => s.id).join("-") || "leeg"}`}
                          className="rounded-lg border border-koopje-black/20 bg-white px-2 py-1.5 text-sm"
                          defaultValue=""
                          disabled={standaardLoading || standaard.length === 0}
                          onChange={(e) => {
                            if (e.target.value) {
                              addStandaardRegel(e.target.value);
                              e.target.value = "";
                            }
                          }}
                        >
                          <option value="">
                            {standaardLoading
                              ? "Standaardreparaties laden…"
                              : standaard.length === 0
                                ? "Geen standaardreparaties"
                                : "+ Standaardreparatie…"}
                          </option>
                          {standaard.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.naam}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="rounded-lg border border-koopje-black/20 bg-white px-3 py-1.5 text-sm"
                          onClick={() =>
                            setReparatieRegels((prev) => [
                              ...prev,
                              emptyReparatieRegel(),
                            ])
                          }
                        >
                          + Eigen regel (Shopify + uren)
                        </button>
                      </div>

                      <div className="space-y-3">
                        {reparatieRegels.map((r) => (
                          <div
                            key={r.key}
                            className="rounded-lg border border-stone-200 bg-white p-3"
                          >
                            {r.mode === "standaard" ? (
                              <p className="text-sm">
                                <strong>{r.naam}</strong>
                                <span className="text-koopje-black/50">
                                  {" "}
                                  · {r.onderdeel_naam || "onderdelen"} (€
                                  {r.onderdeel_prijs_incl}) · {r.arbeid_uren} u (€
                                  {arbeidPrijsIncl(
                                    parseFloat(r.arbeid_uren.replace(",", ".")) || 0
                                  ).toFixed(2)}
                                  )
                                </span>
                              </p>
                            ) : (
                              <>
                                <ProductAutocomplete
                                  label="Onderdeel"
                                  value={r.onderdeel_naam}
                                  searchSource="shopify"
                                  productKind="extra"
                                  onChange={(title, prijs, meta) => {
                                    setReparatieRegels((prev) =>
                                      prev.map((x) =>
                                        x.key === r.key
                                          ? {
                                              ...x,
                                              onderdeel_naam: title,
                                              onderdeel_prijs_incl:
                                                prijs ?? x.onderdeel_prijs_incl,
                                              shopify_product_id:
                                                meta?.shopify_product_id ?? null,
                                              shopify_variant_id:
                                                meta?.shopify_variant_id ?? null,
                                            }
                                          : x
                                      )
                                    );
                                  }}
                                />
                                <label className="mt-2 block text-xs">
                                  Prijs onderdeel incl.
                                  <input
                                    className="mt-0.5 w-full rounded border px-2 py-1.5 text-sm"
                                    value={r.onderdeel_prijs_incl}
                                    onChange={(e) =>
                                      setReparatieRegels((prev) =>
                                        prev.map((x) =>
                                          x.key === r.key
                                            ? {
                                                ...x,
                                                onderdeel_prijs_incl: e.target.value,
                                              }
                                            : x
                                        )
                                      )
                                    }
                                  />
                                </label>
                                <div className="mt-2">
                                  <ArbeidUrenInput
                                    compact
                                    uren={r.arbeid_uren}
                                    onUrenChange={(u) =>
                                      setReparatieRegels((prev) =>
                                        prev.map((x) =>
                                          x.key === r.key
                                            ? { ...x, arbeid_uren: u }
                                            : x
                                        )
                                      )
                                    }
                                  />
                                </div>
                              </>
                            )}
                            <button
                              type="button"
                              className="mt-2 text-xs text-red-600"
                              onClick={() =>
                                setReparatieRegels((prev) =>
                                  prev.filter((x) => x.key !== r.key)
                                )
                              }
                            >
                              Verwijderen
                            </button>
                          </div>
                        ))}
                      </div>

                      <div className="mt-4 rounded-xl border border-koopje-orange/25 bg-koopje-orange-light/40 px-3 py-3 text-sm text-koopje-black">
                        <div className="flex justify-between gap-3">
                          <span>Producten / arbeid</span>
                          <span className="font-medium">
                            €{reparatieSubtotaal.toFixed(2)}
                          </span>
                        </div>
                        <div className="mt-1 flex justify-between gap-3 text-koopje-black/70">
                          <span>Voorrijkosten</span>
                          <span>
                            €
                            {(Number.isFinite(voorrijBedrag) ? voorrijBedrag : 0).toFixed(
                              2
                            )}
                          </span>
                        </div>
                        <div className="mt-2 flex justify-between gap-3 border-t border-koopje-orange/20 pt-2 font-semibold">
                          <span>Totaal incl. voorrij</span>
                          <span>€{reparatieTotaalInclVoorrij.toFixed(2)}</span>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                <p className="mb-3 text-sm font-semibold text-koopje-black">Naam bezorger</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {([...BEZORGER_OPTIES, "Anders"] as string[]).map((opt) => (
                    <label
                      key={opt}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-sm ${
                        bezorgerKeuze === opt
                          ? "border-koopje-orange bg-koopje-orange-light/60 text-koopje-black"
                          : "border-stone-200 bg-white text-koopje-black/80 hover:bg-stone-50"
                      }`}
                    >
                      <input
                        type="radio"
                        name="bezorger"
                        className="accent-koopje-orange"
                        checked={bezorgerKeuze === opt}
                        onChange={() => setBezorgerKeuze(opt)}
                      />
                      {opt}
                    </label>
                  ))}
                </div>
                {bezorgerKeuze === "Anders" && (
                  <input
                    value={bezorgerAnders}
                    onChange={(e) => setBezorgerAnders(e.target.value)}
                    className="mt-3 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm text-koopje-black outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
                    placeholder="Naam bezorger"
                    autoFocus
                  />
                )}
              </div>

              <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                <p className="mb-3 text-sm font-semibold text-koopje-black">
                  Hoe is er betaald?
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      "Was al betaald",
                      "Factuur betaling aan deur",
                      "Contant aan deur",
                      "Opgehaald",
                      "Garantie",
                      "Anders",
                    ] as const
                  ).map((opt) => (
                    <label
                      key={opt}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-sm ${
                        betaalOptie === opt
                          ? "border-koopje-orange bg-koopje-orange-light/60 text-koopje-black"
                          : "border-stone-200 bg-white text-koopje-black/80 hover:bg-stone-50"
                      }`}
                    >
                      <input
                        type="radio"
                        name="betaaloptie"
                        className="accent-koopje-orange"
                        checked={betaalOptie === opt}
                        onChange={() => setBetaalOptie(opt)}
                      />
                      {opt}
                    </label>
                  ))}
                </div>
                {betaalOptie === "Anders" && (
                  <div className="mt-3">
                    <label className="mb-2 block text-sm font-semibold text-koopje-black">
                      Anders, namelijk
                    </label>
                    <input
                      value={betaalAnders}
                      onChange={(e) => setBetaalAnders(e.target.value)}
                      className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm text-koopje-black outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
                      placeholder="Typ hier…"
                    />
                  </div>
                )}

                {needsBedrag && (
                  <div className="mt-3">
                    <label className="mb-2 block text-sm font-semibold text-koopje-black">
                      Bedrag
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={betaalBedrag}
                      onChange={(e) => setBetaalBedrag(e.target.value)}
                      className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm text-koopje-black outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
                      placeholder="Bijv. 850 of 849,95"
                    />
                    {order.te_betalen != null && Number(order.te_betalen) >= 0.01 && (
                      <p className="mt-1 text-xs text-stone-500">
                        Nog te betalen volgens order: €
                        {Number(order.te_betalen).toFixed(2)}
                        {order.bestelling_totaal_prijs != null
                          ? ` (totaal €${Number(order.bestelling_totaal_prijs).toFixed(2)})`
                          : ""}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {isMpOrder && geenGarantie && (
                <div className="rounded-2xl border border-stone-200 bg-stone-50 p-5 shadow-sm">
                  <p className="text-sm font-semibold text-koopje-black">Geen garantie</p>
                  <p className="mt-1 text-xs text-koopje-black/60">
                    Deze order heeft geen garantie — er wordt geen aankoopbewijs naar de klant gestuurd.
                  </p>
                </div>
              )}

              {isMpOrder && !geenGarantie && (
                <div className="rounded-2xl border border-koopje-orange/30 bg-koopje-orange-light/20 p-5 shadow-sm">
                  <p className="mb-1 text-sm font-semibold text-koopje-black">Serienummer fiets</p>
                  <p className="mb-3 text-xs text-koopje-black/60">
                    Het aankoopbewijs wordt na afronden verstuurd met dit serienummer.
                    Vul <strong>in doos</strong> in als de fiets nog gemonteerd moet worden.
                  </p>
                  <input
                    type="text"
                    value={serienummer}
                    onChange={(e) => setSerienummer(e.target.value)}
                    placeholder="bijv. SN123456789 of in doos"
                    className="w-full rounded-xl border border-koopje-black/20 px-3 py-2.5 text-sm text-koopje-black placeholder:text-koopje-black/30 outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
                  />
                </div>
              )}

              {isReparatieOrder && (
                <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                  <p className="mb-2 text-sm font-semibold text-koopje-black">
                    Achtergrondverhaal
                  </p>
                  {String(order.achtergrondverhaal ?? "").trim() ? (
                    <p className="whitespace-pre-wrap rounded-xl bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/80">
                      {order.achtergrondverhaal}
                    </p>
                  ) : (
                    <p className="text-sm text-koopje-black/50">
                      Nog geen achtergrondverhaal vastgelegd.
                    </p>
                  )}
                  {!showAchtergrondToevoegen ? (
                    <button
                      type="button"
                      onClick={() => setShowAchtergrondToevoegen(true)}
                      className="mt-3 rounded-full border border-koopje-black/15 px-3 py-1.5 text-sm text-koopje-black transition hover:bg-stone-50"
                    >
                      Voeg info toe
                    </button>
                  ) : (
                    <div className="mt-3 space-y-2">
                      <textarea
                        className="w-full rounded-xl border border-koopje-black/20 px-3 py-2.5 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
                        rows={4}
                        value={achtergrondToevoeging}
                        onChange={(e) => setAchtergrondToevoeging(e.target.value)}
                        placeholder="Extra info die bij afronden duidelijk is geworden…"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setShowAchtergrondToevoegen(false);
                          setAchtergrondToevoeging("");
                        }}
                        className="text-xs text-koopje-black/50 underline-offset-2 hover:underline"
                      >
                        Annuleren
                      </button>
                    </div>
                  )}
                  <p className="mt-2 text-xs text-koopje-black/45">
                    Optioneel — je mag ook afronden zonder iets toe te voegen.
                  </p>
                </div>
              )}

              {goesToOphaalWachtkamer && (
                <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                  <p className="mb-1 text-sm font-semibold text-koopje-black">
                    Meegenomen bij ophalen?
                  </p>
                  <p className="mb-3 text-xs text-koopje-black/55">
                    Per item: Ja (mee) of Niet van toepassing. Bij Ja kies je
                    hoeveel er meegenomen zijn. Alleen “Ja” wordt later weer
                    afgevinkt bij teruggeven.
                  </p>
                  <div className="space-y-3">
                    {OPHAAL_MEEGENOMEN_ITEMS.map((item) => {
                      const isJa = ophalenMeegenomen[item.id] === "ja";
                      const aantalOpties = ophaalMeegenomenAantalOpties(item.id);
                      return (
                        <div
                          key={item.id}
                          className="rounded-xl border border-stone-200 px-3 py-2"
                        >
                          <p className="mb-2 text-sm text-koopje-black">
                            {item.label}
                          </p>
                          <div className="flex flex-wrap gap-4 text-sm">
                            <label className="inline-flex items-center gap-2">
                              <input
                                type="radio"
                                name={`ophalen-mee-${item.id}`}
                                checked={isJa}
                                onChange={() =>
                                  setOphalenMeegenomen((prev) => ({
                                    ...prev,
                                    [item.id]: "ja",
                                  }))
                                }
                              />
                              Ja
                            </label>
                            <label className="inline-flex items-center gap-2">
                              <input
                                type="radio"
                                name={`ophalen-mee-${item.id}`}
                                checked={ophalenMeegenomen[item.id] === "nvt"}
                                onChange={() => {
                                  setOphalenMeegenomen((prev) => ({
                                    ...prev,
                                    [item.id]: "nvt",
                                  }));
                                  setOphalenMeegenomenAantal((prev) => {
                                    const next = { ...prev };
                                    delete next[item.id];
                                    return next;
                                  });
                                }}
                              />
                              Niet van toepassing
                            </label>
                          </div>
                          {isJa && (
                            <div className="mt-2 flex flex-wrap gap-4 border-t border-stone-100 pt-2 text-sm">
                              {aantalOpties.map((opt) => (
                                <label
                                  key={opt.value}
                                  className="inline-flex items-center gap-2"
                                >
                                  <input
                                    type="radio"
                                    name={`ophalen-mee-aantal-${item.id}`}
                                    checked={
                                      ophalenMeegenomenAantal[item.id] ===
                                      opt.value
                                    }
                                    onChange={() =>
                                      setOphalenMeegenomenAantal((prev) => ({
                                        ...prev,
                                        [item.id]: opt.value,
                                      }))
                                    }
                                  />
                                  {opt.label}
                                </label>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {isReparatieTerugbrengen && meegenomenVanOphaal.length > 0 && (
                <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                  <p className="mb-1 text-sm font-semibold text-koopje-black">
                    Teruggegeven aan de klant?
                  </p>
                  <p className="mb-3 text-xs text-koopje-black/55">
                    Bij ophalen meegegeven — vink af dat het weer is
                    teruggegeven.
                  </p>
                  <div className="space-y-2">
                    {meegenomenVanOphaal.map((entry) => {
                      const label = ophaalMeegenomenEntryLabel(entry);
                      return (
                        <label
                          key={entry.id}
                          className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2 text-sm ${
                            meegenomenTerug[entry.id]
                              ? "border-green-200 bg-green-50"
                              : "border-stone-200 bg-white hover:bg-stone-50"
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 accent-koopje-orange"
                            checked={Boolean(meegenomenTerug[entry.id])}
                            onChange={(e) =>
                              setMeegenomenTerug((prev) => ({
                                ...prev,
                                [entry.id]: e.target.checked,
                              }))
                            }
                          />
                          <span className="text-koopje-black">{label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {showProductChecklist && (
                <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
                  <p className="mb-3 text-sm font-semibold text-koopje-black">
                    Alles meegegeven?
                  </p>
                  {checklist.length === 0 ? (
                    <p className="text-sm text-koopje-black/60">
                      Geen producten gevonden voor deze order.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {checklist.map((item) => (
                        <label
                          key={item.label}
                          className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2 text-sm ${
                            checked[item.label]
                              ? "border-green-200 bg-green-50"
                              : "border-stone-200 bg-white hover:bg-stone-50"
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 accent-koopje-orange"
                            checked={Boolean(checked[item.label])}
                            onChange={(e) =>
                              setChecked((prev) => ({
                                ...prev,
                                [item.label]: e.target.checked,
                              }))
                            }
                          />
                          <div className="flex flex-1 items-start justify-between gap-3">
                            <span className="text-koopje-black">{item.label}</span>
                            {item.count > 1 && (
                              <span className="shrink-0 rounded-full bg-koopje-orange-light px-2 py-0.5 text-xs font-semibold text-koopje-orange">
                                {item.count}×
                              </span>
                            )}
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={submit}
                disabled={!canSubmit}
                className="w-full rounded-2xl bg-koopje-orange px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-koopje-orange/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving
                  ? "Afronden…"
                  : goesToOphaalWachtkamer
                    ? "Afronden → Ophaal orders"
                    : "Order afronden"}
              </button>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
