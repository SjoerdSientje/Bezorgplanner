"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Header from "@/components/Header";
import AdresAutocomplete from "@/components/AdresAutocomplete";
import MoneybirdContactEmailAutocomplete from "@/components/MoneybirdContactEmailAutocomplete";
import OrderMedewerkerPicker from "@/components/OrderMedewerkerPicker";
import type { OrderMedewerker } from "@/lib/order-medewerker";
import ProductAutocomplete from "@/components/ProductAutocomplete";
import GarantieFields from "@/components/GarantieFields";
import VerzekeringFields, {
  emptyVerzekering,
  verzekeringToPatch,
  type VerzekeringValues,
} from "@/components/VerzekeringFields";
import {
  moneybirdContactFillsEqual,
  moneybirdContactUpdateConfirmMessage,
  type MoneybirdContactFormFill,
} from "@/lib/moneybird-contact-shared";
import {
  applyDraftOnderdeelGarantie,
  type GarantieStatus,
} from "@/lib/reparatie-garantie";
import {
  arbeidPrijsIncl,
  arbeidUrenFromPrijsIncl,
  buildReparatieProductenKolom,
  normalizeStandaardOnderdelen,
  reparatieProductenKolomHead,
  reparatieSoortHeeftProducten,
  reparatieSoortProductenPrefix,
  standaardReparatieTotaalIncl,
  type ReparatieOnderdeel,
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
  /** Titel standaardreparatie of custom-label. */
  naam: string;
  onderdelen: DraftOnderdeel[];
  arbeid_uren: string;
  garantie?: boolean;
  verzekering?: boolean;
};

function mkKey() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function patchRegel(
  prev: DraftRegel[],
  key: string,
  patch: Partial<DraftRegel>
): DraftRegel[] {
  return prev.map((x) => (x.key === key ? { ...x, ...patch } : x));
}

export type ReparatieAanmakenFormProps = {
  /** In modal: geen Header / terug-link. */
  embedded?: boolean;
  onCreated?: (order: { id?: string; type?: string }) => void;
  onCancel?: () => void;
};

const CREATE_SOORTEN: Array<{ value: ReparatieSoort; label: string }> = [
  { value: "reparatie_winkel", label: "Winkelreparatie" },
  { value: "reparatie_ophalen", label: "Ophalen" },
  { value: "reparatie_deur", label: "Reparatie aan huis" },
];

function offerteAllowed(soort: ReparatieSoort): boolean {
  // Winkelreparatie: offerte laden gebeurt per rij op Winkelreparaties, niet bij aanmaken.
  return soort === "reparatie_terugbrengen" || soort === "reparatie_deur";
}

export default function ReparatieAanmakenForm({
  embedded = false,
  onCreated,
  onCancel,
}: ReparatieAanmakenFormProps) {
  const router = useRouter();
  const [soort, setSoort] = useState<ReparatieSoort>("reparatie_winkel");
  const [vrijeTekst, setVrijeTekst] = useState("");
  const [heeftAlOfferte, setHeeftAlOfferte] = useState(false);
  const [offerteNummer, setOfferteNummer] = useState("");
  const [offerteLoading, setOfferteLoading] = useState(false);
  const [offerteError, setOfferteError] = useState<string | null>(null);
  const [moneybirdEstimateId, setMoneybirdEstimateId] = useState<string | null>(
    null
  );
  const [moneybirdEstimateNumber, setMoneybirdEstimateNumber] = useState<
    string | null
  >(null);
  const [arbeidBedragStr, setArbeidBedragStr] = useState("");
  const [arbeidManual, setArbeidManual] = useState(false);

  const [naam, setNaam] = useState("");
  const [email, setEmail] = useState("");
  const [telefoon, setTelefoon] = useState("");
  const [adres, setAdres] = useState({
    straatnaam: "",
    huisnummer: "",
    postcode: "",
    woonplaats: "",
  });
  /** Snapshot van de gekozen Moneybird-klant; null = handmatig / geen selectie. */
  const [selectedMbContact, setSelectedMbContact] =
    useState<MoneybirdContactFormFill | null>(null);
  const [bezorgtijd, setBezorgtijd] = useState("");
  const [datumVoorkeur, setDatumVoorkeur] = useState("");
  const [modelFiets, setModelFiets] = useState("");
  const [opmerking, setOpmerking] = useState("");
  const [achtergrondverhaal, setAchtergrondverhaal] = useState("");
  const [aangemaaktDoor, setAangemaaktDoor] = useState<OrderMedewerker | "">("");

  const [standaard, setStandaard] = useState<ReparatieStandaardItem[]>([]);
  const [standaardLoading, setStandaardLoading] = useState(true);
  const [standaardError, setStandaardError] = useState<string | null>(null);
  const [regels, setRegels] = useState<DraftRegel[]>([]);
  const [productenKolomTekst, setProductenKolomTekst] = useState("");
  const [voorrij, setVoorrij] = useState<{ km: number; bedrag: number } | null>(null);
  const [voorrijLoading, setVoorrijLoading] = useState(false);
  const [voorrijBedragStr, setVoorrijBedragStr] = useState("");
  const [voorrijManual, setVoorrijManual] = useState(false);
  const [verzekering, setVerzekering] = useState<VerzekeringValues>(emptyVerzekering);
  const [garantieStatus, setGarantieStatus] =
    useState<GarantieStatus>("onbekend");
  const [garantieNietReden, setGarantieNietReden] = useState("");
  const [arbeidGarantie, setArbeidGarantie] = useState(false);
  const [arbeidVerzekering, setArbeidVerzekering] = useState(false);
  const [arbeidPrijsOrig, setArbeidPrijsOrig] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsProducts = reparatieSoortHeeftProducten(soort);
  const showVoorrij = soort !== "reparatie_winkel";

  const loadStandaard = useCallback(async () => {
    setStandaardLoading(true);
    setStandaardError(null);
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`/api/reparaties/prijslijst?t=${Date.now()}`, {
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            typeof data?.error === "string" ? data.error : "Prijzenlijst laden mislukt"
          );
        }
        setStandaard(Array.isArray(data.items) ? data.items : []);
        setStandaardError(null);
        setStandaardLoading(false);
        return;
      } catch (e) {
        lastError = e instanceof Error ? e.message : "Prijzenlijst laden mislukt";
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      }
    }
    setStandaard([]);
    setStandaardError(lastError);
    setStandaardLoading(false);
  }, []);

  useEffect(() => {
    void loadStandaard();
    // Shopify-cataloguscache warmen voor snellere productzoekopdrachten.
    void fetch("/api/shopify/product-search?warmup=1", { cache: "no-store" }).catch(
      () => {}
    );
  }, [loadStandaard]);

  const volledigAdres = useMemo(
    () =>
      [adres.straatnaam, adres.huisnummer, adres.postcode, adres.woonplaats]
        .filter(Boolean)
        .join(", ")
        .trim(),
    [adres]
  );

  const refreshVoorrij = useCallback(async () => {
    if (!showVoorrij || volledigAdres.length < 8) {
      setVoorrij(null);
      return;
    }
    setVoorrijLoading(true);
    try {
      const res = await fetch("/api/reparaties/voorrijkosten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adres: volledigAdres }),
      });
      const data = await res.json();
      if (res.ok) setVoorrij({ km: data.km, bedrag: data.bedrag });
      else setVoorrij(null);
    } catch {
      setVoorrij(null);
    } finally {
      setVoorrijLoading(false);
    }
  }, [volledigAdres, showVoorrij]);

  useEffect(() => {
    setVoorrijManual(false);
  }, [adres.straatnaam, adres.huisnummer, adres.postcode, adres.woonplaats]);

  useEffect(() => {
    if (!showVoorrij) {
      setVoorrij(null);
      setVoorrijBedragStr("");
      return;
    }
    const t = setTimeout(() => void refreshVoorrij(), 600);
    return () => clearTimeout(t);
  }, [refreshVoorrij, showVoorrij]);

  const autoVoorrijTotaal = voorrij == null ? null : voorrij.bedrag;

  useEffect(() => {
    if (voorrijManual) return;
    if (autoVoorrijTotaal == null) {
      setVoorrijBedragStr("");
      return;
    }
    setVoorrijBedragStr(autoVoorrijTotaal.toFixed(2));
  }, [autoVoorrijTotaal, voorrijManual]);

  const voorrijTotaalParsed = (() => {
    const n = parseFloat(voorrijBedragStr.replace(",", "."));
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
  })();

  const voorrijWeergave =
    voorrij == null && voorrijTotaalParsed == null
      ? null
      : {
          km: voorrij?.km ?? null,
          bedrag: voorrijTotaalParsed ?? autoVoorrijTotaal ?? 0,
          basis: voorrijTotaalParsed ?? autoVoorrijTotaal ?? 0,
        };

  const arbeidUrenTotaal = useMemo(() => {
    if (!needsProducts) return 0;
    return regels.reduce(
      (sum, r) => sum + (parseFloat(r.arbeid_uren.replace(",", ".")) || 0),
      0
    );
  }, [regels, needsProducts]);

  const arbeidBedragBerekend = useMemo(
    () => arbeidPrijsIncl(arbeidUrenTotaal),
    [arbeidUrenTotaal]
  );

  useEffect(() => {
    if (arbeidManual) return;
    setArbeidBedragStr(
      arbeidBedragBerekend > 0 ? arbeidBedragBerekend.toFixed(2) : ""
    );
  }, [arbeidBedragBerekend, arbeidManual]);

  const arbeidBedragParsed = (() => {
    const n = parseFloat(arbeidBedragStr.replace(",", "."));
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
  })();

  const subtotaalRegels = useMemo(() => {
    if (!needsProducts) return 0;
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
  }, [regels, needsProducts, arbeidBedragParsed]);

  const totaal = subtotaalRegels + (voorrijWeergave?.bedrag ?? 0);

  const productenKolomHead = useMemo(
    () => reparatieProductenKolomHead(soort, modelFiets),
    [soort, modelFiets]
  );

  const defaultProductenKolom = useMemo(() => {
    return buildReparatieProductenKolom({
      soort,
      modelnaam: modelFiets,
      vrijeTekst:
        soort === "reparatie_ophalen" ? vrijeTekst : productenKolomTekst || null,
      regels:
        soort === "reparatie_ophalen"
          ? []
          : regels.map((r) => ({
              naam: r.naam,
              onderdeel_naam: r.onderdelen
                .map((o) => o.naam)
                .filter(Boolean)
                .join(" + "),
            })),
      voorrijBedrag: voorrijWeergave?.bedrag ?? voorrijTotaalParsed ?? null,
    });
  }, [
    soort,
    modelFiets,
    vrijeTekst,
    productenKolomTekst,
    regels,
    voorrijWeergave?.bedrag,
    voorrijTotaalParsed,
  ]);

  /** Zet gecombineerde arbeidskosten via bedrag → uren op de eerste regel. */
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
      prev.map((r) => (r.key === key ? { ...r, verzekering: on } : r))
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
    setVerzekering(next);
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
      // Geconsolideerde uren stonden op deze regel → verplaats naar de eerste resterende.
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

  function clearOfferteImport() {
    setMoneybirdEstimateId(null);
    setMoneybirdEstimateNumber(null);
    setOfferteError(null);
  }

  async function loadOfferteFromMoneybird(nummerRaw?: string) {
    const nummer = String(nummerRaw ?? offerteNummer).trim();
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
      if (!res.ok) {
        throw new Error(data.error || "Offerte ophalen mislukt");
      }
      const est = data.estimate as {
        estimateId: string;
        estimateNumber: string;
        contact: {
          email: string;
          firstname: string;
          lastname: string;
          companyName: string;
          phone: string;
          address1: string;
          zipcode: string;
          city: string;
        };
        lines: Array<{
          description: string;
          priceIncl: number;
          quantity: number;
        }>;
        arbeidIncl: number;
        voorrijIncl: number;
      };

      const contactNaam =
        [est.contact.firstname, est.contact.lastname]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        est.contact.companyName ||
        "";
      setNaam(contactNaam);
      setEmail(est.contact.email);
      setTelefoon(est.contact.phone);

      const address1 = est.contact.address1.trim();
      const sh = address1.split(/\s+/).filter(Boolean);
      const huisnummer = sh.length > 1 ? (sh[sh.length - 1] ?? "") : "";
      const straatnaam = sh.length > 1 ? sh.slice(0, -1).join(" ") : address1;
      setAdres({
        straatnaam,
        huisnummer,
        postcode: est.contact.zipcode,
        woonplaats: est.contact.city,
      });
      setSelectedMbContact({
        email: est.contact.email,
        naam: contactNaam,
        telefoon: est.contact.phone,
        straatnaam,
        huisnummer,
        postcode: est.contact.zipcode,
        woonplaats: est.contact.city,
        source: "moneybird",
      });

      const nextRegels: DraftRegel[] = [];
      for (const line of est.lines ?? []) {
        const qty = Math.max(1, Math.floor(Number(line.quantity) || 1));
        for (let i = 0; i < qty; i++) {
          nextRegels.push({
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
      setRegels(nextRegels);
      setArbeidManual(true);
      setArbeidBedragStr(
        est.arbeidIncl > 0 ? est.arbeidIncl.toFixed(2) : ""
      );
      if (est.voorrijIncl > 0) {
        setVoorrijManual(true);
        setVoorrijBedragStr(est.voorrijIncl.toFixed(2));
      }
      setMoneybirdEstimateId(est.estimateId);
      setMoneybirdEstimateNumber(est.estimateNumber);
      setOfferteNummer(est.estimateNumber);
    } catch (e) {
      clearOfferteImport();
      setOfferteError(
        e instanceof Error ? e.message : "Offerte ophalen mislukt"
      );
    } finally {
      setOfferteLoading(false);
    }
  }

  function currentContactFill(): MoneybirdContactFormFill {
    return {
      email,
      naam,
      telefoon,
      straatnaam: adres.straatnaam,
      huisnummer: adres.huisnummer,
      postcode: adres.postcode,
      woonplaats: adres.woonplaats,
    };
  }

  async function submit() {
    setError(null);
    const isWinkel = soort === "reparatie_winkel";
    if (!naam.trim()) {
      setError("Naam is verplicht.");
      return;
    }
    if (isWinkel) {
      if (!telefoon.trim()) {
        setError("Telefoonnummer is verplicht.");
        return;
      }
    } else if (!volledigAdres) {
      setError("Naam en adres zijn verplicht.");
      return;
    }
    if (!aangemaaktDoor) {
      setError("Kies wie deze order aanmaakt.");
      return;
    }
    if (!isWinkel && !modelFiets.trim()) {
      setError("Vul het model van de fiets in.");
      return;
    }
    if (needsProducts && regels.length === 0) {
      setError("Voeg minstens één factuurregel toe.");
      return;
    }
    if (
      needsProducts &&
      regels.some((r) => r.mode === "vrij" && !r.naam.trim())
    ) {
      setError("Vul een omschrijving in bij elke vrije tekstregel.");
      return;
    }
    if (
      (isWinkel || soort === "reparatie_deur") &&
      verzekering.vergoeding
    ) {
      const anyInsured =
        arbeidVerzekering || regels.some((r) => Boolean(r.verzekering));
      if (!anyInsured) {
        setError(
          "Vink minstens één product (of arbeid) aan onder verzekering."
        );
        return;
      }
    }
    if (offerteAllowed(soort) && heeftAlOfferte && !moneybirdEstimateId) {
      setError("Haal eerst de Moneybird-offerte op met het offertenummer.");
      return;
    }
    if (selectedMbContact) {
      const current = currentContactFill();
      if (!moneybirdContactFillsEqual(selectedMbContact, current)) {
        const ok = window.confirm(
          moneybirdContactUpdateConfirmMessage(selectedMbContact, current)
        );
        if (!ok) return;
      }
    }

    // Bij bestaande offerte: Ja = offerte eerst weg, Nee = offerte blijft.
    let deleteMoneybirdEstimate = false;
    if (offerteAllowed(soort) && heeftAlOfferte && moneybirdEstimateId) {
      const nr = moneybirdEstimateNumber || offerteNummer.trim() || "";
      deleteMoneybirdEstimate = window.confirm(
        `Offerte verwijderen?${nr ? `\n\nOffertenummer: ${nr}` : ""}\n\nJa = offerte verwijderen uit Moneybird.\nNee = offerte blijft bestaan.`
      );
    }

    setSaving(true);
    try {
      // Arbeidskosten: bedrag → uren, alles op eerste regel.
      const arbeidUren = arbeidUrenFromPrijsIncl(arbeidBedragParsed);
      const vergoeding = Boolean(verzekering.vergoeding);
      const payloadRegels = needsProducts
        ? regels.map((r, i) => {
            const uren = i === 0 ? (arbeidGarantie ? 0 : arbeidUren) : 0;
            const onderGarantie = Boolean(r.garantie);
            const onderVerzekering = vergoeding
              ? Boolean(r.verzekering)
              : null;
            const arbeidOnderVerzekering =
              vergoeding && i === 0 ? Boolean(arbeidVerzekering) : null;
            const mapOnderdeel = (o: DraftOnderdeel) => {
              const prijs =
                parseFloat(o.prijs_incl.replace(",", ".")) || 0;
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
            const onderdeelPrijs = onderdelen.reduce(
              (s, o) => s + o.prijs_incl,
              0
            );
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
          })
        : [];

      const res = await fetch("/api/reparaties/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          soort,
          producten_nog_niet_bekend: false,
          producten_vrije_tekst:
            soort === "reparatie_ophalen" ? vrijeTekst.trim() : undefined,
          producten_kolom_tekst: needsProducts
            ? productenKolomTekst.trim() || undefined
            : undefined,
          fiets_ook_opgehaald: false,
          moneybird_estimate_id:
            offerteAllowed(soort) && heeftAlOfferte
              ? moneybirdEstimateId || undefined
              : undefined,
          moneybird_estimate_number:
            offerteAllowed(soort) && heeftAlOfferte
              ? moneybirdEstimateNumber || offerteNummer.trim() || undefined
              : undefined,
          delete_moneybird_estimate:
            offerteAllowed(soort) &&
            heeftAlOfferte &&
            Boolean(moneybirdEstimateId)
              ? deleteMoneybirdEstimate
              : undefined,
          naam,
          email,
          telefoonnummer: telefoon,
          straatnaam: adres.straatnaam,
          huisnummer: adres.huisnummer,
          postcode: adres.postcode,
          woonplaats: adres.woonplaats,
          bezorgtijd_voorkeur: bezorgtijd,
          datum_voorkeur: datumVoorkeur,
          opmerking,
          achtergrondverhaal,
          aangemaakt_door: aangemaaktDoor,
          model: modelFiets.trim() || (isWinkel ? "Onbekend" : ""),
          regels: payloadRegels,
          voorrij_bedrag: showVoorrij ? voorrijTotaalParsed ?? 0 : 0,
          ...(isWinkel || soort === "reparatie_deur"
            ? {
                klant_heeft_garantie: garantieStatus,
                garantie_niet_reden:
                  garantieStatus === "nee"
                    ? garantieNietReden.trim() || null
                    : null,
                // Eigen risico pas bij afronden/factureren — niet bij aanmaken.
                ...verzekeringToPatch(
                  {
                    ...verzekering,
                    eigenRisico: null,
                    pctStr: "",
                    bedragStr: "",
                  },
                  totaal
                ),
              }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Aanmaken mislukt");
      const created = data.order ?? data;
      if (onCreated) {
        onCreated({ id: created?.id, type: created?.type ?? soort });
        return;
      }
      if (soort === "reparatie_winkel") {
        router.push("/reparaties/winkelreparaties");
      } else {
        router.push("/bezorgplanner/ritjes-vandaag");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Aanmaken mislukt");
    } finally {
      setSaving(false);
    }
  }

  const formInner = (
        <div className={embedded ? "" : "mx-auto max-w-xl px-4 py-8 sm:px-6"}>
          {!embedded && (
          <div className="mb-6 flex items-center gap-4">
            <Link href="/reparaties/winkelreparaties" className="text-koopje-black/60 hover:text-koopje-black">
              ← Terug
            </Link>
            <h1 className="text-xl font-semibold text-koopje-black">Reparatie aanmaken</h1>
          </div>
          )}

          {error && (
            <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
          )}

          <div className="space-y-6">
            <fieldset>
              <legend className="text-sm font-medium text-koopje-black">Type</legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {CREATE_SOORTEN.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => {
                      setSoort(value);
                      if (value === "reparatie_ophalen") {
                        setVrijeTekst("");
                      }
                      if (!offerteAllowed(value)) {
                        setHeeftAlOfferte(false);
                        setOfferteNummer("");
                        clearOfferteImport();
                      }
                      if (!reparatieSoortHeeftProducten(value)) {
                        setRegels([]);
                        setArbeidBedragStr("");
                        setArbeidManual(false);
                        setProductenKolomTekst("");
                      }
                    }}
                    className={`rounded-full px-3 py-1.5 text-sm ${
                      soort === value
                        ? "bg-koopje-orange text-white"
                        : "bg-stone-100 text-koopje-black"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </fieldset>

            {soort === "reparatie_ophalen" ? (
              <p className="rounded-lg bg-stone-50 px-3 py-2 text-sm text-koopje-black/60">
                Ophalen-orders krijgen nog geen factuur; die volgt bij het
                vervolg.
              </p>
            ) : needsProducts ? (
              <p className="rounded-lg bg-stone-50 px-3 py-2 text-sm text-koopje-black/60">
                Er wordt automatisch een conceptfactuur in Moneybird aangemaakt.
                Contant of factuur kies je later bij het afronden/vervolg.
              </p>
            ) : null}

            <label className="block text-sm">
              E-mail
              {soort === "reparatie_winkel" ? (
                <span className="font-normal text-koopje-black/45">
                  {" "}
                  (optioneel)
                </span>
              ) : null}
              <MoneybirdContactEmailAutocomplete
                field="email"
                value={email}
                onChange={(next) => {
                  setEmail(next);
                  setSelectedMbContact(null);
                }}
                onSelectContact={(fill) => {
                  // Alleen echte Moneybird-klanten mogen later MB bijwerken.
                  setSelectedMbContact(
                    fill.source === "mp" ? null : fill
                  );
                  setEmail(fill.email);
                  setNaam(fill.naam);
                  setTelefoon(fill.telefoon);
                  setAdres({
                    straatnaam: fill.straatnaam,
                    huisnummer: fill.huisnummer,
                    postcode: fill.postcode,
                    woonplaats: fill.woonplaats,
                  });
                }}
              />
              <span className="mt-1 block text-xs text-koopje-black/50">
                Typ e-mail of naam om Moneybird-klanten of eerdere MP-klanten te
                zoeken. Klik een klant om alle gegevens over te nemen.
              </span>
            </label>
            <label className="block text-sm">
              Naam *
              <MoneybirdContactEmailAutocomplete
                field="naam"
                value={naam}
                onChange={(next) => {
                  setNaam(next);
                  setSelectedMbContact(null);
                }}
                onSelectContact={(fill) => {
                  setSelectedMbContact(
                    fill.source === "mp" ? null : fill
                  );
                  setEmail(fill.email);
                  setNaam(fill.naam);
                  setTelefoon(fill.telefoon);
                  setAdres({
                    straatnaam: fill.straatnaam,
                    huisnummer: fill.huisnummer,
                    postcode: fill.postcode,
                    woonplaats: fill.woonplaats,
                  });
                }}
              />
            </label>
            <label className="block text-sm">
              Telefoon{soort === "reparatie_winkel" ? " *" : ""}
              <input
                className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                value={telefoon}
                onChange={(e) => setTelefoon(e.target.value)}
              />
            </label>

            <div className="space-y-1">
              {soort === "reparatie_winkel" ? (
                <p className="text-sm text-koopje-black">
                  Adres
                  <span className="font-normal text-koopje-black/45">
                    {" "}
                    (optioneel)
                  </span>
                </p>
              ) : null}
              <AdresAutocomplete
                velden={adres}
                onChange={(v) =>
                  setAdres({
                    straatnaam: v.straatnaam,
                    huisnummer: v.huisnummer,
                    postcode: v.postcode,
                    woonplaats: v.woonplaats,
                  })
                }
              />
            </div>

            {showVoorrij && !needsProducts ? (
              <div className="rounded-xl border border-koopje-black/10 bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/70">
                {voorrijLoading ? (
                  "Voorrijkosten berekenen…"
                ) : voorrijWeergave ? (
                  <div className="flex flex-wrap items-end gap-3">
                    <p className="min-w-0 flex-1 text-koopje-black/60">
                      {voorrijWeergave.km != null
                        ? `Afstand ≈ ${voorrijWeergave.km} km`
                        : "Afstand onbekend"}
                      {voorrijManual ? " · handmatig aangepast" : ""}
                    </p>
                    <label className="flex items-center gap-1.5 text-koopje-black">
                      <span className="whitespace-nowrap">Voorrijkosten €</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={voorrijBedragStr}
                        onChange={(e) => {
                          setVoorrijManual(true);
                          setVoorrijBedragStr(e.target.value);
                        }}
                        className="w-24 rounded-lg border border-koopje-black/20 bg-white px-2 py-1.5 text-sm font-medium"
                        aria-label="Voorrijkosten"
                      />
                    </label>
                  </div>
                ) : (
                  "Vul een adres in voor automatische voorrijkosten."
                )}
              </div>
            ) : showVoorrij && voorrijLoading ? (
              <p className="text-sm text-koopje-black/50">Voorrijkosten berekenen…</p>
            ) : showVoorrij && voorrijWeergave?.km != null ? (
              <p className="text-sm text-koopje-black/60">
                Afstand ≈ {voorrijWeergave.km} km
                {voorrijManual ? " · voorrijkosten handmatig" : ""}
              </p>
            ) : null}

            {offerteAllowed(soort) && (
              <div className="space-y-2 rounded-xl border border-koopje-orange/30 bg-koopje-orange-light/30 px-3 py-3">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={heeftAlOfferte}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setHeeftAlOfferte(on);
                      if (!on) {
                        setOfferteNummer("");
                        clearOfferteImport();
                      }
                    }}
                  />
                  <span>
                    <span className="font-medium text-koopje-black">
                      Order heeft al een offerte
                    </span>
                    <span className="mt-0.5 block text-koopje-black/60">
                      Vul het Moneybird-offertenummer in; klantgegevens en
                      producten worden overgenomen.
                    </span>
                  </span>
                </label>
                {heeftAlOfferte && (
                  <div className="space-y-2 pl-6">
                    <div className="flex flex-wrap gap-2">
                      <input
                        className="min-w-[10rem] flex-1 rounded-xl border border-koopje-black/20 bg-white px-3 py-2 text-sm"
                        value={offerteNummer}
                        onChange={(e) => {
                          setOfferteNummer(e.target.value);
                          clearOfferteImport();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void loadOfferteFromMoneybird();
                          }
                        }}
                        placeholder="Offertenummer, bijv. 2024-0042"
                        aria-label="Moneybird-offertenummer"
                      />
                      <button
                        type="button"
                        disabled={offerteLoading || !offerteNummer.trim()}
                        onClick={() => void loadOfferteFromMoneybird()}
                        className="rounded-xl bg-koopje-orange px-3 py-2 text-sm font-medium text-white hover:bg-koopje-orange/90 disabled:opacity-50"
                      >
                        {offerteLoading ? "Laden…" : "Offerte ophalen"}
                      </button>
                    </div>
                    {offerteError && (
                      <p className="text-xs text-red-600">{offerteError}</p>
                    )}
                    {moneybirdEstimateNumber && !offerteError && (
                      <p className="text-xs text-green-700">
                        Offerte {moneybirdEstimateNumber} geladen.
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {soort !== "reparatie_winkel" && (
              <>
                <label className="block text-sm">
                  Bezorgtijd voorkeur
                  <input
                    className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                    value={bezorgtijd}
                    onChange={(e) => setBezorgtijd(e.target.value)}
                    placeholder="bijv. na 14:00 of x"
                  />
                  <span className="mt-1 block text-xs text-koopje-black/50">
                    Vul &apos;x&apos; in als de klant geen voorkeur heeft
                  </span>
                </label>
                <label className="block text-sm">
                  Datum voorkeur
                  <input
                    className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                    value={datumVoorkeur}
                    onChange={(e) => setDatumVoorkeur(e.target.value)}
                    placeholder="bijv. 14 april of x"
                  />
                  <span className="mt-1 block text-xs text-koopje-black/50">
                    Vul &apos;x&apos; in voor vandaag
                  </span>
                </label>
              </>
            )}
            <OrderMedewerkerPicker
              value={aangemaaktDoor}
              onChange={setAangemaaktDoor}
            />

            <label className="block text-sm">
              Model fiets
              {soort === "reparatie_winkel" ? (
                <span className="font-normal text-koopje-black/45">
                  {" "}
                  (optioneel)
                </span>
              ) : (
                " *"
              )}
              <input
                className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                value={modelFiets}
                onChange={(e) => setModelFiets(e.target.value)}
                placeholder="bijv. V20 Pro"
              />
              <span className="mt-1 block text-xs text-koopje-black/50">
                Komt in de productenkolom als:{" "}
                <span className="font-medium text-koopje-black/70">
                  {productenKolomHead ||
                    `${reparatieSoortProductenPrefix(soort)} … -`}
                </span>
              </span>
            </label>

            <label className="block text-sm">
              Opmerking klant / Sjoerd
              <textarea
                className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                rows={3}
                value={opmerking}
                onChange={(e) => setOpmerking(e.target.value)}
                placeholder="bijv. bellen voor aankomst of x"
              />
              <span className="mt-1 block text-xs text-koopje-black/50">
                Vul &apos;x&apos; in als er geen opmerking is
              </span>
            </label>
            <label className="block text-sm">
              Achtergrondverhaal
              <textarea
                className="mt-1 w-full rounded-xl border border-koopje-black/20 px-3 py-2.5"
                rows={5}
                value={achtergrondverhaal}
                onChange={(e) => setAchtergrondverhaal(e.target.value)}
                placeholder="Uitgebreider verhaal bij deze reparatie (optioneel, later bij afronden aan te vullen)"
              />
              <span className="mt-1 block text-xs text-koopje-black/50">
                Alleen zichtbaar in de ordergeschiedenis van de klant; kan bij
                afronden nog worden aangevuld.
              </span>
            </label>

            {soort === "reparatie_ophalen" && (
              <label className="block text-sm">
                Productenkolom
                <div className="mt-1 flex overflow-hidden rounded-xl border border-koopje-black/20 focus-within:ring-2 focus-within:ring-koopje-orange/40">
                  <span className="shrink-0 select-none border-r border-koopje-black/10 bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/70">
                    {productenKolomHead || "Ophalen: … -"}
                  </span>
                  <input
                    className="min-w-0 flex-1 px-3 py-2.5 text-sm outline-none"
                    value={vrijeTekst}
                    onChange={(e) =>
                      setVrijeTekst(
                        e.target.value.replace(/^ophalen:\s*/i, "").replace(
                          new RegExp(
                            `^${modelFiets.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-\\s*`,
                            "i"
                          ),
                          ""
                        )
                      )
                    }
                    placeholder="optioneel, bijv. kapotte band"
                  />
                </div>
              </label>
            )}

            {reparatieSoortHeeftProducten(soort) && (
              <section className="space-y-3">
                <h2 className="text-sm font-medium text-koopje-black">
                  Factuur (concept)
                </h2>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    key={`standaard-${standaard.map((s) => s.id).join("-") || "leeg"}`}
                    className="rounded-lg border border-koopje-black/20 px-2 py-1.5 text-sm"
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
                  {(standaardError ||
                    (!standaardLoading && standaard.length === 0)) && (
                    <button
                      type="button"
                      onClick={() => void loadStandaard()}
                      className="text-xs text-koopje-orange hover:underline"
                    >
                      Opnieuw laden
                    </button>
                  )}
                </div>
                {standaardError && (
                  <p className="text-xs text-red-600">{standaardError}</p>
                )}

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

                      // Zoekveld open houden tot een Shopify-product is gekozen.
                      // (Alleen op naam switchen voelde als Enter bij elke letter.)
                      if (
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
                          <span className="min-w-0 text-koopje-black">
                            {o.naam || "—"}
                          </span>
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

                    {showVoorrij ? (
                      <li className="grid grid-cols-[1fr_auto] items-center gap-2 px-4 py-2.5 text-sm">
                        <div>
                          <span className="text-koopje-black">Voorrijkosten</span>
                          {voorrijLoading && (
                            <span className="ml-2 text-xs text-koopje-black/40">
                              berekenen…
                            </span>
                          )}
                        </div>
                        <label className="flex w-24 items-center justify-end gap-1 tabular-nums text-koopje-black">
                          <span className="text-koopje-black/40">€</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            className="w-16 border-0 bg-transparent p-0 text-right text-sm outline-none"
                            value={voorrijBedragStr}
                            onChange={(e) => {
                              setVoorrijManual(true);
                              setVoorrijBedragStr(e.target.value);
                            }}
                            aria-label="Voorrijkosten"
                          />
                        </label>
                      </li>
                    ) : null}
                  </ul>
                  <div className="flex items-center justify-between border-t border-koopje-black/15 px-4 py-3 text-sm font-semibold text-koopje-black">
                    <span>Totaal incl. btw</span>
                    <span className="tabular-nums">€{totaal.toFixed(2)}</span>
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/40 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-koopje-black/45">
                    Productenkolom (standaard)
                  </p>
                  <p className="rounded-lg border border-dashed border-koopje-black/15 bg-white px-3 py-2 text-sm text-koopje-black">
                    {defaultProductenKolom ||
                      `${reparatieProductenKolomHead(soort, modelFiets || "…")}`}
                  </p>
                  <label className="block text-sm text-koopje-black/70">
                    Optioneel: andere tekst in productenkolom
                    <div className="mt-1 flex overflow-hidden rounded-xl border border-koopje-black/20 bg-white">
                      <span className="shrink-0 select-none border-r border-koopje-black/10 bg-stone-50 px-3 py-2.5 text-sm text-koopje-black/70">
                        {productenKolomHead ||
                          `${reparatieSoortProductenPrefix(soort)} … -`}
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
                                  `^${modelFiets
                                    .trim()
                                    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-\\s*`,
                                  "i"
                                ),
                                ""
                              )
                          )
                        }
                        placeholder="leeg = standaard hierboven"
                      />
                    </div>
                  </label>
                </div>
              </section>
            )}

            {(soort === "reparatie_winkel" || soort === "reparatie_deur") && (
              <>
                <section className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/50 p-4">
                  <h2 className="text-sm font-medium text-koopje-black">
                    Garantie
                  </h2>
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
                  />
                </section>
                <section className="space-y-2 rounded-xl border border-koopje-black/10 bg-stone-50/50 p-4">
                  <h2 className="text-sm font-medium text-koopje-black">
                    Verzekering
                  </h2>
                  <VerzekeringFields
                    value={verzekering}
                    onChange={handleVerzekeringChange}
                    totaal={totaal}
                    hideEigenRisico
                    regels={verzekeringRegelToggles}
                    onToggleRegel={applyRegelVerzekering}
                    onToggleAlles={applyVerzekeringAlles}
                    arbeidVerzekering={arbeidVerzekering}
                    onToggleArbeid={
                      regels.length > 0 ? applyArbeidVerzekering : undefined
                    }
                  />
                </section>
              </>
            )}

            <div className={`flex gap-2 ${embedded ? "sticky bottom-0 bg-white pt-2" : ""}`}>
              {embedded && onCancel ? (
                <button
                  type="button"
                  onClick={onCancel}
                  className="rounded-xl border border-stone-300 px-4 py-3 text-sm font-medium text-stone-700"
                >
                  Annuleren
                </button>
              ) : null}
              <button
                type="button"
                disabled={saving}
                onClick={() => void submit()}
                className="flex-1 rounded-xl bg-koopje-orange py-3 font-medium text-white disabled:opacity-50"
              >
                {saving ? "Bezig…" : "Order aanmaken"}
              </button>
            </div>
          </div>
        </div>
  );

  if (embedded) {
    return formInner;
  }

  return (
    <>
      <Header />
      <main className="min-h-[calc(100vh-4rem)] bg-white">{formInner}</main>
    </>
  );
}
