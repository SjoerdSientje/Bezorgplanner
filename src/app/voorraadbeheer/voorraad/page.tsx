"use client";

import { useCallback, useEffect, useMemo, useState, Fragment } from "react";
import Link from "next/link";
import Header from "@/components/Header";
import IncomingDeliveriesModal from "@/components/IncomingDeliveriesModal";
import NewProductsModal from "@/components/NewProductsModal";
import {
  LOW_STOCK_THRESHOLD,
  effectiveLowStockThreshold,
  type InventoryMutationGroup,
  type InventoryProductRow,
  type InventorySource,
} from "@/lib/inventory";
import {
  attachInventoryStockPool,
  groupInventoryByStockPool,
  underlyingStockLabel,
  type InventoryListEntry,
} from "@/lib/inventory-stock-pools";
import { getAmsterdamCalendarDate } from "@/lib/planning-date";
import { matchesSearchQuery } from "@/lib/search-match";

type Stats = {
  totalProducts: number;
  lowStock: number;
  outOfStock: number;
  mutationsToday: number;
};

type Filter = "alle" | "fiets" | "onderdeel" | "accessoire" | "overig";
const FILTER_LABELS: Record<Filter, string> = {
  alle: "Alle producten",
  fiets: "Fietsen",
  onderdeel: "Onderdelen",
  accessoire: "Accessoires",
  overig: "Overige",
};

type StockFilter = "alle" | "laag" | "uitverkocht";

type MutationType = "inkomend" | "uitgaand" | "correctie";

type ProductMutationDraft = {
  quantity: string;
  note: string;
};

function defaultMutationDraft(): ProductMutationDraft {
  return { quantity: "1", note: "" };
}

/** Toon restock-datum (toekomst) of levertijd-tekst. */
function displayLevertijd(product: InventoryProductRow): string {
  const restock = String(product.restock_datum ?? "").trim().slice(0, 10);
  const today = getAmsterdamCalendarDate(0);
  if (/^\d{4}-\d{2}-\d{2}$/.test(restock) && restock > today) {
    const [y, m, d] = restock.split("-").map(Number);
    return new Intl.DateTimeFormat("nl-NL", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  return product.levertijd?.trim() || "—";
}

function reservedOf(product: InventoryProductRow): number {
  return Math.max(0, Math.floor(Number(product.reserved_quantity ?? 0)));
}

function sellableOf(product: InventoryProductRow): number {
  if (typeof product.sellable_quantity === "number") return product.sellable_quantity;
  return product.stock_quantity - reservedOf(product);
}

function reservationOrderStatusLabel(status: string): string {
  switch (status) {
    case "ritjes_vandaag":
      return "ritjes vandaag";
    case "gepland":
      return "gepland";
    case "bezorgd":
      return "bezorgd";
    case "mp_orders":
      return "mp-orders";
    case "opgehaald":
      return "opgehaald";
    default:
      return status;
  }
}

function formatReservationWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("nl-NL", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** Vollediger tijdstip voor mutatie-oorzaak (datum + tijd). */
function formatMutationWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("nl-NL", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function mutationTypeLabel(t: MutationType): string {
  switch (t) {
    case "inkomend":
      return "Inkomend";
    case "uitgaand":
      return "Uitgaand";
    case "correctie":
      return "Correctie";
    default:
      return t;
  }
}

/** Leesbare oorzaak: Shopify-order #…, scan, handmatig, enz. */
function mutationCauseLabel(m: {
  source: InventorySource;
  orderReference: string | null;
  note: string | null;
}): string {
  const ref = String(m.orderReference ?? "").trim();
  if (ref) {
    switch (m.source) {
      case "shopify":
        return `Shopify-order ${ref}`;
      case "marktplaats":
        return `Marktplaats-order ${ref}`;
      case "reparatie":
        return `Reparatie ${ref}`;
      case "moneybird":
        return `Moneybird ${ref}`;
      case "winkel":
        return `Winkel · ${ref}`;
      default:
        return `Order ${ref}`;
    }
  }

  const note = String(m.note ?? "").trim();
  if (note) {
    const fromNote = note.match(
      /(?:order|factuur|offerte)\s+#?([A-Za-z0-9._/-]+)/i
    );
    if (fromNote?.[1]) {
      const src = sourceLabel(m.source);
      return src !== "—" ? `${src}-order ${fromNote[1]}` : `Order ${fromNote[1]}`;
    }
  }

  switch (m.source) {
    case "winkel":
      return "Winkel-scan";
    case "handmatig":
      return "Handmatige mutatie";
    case "shopify":
      return "Shopify (geen ordernummer)";
    case "marktplaats":
      return "Marktplaats (geen ordernummer)";
    case "reparatie":
      return "Reparatie (geen referentie)";
    case "moneybird":
      return "Moneybird (geen referentie)";
    default:
      return sourceLabel(m.source);
  }
}

function stockClass(qty: number, threshold: number = LOW_STOCK_THRESHOLD): string {
  if (qty <= 0) return "text-red-600 font-semibold";
  if (threshold > 0 && qty <= threshold) return "text-orange-600 font-semibold";
  return "text-green-700 font-semibold";
}

function sourceLabel(source: InventorySource | null): string {
  switch (source) {
    case "shopify":
      return "Shopify";
    case "marktplaats":
      return "Marktplaats";
    case "moneybird":
      return "Moneybird";
    case "winkel":
      return "Winkel";
    case "handmatig":
      return "Handmatig";
    case "reparatie":
      return "Reparatie";
    default:
      return "—";
  }
}

type LinkedShopifyProduct = {
  shopifyProductId: number;
  title: string;
  status: string;
  role: "hoofd" | "gekoppeld" | "aftrek";
  deductQuantity: number | null;
  note: string | null;
};

function linkRoleLabel(role: LinkedShopifyProduct["role"]): string {
  switch (role) {
    case "hoofd":
      return "Hoofd";
    case "aftrek":
      return "Aftrek";
    default:
      return "Gekoppeld";
  }
}

function matchesInventorySearch(product: InventoryProductRow, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  const hay = `${product.title} ${product.stock_pool_title ?? ""} ${product.model_name ?? ""} ${product.color_name ?? ""} ${product.category} ${product.levertijd ?? ""} ${product.restock_datum ?? ""} ${product.opmerking ?? ""}`;
  return matchesSearchQuery(hay, q);
}

function poolTotals(members: InventoryProductRow[]) {
  const stock = members.reduce((sum, product) => sum + Number(product.stock_quantity || 0), 0);
  const reserved = members.reduce((sum, product) => sum + reservedOf(product), 0);
  const sellable = members.reduce((sum, product) => sum + sellableOf(product), 0);
  const thresholds = members
    .map((product) => effectiveLowStockThreshold(product.low_stock_threshold))
    .filter((value) => value > 0);
  return {
    stock,
    reserved,
    sellable,
    threshold: thresholds.length > 0 ? Math.min(...thresholds) : 0,
  };
}

function memberMatchesStockFilter(product: InventoryProductRow, stockFilter: StockFilter): boolean {
  if (stockFilter === "alle") return true;
  const sellable = sellableOf(product);
  const threshold = effectiveLowStockThreshold(product.low_stock_threshold);
  if (stockFilter === "laag") return sellable > 0 && threshold > 0 && sellable <= threshold;
  return sellable <= 0;
}

function PoolStock({ members }: { members: InventoryProductRow[] }) {
  const totals = poolTotals(members);
  return (
    <span
      className="inline-flex items-center gap-1"
      title="Som van de onderliggende voorraden"
    >
      <span
        className={`font-medium tabular-nums ${stockClass(totals.sellable, totals.threshold)}`}
      >
        {totals.stock}
      </span>
      {totals.reserved > 0 && (
        <span
          className="inline-flex items-center text-amber-500"
          title={`${totals.reserved} gereserveerd`}
          aria-label={`${totals.reserved} gereserveerd`}
        >
          <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="currentColor" aria-hidden>
            <path d="M10 2.5L18 17H2L10 2.5z" />
          </svg>
        </span>
      )}
    </span>
  );
}

export default function VoorraadbeheerPage() {
  const [products, setProducts] = useState<InventoryProductRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [filter, setFilter] = useState<Filter>("alle");
  const [stockFilter, setStockFilter] = useState<StockFilter>("alle");
  const [inventorySearch, setInventorySearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [mutationsOpen, setMutationsOpen] = useState(false);
  const [incomingOpen, setIncomingOpen] = useState(false);
  const [newProductsOpen, setNewProductsOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [mutationsLoading, setMutationsLoading] = useState(false);
  const [mutationsError, setMutationsError] = useState<string | null>(null);
  const [mutationGroups, setMutationGroups] = useState<InventoryMutationGroup[]>([]);
  const [mutationsDate, setMutationsDate] = useState<string | null>(null);

  const [editProduct, setEditProduct] = useState<InventoryProductRow | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [manageStep, setManageStep] = useState<"pick" | "mutate">("pick");
  const [manageSelectedIds, setManageSelectedIds] = useState<Set<string>>(new Set());
  const [manageSearch, setManageSearch] = useState("");
  const [manageMutationsById, setManageMutationsById] = useState<
    Record<string, ProductMutationDraft>
  >({});

  const [mutationType, setMutationType] = useState<MutationType>("inkomend");
  const [quantity, setQuantity] = useState("0");
  const [note, setNote] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editLevertijd, setEditLevertijd] = useState("");
  const [editRestockDatum, setEditRestockDatum] = useState("");
  const [editOpmerking, setEditOpmerking] = useState("");
  const [editLowStockThreshold, setEditLowStockThreshold] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [savingOpmerkingId, setSavingOpmerkingId] = useState<string | null>(null);
  const [expandedLinkId, setExpandedLinkId] = useState<string | null>(null);
  const [linksByProductId, setLinksByProductId] = useState<
    Record<string, LinkedShopifyProduct[]>
  >({});
  const [linksLoadingId, setLinksLoadingId] = useState<string | null>(null);
  const [linksErrorById, setLinksErrorById] = useState<Record<string, string>>({});

  const [stockDetailId, setStockDetailId] = useState<string | null>(null);
  const [stockDetailLoading, setStockDetailLoading] = useState(false);
  const [stockDetailError, setStockDetailError] = useState<string | null>(null);
  const [stockDetail, setStockDetail] = useState<{
    stockQuantity: number;
    reservedQuantity: number;
    sellableQuantity: number;
    reservations: Array<{
      reservationId: string;
      quantity: number;
      source: "shopify" | "marktplaats" | "reparatie";
      externalOrderId: string;
      orderNummer: string | null;
      customerName: string | null;
      customerPhone: string | null;
      voorkeursdatum: string | null;
      reservationCreatedAt: string | null;
      orderStatus: string | null;
      inRitjesVandaag: boolean;
      ritjesSinceAt: string | null;
      ritjesSinceLabel: string | null;
      moneybirdInvoice: {
        id: string;
        number: string | null;
        state: string | null;
        isDraft: boolean;
      } | null;
      moneybirdEstimateNumber: string | null;
    }>;
    recentMutations: Array<{
      id: string;
      mutationType: MutationType;
      quantity: number;
      stockBefore: number;
      stockAfter: number;
      source: InventorySource;
      note: string | null;
      orderReference: string | null;
      orderProducten: string | null;
      createdAt: string;
    }>;
  } | null>(null);
  const [reservationActionKey, setReservationActionKey] = useState<string | null>(
    null
  );

  const load = useCallback(async (runSync = false) => {
    if (runSync) setSyncing(true);
    else setLoading(true);
    setError(null);
    try {
      if (runSync) {
        const syncRes = await fetch("/api/inventory", { method: "POST" });
        const syncData = await syncRes.json();
        if (!syncRes.ok) throw new Error(syncData?.error ?? "Synchroniseren mislukt");
        setMessage(
          `Shopify gesynchroniseerd: ${syncData.updated ?? 0} bijgewerkt` +
            (syncData.removed ? `, ${syncData.removed} concept/archief verwijderd` : "") +
            (syncData.enqueued
              ? `, ${syncData.enqueued} nieuw in wachtrij`
              : "") +
            "."
        );
      }

      const res = await fetch("/api/inventory", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Laden mislukt");
      setProducts(data.products ?? []);
      setStats(data.stats ?? null);
      setPendingCount(Number(data.pendingCount ?? 0));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Laden mislukt");
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  const pooledProducts = useMemo(
    () => products.map((product) => attachInventoryStockPool(product)),
    [products]
  );

  const managePickProducts = useMemo(() => {
    return pooledProducts.filter((p) => matchesInventorySearch(p, manageSearch));
  }, [pooledProducts, manageSearch]);

  const manageSelectedProducts = useMemo(() => {
    return pooledProducts.filter((p) => manageSelectedIds.has(p.id));
  }, [pooledProducts, manageSelectedIds]);

  const allEntries = useMemo(
    () => groupInventoryByStockPool(pooledProducts),
    [pooledProducts]
  );

  const displayedEntries = useMemo(() => {
    return allEntries.filter((entry) => {
      const members = entry.kind === "pool" ? entry.members : [entry.product];
      if (filter !== "alle" && !members.some((product) => product.category === filter)) {
        return false;
      }
      const searchOk =
        entry.kind === "pool"
          ? matchesSearchQuery(entry.title, inventorySearch) ||
            members.some((product) => matchesInventorySearch(product, inventorySearch))
          : matchesInventorySearch(entry.product, inventorySearch);
      if (!searchOk) return false;
      if (stockFilter === "alle") return true;
      if (entry.kind === "pool") {
        const totals = poolTotals(members);
        const totalMatches =
          stockFilter === "laag"
            ? totals.sellable > 0 &&
              totals.threshold > 0 &&
              totals.sellable <= totals.threshold
            : totals.sellable <= 0;
        return totalMatches || members.some((product) => memberMatchesStockFilter(product, stockFilter));
      }
      return memberMatchesStockFilter(entry.product, stockFilter);
    });
  }, [allEntries, filter, stockFilter, inventorySearch]);

  const toggleStockFilter = (f: StockFilter) => {
    setStockFilter((prev) => (prev === f ? "alle" : f));
  };

  const openStockDetail = async (product: InventoryProductRow) => {
    setStockDetailId(product.id);
    setStockDetailLoading(true);
    setStockDetailError(null);
    setStockDetail(null);
    try {
      const res = await fetch(
        `/api/inventory/${product.id}/reservations?t=${Date.now()}`,
        { cache: "no-store" }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Laden mislukt");
      setStockDetail({
        stockQuantity: Number(data.stockQuantity ?? product.stock_quantity),
        reservedQuantity: Number(data.reservedQuantity ?? 0),
        sellableQuantity: Number(
          data.sellableQuantity ?? sellableOf(product)
        ),
        reservations: Array.isArray(data.reservations)
          ? data.reservations.map(
              (r: {
                reservationId?: string;
                quantity?: number;
                source?: string;
                externalOrderId?: string;
                orderNummer?: string | null;
                customerName?: string | null;
                customerPhone?: string | null;
                voorkeursdatum?: string | null;
                reservationCreatedAt?: string | null;
                orderStatus?: string | null;
                inRitjesVandaag?: boolean;
                ritjesSinceAt?: string | null;
                ritjesSinceLabel?: string | null;
                moneybirdInvoice?: {
                  id?: string;
                  number?: string | null;
                  state?: string | null;
                  isDraft?: boolean;
                } | null;
                moneybirdEstimateNumber?: string | null;
              }) => ({
                reservationId: String(r.reservationId ?? ""),
                quantity: Number(r.quantity ?? 0),
                source: (r.source === "marktplaats" || r.source === "reparatie"
                  ? r.source
                  : "shopify") as "shopify" | "marktplaats" | "reparatie",
                externalOrderId: String(r.externalOrderId ?? ""),
                orderNummer: r.orderNummer ?? null,
                customerName: r.customerName ?? null,
                customerPhone: r.customerPhone ?? null,
                voorkeursdatum: r.voorkeursdatum ?? null,
                reservationCreatedAt: r.reservationCreatedAt ?? null,
                orderStatus: r.orderStatus ?? null,
                inRitjesVandaag: Boolean(r.inRitjesVandaag),
                ritjesSinceAt: r.ritjesSinceAt ?? null,
                ritjesSinceLabel: r.ritjesSinceLabel ?? null,
                moneybirdInvoice: r.moneybirdInvoice?.id
                  ? {
                      id: String(r.moneybirdInvoice.id),
                      number: r.moneybirdInvoice.number ?? null,
                      state: r.moneybirdInvoice.state ?? null,
                      isDraft: Boolean(r.moneybirdInvoice.isDraft),
                    }
                  : null,
                moneybirdEstimateNumber: r.moneybirdEstimateNumber ?? null,
              })
            )
          : [],
        recentMutations: Array.isArray(data.recentMutations)
          ? data.recentMutations.map(
              (m: {
                id?: string;
                mutationType?: string;
                quantity?: number;
                stockBefore?: number;
                stockAfter?: number;
                source?: string;
                note?: string | null;
                orderReference?: string | null;
                orderProducten?: string | null;
                createdAt?: string;
              }) => ({
                id: String(m.id ?? ""),
                mutationType: (m.mutationType === "inkomend" ||
                m.mutationType === "uitgaand" ||
                m.mutationType === "correctie"
                  ? m.mutationType
                  : "correctie") as MutationType,
                quantity: Number(m.quantity ?? 0),
                stockBefore: Number(m.stockBefore ?? 0),
                stockAfter: Number(m.stockAfter ?? 0),
                source: (m.source as InventorySource) || "handmatig",
                note: m.note ?? null,
                orderReference: m.orderReference ?? null,
                orderProducten: m.orderProducten ?? null,
                createdAt: String(m.createdAt ?? ""),
              })
            )
          : [],
      });
    } catch (e) {
      setStockDetailError(e instanceof Error ? e.message : "Laden mislukt");
    } finally {
      setStockDetailLoading(false);
    }
  };

  const commitReservation = async (r: {
    source: "shopify" | "marktplaats" | "reparatie";
    externalOrderId: string;
    orderNummer: string | null;
  }) => {
    if (!stockDetailId || !r.externalOrderId) return;
    const key = `commit:${r.source}:${r.externalOrderId}`;
    setReservationActionKey(key);
    setStockDetailError(null);
    try {
      const res = await fetch("/api/inventory/reservations/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: r.source,
          externalOrderId: r.externalOrderId,
          orderReference: r.orderNummer || r.externalOrderId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data?.error === "string" ? data.error : "Afronden mislukt"
        );
      }
      const product = products.find((p) => p.id === stockDetailId);
      if (product) await openStockDetail(product);
      await load(false);
      setMessage(
        `Reservering ${r.orderNummer || r.externalOrderId} afgerond — voorraad afgeschreven.`
      );
    } catch (e) {
      setStockDetailError(e instanceof Error ? e.message : "Afronden mislukt");
    } finally {
      setReservationActionKey(null);
    }
  };

  const cancelReservation = async (r: {
    source: "shopify" | "marktplaats" | "reparatie";
    externalOrderId: string;
    orderNummer: string | null;
  }) => {
    if (!stockDetailId || !r.externalOrderId) return;
    const label = r.orderNummer || r.externalOrderId;
    if (
      !window.confirm(
        `Reservering ${label} annuleren?\n\nDe reservering verdwijnt; voorraad wordt niet afgeschreven.`
      )
    ) {
      return;
    }
    const key = `cancel:${r.source}:${r.externalOrderId}`;
    setReservationActionKey(key);
    setStockDetailError(null);
    try {
      const res = await fetch("/api/inventory/reservations/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: r.source,
          externalOrderId: r.externalOrderId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data?.error === "string" ? data.error : "Annuleren mislukt"
        );
      }
      const product = products.find((p) => p.id === stockDetailId);
      if (product) await openStockDetail(product);
      await load(false);
      setMessage(`Reservering ${label} geannuleerd.`);
    } catch (e) {
      setStockDetailError(e instanceof Error ? e.message : "Annuleren mislukt");
    } finally {
      setReservationActionKey(null);
    }
  };

  const stockCell = (product: InventoryProductRow) => {
    const reserved = reservedOf(product);
    const sellable = sellableOf(product);
    return (
      <button
        type="button"
        onClick={() => openStockDetail(product)}
        className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-left hover:bg-stone-100 focus:outline-none focus:ring-1 focus:ring-koopje-orange/40"
        title="Voorraaddetail openen"
      >
        <span className={`font-medium tabular-nums ${stockClass(sellable, effectiveLowStockThreshold(product.low_stock_threshold))}`}>
          {product.stock_quantity}
        </span>
        {reserved > 0 && (
          <span
            className="inline-flex items-center text-amber-500"
            title={`${reserved} gereserveerd`}
            aria-label={`${reserved} gereserveerd`}
          >
            <svg
              viewBox="0 0 20 20"
              className="h-3.5 w-3.5"
              fill="currentColor"
              aria-hidden
            >
              <path d="M10 2.5L18 17H2L10 2.5z" />
            </svg>
          </span>
        )}
      </button>
    );
  };

  const openMutationsModal = async () => {
    setMutationsOpen(true);
    setMutationsLoading(true);
    setMutationsError(null);
    try {
      const res = await fetch("/api/inventory/mutations", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Laden mislukt");
      setMutationGroups(data.groups ?? []);
      setMutationsDate(data.date ?? null);
    } catch (e) {
      setMutationsError(e instanceof Error ? e.message : "Laden mislukt");
    } finally {
      setMutationsLoading(false);
    }
  };

  const resetMutationForm = () => {
    setMutationType("inkomend");
    setQuantity("0");
    setNote("");
  };

  const toggleLinkedProducts = async (productId: string) => {
    if (expandedLinkId === productId) {
      setExpandedLinkId(null);
      return;
    }
    setExpandedLinkId(productId);
    if (linksByProductId[productId]) return;

    setLinksLoadingId(productId);
    setLinksErrorById((prev) => {
      const next = { ...prev };
      delete next[productId];
      return next;
    });
    try {
      const res = await fetch(`/api/inventory/${productId}/links`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Koppelingen laden mislukt");
      setLinksByProductId((prev) => ({
        ...prev,
        [productId]: (data.links ?? []) as LinkedShopifyProduct[],
      }));
    } catch (e) {
      setLinksErrorById((prev) => ({
        ...prev,
        [productId]: e instanceof Error ? e.message : "Koppelingen laden mislukt",
      }));
    } finally {
      setLinksLoadingId(null);
    }
  };

  const linkedProductsPanel = (productId: string) => {
    if (expandedLinkId !== productId) return null;
    const links = linksByProductId[productId];
    const err = linksErrorById[productId];
    return (
      <div className="mt-2 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm">
        <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-stone-400">
          Gekoppelde Shopify-producten
        </p>
        {linksLoadingId === productId && (
          <p className="text-stone-500">Laden…</p>
        )}
        {err && <p className="text-red-600">{err}</p>}
        {links && links.length === 0 && !err && linksLoadingId !== productId && (
          <p className="text-stone-500">Geen Shopify-koppelingen gevonden.</p>
        )}
        {links && links.length > 0 && (
          <ul className="space-y-2">
            {links.map((link) => (
              <li key={link.shopifyProductId} className="leading-snug">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-stone-500 ring-1 ring-stone-200">
                    {linkRoleLabel(link.role)}
                  </span>
                  {link.deductQuantity != null && link.deductQuantity > 1 && (
                    <span className="text-xs text-stone-500">×{link.deductQuantity}</span>
                  )}
                  {link.status && link.status !== "active" && (
                    <span className="text-xs text-amber-700">{link.status}</span>
                  )}
                </div>
                <p className="mt-0.5 text-stone-800">{link.title}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const openEditModal = (product: InventoryProductRow) => {
    setEditProduct(product);
    setEditTitle(product.title ?? "");
    setEditLevertijd(product.levertijd ?? "");
    setEditRestockDatum(
      product.restock_datum ? String(product.restock_datum).slice(0, 10) : ""
    );
    setEditOpmerking(product.opmerking ?? "");
    setEditLowStockThreshold(
      product.low_stock_threshold != null
        ? String(product.low_stock_threshold)
        : String(LOW_STOCK_THRESHOLD)
    );
    resetMutationForm();
    setError(null);
  };

  const openManageModal = () => {
    setManageOpen(true);
    setManageStep("pick");
    setManageSelectedIds(new Set());
    setManageSearch("");
    setManageMutationsById({});
    resetMutationForm();
    setError(null);
  };

  const closeModals = () => {
    setEditProduct(null);
    setManageOpen(false);
    setManageStep("pick");
    setManageSelectedIds(new Set());
    setManageSearch("");
    setManageMutationsById({});
  };

  const toggleManageProduct = (productId: string) => {
    setManageSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  const toggleAllManagePick = () => {
    const visibleIds = managePickProducts.map((p) => p.id);
    const allSelected =
      visibleIds.length > 0 && visibleIds.every((id) => manageSelectedIds.has(id));
    setManageSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of visibleIds) next.delete(id);
      } else {
        for (const id of visibleIds) next.add(id);
      }
      return next;
    });
  };

  const goToManageMutate = () => {
    if (manageSelectedIds.size === 0) {
      setError("Selecteer minstens één product.");
      return;
    }
    const drafts: Record<string, ProductMutationDraft> = {};
    for (const id of Array.from(manageSelectedIds)) {
      drafts[id] = manageMutationsById[id] ?? defaultMutationDraft();
    }
    setManageMutationsById(drafts);
    setMutationType("inkomend");
    setManageStep("mutate");
    setError(null);
  };

  const updateManageMutation = (
    productId: string,
    patch: Partial<ProductMutationDraft>
  ) => {
    setManageMutationsById((prev) => ({
      ...prev,
      [productId]: { ...(prev[productId] ?? defaultMutationDraft()), ...patch },
    }));
  };

  const saveOpmerkingInline = async (productId: string, opmerking: string) => {
    const current = products.find((p) => p.id === productId);
    const next = opmerking.trim() || null;
    const prev = current?.opmerking?.trim() || null;
    if (next === prev) return;

    setSavingOpmerkingId(productId);
    setError(null);
    // Optimistisch
    setProducts((list) =>
      list.map((p) => (p.id === productId ? { ...p, opmerking: next } : p))
    );
    try {
      const res = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId, opmerking: opmerking }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Opmerking opslaan mislukt");
      const updated = data.product as InventoryProductRow;
      setProducts((list) =>
        list.map((p) => (p.id === updated.id ? { ...p, opmerking: updated.opmerking } : p))
      );
    } catch (e) {
      // Rollback
      if (current) {
        setProducts((list) =>
          list.map((p) => (p.id === productId ? { ...p, opmerking: current.opmerking } : p))
        );
      }
      setError(e instanceof Error ? e.message : "Opmerking opslaan mislukt");
    } finally {
      setSavingOpmerkingId(null);
    }
  };

  const opmerkingInput = (product: InventoryProductRow, className: string) => (
    <textarea
      key={`${product.id}-${product.opmerking ?? ""}`}
      defaultValue={product.opmerking ?? ""}
      placeholder="Typ een opmerking…"
      rows={4}
      disabled={savingOpmerkingId === product.id}
      onBlur={(e) => {
        void saveOpmerkingInline(product.id, e.target.value);
      }}
      className={`${className} min-h-[5.5rem] resize-y leading-snug`}
      aria-label={`Opmerking voor ${product.title}`}
    />
  );

  const saveProductMeta = async (product: InventoryProductRow) => {
    setSavingMeta(true);
    setError(null);
    try {
      const thresholdRaw = editLowStockThreshold.trim();
      const thresholdPayload =
        thresholdRaw === ""
          ? null
          : (() => {
              const n = parseInt(thresholdRaw, 10);
              if (!Number.isFinite(n) || n < 0) {
                throw new Error("Drempel moet een geheel getal ≥ 0 zijn.");
              }
              return n;
            })();

      const title = editTitle.trim();
      if (!title) throw new Error("Titel mag niet leeg zijn.");

      const payload: Record<string, unknown> = {
        productId: product.id,
        title,
        levertijd: editLevertijd,
        opmerking: editOpmerking,
        low_stock_threshold: thresholdPayload,
      };
      // Restock alleen meesturen als verkoopbaar ≤ 0 (anders server weigert).
      if (sellableOf(product) <= 0) {
        payload.restock_datum = editRestockDatum.trim() || null;
      }

      const res = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Opslaan mislukt");
      const updated = data.product as InventoryProductRow;
      setProducts((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      if (editProduct?.id === updated.id) setEditProduct({ ...editProduct, ...updated });
      setEditTitle(updated.title ?? "");
      setEditRestockDatum(
        updated.restock_datum ? String(updated.restock_datum).slice(0, 10) : ""
      );
      setEditLowStockThreshold(
        updated.low_stock_threshold != null
          ? String(updated.low_stock_threshold)
          : String(LOW_STOCK_THRESHOLD)
      );
      if (data.shopifyPush && data.shopifyPush.ok === false) {
        setMessage(
          `Lokaal opgeslagen, maar Shopify-update mislukt: ${data.shopifyPush.detail ?? "onbekend"}`
        );
      } else {
        const n = data.shopifyPush?.updated;
        setMessage(
          typeof n === "number"
            ? `Levertijd/restock opgeslagen op ${n} Shopify-product(en).`
            : "Productinfo opgeslagen."
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Opslaan mislukt");
    } finally {
      setSavingMeta(false);
    }
  };

  const submitMutation = async (product: InventoryProductRow) => {
    const qty = parseInt(quantity, 10);
    if (!Number.isFinite(qty) || qty < 0) {
      setError("Ongeldig aantal.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // Bewaar levertijd/restock/opmerking/drempel mee als die gewijzigd zijn.
      const thresholdRaw = editLowStockThreshold.trim();
      const thresholdPayload =
        thresholdRaw === ""
          ? null
          : (() => {
              const n = parseInt(thresholdRaw, 10);
              if (!Number.isFinite(n) || n < 0) {
                throw new Error("Drempel moet een geheel getal ≥ 0 zijn.");
              }
              return n;
            })();
      const title = editTitle.trim();
      if (!title) throw new Error("Titel mag niet leeg zijn.");
      const metaPayload: Record<string, unknown> = {
        productId: product.id,
        title,
        levertijd: editLevertijd,
        opmerking: editOpmerking,
        low_stock_threshold: thresholdPayload,
      };
      if (sellableOf(product) <= 0) {
        metaPayload.restock_datum = editRestockDatum.trim() || null;
      }
      const metaRes = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metaPayload),
      });
      const metaData = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok) throw new Error(metaData?.error ?? "Opslaan mislukt");
      const shopifyWarn =
        metaData.shopifyPush && metaData.shopifyPush.ok === false
          ? String(metaData.shopifyPush.detail ?? "Shopify-update mislukt")
          : null;

      // Aantal 0 = alleen info opslaan (geen voorraadmutatie), behalve bij correctie → voorraad op 0.
      const skipStockMutation = qty === 0 && mutationType !== "correctie";
      if (!skipStockMutation) {
        const res = await fetch("/api/inventory/mutate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: product.id,
            mutationType,
            quantity: qty,
            note,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error ?? "Mutatie mislukt");
      }

      closeModals();
      if (shopifyWarn) {
        setMessage(
          `${skipStockMutation ? "Lokaal opgeslagen" : "Voorraad bijgewerkt"}, maar Shopify niet: ${shopifyWarn}`
        );
      } else {
        setMessage(skipStockMutation ? "Opgeslagen." : "Voorraad bijgewerkt.");
      }
      await load(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Mutatie mislukt");
    } finally {
      setSaving(false);
    }
  };

  const submitBulkMutation = async () => {
    if (manageSelectedProducts.length === 0) {
      setError("Geen producten geselecteerd.");
      return;
    }

    for (const product of manageSelectedProducts) {
      const draft = manageMutationsById[product.id] ?? defaultMutationDraft();
      const qty = parseInt(draft.quantity, 10);
      if (!Number.isFinite(qty) || qty < 0) {
        setError(`Ongeldig aantal voor ${product.title}.`);
        return;
      }
    }

    setSaving(true);
    setError(null);
    let ok = 0;
    const failed: string[] = [];

    try {
      for (const product of manageSelectedProducts) {
        const draft = manageMutationsById[product.id] ?? defaultMutationDraft();
        const qty = parseInt(draft.quantity, 10);
        const res = await fetch("/api/inventory/mutate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: product.id,
            mutationType,
            quantity: qty,
            note: draft.note.trim() || undefined,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          failed.push(`${product.title}: ${data?.error ?? "mislukt"}`);
        } else {
          ok += 1;
        }
      }

      if (ok > 0) {
        closeModals();
        setMessage(
          failed.length > 0
            ? `${ok} product(en) bijgewerkt. ${failed.length} mislukt: ${failed.slice(0, 2).join(" | ")}`
            : `${ok} product(en) bijgewerkt.`
        );
        await load(false);
      } else {
        setError(failed[0] ?? "Mutatie mislukt voor alle geselecteerde producten.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Mutatie mislukt");
    } finally {
      setSaving(false);
    }
  };

  const bulkMutationForm = () => (
    <>
      <p className="mt-1 text-sm text-stone-600">
        Kies het mutatietype voor de hele lijst; stel per product het aantal in (
        {manageSelectedProducts.length} geselecteerd).
      </p>

      <p className="mt-3 text-xs font-medium uppercase tracking-wide text-stone-400">
        Mutatietype (voor alle producten)
      </p>
      <div className="mt-2 flex gap-2">
        {(["inkomend", "uitgaand", "correctie"] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setMutationType(t)}
            className={`flex-1 rounded-lg px-2 py-2 text-xs font-medium capitalize ${
              mutationType === t
                ? "bg-koopje-orange text-white"
                : "border border-stone-200 text-koopje-black"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <ul className="mt-4 max-h-[min(24rem,55vh)] space-y-3 overflow-y-auto pr-1">
        {manageSelectedProducts.map((p) => {
          const draft = manageMutationsById[p.id] ?? defaultMutationDraft();
          return (
            <li
              key={p.id}
              className="rounded-xl border border-stone-200 bg-stone-50/60 p-3"
            >
              <div className="mb-2 flex items-start justify-between gap-2">
                <p className="min-w-0 flex-1 text-sm font-medium leading-snug text-koopje-black">
                  {p.title}
                </p>
                <span className={`shrink-0 text-xs ${stockClass(p.stock_quantity, effectiveLowStockThreshold(p.low_stock_threshold))}`}>
                  nu: {p.stock_quantity}
                </span>
              </div>

              <div className="grid grid-cols-[5rem_1fr] gap-2">
                <div>
                  <label className="block text-[10px] font-medium uppercase text-stone-400">
                    {mutationType === "correctie" ? "Nieuw" : "Aantal"}
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={draft.quantity}
                    onChange={(e) => updateManageMutation(p.id, { quantity: e.target.value })}
                    className="mt-0.5 w-full rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium uppercase text-stone-400">
                    Opmerking
                  </label>
                  <input
                    type="text"
                    value={draft.note}
                    onChange={(e) => updateManageMutation(p.id, { note: e.target.value })}
                    placeholder="Optioneel"
                    className="mt-0.5 w-full rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-sm"
                  />
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="mt-6 flex justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            setManageStep("pick");
            setError(null);
          }}
          className="rounded-xl px-4 py-2 text-sm text-stone-600"
        >
          Terug
        </button>
        <button type="button" onClick={closeModals} className="rounded-xl px-4 py-2 text-sm text-stone-600">
          Annuleren
        </button>
        <button
          type="button"
          onClick={() => void submitBulkMutation()}
          disabled={saving}
          className="rounded-xl bg-koopje-orange px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {saving ? "Opslaan…" : `${manageSelectedProducts.length} producten opslaan`}
        </button>
      </div>
    </>
  );

  const managePickForm = () => {
    const allSelectedVisible =
      managePickProducts.length > 0 &&
      managePickProducts.every((p) => manageSelectedIds.has(p.id));

    return (
      <>
        <p className="mt-1 text-sm text-stone-600">
          Selecteer producten; daarna stel je per product de mutatie in (bijv. 5× V20, 6× V8).
        </p>

        <label className="mt-4 block text-xs font-medium text-stone-500">Zoeken</label>
        <input
          type="search"
          value={manageSearch}
          onChange={(e) => setManageSearch(e.target.value)}
          placeholder="Filter producten…"
          autoFocus
          className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm"
        />

        <div className="mt-3 flex items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-stone-600">
            <input
              type="checkbox"
              checked={allSelectedVisible}
              onChange={toggleAllManagePick}
              className="h-4 w-4 rounded accent-koopje-orange"
            />
            Alles selecteren ({managePickProducts.length})
          </label>
          <span className="text-xs text-stone-500">{manageSelectedIds.size} gekozen</span>
        </div>

        <ul className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-stone-200">
          {managePickProducts.map((p) => {
            const selected = manageSelectedIds.has(p.id);
            return (
              <li key={p.id} className="border-b border-stone-100 last:border-b-0">
                <label
                  className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm hover:bg-stone-50 ${
                    selected ? "bg-koopje-orange-light/40" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => toggleManageProduct(p.id)}
                    className="h-4 w-4 shrink-0 rounded accent-koopje-orange"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-koopje-black">{p.title}</span>
                    {p.stock_pool_title ? (
                      <span className="block truncate text-[11px] font-normal text-stone-400">
                        Totaal: {p.stock_pool_title}
                      </span>
                    ) : null}
                  </span>
                  <span className={`shrink-0 text-xs ${stockClass(p.stock_quantity, effectiveLowStockThreshold(p.low_stock_threshold))}`}>
                    {p.stock_quantity}
                  </span>
                </label>
              </li>
            );
          })}
          {managePickProducts.length === 0 && (
            <li className="px-3 py-6 text-center text-sm text-stone-400">Geen producten gevonden.</li>
          )}
        </ul>

        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={closeModals} className="rounded-xl px-4 py-2 text-sm text-stone-600">
            Annuleren
          </button>
          <button
            type="button"
            onClick={goToManageMutate}
            disabled={manageSelectedIds.size === 0}
            className="rounded-xl bg-koopje-orange px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            Doorgaan ({manageSelectedIds.size})
          </button>
        </div>
      </>
    );
  };

  const metaFields = (product: InventoryProductRow) => {
    const sellable = sellableOf(product);
    const restockEditable = sellable <= 0;
    return (
    <div className="mt-3 space-y-3 rounded-xl border border-stone-100 bg-stone-50/80 p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-stone-400">Productinfo</p>
      <div>
        <label className="block text-xs font-medium text-stone-500">Titel</label>
        <input
          type="text"
          value={editTitle}
          onChange={(e) => setEditTitle(e.target.value)}
          placeholder="Naam van de voorraadregel"
          className="mt-1 w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm"
        />
        <p className="mt-1 text-xs text-stone-400">
          Alleen de naam in voorraadbeheer — Shopify-producttitels blijven ongewijzigd.
        </p>
      </div>
      <div>
        <label className="block text-xs font-medium text-stone-500">
          Levertijd{" "}
          <span className="font-normal normal-case text-stone-400">
            (Shopify metafield custom.levertijd)
          </span>
        </label>
        <input
          type="text"
          value={editLevertijd}
          onChange={(e) => setEditLevertijd(e.target.value)}
          placeholder="Bijv. 3–5 werkdagen"
          className="mt-1 w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm"
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-stone-500">
          Restock-datum{" "}
          <span className="font-normal normal-case text-stone-400">
            (Shopify metafield custom.restock_datum)
          </span>
        </label>
        <input
          type="date"
          value={editRestockDatum}
          onChange={(e) => {
            if (!restockEditable) return;
            setEditRestockDatum(e.target.value);
          }}
          disabled={!restockEditable}
          className="mt-1 w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm disabled:cursor-not-allowed disabled:bg-stone-100 disabled:text-stone-500"
        />
        <p className="mt-1 text-xs text-stone-400">
          {restockEditable
            ? "Alleen bewerkbaar bij verkoopbare voorraad ≤ 0. Toekomstige datum overschrijft de levertijd-weergave in de lijst."
            : "Alleen bewerkbaar bij verkoopbare voorraad ≤ 0. Bij aanvullen wordt de restock-datum automatisch op vandaag gezet."}
        </p>
      </div>
      <div>
        <label className="block text-xs font-medium text-stone-500">
          Voorraad-laag appje bij ≤
        </label>
        <input
          type="number"
          min={0}
          step={1}
          inputMode="numeric"
          value={editLowStockThreshold}
          onChange={(e) => setEditLowStockThreshold(e.target.value)}
          placeholder={String(LOW_STOCK_THRESHOLD)}
          className="mt-1 w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm"
        />
        <p className="mt-1 text-xs text-stone-400">
          Alleen het “laag”-appje. Bij verkoopbare voorraad 0 gaat altijd een
          uitverkocht-appje. Standaard {LOW_STOCK_THRESHOLD}; vul 0 in om het
          laag-appje uit te zetten.
        </p>
      </div>
      <div>
        <label className="block text-xs font-medium text-stone-500">Opmerking</label>
        <textarea
          value={editOpmerking}
          onChange={(e) => setEditOpmerking(e.target.value)}
          rows={2}
          placeholder="Optionele notitie…"
          className="mt-1 min-h-[3.5rem] w-full resize-y rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm leading-snug"
        />
      </div>
      <button
        type="button"
        onClick={() => saveProductMeta(product)}
        disabled={savingMeta}
        className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-koopje-black hover:bg-stone-50 disabled:opacity-50"
      >
        {savingMeta ? "Opslaan…" : "Alleen info opslaan"}
      </button>
    </div>
    );
  };

  const mutationForm = (product: InventoryProductRow, onSubmit: () => void) => (
    <>
      <p className="mt-1 text-sm text-stone-600">{editTitle.trim() || product.title}</p>
      <p className="mt-1 text-sm">
        Huidige voorraad:{" "}
        <span className={stockClass(product.stock_quantity, effectiveLowStockThreshold(product.low_stock_threshold))}>{product.stock_quantity}</span>
      </p>

      {metaFields(product)}

      <p className="mt-4 text-xs font-medium uppercase tracking-wide text-stone-400">Voorraadmutatie</p>

      <div className="mt-2 flex gap-2">
        {(["inkomend", "uitgaand", "correctie"] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setMutationType(t)}
            className={`flex-1 rounded-lg px-2 py-2 text-xs font-medium capitalize ${
              mutationType === t
                ? "bg-koopje-orange text-white"
                : "border border-stone-200 text-koopje-black"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <label className="mt-4 block text-xs font-medium text-stone-500">
        {mutationType === "correctie" ? "Nieuwe voorraad" : "Aantal"}
      </label>
      <input
        type="number"
        min={0}
        value={quantity}
        onChange={(e) => setQuantity(e.target.value)}
        className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm"
      />

      <label className="mt-3 block text-xs font-medium text-stone-500">Mutatie-opmerking (optioneel)</label>
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm"
      />

      <div className="mt-6 flex justify-end gap-2">
        <button type="button" onClick={closeModals} className="rounded-xl px-4 py-2 text-sm text-stone-600">
          Annuleren
        </button>
        <button
          type="button"
          onClick={onSubmit}
          disabled={saving}
          className="rounded-xl bg-koopje-orange px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {saving ? "Opslaan…" : "Voorraad opslaan"}
        </button>
      </div>
    </>
  );

  const mobileProductCard = (product: InventoryProductRow, nested: boolean) => (
    <div
      key={product.id}
      className={
        nested
          ? "rounded-lg border border-stone-200 bg-stone-50 p-3"
          : "rounded-xl border border-stone-200 bg-white p-4 shadow-sm"
      }
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => toggleLinkedProducts(product.id)}
            title={product.title}
            className="w-full text-left font-medium leading-snug text-koopje-black underline decoration-stone-300 underline-offset-2 hover:decoration-koopje-orange"
          >
            {nested ? underlyingStockLabel(product.title) : product.title}
            <span className="ml-1 text-xs font-normal text-stone-400 no-underline">
              {expandedLinkId === product.id ? "▾" : "▸"}
            </span>
          </button>
          <p className="mt-0.5 text-xs capitalize text-stone-500">
            {nested ? "Onderliggende voorraad" : FILTER_LABELS[product.category as Filter] ?? product.category}
          </p>
          {linkedProductsPanel(product.id)}
        </div>
        <span className="shrink-0">{stockCell(product)}</span>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-2 text-sm">
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-xs font-medium uppercase text-stone-400">
            Levertijd
          </span>
          <span className="min-w-0 text-stone-700">{displayLevertijd(product)}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium uppercase text-stone-400">
            Opmerking
            {savingOpmerkingId === product.id ? (
              <span className="ml-1 normal-case text-stone-400">opslaan…</span>
            ) : null}
          </span>
          {opmerkingInput(
            product,
            "w-full rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-sm text-stone-700 placeholder:text-stone-300 focus:border-koopje-orange focus:outline-none focus:ring-1 focus:ring-koopje-orange"
          )}
        </div>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-stone-100 pt-3">
        <span className="text-xs text-stone-400">{sourceLabel(product.last_mutation_source)}</span>
        <button
          type="button"
          onClick={() => openEditModal(product)}
          className="rounded-lg border border-koopje-orange px-3 py-1.5 text-xs font-medium text-koopje-orange hover:bg-koopje-orange-light"
        >
          Aanpassen
        </button>
      </div>
    </div>
  );

  const desktopProductRows = (product: InventoryProductRow, nested: boolean) => (
    <Fragment key={product.id}>
      <tr className={nested ? "border-t border-stone-100 bg-stone-50/80" : "border-t border-stone-100 hover:bg-stone-50/50"}>
        <td className={`max-w-[14rem] py-3 font-medium text-koopje-black xl:max-w-xs ${nested ? "pl-8 pr-4" : "px-4"}`}>
          <button
            type="button"
            onClick={() => toggleLinkedProducts(product.id)}
            title={product.title}
            className="w-full text-left underline decoration-stone-300 underline-offset-2 hover:decoration-koopje-orange"
          >
            <span className="line-clamp-2">
              {nested ? underlyingStockLabel(product.title) : product.title}
            </span>
            <span className="mt-0.5 block text-xs font-normal text-stone-400 no-underline">
              {expandedLinkId === product.id
                ? "Verberg Shopify-koppelingen"
                : "Toon Shopify-koppelingen"}
            </span>
          </button>
        </td>
        <td className="px-3 py-3 capitalize text-stone-600">
          {nested ? (
            <span className="text-xs normal-case text-stone-400">Variant</span>
          ) : (
            FILTER_LABELS[product.category as Filter] ?? product.category
          )}
        </td>
        <td className="px-3 py-3">{stockCell(product)}</td>
        <td className="max-w-[8rem] px-3 py-3 text-stone-700">
          <span className="line-clamp-2">{displayLevertijd(product)}</span>
        </td>
        <td className="min-w-[14rem] max-w-[22rem] px-3 py-2 xl:max-w-[28rem]">
          {opmerkingInput(
            product,
            `w-full rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm text-stone-700 placeholder:text-stone-300 hover:border-stone-200 focus:border-koopje-orange focus:bg-white focus:outline-none focus:ring-1 focus:ring-koopje-orange ${
              savingOpmerkingId === product.id ? "opacity-60" : ""
            }`
          )}
        </td>
        <td className="hidden px-3 py-3 text-stone-500 lg:table-cell">
          {sourceLabel(product.last_mutation_source)}
        </td>
        <td className="px-4 py-3 text-right">
          <button
            type="button"
            onClick={() => openEditModal(product)}
            className="rounded-lg border border-koopje-orange px-3 py-1.5 text-xs font-medium text-koopje-orange hover:bg-koopje-orange-light"
          >
            Aanpassen
          </button>
        </td>
      </tr>
      {expandedLinkId === product.id && (
        <tr className="border-t border-stone-50 bg-stone-50/80">
          <td colSpan={7} className="px-4 py-3">
            {linkedProductsPanel(product.id)}
          </td>
        </tr>
      )}
    </Fragment>
  );

  const renderEntry = (entry: InventoryListEntry<InventoryProductRow>, layout: "mobile" | "desktop") => {
    if (entry.kind === "product") {
      return layout === "mobile"
        ? mobileProductCard(entry.product, false)
        : desktopProductRows(entry.product, false);
    }
    const category = entry.members[0]?.category;
    if (layout === "mobile") {
      return (
        <div key={entry.id} className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium leading-snug text-koopje-black">{entry.title}</p>
              <p className="mt-0.5 text-xs text-stone-500">
                Totaal van de onderliggende voorraden
                {category ? ` · ${FILTER_LABELS[category as Filter] ?? category}` : ""}
              </p>
            </div>
            <span className="shrink-0">
              <PoolStock members={entry.members} />
            </span>
          </div>
          <div className="mt-3 space-y-3 border-t border-stone-100 pt-3">
            {entry.members.map((member) => mobileProductCard(member, true))}
          </div>
        </div>
      );
    }
    return (
      <Fragment key={entry.id}>
        <tr className="border-t border-stone-200 bg-white">
          <td className="max-w-[14rem] px-4 py-3 font-medium text-koopje-black xl:max-w-xs">
            <span className="line-clamp-2">{entry.title}</span>
            <span className="mt-0.5 block text-xs font-normal text-stone-400">
              Totaal van de onderliggende voorraden
            </span>
          </td>
          <td className="px-3 py-3 capitalize text-stone-600">
            {category ? FILTER_LABELS[category as Filter] ?? category : "—"}
          </td>
          <td className="px-3 py-3">
            <PoolStock members={entry.members} />
          </td>
          <td className="px-3 py-3 text-stone-400">—</td>
          <td className="px-3 py-3 text-xs text-stone-400">Per variant</td>
          <td className="hidden px-3 py-3 text-stone-400 lg:table-cell">—</td>
          <td className="px-4 py-3" />
        </tr>
        {entry.members.map((member) => desktopProductRows(member, true))}
      </Fragment>
    );
  };

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">
        <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
          <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <Link href="/voorraadbeheer" className="text-koopje-black/60 hover:text-koopje-black" aria-label="Terug">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
              </Link>
              <div>
                <h1 className="text-xl font-semibold text-koopje-black sm:text-2xl">Voorraadbeheer</h1>
                <p className="text-sm text-koopje-black/60">
                  Lokale voorraad; sync Shopify-catalogus via knop rechtsboven
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setNewProductsOpen(true)}
                className="relative rounded-xl border border-koopje-orange/40 bg-orange-50 px-4 py-2 text-sm font-medium text-koopje-black hover:bg-orange-100"
              >
                Nieuwe producten
                {pendingCount > 0 && (
                  <span className="ml-2 inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-koopje-orange px-1.5 py-0.5 text-xs font-semibold text-white">
                    {pendingCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setIncomingOpen(true)}
                className="rounded-xl border border-koopje-orange/40 bg-orange-50 px-4 py-2 text-sm font-medium text-koopje-black hover:bg-orange-100"
              >
                Inkomende leveringen
              </button>
              <button
                type="button"
                onClick={() => load(true)}
                disabled={syncing}
                className="rounded-xl border border-koopje-black/20 bg-white px-4 py-2 text-sm font-medium text-koopje-black hover:bg-koopje-black/5 disabled:opacity-50"
              >
                {syncing ? "Synchroniseren…" : "Opnieuw syncen"}
              </button>
            </div>
          </div>

          {stats && (
            <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <button
                type="button"
                onClick={() => setStockFilter("alle")}
                className={`rounded-xl border px-4 py-3 text-left transition ${
                  stockFilter === "alle"
                    ? "border-koopje-orange bg-koopje-orange-light"
                    : "border-stone-200 bg-stone-50 hover:bg-stone-100"
                }`}
              >
                <p className="text-xs text-stone-500">Totaal producten</p>
                <p className="mt-1 text-2xl font-semibold text-koopje-black">{stats.totalProducts}</p>
              </button>
              <button
                type="button"
                onClick={() => toggleStockFilter("laag")}
                className={`rounded-xl border px-4 py-3 text-left transition ${
                  stockFilter === "laag"
                    ? "border-orange-400 bg-orange-50"
                    : "border-stone-200 bg-stone-50 hover:bg-stone-100"
                }`}
              >
                <p className="text-xs text-stone-500">Laag op voorraad</p>
                <p className="mt-1 text-2xl font-semibold text-koopje-black">{stats.lowStock}</p>
              </button>
              <button
                type="button"
                onClick={() => toggleStockFilter("uitverkocht")}
                className={`rounded-xl border px-4 py-3 text-left transition ${
                  stockFilter === "uitverkocht"
                    ? "border-red-400 bg-red-50"
                    : "border-stone-200 bg-stone-50 hover:bg-stone-100"
                }`}
              >
                <p className="text-xs text-stone-500">Uitverkocht</p>
                <p className="mt-1 text-2xl font-semibold text-koopje-black">{stats.outOfStock}</p>
              </button>
              <button
                type="button"
                onClick={openMutationsModal}
                className="rounded-xl border border-stone-200 bg-stone-50 px-4 py-3 text-left transition hover:bg-stone-100"
              >
                <p className="text-xs text-stone-500">Mutaties vandaag</p>
                <p className="mt-1 text-2xl font-semibold text-koopje-black">{stats.mutationsToday}</p>
              </button>
            </div>
          )}
          {stockFilter !== "alle" && (
            <p className="mb-4 -mt-2 text-xs text-stone-500">
              Filter actief: {stockFilter === "laag" ? "laag op voorraad" : "uitverkocht"} —{" "}
              <button type="button" onClick={() => setStockFilter("alle")} className="text-koopje-orange hover:underline">
                wis filter
              </button>
            </p>
          )}

          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <svg
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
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
                value={inventorySearch}
                onChange={(e) => setInventorySearch(e.target.value)}
                placeholder="Zoek in voorraad…"
                className="w-full rounded-xl border border-stone-200 py-2.5 pl-10 pr-4 text-sm"
              />
            </div>
            <button
              type="button"
              onClick={openManageModal}
              className="shrink-0 rounded-xl bg-koopje-orange px-5 py-2.5 text-sm font-medium text-white hover:bg-koopje-orange/90"
            >
              Voorraad beheren
            </button>
          </div>

          <div className="mb-4 flex flex-wrap gap-2">
            {(["alle", "fiets", "onderdeel", "accessoire", "overig"] as Filter[]).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`rounded-lg px-4 py-2 text-sm font-medium transition ${
                  filter === f
                    ? "bg-koopje-orange text-white"
                    : "border border-stone-200 bg-white text-koopje-black hover:bg-stone-50"
                }`}
              >
                {FILTER_LABELS[f]}
              </button>
            ))}
            <span className="ml-auto self-center text-sm text-stone-500">
              {displayedEntries.length} van {allEntries.length} voorraadregels
            </span>
          </div>

          {message && <p className="mb-3 text-sm text-green-700">{message}</p>}
          {error && !editProduct && !manageOpen && (
            <p className="mb-3 text-sm text-red-600">{error}</p>
          )}

          {loading ? (
            <p className="text-sm text-stone-500">Laden…</p>
          ) : (
            <>
              {/* Mobiel: kaarten */}
              <div className="space-y-3 md:hidden">
                {displayedEntries.map((entry) => renderEntry(entry, "mobile"))}
                {displayedEntries.length === 0 && (
                  <p className="rounded-xl border border-stone-200 px-4 py-8 text-center text-stone-500">
                    {inventorySearch.trim()
                      ? "Geen producten gevonden voor deze zoekopdracht."
                      : "Geen producten gevonden. Klik op \"Opnieuw syncen\"."}
                  </p>
                )}
              </div>

              {/* Desktop: tabel */}
              <div className="hidden overflow-x-auto rounded-xl border border-stone-200 md:block">
                <table className="min-w-full text-left text-sm">
                  <thead className="bg-stone-50 text-xs uppercase text-stone-500">
                    <tr>
                      <th className="px-4 py-3">Product</th>
                      <th className="whitespace-nowrap px-3 py-3">Cat.</th>
                      <th className="whitespace-nowrap px-3 py-3">Voorraad</th>
                      <th className="px-3 py-3">Levertijd</th>
                      <th className="min-w-[14rem] px-3 py-3">Opmerking</th>
                      <th className="hidden px-3 py-3 lg:table-cell">Bron</th>
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {displayedEntries.map((entry) => renderEntry(entry, "desktop"))}
                    {displayedEntries.length === 0 && (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-stone-500">
                          {inventorySearch.trim()
                            ? "Geen producten gevonden voor deze zoekopdracht."
                            : "Geen producten gevonden. Klik op \"Opnieuw syncen\"."}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </main>

      {editProduct && (
        <>
          <div className="fixed inset-0 z-40 bg-black/40" onClick={closeModals} />
          <div className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4">
            <div className="flex max-h-[92vh] w-full max-w-md flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
              <div className="shrink-0 border-b border-stone-100 px-5 py-4">
                <h2 className="text-lg font-semibold text-koopje-black">
                  Voorraad aanpassen
                </h2>
                {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {mutationForm(editProduct, () => submitMutation(editProduct))}
              </div>
            </div>
          </div>
        </>
      )}

      {manageOpen && (
        <>
          <div className="fixed inset-0 z-40 bg-black/40" onClick={closeModals} />
          <div className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4">
            <div
              className={`flex max-h-[92vh] w-full flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl ${
                manageStep === "mutate" ? "max-w-xl" : "max-w-lg"
              }`}
            >
              <div className="shrink-0 border-b border-stone-100 px-5 py-4">
                <h2 className="text-lg font-semibold text-koopje-black">
                  Voorraad beheren
                </h2>
                {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {manageStep === "pick" ? managePickForm() : bulkMutationForm()}
              </div>
            </div>
          </div>
        </>
      )}

      {mutationsOpen && (
        <>
          <div className="fixed inset-0 z-40 bg-black/40" onClick={() => setMutationsOpen(false)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="max-h-[85vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-semibold text-koopje-black">
                  Mutaties vandaag{mutationsDate ? ` — ${mutationsDate}` : ""}
                </h2>
                <button
                  type="button"
                  onClick={() => setMutationsOpen(false)}
                  className="text-stone-400 hover:text-koopje-black"
                  aria-label="Sluiten"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {mutationsLoading && <p className="mt-4 text-sm text-stone-500">Laden…</p>}
              {mutationsError && <p className="mt-4 text-sm text-red-600">{mutationsError}</p>}

              {!mutationsLoading && !mutationsError && mutationGroups.length === 0 && (
                <p className="mt-4 text-sm text-stone-500">Geen mutaties vandaag.</p>
              )}

              {!mutationsLoading && !mutationsError && mutationGroups.length > 0 && (
                <div className="mt-4 space-y-4">
                  {mutationGroups.map((group, idx) => (
                    <div
                      key={`${group.orderReference ?? "geen-order"}-${idx}`}
                      className="rounded-xl border border-stone-200 p-4"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="text-sm font-semibold text-koopje-black">
                          {group.orderReference
                            ? mutationCauseLabel({
                                source: group.mutations[0]?.source ?? "handmatig",
                                orderReference: group.orderReference,
                                note: null,
                              })
                            : "Handmatig / geen order"}
                        </p>
                        <p className="text-xs text-stone-500">
                          {group.firstMutationAt
                            ? formatMutationWhen(group.firstMutationAt)
                            : ""}
                        </p>
                      </div>

                      <div className="mt-3 grid gap-4 sm:grid-cols-2">
                        <div>
                          <p className="text-xs font-medium uppercase text-stone-400">Producten in order</p>
                          {group.orderProducten ? (
                            <ul className="mt-1 space-y-0.5 text-sm text-stone-600">
                              {group.orderProducten.split("\n").map((line, i) => (
                                <li key={i}>{line}</li>
                              ))}
                            </ul>
                          ) : (
                            <p className="mt-1 text-sm text-stone-400">Onbekend (geen order-snapshot)</p>
                          )}
                        </div>

                        <div>
                          <p className="text-xs font-medium uppercase text-stone-400">Werkelijke mutaties</p>
                          <ul className="mt-1 space-y-1.5 text-sm">
                            {group.mutations.map((m) => (
                              <li key={m.id} className="text-stone-700">
                                <span className="font-medium">{mutationTypeLabel(m.mutationType)}</span>{" "}
                                {m.quantity}x {m.productTitle}{" "}
                                <span className="text-stone-400">
                                  ({m.stockBefore} → {m.stockAfter}, {sourceLabel(m.source)})
                                </span>
                                {m.createdAt ? (
                                  <span className="block text-xs text-stone-400">
                                    {formatMutationWhen(m.createdAt)}
                                  </span>
                                ) : null}
                                {m.note && <span className="block text-xs text-stone-400">{m.note}</span>}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-6 flex justify-end">
                <button
                  type="button"
                  onClick={() => setMutationsOpen(false)}
                  className="rounded-xl px-4 py-2 text-sm text-stone-600"
                >
                  Sluiten
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      <IncomingDeliveriesModal
        open={incomingOpen}
        onClose={() => setIncomingOpen(false)}
        onStockChanged={() => void load(false)}
      />
      <NewProductsModal
        open={newProductsOpen}
        onClose={() => setNewProductsOpen(false)}
        onChanged={() => load(false)}
      />

      {stockDetailId && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/40"
            onClick={() => setStockDetailId(null)}
          />
          <div className="fixed inset-x-4 top-[12%] z-50 mx-auto max-h-[80vh] max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-xl sm:inset-x-auto">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-koopje-black">Voorraaddetail</h2>
                <p className="mt-0.5 text-sm text-stone-500">
                  {products.find((p) => p.id === stockDetailId)?.title ?? "Product"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setStockDetailId(null)}
                className="rounded-lg px-2 py-1 text-sm text-stone-600 hover:bg-stone-100"
              >
                ✕
              </button>
            </div>

            {stockDetailLoading ? (
              <p className="mt-4 text-sm text-stone-500">Laden…</p>
            ) : stockDetailError ? (
              <p className="mt-4 text-sm text-red-600">{stockDetailError}</p>
            ) : stockDetail ? (
              <>
                <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-xl border border-stone-200 bg-stone-50 px-2 py-3">
                    <dt className="text-[10px] font-medium uppercase tracking-wide text-stone-400">
                      Werkelijk
                    </dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums text-koopje-black">
                      {stockDetail.stockQuantity}
                    </dd>
                  </div>
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-2 py-3">
                    <dt className="text-[10px] font-medium uppercase tracking-wide text-amber-700/80">
                      Gereserveerd
                    </dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums text-amber-800">
                      {stockDetail.reservedQuantity}
                    </dd>
                  </div>
                  <div className="rounded-xl border border-stone-200 bg-stone-50 px-2 py-3">
                    <dt className="text-[10px] font-medium uppercase tracking-wide text-stone-400">
                      Verkoopbaar
                    </dt>
                    <dd
                      className={`mt-1 text-xl font-semibold tabular-nums ${stockClass(
                        stockDetail.sellableQuantity,
                        effectiveLowStockThreshold(
                          products.find((p) => p.id === stockDetailId)?.low_stock_threshold
                        )
                      )}`}
                    >
                      {stockDetail.sellableQuantity}
                    </dd>
                  </div>
                </dl>

                {stockDetail.reservations.length > 0 ? (
                  <div className="mt-5">
                    <h3 className="text-sm font-semibold text-koopje-black">
                      Reserveringen ({stockDetail.reservations.length})
                    </h3>
                    <ul className="mt-2 space-y-2">
                      {stockDetail.reservations.map((r) => {
                        const busy = Boolean(reservationActionKey);
                        const committing =
                          reservationActionKey ===
                          `commit:${r.source}:${r.externalOrderId}`;
                        const cancelling =
                          reservationActionKey ===
                          `cancel:${r.source}:${r.externalOrderId}`;
                        return (
                        <li
                          key={r.reservationId}
                          className="rounded-xl border border-stone-200 bg-white px-3 py-2.5 text-sm"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-medium text-koopje-black">
                              {r.orderNummer || "Order"}
                            </p>
                            <span className="shrink-0 rounded-md bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">
                              {r.quantity}×
                            </span>
                          </div>
                          <p className="mt-1 text-stone-700">{r.customerName || "—"}</p>
                          <p className="text-stone-500">{r.customerPhone || "geen telefoon"}</p>
                          <p className="mt-1 text-xs text-stone-400">
                            Voorkeursdatum: {r.voorkeursdatum || "—"}
                          </p>
                          <div className="mt-2 space-y-1 text-xs text-stone-600">
                            <p>
                              {r.inRitjesVandaag ? (
                                <>
                                  <span className="font-medium text-emerald-700">
                                    In ritjes vandaag
                                  </span>
                                  {r.ritjesSinceLabel
                                    ? ` · sinds ${r.ritjesSinceLabel}`
                                    : ""}
                                </>
                              ) : (
                                <>
                                  <span className="font-medium text-stone-700">
                                    Niet in ritjes
                                  </span>
                                  {r.orderStatus
                                    ? ` (${reservationOrderStatusLabel(r.orderStatus)})`
                                    : " (order onbekend)"}
                                  {r.ritjesSinceLabel
                                    ? ` · sinds ${r.ritjesSinceLabel}`
                                    : ""}
                                </>
                              )}
                            </p>
                            <p>
                              {r.moneybirdInvoice ? (
                                <>
                                  {r.moneybirdInvoice.isDraft
                                    ? "Conceptfactuur"
                                    : "Factuur"}
                                  {": "}
                                  <span className="font-medium text-koopje-black">
                                    {r.moneybirdInvoice.number ||
                                      r.moneybirdInvoice.id}
                                  </span>
                                  {r.moneybirdInvoice.state &&
                                  !r.moneybirdInvoice.isDraft
                                    ? ` (${r.moneybirdInvoice.state})`
                                    : ""}
                                </>
                              ) : r.moneybirdEstimateNumber ? (
                                <>
                                  Conceptofferte:{" "}
                                  <span className="font-medium text-koopje-black">
                                    {r.moneybirdEstimateNumber}
                                  </span>
                                </>
                              ) : (
                                <span className="text-stone-400">
                                  Geen factuur/offerte gekoppeld
                                </span>
                              )}
                            </p>
                            {r.reservationCreatedAt ? (
                              <p className="text-stone-400">
                                Reservering sinds{" "}
                                {formatReservationWhen(r.reservationCreatedAt)}
                              </p>
                            ) : null}
                          </div>
                          <div className="mt-2.5 flex justify-end gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void cancelReservation(r)}
                              className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 disabled:opacity-50"
                            >
                              {cancelling ? "Annuleren…" : "Annuleren"}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void commitReservation(r)}
                              className="rounded-lg bg-koopje-orange px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                            >
                              {committing ? "Afronden…" : "Afronden"}
                            </button>
                          </div>
                        </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : (
                  <p className="mt-4 text-sm text-stone-500">Geen openstaande reserveringen.</p>
                )}

                <div className="mt-5">
                  <h3 className="text-sm font-semibold text-koopje-black">
                    Mutaties (7 dagen)
                    {stockDetail.recentMutations.length > 0
                      ? ` · ${stockDetail.recentMutations.length}`
                      : ""}
                  </h3>
                  {stockDetail.recentMutations.length === 0 ? (
                    <p className="mt-2 text-sm text-stone-500">
                      Geen mutaties in de afgelopen 7 dagen.
                    </p>
                  ) : (
                    <ul className="mt-2 divide-y divide-stone-100 rounded-xl border border-stone-200">
                      {stockDetail.recentMutations.map((m) => {
                        const cause = mutationCauseLabel(m);
                        const noteExtra =
                          m.note &&
                          m.note.trim() &&
                          !cause.toLowerCase().includes(m.note.trim().toLowerCase()) &&
                          !(
                            m.orderReference &&
                            m.note.toLowerCase().includes(m.orderReference.toLowerCase())
                          )
                            ? m.note.trim()
                            : null;
                        return (
                        <li key={m.id} className="px-3 py-2.5 text-sm">
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-medium text-koopje-black">
                              {mutationTypeLabel(m.mutationType)}{" "}
                              <span className="tabular-nums">{m.quantity}×</span>
                              <span className="font-normal text-stone-500">
                                {" "}
                                ({m.stockBefore} → {m.stockAfter})
                              </span>
                            </p>
                          </div>
                          <p className="mt-1 text-xs font-medium text-koopje-black">
                            {cause}
                          </p>
                          <p className="mt-0.5 text-xs text-stone-500">
                            {m.createdAt ? formatMutationWhen(m.createdAt) : "Tijdstip onbekend"}
                          </p>
                          {noteExtra ? (
                            <p className="mt-0.5 text-xs text-stone-400">{noteExtra}</p>
                          ) : null}
                          {m.orderProducten ? (
                            <p className="mt-0.5 whitespace-pre-wrap text-xs text-stone-400">
                              Orderregels:{" "}
                              {m.orderProducten.split("\n").slice(0, 4).join(" · ")}
                              {m.orderProducten.split("\n").length > 4 ? "…" : ""}
                            </p>
                          ) : null}
                        </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </>
      )}
    </>
  );
}
