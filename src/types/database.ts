/**
 * Database types – kolommen zoals in de sheets
 */

export type OrderSource = 'shopify' | 'mp' | 'reparatie';
export type OrderType =
  | 'verkoop'
  | 'reparatie_ophalen'
  | 'reparatie_terugbrengen'
  | 'reparatie_deur'
  | 'reparatie_winkel'
  | 'mp_winkel';
export type OrderStatus =
  | 'ritjes_vandaag'
  | 'gepland'
  | 'bezorgd'
  | 'mp_orders'
  /** Ophaalrit gereden of winkelreparatie in werkplaats. */
  | 'opgehaald';
export type WinkelStatus =
  | 'nieuw'
  | 'wachtend'
  | 'claim_goedgekeurd'
  | 'klaar';
export type WinkelWachtReden = 'onderdeel' | 'goedkeuring' | 'schadeclaim';
export type TerugbrengenIntentie = 'ja' | 'nee' | 'onbekend';
export type SlotStatus = 'gepland' | 'onderweg' | 'afgerond';

/** Orders-tabel (basis voor alle sheets) */
export interface Order {
  id: string;
  owner_email: string;
  source: OrderSource;
  type: OrderType;
  status: OrderStatus;

  order_nummer: string | null;
  naam: string | null;
  adres_url: string | null;
  bel_link: string | null;
  aankomsttijd_slot: string | null;
  bezorgtijd_voorkeur: string | null;
  meenemen_in_planning: boolean;
  nieuw_appje_sturen: boolean | null;
  datum_opmerking: string | null;
  opmerkingen_klant: string | null;
  producten: string | null;
  bestelling_totaal_prijs: number | null;
  betaald: boolean | null;
  al_betaald?: number | null;
  te_betalen?: number | null;
  volledig_adres: string | null;
  telefoon_nummer: string | null;
  order_id: string | null;
  datum: string | null;
  aantal_fietsen: number | null;
  email: string | null;
  telefoon_e164: string | null;
  model: string | null;
  serienummer: string | null;
  mp_tags: string | null;
  link_aankoopbewijs: string | null;
  /** Publieke URL Moneybird-factuur-PDF (bezorgde niet-MP orders). */
  link_factuur?: string | null;
  /** PDF van eigen-risico-factuur (verzekeringsorders met ER). */
  link_factuur_eigen_risico?: string | null;
  /** Moneybird-id eigen-risico-factuur. */
  moneybird_eigen_risico_invoice_id?: string | null;
  /** MP-order zonder garantie → geen aankoopbewijs. */
  geen_garantie?: boolean | null;
  route_nummer?: number | null;
  route_naam?: string | null;
  rit_nummer?: number | null;

  bezorger_naam: string | null;
  /** Wie MP/reparatie-order aanmaakte (Sientje, Merlin, …). */
  aangemaakt_door?: string | null;
  /** Uitgebreid reparatieverhaal (aanpasbaar bij afronden). */
  achtergrondverhaal?: string | null;
  betaalmethode: string | null;
  betaald_bedrag: number | null;
  afgerond_at: string | null;
  /** Moment waarop de ophaalrit is afgerond (wachtkamer). */
  opgehaald_at?: string | null;
  /** Wie de ophaalrit afrondde (bezorger bij afronden ophalen). */
  opgehaald_door?: string | null;
  /** Terugbreng-order → bron-ophalen. */
  gekoppeld_ophalen_order_id?: string | null;
  /** Terugbrengen waarbij de fiets ook is opgehaald (ophalen + terugbrengen). */
  fiets_ook_opgehaald?: boolean | null;
  /** Moneybird estimate (interne id). */
  moneybird_estimate_id?: string | null;
  /** Offertenummer (bijv. 2026-0001). */
  moneybird_estimate_number?: string | null;
  /** Ophaalrij afgehandeld via terugbrengen | winkelafhaal | zonder_vervolg | contant. */
  ophalen_afgehandeld_via?:
    | 'terugbrengen'
    | 'winkelafhaal'
    | 'zonder_vervolg'
    | 'contant'
    | null;
  /** Werkplaatsstatus op Winkelreparaties. */
  winkel_status?: WinkelStatus | null;
  /** Reden bij winkel_status=wachtend. */
  winkel_wacht_reden?: WinkelWachtReden | null;
  /** Alleen overzicht: of fiets teruggebracht wordt. */
  terugbrengen_intentie?: TerugbrengenIntentie | null;
  /** Of de reparatie (deels) via verzekering vergoed wordt. */
  vergoeding_via_verzekering?: boolean | null;
  /** Klant via ons verzekerd (alleen bij vergoeding_via_verzekering). */
  via_ons_verzekerd?: boolean | null;
  /** Eigen risico % bij vergoeding via verzekering. */
  eigen_risico_pct?: number | null;
  /** Eigen risico in € (synchroon met %). */
  eigen_risico_bedrag?: number | null;
  /** Of de klant (deels) garantie heeft: ja | nee | onbekend. */
  klant_heeft_garantie?: "ja" | "nee" | "onbekend" | null;
  /** Optioneel: waarom geen garantie (bij klant_heeft_garantie=nee). */
  garantie_niet_reden?: string | null;
  /** Meegenomen sleutels/NFC bij ophaal (alleen "Ja"-items; id + aantal 1|2). */
  ophalen_meegenomen_json?:
    | Array<{ id: string; aantal: 1 | 2 } | string>
    | null;
  reparatie_betaalwijze?: 'contant' | 'factuur' | null;
  producten_nog_niet_bekend?: boolean;
  moneybird_invoice_id?: string | null;
  voorrij_km?: number | null;
  voorrij_bedrag?: number | null;
  reparatie_regels_json?: unknown;
  shopify_note_snapshot?: string | null;

  created_at: string;
  updated_at: string;
}

/** Planning slot (één stop in de bezorgplanner) */
export interface PlanningSlot {
  id: string;
  owner_email: string;
  datum: string;
  order_id: string;
  volgorde: number;
  aankomsttijd: string | null;
  tijd_opmerking: string | null;
  status: SlotStatus;
  created_at: string;
}

/** Eén rij uit bezorgplanner_view (slot + order) */
export interface BezorgplannerRow {
  slot_id: string;
  order_nummer: string | null;
  naam: string | null;
  aankomsttijd: string | null;
  tijd_opmerking: string | null;
  adres_url: string | null;
  bel_link: string | null;
  bestelling_totaal_prijs: number | null;
  betaald: boolean | null;
  aantal_fietsen: number | null;
  producten: string | null;
  opmerking_klant: string | null;
  volledig_adres: string | null;
  telefoon_nummer: string | null;
  email: string | null;
  link_aankoopbewijs: string | null;
  datum: string;
  volgorde: number;
  slot_status: SlotStatus;
  order_id: string;
}

export interface Setting {
  key: string;
  value: string | null;
  updated_at: string;
}

export type OrderInsert = Omit<Order, 'id' | 'created_at' | 'updated_at'> & {
  id?: string;
  created_at?: string;
  updated_at?: string;
};

export type PlanningSlotInsert = Omit<PlanningSlot, 'id' | 'created_at'> & {
  id?: string;
  created_at?: string;
};
