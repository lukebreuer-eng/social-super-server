/**
 * Beltlijst: koude prospects voor Mitel CX / MiCC.
 *
 * Bewust een eigen collectie (Prospects) en niet Leads. Leads worden per dag
 * en per campagne geteld (ads/dagcijfers, maestro, rapporten); honderden
 * koude namen daarin maken die cijfers waardeloos. Een prospect wordt pas een
 * lead als er aan de telefoon interesse is, via zetOmNaarLead().
 *
 * De lijst wordt gevuld met scripts/import-beltlijst.py.
 */

import { readItems, readItem, updateItem, createItem } from '@directus/sdk';
import { directus } from '../config/directus';
import { logger } from '../utils/logger';

const BEDRIJF = 5; // IP Voice Group
// Nieuwe IPVG-leads gaan naar Tarek (zie email/notifications.ts). In Leads
// is assigned_to een gebruikersveld, dus hier zijn Directus-id.
const TAREK_ID = '50004a50-50a8-48ec-89c7-084df9e6a627';

export const STATUSSEN = [
  'nieuw', 'nummer_gezocht', 'gebeld', 'geen_gehoor', 'terugbellen',
  'interesse', 'geen_interesse', 'lead', 'niet_benaderen',
] as const;
type Status = typeof STATUSSEN[number];

/** Een belpoging telt alleen als er echt gebeld is. */
const BELPOGING: Status[] = ['gebeld', 'geen_gehoor', 'terugbellen', 'interesse', 'geen_interesse'];

const PRIO_VOLGORDE: Record<string, number> = { 'A+': 0, A: 1, B: 2, C: 3 };

export interface Prospect {
  id: number;
  lijst: string;
  prio: string | null;
  bedrijfsnaam: string;
  status: Status;
  niet_benaderen: boolean;
  telefoon: string | null;
  terugbellen_op: string | null;
  gebeld_op: string | null;
  pogingen: number | null;
  uitkomst: string | null;
  vervolg: string | null;
  notities: string | null;
  lead_id: number | null;
  [k: string]: unknown;
}

export interface Filters { prio?: string; status?: string; lijst?: string; zoek?: string }

/**
 * Hele lijst (een paar honderd rijen) in een keer; filteren en tellen gebeurt
 * hier zodat de tellers per status altijd kloppen met de hele lijst.
 */
export async function lijst(f: Filters): Promise<{ data: Prospect[]; tellers: Record<string, number>; totaal: number }> {
  const alle = (await directus.request(readItems('Prospects' as never, {
    filter: { bedrijf: { _eq: BEDRIJF } } as never, limit: -1,
  } as never))) as unknown as Prospect[];

  const tellers: Record<string, number> = {};
  for (const s of STATUSSEN) tellers[s] = 0;
  for (const p of alle) tellers[p.status] = (tellers[p.status] || 0) + 1;

  const zoek = (f.zoek || '').trim().toLowerCase();
  const velden = ['bedrijfsnaam', 'plaats', 'sector', 'organisatie_nu', 'contact_1', 'contact_2', 'signalen', 'telefoon', 'notities'];
  let data = alle.filter((p) => {
    if (f.lijst && p.lijst !== f.lijst) return false;
    if (f.prio) {
      if (f.prio === 'geen' ? !!p.prio : p.prio !== f.prio) return false;
    }
    if (f.status) {
      if (f.status === 'open') {
        if (p.niet_benaderen || ['lead', 'geen_interesse', 'niet_benaderen'].includes(p.status)) return false;
      } else if (p.status !== f.status) return false;
    }
    if (zoek && !velden.some((v) => String(p[v] || '').toLowerCase().includes(zoek))) return false;
    return true;
  });

  // Terugbellen dat aan de beurt is eerst, dan prio A+ > A > B > C > geen prio.
  const nu = Date.now();
  const teBellen = (p: Prospect) => p.status === 'terugbellen' && p.terugbellen_op && new Date(p.terugbellen_op).getTime() <= nu;
  data = data.sort((a, b) => {
    const da = teBellen(a) ? 0 : 1; const db = teBellen(b) ? 0 : 1;
    if (da !== db) return da - db;
    if (da === 0) return new Date(a.terugbellen_op!).getTime() - new Date(b.terugbellen_op!).getTime();
    const pa = PRIO_VOLGORDE[a.prio || ''] ?? 9; const pb = PRIO_VOLGORDE[b.prio || ''] ?? 9;
    if (pa !== pb) return pa - pb;
    const na = a.niet_benaderen ? 1 : 0; const nb = b.niet_benaderen ? 1 : 0;
    if (na !== nb) return na - nb;
    return a.bedrijfsnaam.localeCompare(b.bedrijfsnaam, 'nl');
  });

  return { data, tellers, totaal: alle.length };
}

async function haal(id: number): Promise<Prospect> {
  return (await directus.request(readItem('Prospects' as never, id as never))) as unknown as Prospect;
}

const WIJZIGBAAR = ['status', 'telefoon', 'uitkomst', 'vervolg', 'terugbellen_op', 'notities', 'heeft_nog_micc', 'beslisser', 'toegewezen_aan'];

export class Fout extends Error { constructor(public code: number, bericht: string) { super(bericht); } }

export async function wijzig(id: number, invoer: Record<string, unknown>, door: string): Promise<Prospect> {
  const huidig = await haal(id);
  if (!huidig || Number((huidig as { bedrijf?: number }).bedrijf) !== BEDRIJF) throw new Fout(404, 'Prospect niet gevonden');

  const upd: Record<string, unknown> = {};
  for (const k of WIJZIGBAAR) {
    if (!(k in invoer)) continue;
    const v = invoer[k];
    upd[k] = v === '' || v === undefined ? null : typeof v === 'string' ? v.slice(0, 5000) : v;
  }

  if ('status' in upd) {
    const s = upd.status as Status;
    if (!STATUSSEN.includes(s)) throw new Fout(400, 'Onbekende status');
    if (s === 'lead' && !huidig.lead_id) throw new Fout(400, 'Gebruik Zet om naar lead');
    if (huidig.niet_benaderen && s !== 'niet_benaderen') throw new Fout(400, 'Deze organisatie staat op niet benaderen');
    if (BELPOGING.includes(s) && invoer.telt_als_poging !== false) {
      upd.pogingen = (huidig.pogingen || 0) + 1;
      upd.gebeld_op = new Date().toISOString();
    }
  }
  if ('terugbellen_op' in upd && upd.terugbellen_op) {
    const d = new Date(String(upd.terugbellen_op));
    if (isNaN(d.getTime())) throw new Fout(400, 'Ongeldige datum voor terugbellen');
    upd.terugbellen_op = d.toISOString();
  }
  if (!Object.keys(upd).length) return huidig;
  upd.bijgewerkt_door = door;

  return (await directus.request(updateItem('Prospects' as never, id as never, upd as never))) as unknown as Prospect;
}

/**
 * Maak er een lead van. Rechtstreeks in Leads en niet via POST /api/leads:
 * dat is het webformulier met reCAPTCHA, mails naar de klant en
 * agenda-uitnodigingen, en hier belt een collega zelf.
 */
export async function zetOmNaarLead(id: number, invoer: Record<string, unknown>, door: string): Promise<{ lead_id: number; prospect: Prospect }> {
  const p = await haal(id);
  if (!p || Number((p as { bedrijf?: number }).bedrijf) !== BEDRIJF) throw new Fout(404, 'Prospect niet gevonden');
  if (p.lead_id) throw new Fout(409, `Is al lead #${p.lead_id}`);
  if (p.niet_benaderen) throw new Fout(400, 'Deze organisatie staat op niet benaderen');

  const tekst = (v: unknown) => (v == null ? '' : String(v).trim());
  const contactnaam = tekst(invoer.naam) || tekst(p.beslisser) || tekst(p.contact_1).split(',')[0] || p.bedrijfsnaam;
  const telefoon = tekst(invoer.telefoon) || tekst(p.telefoon);
  const notities = [
    `Uit de beltlijst (${p.lijst === 'micc-2015' ? 'MiCC 2015' : 'oud beheer Apply'}${p.prio ? `, prio ${p.prio}` : ''}), omgezet door ${door}.`,
    tekst(invoer.notities) && `Afspraak/notitie: ${tekst(invoer.notities)}`,
    p.uitkomst && `Uitkomst gesprek: ${p.uitkomst}`,
    p.vervolg && `Vervolg: ${p.vervolg}`,
    p.notities && `Notities beller: ${p.notities}`,
    p.heeft_nog_micc && `Heeft nog MiCC: ${p.heeft_nog_micc}`,
    p.beslisser && `Beslisser: ${p.beslisser}`,
    p.organisatie_nu && `Organisatie nu: ${p.organisatie_nu}`,
    p.signalen && `Signalen: ${p.signalen}`,
    (p.leverancier_2015 || p.systeem_2015) && `2015: ${[p.leverancier_2015, p.systeem_2015, p.gebruikers_2015 && `${p.gebruikers_2015} gebruikers`].filter(Boolean).join(', ')}`,
  ].filter(Boolean).join('\n');

  const nu = new Date().toISOString();
  const lead = (await directus.request(createItem('Leads', {
    bedrijf: BEDRIJF, bron: 'beltlijst', status: 'new',
    naam: contactnaam, bedrijf_naam: p.bedrijfsnaam,
    email: tekst(invoer.email) || null, telefoon: telefoon || null,
    notities, assigned_to: TAREK_ID, lead_temperature: 'warm', product_type: 'mitel-cx',
    employees: Number(p.gebruikers_2015) || 0,
    first_interaction: nu, last_interaction: nu, interaction_count: 1,
    product_details: { prospect_id: p.id, lijst: p.lijst, prio: p.prio },
  } as never))) as { id: number };

  const prospect = (await directus.request(updateItem('Prospects' as never, id as never, {
    status: 'lead', lead_id: lead.id, bijgewerkt_door: door,
  } as never))) as unknown as Prospect;

  try {
    await directus.request(createItem('Tasks', {
      title: `Beltlijst: ${p.bedrijfsnaam} heeft interesse (lead #${lead.id})`,
      description: `${notities}\n\nContact: ${contactnaam}\nTelefoon: ${telefoon || 'onbekend'}${tekst(invoer.email) ? `\nE-mail: ${tekst(invoer.email)}` : ''}`,
      bedrijf: BEDRIJF, status: 'open', priority: 'high', category: 'sales', assigned_to: 'Tarek',
      due_date: new Date(Date.now() + 2 * 86400000).toISOString().split('T')[0],
    } as never));
  } catch (e) {
    logger.warn(`Beltlijst: taak voor lead ${lead.id} niet aangemaakt`, e);
  }

  logger.info(`Beltlijst: prospect ${p.id} (${p.bedrijfsnaam}) is lead ${lead.id}, door ${door}`);
  return { lead_id: lead.id, prospect };
}
