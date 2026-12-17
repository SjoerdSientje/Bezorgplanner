"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import ProductenCell from "@/components/ProductenCell";
import OpmerkingKlantCell from "@/components/OpmerkingKlantCell";
import {
  TableFillerBodyCells,
  TableFillerHeaderCells,
  useTableFillerCols,
} from "@/lib/use-table-filler-cols";

export type PlanningKleur = "groen" | "oranje" | "blauw" | "paars" | null;

export type AlleRittenOrder = {
  id: string;
  order_nummer?: string | number | null;
  naam?: string | null;
  datum_opmerking?: string | null;
  meenemen_in_planning?: boolean | null;
  producten?: string | null;
  line_items_json?: string | null;
  bestelling_totaal_prijs?: number | null;
  volledig_adres?: string | null;
  opmerkingen_klant?: string | null;
  achtergrondverhaal?: string | null;
  source?: string | null;
  type?: string | null;
  telefoon_nummer?: string | null;
  telefoon_e164?: string | null;
  email?: string | null;
  betaald?: boolean | null;
  al_betaald?: number | null;
  te_betalen?: number | null;
  bezorgtijd_voorkeur?: string | null;
  /** MP / reparatie: wie de order aanmaakte. */
  aangemaakt_door?: string | null;
  planning_kleur?: PlanningKleur;
  planning_opmerking?: string | null;
  aankomsttijd_slot?: string | null;
  [key: string]: unknown;
};

function extractWoonplaats(volledigAdres: string | null | undefined): string {
  const addr = String(volledigAdres ?? "").trim();
  if (!addr) return "";
  const match = addr.match(/\b\d{4}\s*[A-Za-z]{2}\b[,\s]+(.+)/);
  if (match) return String(match[1]).trim();
  const parts = addr.split(/[,\n]/);
  const last = parts[parts.length - 1]?.trim();
  return last || addr;
}

const PLANNING_KLEUREN: Exclude<PlanningKleur, null>[] = [
  "groen",
  "oranje",
  "blauw",
  "paars",
];

const KLEUR_DOT: Record<string, string> = {
  groen: "bg-green-500",
  oranje: "bg-orange-400",
  blauw: "bg-sky-400",
  paars: "bg-purple-500",
};

const KLEUR_ROW: Record<string, string> = {
  groen: "bg-green-50",
  oranje: "bg-orange-50",
  blauw: "bg-sky-50",
  paars: "bg-purple-50",
};

/** Korte kleurnaam. */
const KLEUR_NAAM: Record<string, string> = {
  groen: "Groen",
  oranje: "Oranje",
  blauw: "Blauw",
  paars: "Paars",
};

/** Betekenis per markering (zichtbaar in de picker). */
const KLEUR_BETEKENIS: Record<string, string> = {
  groen: "Klaar",
  oranje: "Bezig",
  blauw: "Aanwezig in reserveringenkamer",
  paars: "Klaar in reserveringenkamer",
};

/** Kleuren met planningopmerking-popup + wolkje naast naam. */
const KLEUREN_MET_OPMERKING = new Set<Exclude<PlanningKleur, null>>([
  "oranje",
  "blauw",
  "paars",
]);

const KLEUR_ACCENT: Record<string, string> = {
  oranje: "text-orange-400 hover:text-orange-600",
  blauw: "text-sky-400 hover:text-sky-600",
  paars: "text-purple-400 hover:text-purple-600",
};

const KLEUR_NAAM_TEXT: Record<string, string> = {
  oranje: "font-medium text-orange-700",
  blauw: "font-medium text-sky-700",
  paars: "font-medium text-purple-700",
};

function normalizePlanningKleur(raw: unknown): PlanningKleur {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "groen" || v === "oranje" || v === "blauw" || v === "paars") {
    return v;
  }
  return null;
}

function KleurPicker({
  kleur,
  onSelect,
}: {
  kleur: PlanningKleur;
  onSelect: (next: PlanningKleur) => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(
    null
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const updateMenuPos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    // Open naar rechts onder het bolletje, zodat kleuren niet
    // achter de tabel-overflow verdwijnen.
    const approxWidth = 280;
    const left = Math.min(
      Math.max(8, rect.left),
      window.innerWidth - approxWidth - 8
    );
    setMenuPos({ top: rect.bottom + 6, left });
  }, []);

  useEffect(() => {
    if (!open) return;
    updateMenuPos();
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onReposition = () => updateMenuPos();
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("scroll", onReposition, true);
    window.addEventListener("resize", onReposition);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("scroll", onReposition, true);
      window.removeEventListener("resize", onReposition);
    };
  }, [open, updateMenuPos]);

  const currentLabel = kleur
    ? `${KLEUR_NAAM[kleur]} — ${KLEUR_BETEKENIS[kleur]}`
    : "Wit — Nieuw";

  return (
    <div ref={wrapRef} className="relative inline-flex justify-center">
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          setOpen((v) => {
            const next = !v;
            if (next) updateMenuPos();
            return next;
          });
        }}
        title={currentLabel}
        aria-label={currentLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`h-5 w-5 rounded-full border-2 transition hover:scale-110 ${
          kleur
            ? `${KLEUR_DOT[kleur]} border-transparent`
            : "border-stone-300 bg-white"
        }`}
      />
      {open && menuPos && (
        <div
          ref={menuRef}
          role="listbox"
          className="fixed z-[80] w-[17.5rem] rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg"
          style={{ top: menuPos.top, left: menuPos.left }}
        >
          <div className="flex flex-col gap-0.5">
            {PLANNING_KLEUREN.map((k) => (
              <button
                key={k}
                type="button"
                role="option"
                aria-selected={kleur === k}
                onClick={() => {
                  onSelect(k);
                  setOpen(false);
                }}
                className={`flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-stone-50 ${
                  kleur === k ? "bg-stone-50 ring-1 ring-koopje-orange/30" : ""
                }`}
              >
                <span
                  className={`h-5 w-5 shrink-0 rounded-full border border-black/5 ${KLEUR_DOT[k]}`}
                  aria-hidden
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-koopje-black">
                    {KLEUR_NAAM[k]}
                  </span>
                  <span className="block text-xs text-stone-500">
                    {KLEUR_BETEKENIS[k]}
                  </span>
                </span>
              </button>
            ))}
            <button
              type="button"
              role="option"
              aria-selected={kleur == null}
              onClick={() => {
                onSelect(null);
                setOpen(false);
              }}
              className={`flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-stone-50 ${
                kleur == null ? "bg-stone-50 ring-1 ring-koopje-orange/30" : ""
              }`}
            >
              <span
                className="h-5 w-5 shrink-0 rounded-full border-2 border-stone-300 bg-white"
                aria-hidden
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-koopje-black">
                  Wit
                </span>
                <span className="block text-xs text-stone-500">Nieuw</span>
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function OpmerkingPopup({
  naam,
  opmerking,
  kleur,
  onSave,
  onClose,
}: {
  naam: string;
  opmerking: string;
  kleur: Exclude<PlanningKleur, null> | null;
  onSave: (v: string) => void;
  onClose: () => void;
}) {
  const [val, setVal] = useState(opmerking);
  const verplicht = kleur === "oranje";
  const betekenis =
    kleur && KLEUR_BETEKENIS[kleur]
      ? `${KLEUR_NAAM[kleur]} — ${KLEUR_BETEKENIS[kleur]}`
      : null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-1 text-base font-semibold text-koopje-black">{naam}</h3>
        {betekenis ? (
          <p className="mb-1 text-xs text-stone-500">{betekenis}</p>
        ) : null}
        <p className="mb-3 text-sm text-koopje-black/70">
          Planningopmerking
          {verplicht ? " (verplicht bij oranje)" : ""}
        </p>
        <textarea
          autoFocus
          className="w-full rounded-xl border border-stone-200 p-3 text-sm focus:border-koopje-orange focus:outline-none"
          rows={4}
          value={val}
          onChange={(e) => setVal(e.target.value)}
          placeholder="Voeg een opmerking toe…"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-stone-200 px-4 py-2 text-sm text-stone-600 hover:bg-stone-50"
          >
            Annuleren
          </button>
          <button
            type="button"
            onClick={() => {
              onSave(val);
              onClose();
            }}
            className="rounded-xl bg-koopje-orange px-4 py-2 text-sm font-medium text-white hover:bg-koopje-orange/90"
          >
            Opslaan
          </button>
        </div>
      </div>
    </div>
  );
}

function CopyCell({ value }: { value: string | null | undefined }) {
  const [copied, setCopied] = useState(false);
  const phone = String(value ?? "").trim();
  if (!phone) return <span className="text-stone-300">—</span>;

  const handleCopy = () => {
    navigator.clipboard.writeText(phone).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="block w-full text-left text-sm text-koopje-orange underline underline-offset-2 hover:text-koopje-orange/80"
      title="Klik om te kopiëren"
    >
      {copied ? "✓ Gekopieerd" : phone}
    </button>
  );
}

export default function AlleRittenTabel({
  orders,
  onPatch,
  onDelete,
}: {
  orders: AlleRittenOrder[];
  onPatch: (id: string, fields: Record<string, unknown>) => void;
  onDelete: (id: string) => void;
}) {
  const [popup, setPopup] = useState<{
    id: string;
    naam: string;
    opmerking: string;
    kleur: Exclude<PlanningKleur, null> | null;
  } | null>(null);

  const openOpmerkingPopup = useCallback((order: AlleRittenOrder) => {
    const k = normalizePlanningKleur(order.planning_kleur);
    setPopup({
      id: order.id,
      naam: String(order.naam ?? ""),
      opmerking: String(order.planning_opmerking ?? ""),
      kleur: k,
    });
  }, []);

  const handleKleurSelect = useCallback(
    (order: AlleRittenOrder, next: PlanningKleur) => {
      onPatch(order.id, { planning_kleur: next });
      if (next && KLEUREN_MET_OPMERKING.has(next)) {
        setPopup({
          id: order.id,
          naam: String(order.naam ?? ""),
          opmerking: String(order.planning_opmerking ?? ""),
          kleur: next,
        });
      }
    },
    [onPatch]
  );

  const handleOpmerkingSave = useCallback(
    (id: string, val: string) => {
      onPatch(id, { planning_opmerking: val || null });
    },
    [onPatch]
  );

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const fillerCols = useTableFillerCols(wrapperRef, tableRef, [orders.length]);

  const headers = [
    "", // kleur
    "Voorkeursdatum",
    "Meenemen?",
    "Naam",
    "Product(en)",
    "Woonplaats",
    "Opmerkingen klant",
    "Order nr.",
    "Bedrag",
    "Al betaald",
    "Te betalen",
    "Telefoon",
    "Email",
    "Voorkeurstijd",
    "Aangemaakt door",
    "", // delete
  ];

  if (orders.length === 0) {
    return <p className="text-sm text-stone-400">Geen ritjes.</p>;
  }

  return (
    <>
      {popup && (
        <OpmerkingPopup
          naam={popup.naam}
          opmerking={popup.opmerking}
          kleur={popup.kleur}
          onSave={(v) => handleOpmerkingSave(popup.id, v)}
          onClose={() => setPopup(null)}
        />
      )}
      <div
        ref={wrapperRef}
        className="overflow-x-auto rounded-xl border-2 border-stone-200 bg-white shadow-sm"
        style={{ scrollbarGutter: "stable both-edges" }}
      >
        <div className="mobile-table-scale">
        <table ref={tableRef} className="w-full min-w-max border-collapse text-left text-sm">
          <thead>
            <tr className="bg-stone-100">
              {headers.map((h, i) => (
                <th
                  key={i}
                  className="whitespace-nowrap border border-stone-200 px-2 py-2 text-xs font-medium text-stone-700"
                >
                  {h}
                </th>
              ))}
              <TableFillerHeaderCells count={fillerCols} />
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => {
              const kleur = normalizePlanningKleur(order.planning_kleur);
              const rowBg = kleur ? KLEUR_ROW[kleur] : "";
              const heeftOpmerkingUi =
                kleur != null && KLEUREN_MET_OPMERKING.has(kleur);
              const woonplaats = extractWoonplaats(order.volledig_adres as string);
              const telefoon = String(order.telefoon_e164 ?? order.telefoon_nummer ?? "").trim();
              const prijs = typeof order.bestelling_totaal_prijs === "number"
                ? `€ ${order.bestelling_totaal_prijs.toFixed(2)}`
                : "";

              return (
                <tr key={order.id} className={`border-b border-stone-100 last:border-0 ${rowBg}`}>
                  {/* Kleur */}
                  <td className="border border-stone-200 px-2 py-1.5 text-center">
                    <KleurPicker
                      kleur={kleur}
                      onSelect={(next) => handleKleurSelect(order, next)}
                    />
                  </td>

                  {/* Voorkeursdatum */}
                  <td className="border border-stone-200 px-2 py-1.5">
                    <EditableCell
                      value={String(order.datum_opmerking ?? "")}
                      onSave={(v) => onPatch(order.id, { datum_opmerking: v || null })}
                      placeholder="—"
                    />
                  </td>

                  {/* Meenemen */}
                  <td className="border border-stone-200 px-2 py-1.5 text-center">
                    <MeenemenToggle
                      value={order.meenemen_in_planning === true}
                      onChange={(v) => onPatch(order.id, { meenemen_in_planning: v })}
                    />
                  </td>

                  {/* Naam */}
                  <td className="border border-stone-200 px-2 py-1.5 min-w-[8rem]">
                    {heeftOpmerkingUi && kleur ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => openOpmerkingPopup(order)}
                          className={`shrink-0 ${KLEUR_ACCENT[kleur] ?? "text-stone-400"}`}
                          title={
                            order.planning_opmerking
                              ? String(order.planning_opmerking)
                              : "Planningopmerking bekijken / aanpassen"
                          }
                          aria-label="Planningopmerking"
                        >
                          💬
                        </button>
                        <EditableCell
                          value={String(order.naam ?? "")}
                          onSave={(v) => onPatch(order.id, { naam: v || null })}
                          className={
                            KLEUR_NAAM_TEXT[kleur] ?? "font-medium text-koopje-black"
                          }
                          placeholder="—"
                        />
                      </div>
                    ) : (
                      <EditableCell
                        value={String(order.naam ?? "")}
                        onSave={(v) => onPatch(order.id, { naam: v || null })}
                        className="font-medium text-koopje-black"
                        placeholder="—"
                      />
                    )}
                  </td>

                  {/* Producten */}
                  <td className="border border-stone-200 p-0 min-w-[10rem]">
                    <ProductenCell
                      value={String(order.producten ?? "")}
                      lineItemsJson={(order.line_items_json as string | null | undefined) ?? null}
                      bestellingTotaalPrijs={typeof order.bestelling_totaal_prijs === "number" ? order.bestelling_totaal_prijs : null}
                      onSaveMulti={async (fields) => {
                        onPatch(order.id, fields);
                      }}
                    />
                  </td>

                  {/* Woonplaats / volledig adres */}
                  <td className="border border-stone-200 px-2 py-1.5 min-w-[7rem]">
                    <EditableCell
                      value={String(order.volledig_adres ?? "")}
                      displayValue={woonplaats}
                      onSave={(v) => onPatch(order.id, { volledig_adres: v || null })}
                      placeholder="—"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Opmerkingen klant (+ achtergrondverhaal bij reparatie) */}
                  <td className="border border-stone-200 p-0 min-w-[10rem] max-w-[16rem]">
                    <OpmerkingKlantCell
                      value={String(order.opmerkingen_klant ?? "")}
                      onSave={async (v) =>
                        onPatch(order.id, { opmerkingen_klant: v.trim() || null })
                      }
                      {...(String(order.source ?? "").toLowerCase() === "reparatie"
                        ? {
                            achtergrondverhaal: String(
                              order.achtergrondverhaal ?? ""
                            ),
                            onSaveAchtergrondverhaal: async (v: string) =>
                              onPatch(order.id, {
                                achtergrondverhaal: v.trim() || null,
                              }),
                          }
                        : {})}
                    />
                  </td>

                  {/* Ordernummer */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap">
                    <EditableCell
                      value={String(order.order_nummer ?? "")}
                      onSave={(v) => onPatch(order.id, { order_nummer: v || null })}
                      placeholder="—"
                      className="text-stone-500"
                    />
                  </td>

                  {/* Bedrag */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap">
                    <EditableCell
                      value={typeof order.bestelling_totaal_prijs === "number"
                        ? String(order.bestelling_totaal_prijs)
                        : ""}
                      onSave={(v) => {
                        const num = parseFloat(v.replace(",", "."));
                        onPatch(order.id, { bestelling_totaal_prijs: Number.isFinite(num) ? num : null });
                      }}
                      placeholder="—"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Al betaald */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap">
                    <EditableCell
                      value={typeof order.al_betaald === "number" ? String(order.al_betaald) : ""}
                      onSave={(v) => {
                        const num = parseFloat(v.replace(",", "."));
                        onPatch(order.id, {
                          al_betaald: Number.isFinite(num) ? num : null,
                        });
                      }}
                      placeholder="0"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Te betalen */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap">
                    <EditableCell
                      value={typeof order.te_betalen === "number" ? String(order.te_betalen) : ""}
                      onSave={(v) => {
                        const num = parseFloat(v.replace(",", "."));
                        const te = Number.isFinite(num) ? num : null;
                        onPatch(order.id, {
                          te_betalen: te,
                          betaald: te != null ? te < 0.01 : false,
                        });
                      }}
                      placeholder="0"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Telefoon (bewerkbaar + kopieer) */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap min-w-[8rem]">
                    <EditableCell
                      value={String(order.telefoon_nummer ?? "")}
                      displayValue={telefoon || undefined}
                      onSave={(v) => onPatch(order.id, { telefoon_nummer: v || null })}
                      placeholder="—"
                      className="text-koopje-orange underline underline-offset-2"
                      onDisplayClick={() => {
                        if (telefoon) navigator.clipboard.writeText(telefoon);
                      }}
                    />
                  </td>

                  {/* Email */}
                  <td className="border border-stone-200 px-2 py-1.5 min-w-[10rem]">
                    <EditableCell
                      value={String(order.email ?? "")}
                      onSave={(v) => onPatch(order.id, { email: v || null })}
                      placeholder="—"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Voorkeurstijd */}
                  <td className="border border-stone-200 px-2 py-1.5 min-w-[8rem]">
                    <EditableCell
                      value={String(order.bezorgtijd_voorkeur ?? "")}
                      onSave={(v) => onPatch(order.id, { bezorgtijd_voorkeur: v || null })}
                      placeholder="—"
                      className="text-stone-600"
                    />
                  </td>

                  {/* Aangemaakt door (MP / reparatie) */}
                  <td className="border border-stone-200 px-2 py-1.5 whitespace-nowrap text-stone-600">
                    {String(order.aangemaakt_door ?? "").trim() || "—"}
                  </td>

                  {/* Delete */}
                  <td className="border border-stone-200 px-1 py-1 text-center">
                    <button
                      type="button"
                      onClick={() => onDelete(order.id)}
                      className="rounded p-1 text-stone-400 hover:bg-red-50 hover:text-red-500 transition"
                      title="Verwijder order"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                          d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </td>
                  <TableFillerBodyCells count={fillerCols} />
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </div>
    </>
  );
}

function EditableCell({
  value,
  displayValue,
  onSave,
  placeholder,
  className,
  onDisplayClick,
}: {
  value: string;
  /** Wat getoond wordt in display-mode (standaard = value). */
  displayValue?: string;
  onSave: (v: string) => void;
  placeholder?: string;
  className?: string;
  /** Extra actie bij klik op de display-knop (bijv. kopiëren). Dubbel-klik start edit. */
  onDisplayClick?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  const commit = () => {
    setEditing(false);
    if (draft !== value) onSave(draft);
  };

  if (editing) {
    return (
      <input
        autoFocus
        className="w-full rounded border border-koopje-orange px-1 py-0.5 text-sm focus:outline-none"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") { setEditing(false); setDraft(value); }
        }}
      />
    );
  }

  const shown = displayValue !== undefined ? displayValue : value;

  if (onDisplayClick) {
    // Single click → actie (kopiëren); double click → edit
    return (
      <button
        type="button"
        className={`w-full text-left text-sm hover:underline hover:decoration-dotted ${className ?? "text-stone-600"}`}
        onClick={onDisplayClick}
        onDoubleClick={() => { setDraft(value); setEditing(true); }}
        title="Klik om te kopiëren, dubbelklik om te bewerken"
      >
        {shown || <span className="text-stone-300">{placeholder ?? "—"}</span>}
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`w-full text-left text-sm hover:underline hover:decoration-dotted ${className ?? "text-stone-600"}`}
      onClick={() => { setDraft(value); setEditing(true); }}
    >
      {shown || <span className="text-stone-300">{placeholder ?? "—"}</span>}
    </button>
  );
}

function MeenemenToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!value)}
      className={`rounded-lg px-2 py-0.5 text-xs font-medium transition ${
        value
          ? "bg-green-100 text-green-700 hover:bg-green-200"
          : "bg-stone-100 text-stone-500 hover:bg-stone-200"
      }`}
    >
      {value ? "ja" : "nee"}
    </button>
  );
}
