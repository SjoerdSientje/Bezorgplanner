/**
 * Moneybird-/Shopify-mogelijkheden voor Sientje: alleen wat de Bezorgplanner-koppeling doet.
 * Geen externe developer-docs.
 */

/** Wat de Bezorgplanner-koppeling vandaag wél kan (via moneybird.ts / shopify-admin + agent-tools). */
export const MONEYBIRD_APP_CAPABILITIES = `
Onze Moneybird-koppeling in de Bezorgplanner (alleen dit telt als antwoord):
- Contacten: zoeken/aanmaken op e-mail (Shopify-orders, reparaties).
- Sales invoices: aanmaken/bijwerken vanuit Shopify-orders; draft sync; credits/refunds; serienummer/referenties.
- Factuur versturen per e-mail via de app-wrappers (sendSalesInvoiceByEmail / sendReparatieSalesInvoice).
- Reparatie: upsertReparatieSalesInvoice, sendReparatieSalesInvoice; ophaal: conceptofferte (estimate) bij winkelafhaal; factureer estimate → factuur.
- PDF downloaden van sales invoice.
- Producten upsert vanuit Shopify.
- Webhooks voor o.a. betalingsstatus.

Shopify-acties die de app al doet (agent mag dit ook, na bevestiging):
- markShopifyOrderAsFulfilled (geen klantmail)
- markShopifyOrderAsPaid (+ BP betaalvelden sync)

Agent-tools (mutatie, na bevestiging):
- maak_moneybird_factuur: conceptfactuur voor bestaande reparatie- of Shopify-order; Shopify eerst bijwerken anders aanmaken; optioneel ook_versturen.
- stuur_moneybird_factuur: bestaande conceptfactuur per e-mail versturen.
- verwijder_conceptfactuur: draft-concept verwijderen (reparatie/Shopify).
- markeer_shopify_afgehandeld / markeer_shopify_betaald.

Agent-tools (alleen inzien):
- bekijk_moneybird_factuur / bekijk_shopify_order.

Beperkingen:
- Geen vrije facturen zonder Bezorgplanner-order.
- Geen vrije Moneybird/Shopify-API-calls buiten de tools.
- MP/winkel-orders: meestal niet via de agent.
- Geen uitspraken over features die niet in deze koppeling zitten.
`.trim();

/**
 * Alleen app-koppeling — geen developer.moneybird.com of andere docs.
 */
export async function raadpleegMoneybirdKoppeling(params: {
  vraag: string;
}): Promise<string> {
  return [
    MONEYBIRD_APP_CAPABILITIES,
    "",
    `Vraag van gebruiker: ${params.vraag.trim() || "(geen)"}`,
    "",
    "Antwoord strikt op basis van bovenstaande app-koppeling en (indien nodig) zoek_app_kennis / live inzien of mutatie-tools. Geen externe API-documentatie.",
  ].join("\n");
}

/** @deprecated gebruik raadpleegMoneybirdKoppeling */
export async function raadpleegMoneybirdApi(params: {
  vraag: string;
  docsUrl?: string | null;
}): Promise<string> {
  void params.docsUrl;
  return raadpleegMoneybirdKoppeling({ vraag: params.vraag });
}
