"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import AdresAutocomplete from "@/components/AdresAutocomplete";
import Header from "@/components/Header";
import OrderMedewerkerPicker from "@/components/OrderMedewerkerPicker";
import ProductAutocomplete from "@/components/ProductAutocomplete";
import ReparatieAanmakenForm from "@/components/ReparatieAanmakenForm";
import GarantieFields, {
  GarantieStatusOnly,
} from "@/components/GarantieFields";
import VerzekeringFields, {
  VerzekeringSplitPreview,
  emptyVerzekering,
  verzekeringFromOrder,
  verzekeringToPatch,
  type VerzekeringValues,
} from "@/components/VerzekeringFields";
import WinkelReparatieFactuurModal from "@/components/WinkelReparatieFactuurModal";
import { splitVolledigAdres, type AdresVelden } from "@/lib/adres-fields";
import { formatKlantOrderPrijs } from "@/lib/klant-orderhistorie-shared";
import {
  applyDraftOnderdeelGarantie,
  orderHasGarantieClaim,
  orderHasVerzekeringClaim,
  parseGarantieStatus,
  type GarantieStatus,
} from "@/lib/reparatie-garantie";
import { matchesSearchQuery } from "@/lib/search-match";
import {
  ophaalMeegenomenEntryLabel,
  parseOphalenMeegenomenJson,
  type OphaalMeegenomenEntry,
} from "@/lib/ophalen-meegenomen";
import type { OrderMedewerker } from "@/lib/order-medewerker";
import {
  arbeidPrijsIncl,
  arbeidUrenFromPrijsIncl,
  buildReparatieProductenKolom,
  normalizeStandaardOnderdelen,
  parseStoredReparatieRegels,
  reparatieProductenKolomHead,
  standaardReparatieTotaalIncl,
  type ReparatieBetaalwijze,
  type ReparatieOnderdeel,
  type ReparatieSoort,
  type ReparatieStandaardItem,
} from "@/lib/reparaties";
import {
  TERUGBRENGEN_INTENTIES,
  WINKEL_STATUSES,
  WINKEL_WACHT_REDENEN,
  opgehaaldJaNee,
  winkelStatusLabel,
  winkelWachtRedenLabel,
} from "@/lib/winkelreparaties";
import type {
  OrderType,
  TerugbrengenIntentie,
  WinkelStatus,
  WinkelWachtReden,
} from "@/types/database";

type WinkelOrder = {
  id: string;
  type: string;
  order_nummer: string | null;
  naam: string | null;
  email: string | null;
  telefoon_nummer: string | null;
  volledig_adres: string | null;
  model: string | null;
  producten: string | null;
  line_items_json?: unknown;
  reparatie_regels_json?: unknown;
  bestelling_totaal_prijs: number | string | null;
  achtergrondverhaal?: string | null;
  opmerkingen_klant?: string | null;
  winkel_status?: WinkelStatus | null;
  winkel_wacht_reden?: WinkelWachtReden | null;
  terugbrengen_intentie?: TerugbrengenIntentie | null;
  vergoeding_via_verzekering?: boolean | null;
  via_ons_verzekerd?: boolean | null;
  eigen_risico_pct?: number | string | null;
  eigen_risico_bedrag?: number | string | null;
  klant_heeft_garantie?: string | null;
  garantie_niet_reden?: string | null;
  ophalen_afgehandeld_via?: string | null;
  ophalen_meegenomen_json?: unknown;
  voorrij_bedrag?: number | string | null;
  aangemaakt_door?: string | null;
  opgehaald_door?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

type WinkelafhaalRecent = WinkelOrder & {
  moneybird_estimate_number?: string | null;
  moneybird_invoice_id?: string | null;
  reparatie_betaalwijze?: string | null;
};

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
  verzekering?: boolean;
};

type VervolgStep = "keuze" | "terugbrengen" | "winkelafhaal";

function mkKey() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Zet opgeslagen aanmaak-regels om naar bewerkbare Vervolg-drafts. */
function storedArbeidVerzekering(raw: unknown): boolean {
  const parsed = parseStoredReparatieRegels(raw);
  const withFlag = parsed.find((r) => r.arbeid_onder_verzekering != null);
  if (withFlag) return Boolean(withFlag.arbeid_onder_verzekering);
  return false;
}

function storedToDraft(raw: unknown): DraftRegel[] {
  return parseStoredReparatieRegels(raw).map((r) => {
    const onderGarantie = Boolean(r.onder_garantie);
    const onderVerzekering = Boolean(r.onder_verzekering);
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
      verzekering: onderVerzekering,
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

function patchRegel(
  prev: DraftRegel[],
  key: string,
  patch: Partial<DraftRegel>
): DraftRegel[] {
  return prev.map((x) => (x.key === key ? { ...x, ...patch } : x));
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function meegenomenFromOrder(raw: unknown): OphaalMeegenomenEntry[] {
  if (typeof raw === "string") {
    try {
      return parseOphalenMeegenomenJson(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  return parseOphalenMeegenomenJson(raw);
}

function voorrijString(value: number | string | null | undefined): string {
  const n = asNumber(value);
  return n != null ? n.toFixed(2) : "0";
}

function statusRowClass(status: WinkelStatus | null | undefined): string {
  switch (status) {
    case "wachtend":
      return "bg-orange-300/70";
    case "claim_goedgekeurd":
      return "bg-sky-100";
    case "klaar":
      return "bg-emerald-100";
    default:
      return "bg-white";
  }
}

function intentieLabel(value: TerugbrengenIntentie): string {
  if (value === "ja") return "Ja";
  if (value === "nee") return "Nee";
  return "Nog niet bekend";
}

function apiErrorMessage(
  data: { error?: string },
  status: number,
  fallback: string
): string {
  if (data.error) return data.error;
  if (status === 404) return "Dit vervolg-endpoint is nog niet beschikbaar.";
  return fallback;
}

function ModalShell({
  title,
  subtitle,
  label,
  wide,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  label: string;
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={label}
    >
      <div
        className={`max-h-[90vh] w-full overflow-y-auto rounded-2xl bg-white p-5 shadow-xl ${
          wide ? "max-w-3xl" : "max-w-lg"
        }`}
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-koopje-black">{title}</h2>
            {subtitle ? (
              <p className="text-sm text-koopje-black/55">{subtitle}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-sm text-koopje-black/50 hover:bg-stone-100 hover:text-koopje-black"
          >
            Sluiten
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function NotesPreviewCell({
  achtergrond,
  opmerkingen,
  onOpen,
}: {
  achtergrond: string;
  opmerkingen: string;
  onOpen: () => void;
}) {
  const preview = [achtergrond, opmerkingen].filter((s) => s.trim()).join(" · ");
  return (
    <button
      type="button"
      onClick={onOpen}
      className="block w-full min-w-[14rem] rounded-lg border border-stone-200 bg-white px-2.5 py-2 text-left hover:border-koopje-orange"
    >
      <span className="line-clamp-3 whitespace-pre-wrap text-sm text-koopje-black">
        {preview || "—"}
      </span>
      <span className="mt-1 block text-[10px] text-koopje-orange">
        Open volledig
      </span>
    </button>
  );
}

function NotesDialog({
  order,
  onClose,
  onSaveField,
}: {
  order: WinkelOrder;
  onClose: () => void;
  onSaveField: (
    field: "achtergrondverhaal" | "opmerkingen_klant",
    value: string
  ) => Promise<void>;
}) {
  const [achtergrond, setAchtergrond] = useState(
    String(order.achtergrondverhaal ?? "")
  );
  const [opmerkingen, setOpmerkingen] = useState(
    String(order.opmerkingen_klant ?? "")
  );
  const [saving, setSaving] = useState(false);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const snapshotRef = useRef({
    achtergrond: String(order.achtergrondverhaal ?? ""),
    opmerkingen: String(order.opmerkingen_klant ?? ""),
  });

  useEffect(() => {
    const nextA = String(order.achtergrondverhaal ?? "");
    const nextO = String(order.opmerkingen_klant ?? "");
    setAchtergrond(nextA);
    setOpmerkingen(nextO);
    snapshotRef.current = { achtergrond: nextA, opmerkingen: nextO };
  }, [order.id, order.achtergrondverhaal, order.opmerkingen_klant]);

  async function persist(
    field: "achtergrondverhaal" | "opmerkingen_klant",
    value: string
  ) {
    const key = field === "achtergrondverhaal" ? "achtergrond" : "opmerkingen";
    if (value.trim() === snapshotRef.current[key].trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onSaveField(field, value);
      snapshotRef.current[key] = value;
      setSavedHint("Opgeslagen");
      window.setTimeout(() => setSavedHint(null), 1500);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="Achtergrond & opmerkingen"
      subtitle={order.naam || order.order_nummer || undefined}
      label="Notities"
      wide
      onClose={onClose}
    >
      <div className="space-y-4">
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Achtergrondverhaal</span>
          <textarea
            rows={10}
            value={achtergrond}
            onChange={(e) => setAchtergrond(e.target.value)}
            onBlur={() => void persist("achtergrondverhaal", achtergrond)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Opmerkingen</span>
          <textarea
            rows={8}
            value={opmerkingen}
            onChange={(e) => setOpmerkingen(e.target.value)}
            onBlur={() => void persist("opmerkingen_klant", opmerkingen)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-koopje-black/50">
            Wijzigingen worden automatisch opgeslagen.
          </span>
          {saving ? (
            <span className="text-koopje-black/45">Opslaan…</span>
          ) : savedHint ? (
            <span className="text-green-700">{savedHint}</span>
          ) : null}
        </div>
        {error ? <p className="text-sm text-red-600">{error}</p> : null}
      </div>
    </ModalShell>
  );
}

function StatusDialog({
  order,
  onClose,
  onSave,
}: {
  order: WinkelOrder;
  onClose: () => void;
  onSave: (
    status: WinkelStatus,
    reden: WinkelWachtReden | null
  ) => Promise<void>;
}) {
  const [status, setStatus] = useState<WinkelStatus>(order.winkel_status ?? "nieuw");
  const [reden, setReden] = useState<WinkelWachtReden | "">(
    order.winkel_wacht_reden ?? ""
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (status === "wachtend" && !reden) {
      setError("Kies een wachtreeden.");
      return;
    }
    const wachtReden: WinkelWachtReden | null =
      status === "wachtend" && reden ? reden : null;
    setSaving(true);
    setError(null);
    try {
      await onSave(status, wachtReden);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="Status"
      subtitle={order.naam || order.order_nummer || undefined}
      label="Winkelstatus"
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="space-y-3">
        {WINKEL_STATUSES.map((item) => (
          <label key={item} className="flex items-center gap-2 text-sm text-koopje-black">
            <input
              type="radio"
              name="winkel-status"
              checked={status === item}
              onChange={() => setStatus(item)}
              className="accent-koopje-orange"
            />
            {winkelStatusLabel(item)}
          </label>
        ))}
        {status === "wachtend" && (
          <fieldset className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3">
            <legend className="px-1 text-xs font-medium text-koopje-black">
              Wachtreeden (verplicht)
            </legend>
            {WINKEL_WACHT_REDENEN.map((item) => (
              <label key={item} className="flex items-center gap-2 text-sm text-koopje-black">
                <input
                  type="radio"
                  name="wacht-reden"
                  checked={reden === item}
                  onChange={() => setReden(item)}
                  className="accent-koopje-orange"
                />
                {winkelWachtRedenLabel(item)}
              </label>
            ))}
          </fieldset>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="button"
          disabled={saving}
          onClick={() => void save()}
          className="w-full rounded-xl bg-koopje-orange py-2.5 text-sm font-semibold text-white hover:bg-koopje-orange/90 disabled:opacity-50"
        >
          {saving ? "Opslaan…" : "Status opslaan"}
        </button>
      </div>
    </ModalShell>
  );
}

function GegevensDialog({
  order,
  onClose,
  onSave,
  showAchtergrond = false,
}: {
  order: WinkelOrder;
  onClose: () => void;
  onSave: (fields: Record<string, unknown>) => Promise<void>;
  /** Bij al vervolgde winkelafhaal: achtergrondverhaal in dezelfde popup. */
  showAchtergrond?: boolean;
}) {
  const [naam, setNaam] = useState(order.naam ?? "");
  const [email, setEmail] = useState(order.email ?? "");
  const [telefoon, setTelefoon] = useState(order.telefoon_nummer ?? "");
  const [adres, setAdres] = useState(order.volledig_adres ?? "");
  const [model, setModel] = useState(order.model ?? "");
  const [garantieStatus, setGarantieStatus] = useState<GarantieStatus>(() =>
    parseGarantieStatus(order.klant_heeft_garantie)
  );
  const [garantieNietReden, setGarantieNietReden] = useState(
    String(order.garantie_niet_reden ?? "")
  );
  const [verzekering, setVerzekering] = useState<VerzekeringValues>(() =>
    verzekeringFromOrder(order)
  );
  const [achtergrondverhaal, setAchtergrondverhaal] = useState(
    String(order.achtergrondverhaal ?? "")
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const totaal = asNumber(order.bestelling_totaal_prijs) ?? 0;

  useEffect(() => {
    setGarantieStatus(parseGarantieStatus(order.klant_heeft_garantie));
    setGarantieNietReden(String(order.garantie_niet_reden ?? ""));
    setVerzekering(verzekeringFromOrder(order));
  }, [
    order.klant_heeft_garantie,
    order.garantie_niet_reden,
    order.vergoeding_via_verzekering,
    order.via_ons_verzekerd,
    order.eigen_risico_pct,
    order.eigen_risico_bedrag,
  ]);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await onSave({
        naam: naam.trim() || null,
        email: email.trim() || null,
        telefoon_nummer: telefoon.trim() || null,
        volledig_adres: adres.trim() || null,
        model: model.trim() || null,
        klant_heeft_garantie: garantieStatus,
        garantie_niet_reden:
          garantieStatus === "nee" ? garantieNietReden.trim() || null : null,
        ...(showAchtergrond
          ? { achtergrondverhaal: achtergrondverhaal.trim() || null }
          : {}),
        ...verzekeringToPatch(verzekering, totaal),
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="Gegevens"
      subtitle={order.order_nummer || undefined}
      label="Ordergegevens"
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="space-y-3">
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Naam</span>
          <input
            value={naam}
            onChange={(e) => setNaam(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">E-mail</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Telefoon</span>
          <input
            value={telefoon}
            onChange={(e) => setTelefoon(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Adres</span>
          <textarea
            rows={2}
            value={adres}
            onChange={(e) => setAdres(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <label className="block text-sm">
          <span className="font-medium text-koopje-black">Model</span>
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
          />
        </label>
        <div className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/80">
          <p>
            <span className="text-koopje-black/50">Aangemaakt door:</span>{" "}
            {order.aangemaakt_door?.trim() || "—"}
          </p>
          {order.type === "reparatie_ophalen" ? (
            <p className="mt-1">
              <span className="text-koopje-black/50">Opgehaald door:</span>{" "}
              {order.opgehaald_door?.trim() || "—"}
            </p>
          ) : null}
        </div>
        {showAchtergrond ? (
          <label className="block text-sm">
            <span className="font-medium text-koopje-black">
              Achtergrondverhaal
            </span>
            <textarea
              rows={8}
              value={achtergrondverhaal}
              onChange={(e) => setAchtergrondverhaal(e.target.value)}
              className="mt-1 w-full rounded-xl border border-stone-200 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
            />
          </label>
        ) : null}
        <div className="rounded-xl border border-koopje-black/10 bg-white p-3">
          <GarantieStatusOnly
            status={garantieStatus}
            onStatusChange={(next) => {
              setGarantieStatus(next);
              if (next !== "nee") setGarantieNietReden("");
            }}
            nietReden={garantieNietReden}
            onNietRedenChange={setGarantieNietReden}
          />
          <p className="mt-2 text-xs text-koopje-black/45">
            Per productregel garantie zet je in de productenkolom.
          </p>
        </div>
        <div className="rounded-xl border border-koopje-black/10 bg-white p-3">
          <p className="mb-2 text-sm font-medium text-koopje-black">
            Vergoeding via verzekering
          </p>
          <VerzekeringFields
            value={verzekering}
            onChange={setVerzekering}
            totaal={totaal}
            compact
          />
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="button"
          disabled={saving}
          onClick={() => void save()}
          className="w-full rounded-xl bg-koopje-orange py-2.5 text-sm font-semibold text-white hover:bg-koopje-orange/90 disabled:opacity-50"
        >
          {saving ? "Opslaan…" : "Gegevens opslaan"}
        </button>
      </div>
    </ModalShell>
  );
}

function VervolgModal({
  order,
  standaard,
  onClose,
  onDone,
  initialStep = "keuze",
}: {
  order: WinkelOrder;
  standaard: ReparatieStandaardItem[];
  onClose: () => void;
  onDone: (message: string) => void;
  /** Bijv. "terugbrengen" vanuit Winkelafhaal → Toch terugbrengen. */
  initialStep?: VervolgStep;
}) {
  const [step, setStep] = useState<VervolgStep>(initialStep);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [regels, setRegels] = useState<DraftRegel[]>(() =>
    storedToDraft(order.reparatie_regels_json)
  );
  const [productenKolomTekst, setProductenKolomTekst] = useState("");
  const [achtergrondverhaal, setAchtergrondverhaal] = useState(
    String(order.achtergrondverhaal ?? "")
  );
  const [model, setModel] = useState(String(order.model ?? "").trim());
  const [betaalwijze, setBetaalwijze] = useState<ReparatieBetaalwijze | "">("");
  const [aangemaaktDoor, setAangemaaktDoor] = useState<OrderMedewerker | "">("");
  const [opmerking, setOpmerking] = useState(String(order.opmerkingen_klant ?? ""));
  const [adres, setAdres] = useState<AdresVelden>(() =>
    splitVolledigAdres(order.volledig_adres ?? "")
  );
  const [voorrijOphalen, setVoorrijOphalen] = useState(() =>
    voorrijString(order.voorrij_bedrag)
  );
  const [voorrijTerug, setVoorrijTerug] = useState(() =>
    voorrijString(order.voorrij_bedrag)
  );
  const [arbeidBedragStr, setArbeidBedragStr] = useState("");
  const [arbeidManual, setArbeidManual] = useState(false);
  const [meegenomenItems] = useState(() =>
    meegenomenFromOrder(order.ophalen_meegenomen_json)
  );
  const [meegenomenTerug, setMeegenomenTerug] = useState<Record<string, boolean>>(
    {}
  );
  const [verzekeringState, setVerzekeringState] = useState<VerzekeringValues>(
    () => verzekeringFromOrder(order)
  );
  const [garantieStatus, setGarantieStatus] = useState<GarantieStatus>(() =>
    parseGarantieStatus(order.klant_heeft_garantie)
  );
  const [garantieNietReden, setGarantieNietReden] = useState(
    String(order.garantie_niet_reden ?? "")
  );
  const [arbeidGarantie, setArbeidGarantie] = useState(false);
  const [arbeidPrijsOrig, setArbeidPrijsOrig] = useState<string | null>(null);
  const [arbeidVerzekering, setArbeidVerzekering] = useState(() =>
    storedArbeidVerzekering(order.reparatie_regels_json)
  );

  const factuurSoort: ReparatieSoort =
    step === "winkelafhaal" ? "reparatie_ophalen" : "reparatie_terugbrengen";
  const productenHead = useMemo(
    () => reparatieProductenKolomHead(factuurSoort, model || "…"),
    [factuurSoort, model]
  );

  const autoArbeidBedrag = useMemo(() => {
    const uren = regels.reduce(
      (sum, r) => sum + (parseFloat(r.arbeid_uren.replace(",", ".")) || 0),
      0
    );
    return arbeidPrijsIncl(uren);
  }, [regels]);

  useEffect(() => {
    if (arbeidManual) return;
    setArbeidBedragStr(autoArbeidBedrag > 0 ? autoArbeidBedrag.toFixed(2) : "");
  }, [autoArbeidBedrag, arbeidManual]);

  const arbeidBedragParsed = parseFloat(arbeidBedragStr.replace(",", ".")) || 0;
  const subtotaalRegels = useMemo(() => {
    const producten = regels.reduce((sum, r) => {
      return (
        sum +
        r.onderdelen.reduce(
          (s, o) => s + (parseFloat(o.prijs_incl.replace(",", ".")) || 0),
          0
        )
      );
    }, 0);
    return producten + arbeidBedragParsed;
  }, [regels, arbeidBedragParsed]);

  const voorrijOphalenNum = parseFloat(voorrijOphalen.replace(",", ".")) || 0;
  const voorrijTerugNum = parseFloat(voorrijTerug.replace(",", ".")) || 0;
  const voorrijTotaal =
    step === "terugbrengen" ? voorrijOphalenNum + voorrijTerugNum : voorrijOphalenNum;
  const totaal = subtotaalRegels + voorrijTotaal;
  const verzekeringPatch = verzekeringToPatch(verzekeringState, totaal);
  const eigenRisicoPctNum =
    verzekeringPatch.eigen_risico_pct != null
      ? verzekeringPatch.eigen_risico_pct
      : NaN;
  const showVerzekeringSplit =
    Boolean(verzekeringPatch.vergoeding_via_verzekering) &&
    (step === "winkelafhaal" || betaalwijze === "factuur") &&
    Number.isFinite(eigenRisicoPctNum) &&
    totaal > 0;

  const defaultProductenKolom = useMemo(() => {
    return buildReparatieProductenKolom({
      soort: factuurSoort,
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
      voorrijBedrag: voorrijTotaal > 0 ? voorrijTotaal : null,
    });
  }, [factuurSoort, model, productenKolomTekst, regels, voorrijTotaal]);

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

  function applyRegelVerzekering(key: string, on: boolean) {
    setRegels((prev) =>
      prev.map((r) =>
        r.key === key ? { ...r, verzekering: on } : r
      )
    );
  }

  function applyArbeidVerzekering(on: boolean) {
    setArbeidVerzekering(on);
  }

  function applyVerzekeringAlles() {
    const allOn =
      regels.every((r) => Boolean(r.verzekering)) && arbeidVerzekering;
    const next = !allOn;
    setRegels((prev) => prev.map((r) => ({ ...r, verzekering: next })));
    setArbeidVerzekering(next);
  }

  function handleVerzekeringChange(next: VerzekeringValues) {
    setVerzekeringState(next);
    if (!next.vergoeding) {
      setRegels((prev) => prev.map((r) => ({ ...r, verzekering: false })));
      setArbeidVerzekering(false);
    }
  }

  const verzekeringRegelToggles = useMemo(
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
          verzekering: Boolean(r.verzekering),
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

  function buildRegelsPayload() {
    const arbeidUren = arbeidUrenFromPrijsIncl(
      arbeidGarantie ? 0 : arbeidBedragParsed
    );
    const vergoeding = Boolean(verzekeringPatch.vergoeding_via_verzekering);
    return regels.map((r, i) => {
      const uren = i === 0 ? arbeidUren : 0;
      const onderGarantie = Boolean(r.garantie);
      const onderVerzekering = vergoeding ? Boolean(r.verzekering) : null;
      const arbeidOnderVerzekering =
        vergoeding && i === 0 ? Boolean(arbeidVerzekering) : null;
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
          : { naam, prijs_incl: 0, prijs_voor_garantie: null };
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
          onder_verzekering: onderVerzekering,
          arbeid_onder_verzekering: arbeidOnderVerzekering,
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
          onder_verzekering: onderVerzekering,
          arbeid_onder_verzekering: arbeidOnderVerzekering,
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
        onder_verzekering: onderVerzekering,
        arbeid_onder_verzekering: arbeidOnderVerzekering,
      };
    });
  }

  const fromOpenWinkelafhaal =
    String(order.ophalen_afgehandeld_via ?? "") === "winkelafhaal";

  function meegenomenTerugOk() {
    if (fromOpenWinkelafhaal) return true;
    return meegenomenItems.every((e) => Boolean(meegenomenTerug[e.id]));
  }

  function insuranceBody(): Record<string, unknown> {
    const base: Record<string, unknown> = {
      klant_heeft_garantie: garantieStatus,
      garantie_niet_reden:
        garantieStatus === "nee" ? garantieNietReden.trim() || null : null,
    };
    if (!verzekeringPatch.vergoeding_via_verzekering) return base;
    if (verzekeringState.viaOns == null) {
      throw new Error("Geef aan of de klant via ons verzekerd is.");
    }
    if (verzekeringState.eigenRisico == null) {
      throw new Error("Geef aan of er eigen risico is.");
    }
    if (
      verzekeringState.eigenRisico === true &&
      (verzekeringPatch.eigen_risico_pct == null ||
        !Number.isFinite(verzekeringPatch.eigen_risico_pct))
    ) {
      throw new Error("Vul het eigen risico in (% of €).");
    }
    const anyInsured =
      arbeidVerzekering || regels.some((r) => Boolean(r.verzekering));
    if (!anyInsured) {
      throw new Error(
        "Vink minstens één product (of arbeid) aan onder verzekering."
      );
    }
    return {
      ...base,
      vergoeding_via_verzekering: true,
      via_ons_verzekerd: verzekeringPatch.via_ons_verzekerd,
      eigen_risico_pct: verzekeringPatch.eigen_risico_pct ?? 0,
      eigen_risico_bedrag: verzekeringPatch.eigen_risico_bedrag ?? 0,
    };
  }

  function validateFactuurForm(opts?: { requireBetaalwijze?: boolean }) {
    if (opts?.requireBetaalwijze !== false && !betaalwijze) {
      throw new Error("Kies contant of factuur.");
    }
    if (!aangemaaktDoor) throw new Error("Kies wie deze order aanmaakt.");
    if (!model.trim()) throw new Error("Vul het model in.");
    if (regels.length === 0) throw new Error("Voeg minstens één factuurregel toe.");
    if (regels.some((r) => r.mode === "vrij" && !r.naam.trim())) {
      throw new Error("Vul een omschrijving in bij elke vrije tekstregel.");
    }
    if (!meegenomenTerugOk()) {
      throw new Error(
        "Vink af dat alle bij ophalen meegenomen items weer worden meegegeven."
      );
    }
  }

  async function submitTerugbrengen() {
    setSaving(true);
    setError(null);
    try {
      validateFactuurForm();
      const extra = insuranceBody();
      const res = await fetch(
        `/api/reparaties/winkelreparaties/${order.id}/terugbrengen`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            betaalwijze,
            aangemaakt_door: aangemaaktDoor,
            model: model.trim(),
            naam: order.naam,
            email: order.email,
            telefoonnummer: order.telefoon_nummer,
            straatnaam: adres.straatnaam,
            huisnummer: adres.huisnummer,
            postcode: adres.postcode,
            woonplaats: adres.woonplaats,
            opmerking,
            achtergrondverhaal,
            producten_kolom_tekst: productenKolomTekst.trim() || undefined,
            voorrij_ophalen_bedrag: voorrijOphalen,
            voorrij_terugbrengen_bedrag: voorrijTerug,
            regels: buildRegelsPayload(),
            ophalen_meegenomen_teruggegeven: meegenomenItems
              .filter((e) => meegenomenTerug[e.id])
              .map((e) => e.id),
            ...extra,
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(apiErrorMessage(data, res.status, "Aanmaken mislukt"));
      }
      onDone("Terugbreng-order aangemaakt.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Aanmaken mislukt");
    } finally {
      setSaving(false);
    }
  }

  async function submitWinkelafhaal() {
    setSaving(true);
    setError(null);
    try {
      validateFactuurForm({ requireBetaalwijze: false });
      const extra = insuranceBody();
      const res = await fetch(
        `/api/reparaties/winkelreparaties/${order.id}/winkelafhaal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            aangemaakt_door: aangemaaktDoor,
            model: model.trim(),
            achtergrondverhaal,
            producten_kolom_tekst: productenKolomTekst.trim() || undefined,
            voorrij_ophalen_bedrag: voorrijOphalen,
            regels: buildRegelsPayload(),
            ophalen_meegenomen_teruggegeven: meegenomenItems
              .filter((e) => meegenomenTerug[e.id])
              .map((e) => e.id),
            ...extra,
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(apiErrorMessage(data, res.status, "Afronden mislukt"));
      }
      onDone(
        "Conceptfactuur bijgewerkt. Order staat bij Winkelafhaal orders — daar kies je cash, factuur verzenden of toch terugbrengen."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Afronden mislukt");
    } finally {
      setSaving(false);
    }
  }

  const formStep = step === "terugbrengen" || step === "winkelafhaal";

  return (
    <ModalShell
      title={
        step === "keuze"
          ? "Vervolg"
          : step === "terugbrengen"
            ? "Terugbrengen"
            : "Ophalen in winkel"
      }
      subtitle={`${order.naam || "Naamloos"}${
        order.order_nummer ? ` · ${order.order_nummer}` : ""
      }`}
      label="Vervolg"
      wide={formStep}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      {error && (
        <p className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      {step === "keuze" && (
        <div className="grid gap-3">
          <button
            type="button"
            onClick={() => setStep("terugbrengen")}
            className="rounded-xl bg-koopje-orange px-4 py-3 text-left text-sm font-medium text-white hover:bg-koopje-orange/90"
          >
            Terugbrengen
            <span className="mt-0.5 block text-xs font-normal text-white/80">
              Nieuwe terugbreng-order naar ritjes vandaag
            </span>
          </button>
          <button
            type="button"
            onClick={() => setStep("winkelafhaal")}
            className="rounded-xl border border-stone-200 px-4 py-3 text-left text-sm font-medium text-koopje-black hover:border-koopje-orange"
          >
            Ophalen in winkel (winkelafhaal)
            <span className="mt-0.5 block text-xs font-normal text-koopje-black/55">
              Producten + conceptfactuur; betaling later bij Winkelafhaal orders
            </span>
          </button>
        </div>
      )}

      {formStep && (
        <div className="space-y-5">
          <p className="text-sm text-koopje-black/60">
            {step === "terugbrengen"
              ? "Nieuwe terugbreng-order (gaat naar ritjes vandaag). Kies of de conceptfactuur wordt verzonden of gewist (contant)."
              : "Producten invoeren en conceptfactuur bijwerken. Contant of factuur kies je later bij Winkelafhaal orders."}
          </p>

          <label className="block text-sm">
            <span className="font-medium text-koopje-black">Model</span>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2 text-sm outline-none focus:border-koopje-orange focus:ring-2 focus:ring-koopje-orange/20"
            />
          </label>

          {step === "terugbrengen" && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Betaling</legend>
              <label className="mr-4 inline-flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={betaalwijze === "factuur"}
                  onChange={() => setBetaalwijze("factuur")}
                />
                Factuur (conceptfactuur verzenden)
              </label>
              <label className="inline-flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={betaalwijze === "contant"}
                  onChange={() => {
                    setBetaalwijze("contant");
                    setVerzekeringState(emptyVerzekering());
                  }}
                />
                Contant (concept wissen, voorraad afschrijven)
              </label>
            </fieldset>
          )}

          <OrderMedewerkerPicker value={aangemaaktDoor} onChange={setAangemaaktDoor} />

          {step === "terugbrengen" && (
            <>
              <div>
                <p className="mb-1 text-sm font-medium text-koopje-black">
                  Adres (alleen voor de rit; wijzigt Moneybird-klant niet)
                </p>
                <AdresAutocomplete
                  velden={adres}
                  onChange={(next) => setAdres(next)}
                />
              </div>
              <label className="block text-sm">
                Opmerking
                <textarea
                  className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2"
                  rows={2}
                  value={opmerking}
                  onChange={(e) => setOpmerking(e.target.value)}
                />
              </label>
            </>
          )}

          <label className="block text-sm">
            Achtergrondverhaal
            <textarea
              className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2"
              rows={4}
              value={achtergrondverhaal}
              onChange={(e) => setAchtergrondverhaal(e.target.value)}
            />
          </label>

          <section className="space-y-3">
            <h3 className="text-sm font-medium text-koopje-black">
              Factuur (concept)
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <select
                className="rounded-lg border border-koopje-black/20 px-2 py-1.5 text-sm"
                defaultValue=""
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

            <div className="overflow-hidden rounded-xl border border-koopje-black/15 bg-white">
              <div className="grid grid-cols-[1fr_auto] gap-3 border-b border-koopje-black/10 bg-stone-50 px-4 py-2 text-xs font-medium text-koopje-black/45">
                <span>Omschrijving</span>
                <span className="w-24 text-right">Bedrag</span>
              </div>
              <ul className="divide-y divide-stone-100">
                {regels.length === 0 && (
                  <li className="px-4 py-6 text-center text-sm text-koopje-black/40">
                    Nog geen factuurregels — voeg een product toe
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
                        <input
                          type="text"
                          className="min-w-0 border-0 bg-transparent p-0 text-sm text-koopje-black outline-none placeholder:text-koopje-black/30"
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
                          aria-label="Vrije tekstregel omschrijving"
                        />
                        <label className="flex w-24 items-center justify-end gap-1 tabular-nums text-koopje-black">
                          <span className="text-koopje-black/40">€</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none focus:ring-0"
                            value={o?.prijs_incl ?? ""}
                            onChange={(e) => {
                              if (!o) return;
                              patchOnderdeel(r.key, o.key, {
                                prijs_incl: e.target.value,
                              });
                            }}
                            aria-label="Bedrag vrije tekstregel"
                          />
                        </label>
                        <button
                          type="button"
                          className="text-koopje-black/30 hover:text-red-600"
                          title="Regel verwijderen"
                          onClick={() => removeRegel(r.key)}
                        >
                          ×
                        </button>
                      </li>,
                    ];
                  }

                  if (r.mode === "custom" && !r.onderdelen[0]?.shopify_product_id) {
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
                                  ...(prijs != null ? { prijs_incl: prijs } : {}),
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
                                  patchRegel(prev, r.key, {
                                    naam: title || "Reparatie",
                                  })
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
                      <span className="min-w-0 text-koopje-black">{o.naam || "—"}</span>
                      <label className="flex w-24 items-center justify-end gap-1 tabular-nums text-koopje-black">
                        <span className="text-koopje-black/40">€</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none focus:ring-0"
                          value={o.prijs_incl}
                          onChange={(e) =>
                            patchOnderdeel(r.key, o.key, {
                              prijs_incl: e.target.value,
                            })
                          }
                          aria-label={`Prijs ${o.naam}`}
                        />
                      </label>
                      <button
                        type="button"
                        className="text-koopje-black/30 hover:text-red-600"
                        title="Regel verwijderen"
                        onClick={() => {
                          if (r.onderdelen.length <= 1) {
                            removeRegel(r.key);
                            return;
                          }
                          setRegels((prev) =>
                            prev.map((x) =>
                              x.key !== r.key
                                ? x
                                : {
                                    ...x,
                                    onderdelen: x.onderdelen.filter(
                                      (oo) => oo.key !== o.key
                                    ),
                                  }
                            )
                          );
                        }}
                      >
                        ×
                      </button>
                    </li>
                  ));
                })}

                {regels.length > 0 && (
                  <li className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm">
                    <span className="text-koopje-black">Arbeidskosten</span>
                    <label className="flex w-24 items-center justify-end gap-1 tabular-nums text-koopje-black">
                      <span className="text-koopje-black/40">€</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none focus:ring-0"
                        value={arbeidBedragStr}
                        onChange={(e) => setArbeidBedrag(e.target.value)}
                        aria-label="Arbeidskosten"
                      />
                    </label>
                    <span className="w-4" />
                  </li>
                )}

                {step === "terugbrengen" ? (
                  <>
                    <li className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm">
                      <span className="text-koopje-black">Voorrijkosten ophalen</span>
                      <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                        <span className="text-koopje-black/40">€</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                          value={voorrijOphalen}
                          onChange={(e) => setVoorrijOphalen(e.target.value)}
                          aria-label="Voorrijkosten ophalen"
                        />
                      </label>
                      <span className="w-4" />
                    </li>
                    <li className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm">
                      <span className="text-koopje-black">
                        Voorrijkosten terugbrengen
                      </span>
                      <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                        <span className="text-koopje-black/40">€</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                          value={voorrijTerug}
                          onChange={(e) => setVoorrijTerug(e.target.value)}
                          aria-label="Voorrijkosten terugbrengen"
                        />
                      </label>
                      <span className="w-4" />
                    </li>
                  </>
                ) : (
                  <li className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-4 py-2.5 text-sm">
                    <span className="text-koopje-black">Voorrijkosten</span>
                    <label className="flex w-24 items-center justify-end gap-1 tabular-nums">
                      <span className="text-koopje-black/40">€</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                        value={voorrijOphalen}
                        onChange={(e) => setVoorrijOphalen(e.target.value)}
                        aria-label="Voorrijkosten"
                      />
                    </label>
                    <span className="w-4" />
                  </li>
                )}
              </ul>
              <div className="flex items-center justify-between border-t border-koopje-black/15 px-4 py-3 text-sm font-semibold text-koopje-black">
                <span>Totaal incl. btw</span>
                <span className="tabular-nums">€{totaal.toFixed(2)}</span>
              </div>
            </div>

            {betaalwijze === "factuur" && showVerzekeringSplit && (
              <VerzekeringSplitPreview
                totaal={totaal}
                pct={eigenRisicoPctNum}
                viaOns={verzekeringPatch.via_ons_verzekerd}
              />
            )}

            <div className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/40 p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-koopje-black/45">
                Productenkolom (standaard)
              </p>
              <p className="rounded-lg border border-dashed border-koopje-black/15 bg-white px-3 py-2 text-sm text-koopje-black">
                {defaultProductenKolom || productenHead}
              </p>
              <label className="block text-sm text-koopje-black/70">
                Optioneel: andere tekst in productenkolom
                <div className="mt-1 flex overflow-hidden rounded-xl border border-koopje-black/20 bg-white">
                  <span className="shrink-0 select-none border-r border-koopje-black/10 bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/70">
                    {productenHead}
                  </span>
                  <input
                    className="min-w-0 flex-1 px-3 py-2.5 text-sm outline-none"
                    value={productenKolomTekst}
                    onChange={(e) =>
                      setProductenKolomTekst(
                        e.target.value
                          .replace(
                            /^(reparatie aan huis|terugbrengen|ophalen):\s*/i,
                            ""
                          )
                          .replace(
                            new RegExp(
                              `^${model
                                .trim()
                                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-\\s*`,
                              "i"
                            ),
                            ""
                          )
                      )
                    }
                    placeholder="leeg = standaardregels"
                  />
                </div>
              </label>
            </div>
          </section>

          {meegenomenItems.length > 0 && !fromOpenWinkelafhaal && (
            <section className="space-y-3 rounded-xl border border-koopje-black/10 p-4">
              <h3 className="text-sm font-medium text-koopje-black">
                {step === "terugbrengen"
                  ? "Mee teruggeven aan de bezorger/klant"
                  : "Mee teruggeven bij winkelafhaal"}
              </h3>
              <p className="text-xs text-koopje-black/55">
                Bij ophalen meegegeven — vink af dat dit weer meegaat.
              </p>
              <div className="space-y-2">
                {meegenomenItems.map((entry) => (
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
                    <span className="text-koopje-black">
                      {ophaalMeegenomenEntryLabel(entry)}
                    </span>
                  </label>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-3 rounded-xl border border-koopje-black/10 bg-stone-50/40 p-4">
            <h3 className="text-sm font-medium text-koopje-black">Garantie</h3>
            <GarantieFields
              status={garantieStatus}
              onStatusChange={handleGarantieStatusChange}
              nietReden={garantieNietReden}
              onNietRedenChange={setGarantieNietReden}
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

          {(step === "winkelafhaal" || betaalwijze === "factuur") && (
            <section className="space-y-3 rounded-xl border border-koopje-black/10 bg-stone-50/40 p-4">
              <h3 className="text-sm font-medium text-koopje-black">
                Vergoeding via verzekering
              </h3>
              <VerzekeringFields
                value={verzekeringState}
                onChange={handleVerzekeringChange}
                totaal={totaal}
                compact
                regels={verzekeringRegelToggles}
                onToggleRegel={applyRegelVerzekering}
                onToggleAlles={applyVerzekeringAlles}
                arbeidVerzekering={arbeidVerzekering}
                onToggleArbeid={
                  regels.length > 0 ? applyArbeidVerzekering : undefined
                }
              />
            </section>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() =>
                void (step === "terugbrengen"
                  ? submitTerugbrengen()
                  : submitWinkelafhaal())
              }
              className="rounded-xl bg-koopje-orange px-4 py-2.5 text-sm font-semibold text-white hover:bg-koopje-orange/90 disabled:opacity-50"
            >
              {saving
                ? "Bezig…"
                : step === "terugbrengen"
                  ? "Terugbreng-order aanmaken"
                  : "Naar Winkelafhaal orders"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setError(null);
                setStep("keuze");
              }}
              className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm text-koopje-black hover:bg-stone-50"
            >
              Terug
            </button>
          </div>
        </div>
      )}
    </ModalShell>
  );
}

function WinkelreparatiesPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [orders, setOrders] = useState<WinkelOrder[]>([]);
  const [recent, setRecent] = useState<WinkelafhaalRecent[]>([]);
  const [standaard, setStandaard] = useState<ReparatieStandaardItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [statusOrder, setStatusOrder] = useState<WinkelOrder | null>(null);
  const [gegevensOrder, setGegevensOrder] = useState<WinkelOrder | null>(null);
  const [notesOrder, setNotesOrder] = useState<WinkelOrder | null>(null);
  const [vervolgOrder, setVervolgOrder] = useState<WinkelOrder | null>(null);
  const [vervolgInitialStep, setVervolgInitialStep] =
    useState<VervolgStep>("keuze");
  const [productenOrder, setProductenOrder] = useState<WinkelOrder | null>(null);
  const [productenStartOfferte, setProductenStartOfferte] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [naamZoek, setNaamZoek] = useState("");
  const [lijstFilter, setLijstFilter] = useState<
    "alle" | "garantie" | "verzekering"
  >("alle");

  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      if (!matchesSearchQuery(String(o.naam ?? ""), naamZoek)) return false;
      if (lijstFilter === "garantie") return orderHasGarantieClaim(o);
      if (lijstFilter === "verzekering") return orderHasVerzekeringClaim(o);
      return true;
    });
  }, [orders, naamZoek, lijstFilter]);

  const filteredRecent = useMemo(
    () => recent.filter((o) => matchesSearchQuery(String(o.naam ?? ""), naamZoek)),
    [recent, naamZoek]
  );

  const garantieCount = useMemo(
    () => orders.filter((o) => orderHasGarantieClaim(o)).length,
    [orders]
  );
  const verzekeringCount = useMemo(
    () => orders.filter((o) => orderHasVerzekeringClaim(o)).length,
    [orders]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wRes, oRes] = await Promise.all([
        fetch("/api/reparaties/winkelreparaties", { cache: "no-store" }),
        fetch("/api/reparaties/ophaal-orders", { cache: "no-store" }),
      ]);
      const wData = await wRes.json().catch(() => ({}));
      if (!wRes.ok) throw new Error(wData.error || "Laden mislukt");
      setOrders(Array.isArray(wData.orders) ? wData.orders : []);
      if (oRes.ok) {
        const oData = await oRes.json().catch(() => ({}));
        setRecent(
          Array.isArray(oData.recenteWinkelafhaal) ? oData.recenteWinkelafhaal : []
        );
      } else {
        setRecent([]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Laden mislukt");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    fetch(`/api/reparaties/prijslijst?t=${Date.now()}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) =>
        setStandaard(Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [])
      )
      .catch(() => setStandaard([]));
    void fetch("/api/shopify/product-search?warmup=1", { cache: "no-store" }).catch(
      () => {}
    );
  }, [load]);

  useEffect(() => {
    if (searchParams.get("nieuw") !== "1") return;
    setCreateOpen(true);
    router.replace(pathname, { scroll: false });
  }, [searchParams, router, pathname]);

  async function patchWinkel(id: string, body: Record<string, unknown>) {
    const res = await fetch(`/api/reparaties/winkelreparaties/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Opslaan mislukt");
    if (data.order) {
      const next = data.order as WinkelOrder;
      setOrders((prev) =>
        prev.map((o) => (o.id === id ? { ...o, ...next } : o))
      );
      setNotesOrder((prev) =>
        prev && prev.id === id ? { ...prev, ...next } : prev
      );
      setGegevensOrder((prev) =>
        prev && prev.id === id ? { ...prev, ...next } : prev
      );
      setRecent((prev) =>
        prev.map((o) => (o.id === id ? { ...o, ...next } : o))
      );
    }
  }

  async function setIntentie(order: WinkelOrder, value: TerugbrengenIntentie) {
    const prev = order.terugbrengen_intentie ?? null;
    setOrders((list) =>
      list.map((o) => (o.id === order.id ? { ...o, terugbrengen_intentie: value } : o))
    );
    try {
      await patchWinkel(order.id, { terugbrengen_intentie: value });
    } catch (e) {
      setOrders((list) =>
        list.map((o) =>
          o.id === order.id ? { ...o, terugbrengen_intentie: prev } : o
        )
      );
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    }
  }

  async function factureerWinkelafhaal(id: string) {
    setBusyId(id);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/reparaties/ophaal-orders/${id}/factureer`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Factureren mislukt");
      const nr = String(data.invoiceNumber ?? "").trim();
      setSuccessMsg(
        nr
          ? `Factuur verzonden. Factuurnummer voor de pin: ${nr}`
          : "Factuur aangemaakt en verzonden."
      );
      if (nr) {
        window.alert(`Factuurnummer voor de pin:\n\n${nr}`);
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Factureren mislukt");
    } finally {
      setBusyId(null);
    }
  }

  async function afrondenCashWinkelafhaal(id: string) {
    if (
      !window.confirm(
        "Cash betaling afronden? Conceptfactuur wordt gewist en voorraad/reserveringen worden afgeschreven."
      )
    ) {
      return;
    }
    setBusyId(id);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(
        `/api/reparaties/ophaal-orders/${id}/cash-afronden`,
        { method: "POST" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Cash afronden mislukt");
      setSuccessMsg("Cash betaling afgerond; voorraad afgeschreven.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Cash afronden mislukt");
    } finally {
      setBusyId(null);
    }
  }

  async function openTerugbrengenVanuitWinkelafhaal(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/reparaties/ophaal-orders/${id}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Order laden mislukt");
      const order = data.order as WinkelOrder;
      if (!order?.id) throw new Error("Order laden mislukt");
      setVervolgInitialStep("terugbrengen");
      setVervolgOrder(order);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Terugbrengen openen mislukt"
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">
        <div className="mx-auto w-full max-w-none px-4 py-8 sm:px-6 sm:py-12">
          <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <Link
                href="/reparaties"
                className="text-koopje-black/60 transition hover:text-koopje-black"
                aria-label="Terug naar reparaties"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M15 19l-7-7 7-7"
                  />
                </svg>
              </Link>
              <h1 className="text-xl font-semibold text-koopje-black sm:text-2xl">
                Winkelreparaties
              </h1>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="relative min-w-[12rem] w-full sm:w-64">
                <svg
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-koopje-black/40"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                  />
                </svg>
                <input
                  type="search"
                  value={naamZoek}
                  onChange={(e) => setNaamZoek(e.target.value)}
                  placeholder="Zoek op naam…"
                  className="w-full rounded-xl border border-koopje-black/20 bg-white py-2 pl-9 pr-3 text-sm text-koopje-black placeholder:text-koopje-black/40"
                />
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="rounded-xl bg-koopje-orange px-4 py-2.5 text-sm font-semibold text-white hover:bg-koopje-orange/90"
              >
                Reparatie aanmaken
              </button>
            </div>
          </div>

          <p className="mb-4 text-sm text-koopje-black/60">
            Fietsen in de werkplaats en opgehaalde fietsen die nog afgehandeld
            moeten worden.
          </p>

          <div className="mb-6 inline-flex flex-wrap rounded-xl border border-stone-200 bg-stone-50 p-1">
            {(
              [
                ["alle", `Alle (${orders.length})`],
                ["garantie", `Garantie (${garantieCount})`],
                ["verzekering", `Verzekering (${verzekeringCount})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setLijstFilter(key)}
                className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                  lijstFilter === key
                    ? "bg-white text-koopje-black shadow-sm"
                    : "text-stone-600 hover:text-koopje-black"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {error && (
            <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
          {successMsg && (
            <p className="mb-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
              {successMsg}
            </p>
          )}

          {loading ? (
            <p className="text-sm text-koopje-black/50">Laden…</p>
          ) : orders.length === 0 ? (
            <p className="text-sm text-koopje-black/60">
              Geen openstaande winkelreparaties.
            </p>
          ) : filteredOrders.length === 0 ? (
            <p className="text-sm text-koopje-black/60">
              {lijstFilter === "garantie"
                ? "Geen reparaties met garantie."
                : lijstFilter === "verzekering"
                  ? "Geen reparaties met verzekering."
                  : naamZoek.trim()
                    ? "Geen reparaties gevonden voor deze naam."
                    : "Geen openstaande winkelreparaties."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-stone-200">
              <table className="min-w-[1100px] w-full text-left text-sm">
                <thead className="border-b border-stone-200 bg-stone-50 text-xs font-medium uppercase tracking-wide text-koopje-black/50">
                  <tr>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Opgehaald</th>
                    <th className="px-3 py-2">Naam</th>
                    <th className="px-3 py-2">Product</th>
                    <th className="px-3 py-2">Gegevens</th>
                    <th className="px-3 py-2">Achtergrondverhaal / opmerkingen</th>
                    <th className="px-3 py-2">Terugbrengen</th>
                    <th className="px-3 py-2">Vervolg</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredOrders.map((order) => {
                    const opgehaald =
                      opgehaaldJaNee({ type: order.type as OrderType }) === "ja"
                        ? "Ja"
                        : "Nee";
                    return (
                      <tr
                        key={order.id}
                        className={`border-b-2 border-stone-400 align-top ${statusRowClass(order.winkel_status)}`}
                      >
                        <td className="px-3 py-3">
                          <button
                            type="button"
                            onClick={() => setStatusOrder(order)}
                            className="rounded-full border border-koopje-black/15 bg-white px-2.5 py-1 text-left text-xs font-medium text-koopje-black hover:border-koopje-orange"
                          >
                            {winkelStatusLabel(order.winkel_status)}
                            {order.winkel_status === "wachtend" &&
                            order.winkel_wacht_reden ? (
                              <span className="mt-0.5 block font-normal text-koopje-black/60">
                                {winkelWachtRedenLabel(order.winkel_wacht_reden)}
                              </span>
                            ) : null}
                          </button>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-koopje-black">
                          {opgehaald}
                        </td>
                        <td className="px-3 py-3 font-medium text-koopje-black">
                          {order.naam || "—"}
                          {order.order_nummer ? (
                            <span className="mt-0.5 block text-xs font-normal text-koopje-black/50">
                              {order.order_nummer}
                            </span>
                          ) : null}
                        </td>
                        <td className="min-w-[16rem] max-w-[22rem] px-2 py-2">
                          <button
                            type="button"
                            title={order.producten ?? "Producten"}
                            onClick={() => {
                              setProductenStartOfferte(false);
                              setProductenOrder(order);
                            }}
                            className="w-full rounded-lg px-2 py-1.5 text-left text-sm text-stone-700 hover:bg-koopje-orange-light/40"
                          >
                            <span className="whitespace-pre-wrap break-words leading-snug">
                              {order.producten?.trim() || "—"}
                            </span>
                            <span className="ml-1 inline-block align-middle text-[10px] text-koopje-orange opacity-70">
                              ▾
                            </span>
                          </button>
                        </td>
                        <td className="px-3 py-3">
                          <button
                            type="button"
                            onClick={() => setGegevensOrder(order)}
                            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-sm text-koopje-black hover:border-koopje-orange"
                          >
                            Gegevens
                          </button>
                        </td>
                        <td className="px-3 py-3">
                          <NotesPreviewCell
                            achtergrond={String(order.achtergrondverhaal ?? "")}
                            opmerkingen={String(order.opmerkingen_klant ?? "")}
                            onOpen={() => setNotesOrder(order)}
                          />
                        </td>
                        <td className="px-3 py-3">
                          <select
                            value={order.terugbrengen_intentie ?? "onbekend"}
                            onChange={(e) => {
                              const value = e.target.value as TerugbrengenIntentie;
                              if (!TERUGBRENGEN_INTENTIES.includes(value)) return;
                              void setIntentie(order, value);
                            }}
                            aria-label="Terugbrengen"
                            className="block rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm text-koopje-black outline-none focus:border-koopje-orange"
                          >
                            {TERUGBRENGEN_INTENTIES.map((item) => (
                              <option key={item} value={item}>
                                {intentieLabel(item)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex flex-col items-stretch gap-1.5">
                            <button
                              type="button"
                              title="Vervolg kiezen"
                              onClick={() => {
                                setVervolgInitialStep("keuze");
                                setVervolgOrder(order);
                              }}
                              className="rounded-lg bg-koopje-orange px-3 py-1.5 text-sm font-medium text-white hover:bg-koopje-orange/90"
                            >
                              Vervolg
                            </button>
                            <button
                              type="button"
                              title="Moneybird-offerte laden"
                              onClick={() => {
                                setProductenStartOfferte(true);
                                setProductenOrder(order);
                              }}
                              className="rounded-lg border border-koopje-black/15 bg-white px-3 py-1.5 text-sm text-koopje-black hover:border-koopje-orange"
                            >
                              Offerte toevoegen
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <section className="mt-10 space-y-3">
            <div>
              <h2 className="text-base font-semibold text-koopje-black">
                Winkelafhaal orders
              </h2>
              <p className="mt-1 text-sm text-koopje-black/55">
                Nog niet afgerond — cash afronden (concept wissen), factuur
                verzenden, of toch terugbrengen (zelfde flow als vervolg).
              </p>
            </div>
            {loading ? null : recent.length === 0 ? (
              <p className="text-sm text-koopje-black/45">
                Geen openstaande winkelafhaal-orders.
              </p>
            ) : filteredRecent.length === 0 ? (
              <p className="text-sm text-koopje-black/45">
                Geen winkelafhaal-orders gevonden voor deze naam.
              </p>
            ) : (
              <ul className="divide-y divide-koopje-black/10 rounded-xl border border-stone-200">
                {filteredRecent.map((o) => (
                  <li
                    key={o.id}
                    className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-koopje-black">
                        {o.naam || "Naamloos"}
                        {o.order_nummer ? (
                          <span className="ml-2 text-sm font-normal text-koopje-black/50">
                            {o.order_nummer}
                          </span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-sm text-koopje-black/70">
                        {o.producten || "—"}
                      </p>
                      <p className="mt-1 text-xs text-koopje-black/50">
                        {o.moneybird_invoice_id
                          ? "Conceptfactuur open"
                          : o.moneybird_estimate_number?.trim()
                            ? `Offerte: ${o.moneybird_estimate_number.trim()}`
                            : "Nog geen conceptfactuur"}
                        {asNumber(o.bestelling_totaal_prijs) != null
                          ? ` · ${formatKlantOrderPrijs(asNumber(o.bestelling_totaal_prijs))}`
                          : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setGegevensOrder(o)}
                        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm text-koopje-black hover:border-koopje-orange"
                      >
                        Gegevens
                      </button>
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() => void afrondenCashWinkelafhaal(o.id)}
                        className="rounded-lg border border-koopje-black/20 bg-white px-3 py-1.5 text-sm text-koopje-black hover:border-koopje-orange disabled:opacity-60"
                      >
                        {busyId === o.id ? "Bezig…" : "Cash betaling afronden"}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() => void factureerWinkelafhaal(o.id)}
                        className="rounded-lg bg-koopje-orange px-3 py-1.5 text-sm font-medium text-white hover:bg-koopje-orange/90 disabled:opacity-60"
                      >
                        {busyId === o.id ? "Bezig…" : "Factuur verzenden"}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() =>
                          void openTerugbrengenVanuitWinkelafhaal(o.id)
                        }
                        className="rounded-lg border border-koopje-black/20 bg-white px-3 py-1.5 text-sm text-koopje-black hover:border-koopje-orange disabled:opacity-60"
                      >
                        Toch terugbrengen
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </main>

      {createOpen && (
        <ModalShell
          title="Reparatie aanmaken"
          label="Reparatie aanmaken"
          wide
          onClose={() => setCreateOpen(false)}
        >
          <ReparatieAanmakenForm
            embedded
            onCancel={() => setCreateOpen(false)}
            onCreated={() => {
              setCreateOpen(false);
              setSuccessMsg("Reparatie aangemaakt.");
              void load();
            }}
          />
        </ModalShell>
      )}

      {statusOrder && (
        <StatusDialog
          key={statusOrder.id}
          order={statusOrder}
          onClose={() => setStatusOrder(null)}
          onSave={(status, reden) =>
            patchWinkel(statusOrder.id, {
              winkel_status: status,
              ...(status === "wachtend" ? { winkel_wacht_reden: reden } : {}),
            })
          }
        />
      )}

      {gegevensOrder && (
        <GegevensDialog
          key={gegevensOrder.id}
          order={gegevensOrder}
          showAchtergrond={
            String(gegevensOrder.ophalen_afgehandeld_via ?? "") ===
            "winkelafhaal"
          }
          onClose={() => setGegevensOrder(null)}
          onSave={(fields) => patchWinkel(gegevensOrder.id, fields)}
        />
      )}

      {notesOrder && (
        <NotesDialog
          key={notesOrder.id}
          order={notesOrder}
          onClose={() => setNotesOrder(null)}
          onSaveField={async (field, value) => {
            await patchWinkel(notesOrder.id, {
              [field]: value.trim() || null,
            });
          }}
        />
      )}

      {vervolgOrder && (
        <VervolgModal
          key={`${vervolgOrder.id}-${vervolgInitialStep}`}
          order={vervolgOrder}
          standaard={standaard}
          initialStep={vervolgInitialStep}
          onClose={() => {
            setVervolgOrder(null);
            setVervolgInitialStep("keuze");
          }}
          onDone={(message) => {
            setVervolgOrder(null);
            setVervolgInitialStep("keuze");
            setSuccessMsg(message);
            void load();
          }}
        />
      )}

      {productenOrder && (
        <WinkelReparatieFactuurModal
          key={`${productenOrder.id}-${productenStartOfferte ? "offerte" : "prod"}`}
          order={productenOrder}
          standaard={standaard}
          startEditing={productenStartOfferte}
          startWithOfferte={productenStartOfferte}
          onClose={() => {
            setProductenOrder(null);
            setProductenStartOfferte(false);
          }}
          onSaved={(next) => {
            const id = productenOrder.id;
            const merged = { ...productenOrder, ...next } as WinkelOrder;
            setOrders((prev) =>
              prev.map((o) => (o.id === id ? merged : o))
            );
            setGegevensOrder((prev) =>
              prev?.id === id ? ({ ...prev, ...next } as WinkelOrder) : prev
            );
            setProductenOrder(null);
            setProductenStartOfferte(false);
            setSuccessMsg(
              productenStartOfferte
                ? "Offerte geladen en producten opgeslagen."
                : "Producten opgeslagen."
            );
          }}
        />
      )}
    </>
  );
}

export default function WinkelreparatiesRoutePage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-[calc(100vh-4rem)] bg-white px-4 py-8 text-sm text-koopje-black/50">
          Laden…
        </main>
      }
    >
      <WinkelreparatiesPage />
    </Suspense>
  );
}
