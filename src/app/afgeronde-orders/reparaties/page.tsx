"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import Header from "@/components/Header";
import { formatKlantOrderPrijs } from "@/lib/klant-orderhistorie-shared";
import { matchesSearchQuery } from "@/lib/search-match";
import { reparatieOrderTypeLabel } from "@/lib/reparaties";

type AfgerondeOrder = {
  id: string;
  type: string;
  order_nummer: string | null;
  naam: string | null;
  producten: string | null;
  bestelling_totaal_prijs: number | null;
  afgerond_at: string | null;
  datum: string | null;
  achtergrondverhaal?: string | null;
  fiets_ook_opgehaald?: boolean | null;
  gekoppeld_ophalen_order_id?: string | null;
};

function formatDatum(iso: string | null | undefined): string {
  const raw = String(iso ?? "").trim();
  if (!raw) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split("-");
    return `${d}-${m}-${y}`;
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function totaalNumber(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export default function AfgerondeReparatiesPage() {
  const [orders, setOrders] = useState<AfgerondeOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [naamZoek, setNaamZoek] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/reparaties/afgerond", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Laden mislukt");
      setOrders(Array.isArray(data.orders) ? data.orders : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Laden mislukt");
      setOrders([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredOrders = useMemo(
    () =>
      orders.filter((o) => matchesSearchQuery(String(o.naam ?? ""), naamZoek)),
    [orders, naamZoek]
  );

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">
        <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 sm:py-12">
          <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <Link
                href="/afgeronde-orders"
                className="text-koopje-black/60 transition hover:text-koopje-black"
                aria-label="Terug naar afgeronde orders"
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
                Afgeronde reparaties
              </h1>
            </div>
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
          </div>

          <p className="mb-6 text-sm text-koopje-black/60">
            Reparaties die al zijn afgerond, nieuwste bovenaan.
          </p>

          {error && (
            <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}

          {loading ? (
            <p className="text-sm text-koopje-black/50">Laden…</p>
          ) : orders.length === 0 ? (
            <p className="text-sm text-koopje-black/60">Geen afgeronde reparaties.</p>
          ) : filteredOrders.length === 0 ? (
            <p className="text-sm text-koopje-black/60">
              Geen reparaties gevonden voor deze naam.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-stone-200">
              <table className="min-w-full text-left text-sm">
                <thead className="border-b border-stone-200 bg-stone-50 text-xs font-medium uppercase tracking-wide text-koopje-black/50">
                  <tr>
                    <th className="px-3 py-2">Datum</th>
                    <th className="px-3 py-2">Ordernummer</th>
                    <th className="px-3 py-2">Naam</th>
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Producten</th>
                    <th className="px-3 py-2">Achtergrond</th>
                    <th className="px-3 py-2 text-right">Totaal</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-200">
                  {filteredOrders.map((order) => {
                    const achtergrond = String(
                      order.achtergrondverhaal ?? ""
                    ).trim();
                    const isOpen = expandedId === order.id;
                    return (
                      <tr key={order.id} className="bg-white align-top">
                        <td className="whitespace-nowrap px-3 py-2 text-koopje-black">
                          {formatDatum(order.afgerond_at || order.datum)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-koopje-black">
                          {order.order_nummer || "—"}
                        </td>
                        <td className="px-3 py-2 text-koopje-black">
                          {order.naam || "—"}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-koopje-black">
                          {reparatieOrderTypeLabel(order)}
                        </td>
                        <td className="max-w-xs px-3 py-2 text-koopje-black/80">
                          <span className="line-clamp-3 whitespace-pre-wrap">
                            {order.producten?.trim() || "—"}
                          </span>
                        </td>
                        <td className="max-w-sm px-3 py-2 text-koopje-black/80">
                          {!achtergrond ? (
                            <span className="text-koopje-black/40">—</span>
                          ) : (
                            <div>
                              <span
                                className={
                                  isOpen
                                    ? "whitespace-pre-wrap"
                                    : "line-clamp-2 whitespace-pre-wrap"
                                }
                              >
                                {achtergrond}
                              </span>
                              {achtergrond.length > 80 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedId(isOpen ? null : order.id)
                                  }
                                  className="mt-1 block text-xs font-medium text-koopje-orange hover:underline"
                                >
                                  {isOpen ? "Minder" : "Meer"}
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-koopje-black">
                          {formatKlantOrderPrijs(
                            totaalNumber(order.bestelling_totaal_prijs)
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
