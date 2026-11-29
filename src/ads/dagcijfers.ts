/**
 * Advertentiecijfers per campagne per dag.
 *
 * Een Google Ads-script in het advertentieaccount van IPVG stuurt elke ochtend de
 * cijfers van de afgelopen dagen naar POST /api/ads/dagcijfers. Dat script draait
 * bij Google, niet hier, en heeft daarom een eigen sleutel nodig. Die sleutel is
 * afgeleid van API_KEY (HMAC), zodat er geen extra omgevingsvariabele nodig is en
 * het script nooit de echte API-sleutel kent. Wie de scriptsleutel heeft, kan alleen
 * advertentiecijfers aanleveren, verder niets.
 *
 * De leads per campagne komen uit Leads: het formulier slaat utm_campaign op, en de
 * campagnes in Google Ads zetten die via het achtervoegsel van de uiteindelijke URL.
 */
import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { readItems, createItem, updateItem } from '@directus/sdk';
import { directus } from '../config/directus';
import { env } from '../config/env';
import { logger } from '../utils/logger';

// Staat (nog) niet in het Schema-type van directus.ts, vandaar de any.
const COLLECTIE = 'Ad_Dagcijfers' as any;

export function scriptSleutel(): string {
  if (!env.API_KEY) return '';
  return crypto.createHmac('sha256', env.API_KEY).update('google-ads-script').digest('hex').slice(0, 40);
}

/** Laat alleen het Google Ads-script door, met zijn eigen sleutel. */
export function alleenAdsScript(req: Request, res: Response, next: NextFunction): void {
  const verwacht = scriptSleutel();
  const kop = String(req.headers.authorization || '');
  const gekregen = kop.startsWith('Bearer ') ? kop.slice(7).trim() : '';
  const ok = verwacht && gekregen.length === verwacht.length
    && crypto.timingSafeEqual(Buffer.from(gekregen), Buffer.from(verwacht));
  if (ok) return next();
  logger.warn('Ads-dagcijfers geweigerd: verkeerde of ontbrekende sleutel');
  res.status(401).json({ error: 'ongeldige sleutel' });
}

interface Regel {
  campagne_id: string;
  campagne_naam: string;
  campagne_status?: string;
  utm_campaign?: string;
  datum: string;
  kosten: number;
  klikken: number;
  vertoningen: number;
  conversies: number;
}

const getal = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Slaat de aangeleverde regels op. Bestaat campagne+datum al, dan wordt die bijgewerkt. */
export async function ontvangDagcijfers(body: any): Promise<{ nieuw: number; bijgewerkt: number; overgeslagen: number }> {
  const bedrijf = parseInt(body?.bedrijf) || 5;
  const platform = String(body?.platform || 'google_ads').slice(0, 30);
  const regels: Regel[] = Array.isArray(body?.regels) ? body.regels.slice(0, 2000) : [];
  let nieuw = 0, bijgewerkt = 0, overgeslagen = 0;

  for (const r of regels) {
    const datum = String(r?.datum || '');
    const id = String(r?.campagne_id || '').slice(0, 40);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum) || !id) { overgeslagen++; continue; }
    const data = {
      bedrijf, platform,
      campagne_id: id,
      campagne_naam: String(r.campagne_naam || '').slice(0, 200),
      campagne_status: String(r.campagne_status || '').slice(0, 30),
      utm_campaign: String(r.utm_campaign || '').slice(0, 100).toLowerCase(),
      datum,
      kosten: Math.round(getal(r.kosten) * 100) / 100,
      klikken: Math.round(getal(r.klikken)),
      vertoningen: Math.round(getal(r.vertoningen)),
      conversies: Math.round(getal(r.conversies) * 100) / 100,
      bijgewerkt: new Date().toISOString(),
    };
    const bestaand = await directus.request(readItems(COLLECTIE, {
      filter: { campagne_id: { _eq: id }, datum: { _eq: datum }, platform: { _eq: platform } },
      fields: ['id'], limit: 1,
    })) as any[];
    if (bestaand.length) {
      await directus.request(updateItem(COLLECTIE, bestaand[0].id, data));
      bijgewerkt++;
    } else {
      await directus.request(createItem(COLLECTIE, data));
      nieuw++;
    }
  }
  logger.info(`Ads-dagcijfers: ${nieuw} nieuw, ${bijgewerkt} bijgewerkt, ${overgeslagen} overgeslagen`);
  return { nieuw, bijgewerkt, overgeslagen };
}

const dag = (d: Date) => d.toISOString().slice(0, 10);

/** Alles wat de Advertenties-pagina nodig heeft voor één bedrijf. */
export async function advertentieOverzicht(bedrijfId: number, dagen = 30) {
  const tot = new Date();
  const van = new Date(tot.getTime() - (dagen - 1) * 86400000);

  const [cijfers, leads] = await Promise.all([
    directus.request(readItems(COLLECTIE, {
      filter: { bedrijf: { _eq: bedrijfId }, datum: { _gte: dag(van) } },
      sort: ['datum'], limit: -1,
    })) as Promise<any[]>,
    directus.request(readItems('Leads' as any, {
      filter: { bedrijf: { _eq: bedrijfId }, date_created: { _gte: van.toISOString() }, utm_campaign: { _nnull: true, _neq: '' } },
      fields: ['id', 'naam', 'bedrijf_naam', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'date_created', 'bron'],
      sort: ['-date_created'], limit: -1,
    } as any)) as Promise<any[]>,
  ]);

  const campagnes = new Map<string, any>();
  for (const c of cijfers) {
    const k = c.campagne_id;
    if (!campagnes.has(k)) {
      campagnes.set(k, {
        campagne_id: k, naam: c.campagne_naam, status: c.campagne_status, utm_campaign: c.utm_campaign,
        kosten: 0, klikken: 0, vertoningen: 0, conversies: 0, leads: 0, per_dag: [] as any[],
      });
    }
    const t = campagnes.get(k);
    // laatste bekende naam en status winnen
    t.naam = c.campagne_naam || t.naam;
    t.status = c.campagne_status || t.status;
    t.utm_campaign = c.utm_campaign || t.utm_campaign;
    t.kosten += c.kosten || 0;
    t.klikken += c.klikken || 0;
    t.vertoningen += c.vertoningen || 0;
    t.conversies += c.conversies || 0;
    t.per_dag.push({ datum: c.datum, kosten: c.kosten || 0, klikken: c.klikken || 0, vertoningen: c.vertoningen || 0, conversies: c.conversies || 0, leads: 0 });
  }

  const advertentieLeads = leads.filter((l) => ['cpc', 'ppc', 'paid'].includes(String(l.utm_medium || '').toLowerCase()) || String(l.utm_source || '').toLowerCase() === 'google');
  for (const l of advertentieLeads) {
    const label = String(l.utm_campaign || '').toLowerCase();
    const t = [...campagnes.values()].find((c) => c.utm_campaign && c.utm_campaign === label);
    if (!t) continue;
    t.leads++;
    const d = String(l.date_created).slice(0, 10);
    const pd = t.per_dag.find((p: any) => p.datum === d);
    if (pd) pd.leads++;
  }

  const lijst = [...campagnes.values()].map((c) => ({
    ...c,
    kosten: Math.round(c.kosten * 100) / 100,
    ctr: c.vertoningen ? Math.round((c.klikken / c.vertoningen) * 1000) / 10 : 0,
    cpc: c.klikken ? Math.round((c.kosten / c.klikken) * 100) / 100 : 0,
    kosten_per_lead: c.leads ? Math.round((c.kosten / c.leads) * 100) / 100 : null,
  })).sort((a, b) => b.kosten - a.kosten);

  const laatste = cijfers.length ? cijfers.reduce((m, c) => (String(c.bijgewerkt) > m ? String(c.bijgewerkt) : m), '') : null;

  return {
    van: dag(van), tot: dag(tot), laatst_bijgewerkt: laatste,
    totaal: {
      kosten: Math.round(lijst.reduce((s, c) => s + c.kosten, 0) * 100) / 100,
      klikken: lijst.reduce((s, c) => s + c.klikken, 0),
      vertoningen: lijst.reduce((s, c) => s + c.vertoningen, 0),
      leads: lijst.reduce((s, c) => s + c.leads, 0),
    },
    campagnes: lijst,
    leads: advertentieLeads.slice(0, 50).map((l) => ({
      id: l.id, naam: l.naam, bedrijf_naam: l.bedrijf_naam, campagne: l.utm_campaign, zoekwoord: l.utm_term, datum: l.date_created,
    })),
  };
}
