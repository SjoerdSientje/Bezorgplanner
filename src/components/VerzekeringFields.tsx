"use client";

export type VerzekeringValues = {
  vergoeding: boolean;
  viaOns: boolean | null;
  eigenRisico: boolean | null;
  pctStr: string;
  bedragStr: string;
};

export function emptyVerzekering(): VerzekeringValues {
  return {
    vergoeding: false,
    viaOns: null,
    eigenRisico: null,
    pctStr: "",
    bedragStr: "",
  };
}

export function verzekeringFromOrder(order: {
  vergoeding_via_verzekering?: boolean | null;
  via_ons_verzekerd?: boolean | null;
  eigen_risico_pct?: number | string | null;
  eigen_risico_bedrag?: number | string | null;
}): VerzekeringValues {
  const pct =
    order.eigen_risico_pct != null && Number.isFinite(Number(order.eigen_risico_pct))
      ? Number(order.eigen_risico_pct)
      : null;
  const bedrag =
    order.eigen_risico_bedrag != null &&
    Number.isFinite(Number(order.eigen_risico_bedrag))
      ? Number(order.eigen_risico_bedrag)
      : null;
  const vergoeding =
    Boolean(order.vergoeding_via_verzekering) || pct != null;
  return {
    vergoeding,
    viaOns: vergoeding
      ? order.via_ons_verzekerd == null
        ? null
        : Boolean(order.via_ons_verzekerd)
      : null,
    eigenRisico: vergoeding
      ? pct != null && pct > 0
        ? true
        : pct === 0
          ? false
          : null
      : null,
    pctStr: pct != null && pct > 0 ? String(pct) : "",
    bedragStr: bedrag != null && bedrag > 0 ? bedrag.toFixed(2) : "",
  };
}

export function verzekeringToPatch(
  v: VerzekeringValues,
  totaal: number
): {
  vergoeding_via_verzekering: boolean | null;
  via_ons_verzekerd: boolean | null;
  eigen_risico_pct: number | null;
  eigen_risico_bedrag: number | null;
} {
  if (!v.vergoeding) {
    return {
      vergoeding_via_verzekering: false,
      via_ons_verzekerd: null,
      eigen_risico_pct: null,
      eigen_risico_bedrag: null,
    };
  }
  let pct: number | null = null;
  let bedrag: number | null = null;
  if (v.eigenRisico === false) {
    pct = 0;
    bedrag = 0;
  } else if (v.eigenRisico === true) {
    const p = parseFloat(v.pctStr.replace(",", "."));
    const b = parseFloat(v.bedragStr.replace(",", "."));
    if (Number.isFinite(p)) {
      pct = Math.min(100, Math.max(0, Math.round(p * 100) / 100));
      bedrag =
        totaal > 0
          ? Math.round(((totaal * pct) / 100) * 100) / 100
          : Number.isFinite(b)
            ? Math.round(b * 100) / 100
            : null;
    } else if (Number.isFinite(b) && totaal > 0) {
      bedrag = Math.round(b * 100) / 100;
      pct = Math.min(100, Math.max(0, Math.round((bedrag / totaal) * 10000) / 100));
    }
  }
  return {
    vergoeding_via_verzekering: true,
    via_ons_verzekerd: v.viaOns,
    eigen_risico_pct: pct,
    eigen_risico_bedrag: bedrag,
  };
}

function YesNo({
  value,
  onChange,
  name,
}: {
  value: boolean | null;
  onChange: (v: boolean) => void;
  name: string;
}) {
  return (
    <div className="mt-1.5 flex gap-2">
      {(
        [
          [true, "Ja"],
          [false, "Nee"],
        ] as const
      ).map(([v, label]) => (
        <button
          key={`${name}-${label}`}
          type="button"
          onClick={() => onChange(v)}
          className={`rounded-full px-3 py-1.5 text-sm ${
            value === v
              ? "bg-koopje-orange text-white"
              : "bg-stone-100 text-koopje-black hover:bg-stone-200"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

type Props = {
  value: VerzekeringValues;
  onChange: (next: VerzekeringValues) => void;
  /** Factuurtotaal voor % ↔ € sync. */
  totaal: number;
  compact?: boolean;
};

export default function VerzekeringFields({
  value,
  onChange,
  totaal,
  compact = false,
}: Props) {
  function setPct(raw: string) {
    const p = parseFloat(raw.replace(",", "."));
    let bedragStr = value.bedragStr;
    if (Number.isFinite(p) && totaal > 0) {
      const pct = Math.min(100, Math.max(0, p));
      bedragStr = ((totaal * pct) / 100).toFixed(2);
    }
    onChange({ ...value, pctStr: raw, bedragStr });
  }

  function setBedrag(raw: string) {
    const b = parseFloat(raw.replace(",", "."));
    let pctStr = value.pctStr;
    if (Number.isFinite(b) && totaal > 0) {
      pctStr = String(
        Math.min(100, Math.max(0, Math.round((b / totaal) * 10000) / 100))
      );
    }
    onChange({ ...value, bedragStr: raw, pctStr });
  }

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div>
        <p className="text-sm font-medium text-koopje-black">
          Vergoeding via verzekering?
        </p>
        <YesNo
          name="vergoeding"
          value={value.vergoeding ? true : value.vergoeding === false ? false : null}
          onChange={(v) =>
            onChange(
              v
                ? { ...value, vergoeding: true }
                : emptyVerzekering()
            )
          }
        />
      </div>

      {value.vergoeding && (
        <>
          <div>
            <p className="text-sm font-medium text-koopje-black">
              Via ons verzekerd?
            </p>
            <YesNo
              name="via-ons"
              value={value.viaOns}
              onChange={(v) => onChange({ ...value, viaOns: v })}
            />
          </div>
          <div>
            <p className="text-sm font-medium text-koopje-black">Eigen risico?</p>
            <YesNo
              name="eigen-risico"
              value={value.eigenRisico}
              onChange={(v) =>
                onChange({
                  ...value,
                  eigenRisico: v,
                  pctStr: v ? value.pctStr : "0",
                  bedragStr: v ? value.bedragStr : "0.00",
                })
              }
            />
          </div>
          {value.eigenRisico && (
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm">
                Eigen risico (%)
                <input
                  type="text"
                  inputMode="decimal"
                  value={value.pctStr}
                  onChange={(e) => setPct(e.target.value)}
                  placeholder="bijv. 10"
                  className="mt-1 w-full rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm outline-none focus:border-koopje-orange"
                />
              </label>
              <label className="block text-sm">
                Eigen risico (€)
                <input
                  type="text"
                  inputMode="decimal"
                  value={value.bedragStr}
                  onChange={(e) => setBedrag(e.target.value)}
                  placeholder="bijv. 50.00"
                  className="mt-1 w-full rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm outline-none focus:border-koopje-orange"
                />
              </label>
              {totaal > 0 && (
                <p className="col-span-2 text-xs text-koopje-black/50">
                  Op basis van totaal €{totaal.toFixed(2)} — één veld vult het
                  andere automatisch.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function VerzekeringSplitPreview({
  totaal,
  pct,
  viaOns,
}: {
  totaal: number;
  pct: number;
  viaOns?: boolean | null;
}) {
  const eigen =
    Math.round(
      ((Math.max(0, totaal) * Math.min(100, Math.max(0, pct))) / 100) * 100
    ) / 100;
  const verzekering = Math.round((Math.max(0, totaal) - eigen) * 100) / 100;
  return (
    <div className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-koopje-black">
      <p className="font-medium">Factuurverdeling verzekering</p>
      {viaOns != null && (
        <p className="mt-1 text-koopje-black/70">
          Via ons verzekerd: {viaOns ? "ja" : "nee"}
        </p>
      )}
      <p className="mt-1">
        Totaal:{" "}
        <span className="tabular-nums font-semibold">€{totaal.toFixed(2)}</span>
      </p>
      <p className="mt-1">
        Klant (eigen risico {pct}%):{" "}
        <span className="tabular-nums font-semibold">€{eigen.toFixed(2)}</span>
        {eigen >= 0.01 ? " → factuur naar klant" : " → geen klantfactuur"}
      </p>
      <p>
        Verzekering ({Math.round((100 - pct) * 100) / 100}%):{" "}
        <span className="tabular-nums font-semibold">
          €{verzekering.toFixed(2)}
        </span>
        {verzekering >= 0.01 ? " → factuur naar verzekering" : ""}
      </p>
    </div>
  );
}
