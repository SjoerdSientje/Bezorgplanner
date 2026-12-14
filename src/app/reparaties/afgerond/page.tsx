"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import Header from "@/components/Header";
import { formatKlantOrderPrijs } from "@/lib/klant-orderhistorie-shared";
import { reparatieSoortLabel, type ReparatieSoort } from "@/lib/reparaties";

type AfgerondeOrder = {
  id: string;
  type: string;
  order_nummer: string | null;
  naam: string | null;
  producten: string | null;
  bestelling_totaal_prijs: number | null;
  afgerond_at: string | null;
  datum: string | null;
};

const SOORTEN = new Set<ReparatieSoort>([
  "reparatie_deur",
  "reparatie_ophalen",
  "reparatie_terugbrengen",
  "reparatie_winkel",
]);

function typeLabel(type: string): string {
  if (SOORTEN.has(type as ReparatieSoort)) {
    return reparatieSoortLabel(type as ReparatieSoort);
  }
  return type || "—";
}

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

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">
        <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 sm:py-12">
          <div className="mb-6 flex items-center gap-4">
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
              Afgeronde reparaties
            </h1>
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
                    <th className="px-3 py-2 text-right">Totaal</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-200">
                  {orders.map((order) => (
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
                        {typeLabel(order.type)}
                      </td>
                      <td className="max-w-xs px-3 py-2 text-koopje-black/80">
                        <span className="line-clamp-3 whitespace-pre-wrap">
                          {order.producten?.trim() || "—"}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-koopje-black">
                        {formatKlantOrderPrijs(totaalNumber(order.bestelling_totaal_prijs))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
