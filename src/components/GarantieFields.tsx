"use client";

import {
  GARANTIE_STATUS_OPTIES,
  type GarantieRegelToggle,
  type GarantieStatus,
} from "@/lib/reparatie-garantie";

type Props = {
  status: GarantieStatus;
  onStatusChange: (next: GarantieStatus) => void;
  /** Optioneel: waarom geen garantie (alleen bij status=nee). */
  nietReden?: string;
  onNietRedenChange?: (next: string) => void;
  /** Factuurregels (ingevuld) — alleen zichtbaar bij status=ja. */
  regels?: GarantieRegelToggle[];
  onToggleRegel?: (key: string, on: boolean) => void;
  onToggleAlles?: () => void;
  /** Optioneel: arbeidskosten als aparte regel. */
  arbeidGarantie?: boolean;
  arbeidLabel?: string;
  onToggleArbeid?: (on: boolean) => void;
  compact?: boolean;
};

function GarantieNeeRedenField({
  value,
  onChange,
  compact,
}: {
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
}) {
  return (
    <label className="mt-2 block text-sm">
      <span className="font-medium text-koopje-black">
        Waarom geen garantie?{" "}
        <span className="font-normal text-koopje-black/45">(optioneel)</span>
      </span>
      <textarea
        rows={compact ? 2 : 3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Bijv. garantie verlopen, zelf veroorzaakt,…"
        className="mt-1 w-full rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm outline-none focus:border-koopje-orange"
      />
    </label>
  );
}

export default function GarantieFields({
  status,
  onStatusChange,
  nietReden = "",
  onNietRedenChange,
  regels = [],
  onToggleRegel,
  onToggleAlles,
  arbeidGarantie = false,
  arbeidLabel = "Arbeidskosten",
  onToggleArbeid,
  compact = false,
}: Props) {
  const showRegels = status === "ja" && (regels.length > 0 || onToggleArbeid);
  const allOn =
    regels.length > 0 &&
    regels.every((r) => r.garantie) &&
    (onToggleArbeid ? arbeidGarantie : true);

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div>
        <p className="text-sm font-medium text-koopje-black">
          Klant heeft garantie?
        </p>
        <div className="mt-1.5 flex flex-wrap gap-2">
          {GARANTIE_STATUS_OPTIES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              onClick={() => onStatusChange(value)}
              className={`rounded-full px-3 py-1.5 text-sm ${
                status === value
                  ? "bg-koopje-orange text-white"
                  : "bg-stone-100 text-koopje-black hover:bg-stone-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {status === "nee" && onNietRedenChange ? (
          <GarantieNeeRedenField
            value={nietReden}
            onChange={onNietRedenChange}
            compact={compact}
          />
        ) : null}
      </div>

      {showRegels && (
        <div className="space-y-2 rounded-xl border border-koopje-black/10 bg-white px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium text-koopje-black">
              Valt onder garantie?
            </p>
            {onToggleAlles && regels.length > 0 ? (
              <button
                type="button"
                onClick={onToggleAlles}
                className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                  allOn
                    ? "bg-koopje-orange text-white"
                    : "border border-koopje-black/15 bg-stone-50 text-koopje-black hover:border-koopje-orange"
                }`}
              >
                Alles
              </button>
            ) : null}
          </div>
          <p className="text-xs text-koopje-black/50">
            Aangevinkte regels gaan op €0.
          </p>
          <ul className="space-y-1.5">
            {regels.map((r) => (
              <label
                key={r.key}
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 text-sm ${
                  r.garantie
                    ? "border-orange-200 bg-orange-50"
                    : "border-stone-200 bg-white hover:bg-stone-50"
                }`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-koopje-orange"
                  checked={r.garantie}
                  onChange={(e) => onToggleRegel?.(r.key, e.target.checked)}
                />
                <span className="min-w-0 flex-1 text-koopje-black">
                  {r.label || "—"}
                </span>
              </label>
            ))}
            {onToggleArbeid ? (
              <label
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 text-sm ${
                  arbeidGarantie
                    ? "border-orange-200 bg-orange-50"
                    : "border-stone-200 bg-white hover:bg-stone-50"
                }`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-koopje-orange"
                  checked={arbeidGarantie}
                  onChange={(e) => onToggleArbeid(e.target.checked)}
                />
                <span className="min-w-0 flex-1 text-koopje-black">
                  {arbeidLabel}
                </span>
              </label>
            ) : null}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Alleen orderstatus — voor gegevens-popup. */
export function GarantieStatusOnly({
  status,
  onStatusChange,
  nietReden = "",
  onNietRedenChange,
}: {
  status: GarantieStatus;
  onStatusChange: (next: GarantieStatus) => void;
  nietReden?: string;
  onNietRedenChange?: (next: string) => void;
}) {
  return (
    <div>
      <p className="text-sm font-medium text-koopje-black">
        Klant heeft (deels) garantie
      </p>
      <div className="mt-1.5 flex flex-wrap gap-2">
        {(
          [
            ["ja", "Ja"],
            ["nee", "Nee"],
            ["onbekend", "Nog niet bekend"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => onStatusChange(value)}
            className={`rounded-full px-3 py-1.5 text-sm ${
              status === value
                ? "bg-koopje-orange text-white"
                : "bg-stone-100 text-koopje-black hover:bg-stone-200"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {status === "nee" && onNietRedenChange ? (
        <GarantieNeeRedenField
          value={nietReden}
          onChange={onNietRedenChange}
          compact
        />
      ) : null}
    </div>
  );
}
