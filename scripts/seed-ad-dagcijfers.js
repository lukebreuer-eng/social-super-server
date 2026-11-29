/**
 * Maakt de Directus-collectie Ad_Dagcijfers aan: per advertentiecampagne per dag
 * de kosten, klikken, vertoningen en conversies. Gevuld door het Google Ads-script
 * via POST /api/ads/dagcijfers.
 *
 * Draaien in de app-container: node scripts/seed-ad-dagcijfers.js
 * Leest DIRECTUS_URL en DIRECTUS_TOKEN uit de omgeving. Idempotent: bestaat de
 * collectie al, dan gebeurt er niets.
 */
const URL = process.env.DIRECTUS_URL;
const TOKEN = process.env.DIRECTUS_TOKEN;
const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

const veld = (field, type, extra = {}) => ({
  field, type,
  meta: { interface: 'input', width: 'half', ...(extra.meta || {}) },
  schema: { is_nullable: true, ...(extra.schema || {}) },
});

(async () => {
  const bestaat = await fetch(`${URL}/collections/Ad_Dagcijfers`, { headers: h });
  if (bestaat.ok) { console.log('Ad_Dagcijfers bestaat al'); return; }

  const r = await fetch(`${URL}/collections`, {
    method: 'POST', headers: h,
    body: JSON.stringify({
      collection: 'Ad_Dagcijfers',
      meta: { icon: 'paid', note: 'Advertentiecijfers per campagne per dag (Google Ads-script)' },
      schema: {},
      fields: [
        { field: 'id', type: 'integer', meta: { hidden: true, interface: 'input', readonly: true }, schema: { is_primary_key: true, has_auto_increment: true } },
        veld('bedrijf', 'integer'),
        veld('platform', 'string', { schema: { max_length: 30 } }),
        veld('campagne_id', 'string', { schema: { max_length: 40 } }),
        veld('campagne_naam', 'string', { schema: { max_length: 200 } }),
        veld('campagne_status', 'string', { schema: { max_length: 30 } }),
        veld('datum', 'date'),
        veld('kosten', 'float'),
        veld('klikken', 'integer'),
        veld('vertoningen', 'integer'),
        veld('conversies', 'float'),
        veld('bijgewerkt', 'timestamp'),
      ],
    }),
  });
  console.log(r.status, (await r.text()).slice(0, 300));
})();
