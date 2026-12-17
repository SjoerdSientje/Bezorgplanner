"use client";

import { useEffect, useRef, useState } from "react";

type SearchResult = {
  title: string;
  price: string | null;
  stock_quantity?: number | null;
  shopify_product_id?: number;
  shopify_variant_id?: number;
  image_url?: string | null;
};

export type ProductAutocompleteMeta = {
  shopify_product_id?: number;
  shopify_variant_id?: number;
};

type SearchSource = "inventory" | "shopify";
/** Alleen relevant bij searchSource=shopify (MP fiets vs extra). */
export type ShopifyProductKind = "fiets" | "extra";

interface Props {
  label: string;
  value: string;
  onChange: (naam: string, prijs?: string, meta?: ProductAutocompleteMeta) => void;
  placeholder?: string;
  required?: boolean;
  /** inventory = alleen voorraadregels; shopify = live Shopify (MP-orders). */
  searchSource?: SearchSource;
  /**
   * Shopify-filter: fiets = collectie alle-fatbikes;
   * extra = overige actieve producten.
   */
  productKind?: ShopifyProductKind;
}

const DEBOUNCE_MS = 180;
const MIN_QUERY_LEN = 2;

/** Eén gedeelde warmup per browser-tab (MP + reparatie). */
let shopifyWarmupPromise: Promise<void> | null = null;

function warmupShopifyProductSearch(): void {
  if (shopifyWarmupPromise) return;
  shopifyWarmupPromise = fetch("/api/shopify/product-search?warmup=1", {
    cache: "no-store",
  })
    .then(() => undefined)
    .catch(() => {
      // Volgende mount mag opnieuw proberen.
      shopifyWarmupPromise = null;
    });
}

function SuggestionImage({ src, alt }: { src: string | null | undefined; alt: string }) {
  const [failed, setFailed] = useState(false);
  const url = String(src ?? "").trim();
  if (!url || failed) {
    return (
      <span
        className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg bg-stone-100 text-stone-300"
        aria-hidden
      >
        <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.5}
            d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
          />
        </svg>
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt={alt}
      className="h-14 w-14 shrink-0 rounded-lg object-cover bg-stone-100"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export default function ProductAutocomplete({
  label,
  value,
  onChange,
  placeholder,
  required,
  searchSource = "inventory",
  productKind,
}: Props) {
  const [suggestions, setSuggestions] = useState<SearchResult[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [loading, setLoading] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(false);
  const productKindRef = useRef(productKind);
  productKindRef.current = productKind;
  const fetchSeqRef = useRef(0);

  const searchPath =
    searchSource === "shopify" ? "/api/shopify/product-search" : "/api/inventory/search";

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        focusedRef.current = false;
        setShowSuggestions(false);
      }
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Cataloguscache alvast warmen zodat de eerste zoekopdracht niet op Shopify wacht.
  useEffect(() => {
    if (searchSource !== "shopify") return;
    warmupShopifyProductSearch();
  }, [searchSource]);

  // Bij wisselen fiets/extra: suggesties legen; alleen opnieuw zoeken als het veld focus heeft.
  useEffect(() => {
    if (searchSource !== "shopify") return;
    setSuggestions([]);
    setShowSuggestions(false);
    setActiveIndex(-1);
    if (focusedRef.current && value.trim().length >= MIN_QUERY_LEN) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => fetchSuggestions(value), DEBOUNCE_MS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- alleen productKind-wissel
  }, [productKind, searchSource]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  function fetchSuggestions(query: string) {
    if (query.length < MIN_QUERY_LEN) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }

    const seq = ++fetchSeqRef.current;
    setLoading(true);
    const kind = productKindRef.current;
    const kindParam =
      searchSource === "shopify" && kind
        ? `&kind=${encodeURIComponent(kind)}`
        : "";
    fetch(`${searchPath}?q=${encodeURIComponent(query)}${kindParam}`)
      .then((res) => res.json())
      .then((data: { results?: SearchResult[] }) => {
        if (seq !== fetchSeqRef.current) return;
        const results = data?.results ?? [];
        setSuggestions(results);
        // Alleen openen als de gebruiker nog in het veld zit — voorkomt popups na remount/save.
        setShowSuggestions(focusedRef.current && results.length > 0);
        setActiveIndex(-1);
      })
      .catch(() => {
        if (seq !== fetchSeqRef.current) return;
        setSuggestions([]);
        setShowSuggestions(false);
      })
      .finally(() => {
        if (seq === fetchSeqRef.current) setLoading(false);
      });
  }

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const val = e.target.value;
    onChange(val);

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => fetchSuggestions(val), DEBOUNCE_MS);
  }

  function selectSuggestion(item: SearchResult) {
    setShowSuggestions(false);
    setSuggestions([]);
    setActiveIndex(-1);
    const meta: ProductAutocompleteMeta | undefined = {
      shopify_product_id: item.shopify_product_id,
      shopify_variant_id: item.shopify_variant_id,
    };
    const prijs =
      item.price != null && item.price !== "" ? item.price : undefined;
    // Altijd meta meegeven bij selectie, zodat callers ids kunnen zetten/wissen
    // zonder bij gewoon typen de koppeling te verliezen.
    onChange(item.title, prijs, meta);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Voorkom impliciete form-submit bij Enter in zoekveld.
    if (e.key === "Enter") {
      e.preventDefault();
      if (showSuggestions && suggestions.length > 0 && activeIndex >= 0) {
        selectSuggestion(suggestions[activeIndex]);
      }
      return;
    }
    if (!showSuggestions || suggestions.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, suggestions.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, -1));
    } else if (e.key === "Escape") {
      setShowSuggestions(false);
    }
  }

  const inputCls =
    "w-full rounded-xl border border-koopje-black/20 px-3 py-2.5 text-sm text-koopje-black placeholder:text-koopje-black/30 focus:border-koopje-orange focus:outline-none focus:ring-1 focus:ring-koopje-orange";

  return (
    <div ref={containerRef}>
      <label className="mb-1 block text-sm font-medium text-koopje-black">
        {label}
        {required && <span className="ml-1 text-koopje-orange">*</span>}
      </label>
      <div className="relative">
        <input
          type="text"
          autoComplete="off"
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            focusedRef.current = true;
            if (value.trim().length >= MIN_QUERY_LEN) {
              fetchSuggestions(value);
            } else if (suggestions.length > 0) {
              setShowSuggestions(true);
            }
          }}
          onBlur={() => {
            // Klik op suggestie gebruikt mousedown+preventDefault; blur daarna negeren via focused.
            focusedRef.current = false;
            setShowSuggestions(false);
          }}
          placeholder={placeholder}
          className={inputCls}
        />
        {loading && (
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-stone-300">
            <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
            </svg>
          </span>
        )}

        {showSuggestions && suggestions.length > 0 && (
          <ul className="absolute left-0 top-full z-50 mt-1 max-h-80 min-w-full w-max max-w-[min(36rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-stone-200 bg-white shadow-xl">
            {suggestions.map((item, idx) => (
              <li key={`${item.shopify_variant_id ?? item.title}-${idx}`}>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSuggestion(item);
                  }}
                  className={`flex w-full items-start gap-3 px-3 py-3 text-left transition ${
                    idx === activeIndex
                      ? "bg-koopje-orange-light text-koopje-black"
                      : "text-stone-700 hover:bg-stone-50"
                  }`}
                >
                  <SuggestionImage src={item.image_url} alt="" />
                  <span className="min-w-0 flex-1 pt-0.5">
                    <span className="block whitespace-normal break-words text-sm font-medium leading-snug">
                      {item.title}
                    </span>
                    <span className="mt-1 block text-xs text-stone-400">
                      {item.price != null && item.price !== "" ? `€${item.price}` : ""}
                      {searchSource === "inventory" && item.stock_quantity != null
                        ? `${item.price != null && item.price !== "" ? " · " : ""}${item.stock_quantity} op voorraad`
                        : ""}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
