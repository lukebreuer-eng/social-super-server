import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { z } from 'zod';
import { env } from './config/env';
import { redis } from './config/redis';
import { logger } from './utils/logger';
import { startCronJobs, stopCronJobs } from './scheduler/cron-jobs';
import { startBelbotStasis, stopBelbotStasis } from './leads/belbot-stasis';
import { alleenIngelogd, remOpInloggen, alleenBeheerder, omzetToegang, beltlijstToegang, bellerAfscherming, wieIsHet } from './utils/toegang';
import { shutdownWorkers } from './scheduler/workers';
import { handleOAuthCallback } from './oauth/token-manager';
import { captureLead } from './leads/lead-scorer';
import { verifyRecaptcha } from './leads/recaptcha';
import { leadProcessingQueue } from './scheduler/queues';

// ============================================
// Input Validation Schemas
// ============================================

const generateSchema = z.object({
  bedrijfId: z.number().int().positive(),
  platform: z.enum(['instagram', 'facebook', 'linkedin', 'tiktok']),
  postType: z.enum(['educational', 'promotional', 'engagement', 'behind_the_scenes', 'testimonial', 'regular']).optional().default('regular'),
});

const blogGenerateSchema = z.object({
  bedrijfId: z.number().int().positive(),
  keyword: z.string().min(1).max(200),
  topic: z.string().max(500).optional(),
  targetWordCount: z.number().int().min(300).max(3000).optional().default(1000),
});

const leadSchema = z.object({
  naam: z.string().min(1).max(200),
  email: z.string().email().max(254),
  telefoon: z.string().max(20).optional(),
  bedrijf_naam: z.string().max(200).optional(),
  bedrijfId: z.number().int().positive(),
  bron: z.string().min(1).max(50),
  bron_post: z.number().int().positive().optional(),
  bron_url: z.string().max(2000),
  utm_source: z.string().max(100).optional(),
  utm_medium: z.string().max(100).optional(),
  utm_campaign: z.string().max(200).optional(),
  // Onderwerp, platform e.d. uit het formulier. Te lang of ongeldig mag nooit een lead kosten.
  notities: z.string().transform((t) => t.trim().slice(0, 2000)).optional().catch(undefined),
});

// ============================================
// Express App (Health & API endpoints)
// ============================================

const app = express();
app.use(express.json());
// Elementor stuurt zijn webhooks form-encoded, niet als JSON. Zonder deze parser
// komt de body leeg binnen en verdwijnt elke website-aanvraag ongemerkt.
app.use(express.urlencoded({ extended: true }));

// CORS for lead capture from external websites
app.use('/api/leads', (_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
  // X-Recaptcha-Token MOET hier staan, anders sneuvelt de preflight en faalt elke
  // echte submit met "Failed to fetch". X-IPVG-Token stuurt de mu-plugin nog mee
  // (overblijfsel van v1, backend negeert 'm) — weghalen breekt dus ook de preflight.
  res.header('Access-Control-Allow-Headers', 'Content-Type, X-IPVG-Token, X-Recaptcha-Token');
  if (_req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Serve dashboard static files (unauthenticated)
app.use('/dashboard', express.static(path.join(__dirname, 'dashboard')));
app.get('/dashboard', (_req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard', 'index.html'));
});

// Theorie sidekick app (statisch, unauthenticated)
app.use('/theorie', express.static(path.join(__dirname, 'theorie-app')));
app.get('/theorie', (_req, res) => {
  res.sendFile(path.join(__dirname, 'theorie-app', 'index.html'));
});

// Talkative landing preview (statisch, unauthenticated)
app.use('/talkative', express.static(path.join(__dirname, 'talkative-app')));
app.get('/talkative', (_req, res) => {
  res.sendFile(path.join(__dirname, 'talkative-app', 'index.html'));
});
app.get('/talkative-cx', (_req, res) => {
  res.sendFile(path.join(__dirname, 'talkative-app', 'cx.html'));
});
app.get('/home-preview', (_req, res) => {
  res.sendFile(path.join(__dirname, 'talkative-app', 'home-preview.html'));
});

// Root redirect to dashboard
app.get('/', (_req, res) => {
  res.redirect('/dashboard');
});

// Health check (unauthenticated - needed for Docker healthcheck)
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), uptime: process.uptime() });
});

// ============================================
// API Key Authentication Middleware
// ============================================

/**
 * Wat mag er zonder inloggen binnenkomen?
 *
 * Alleen wat van buiten moet komen: de formulieren op de websites, de
 * intake-links die klanten per mail krijgen, de oefen-app van Miles, het
 * inloggen zelf, en de webhook die zijn eigen sleutel meekrijgt. Al het
 * andere vraagt om een ingelogde gebruiker of de API-sleutel.
 *
 * Hiervoor stond het precies andersom: zonder API_KEY ging alles open. Dat
 * betekende dat de gebruikerslijst en het resetten van wachtwoorden voor
 * iedereen op internet bereikbaar waren.
 */
const ZONDER_LOGIN: Array<{ methode: string; patroon: RegExp }> = [
  { methode: 'POST', patroon: /^\/leads$/ },
  { methode: 'POST', patroon: /^\/leads\/internet$/ },
  { methode: 'POST', patroon: /^\/website\/aanvraag$/ },
  // Google Ads-script: eigen sleutel, gecontroleerd in de route zelf (ads/dagcijfers.ts)
  { methode: 'POST', patroon: /^\/ads\/dagcijfers$/ },
  { methode: 'POST', patroon: /^\/intake\/[^/]+$/ },
  { methode: 'POST', patroon: /^\/personeel\/antwoord$/ },
  { methode: 'POST', patroon: /^\/auth\/login$/ },
  { methode: 'POST', patroon: /^\/auth\/refresh$/ },
  { methode: 'GET', patroon: /^\/assets\/[^/]+$/ },
  { methode: 'GET', patroon: /^\/auth\/me$/ },
];

app.use('/api', (req, res, next) => {
  // Theorie sidekick (Miles): draait op zijn telefoon zonder sleutel
  if (req.path.startsWith('/theorie')) return next();
  if (ZONDER_LOGIN.some((r) => r.methode === req.method && r.patroon.test(req.path))) return next();
  alleenIngelogd(req, res, next);
});

// Gebruikers beheren en omzet: niet voor iedereen die is ingelogd. Zie utils/toegang.
app.use('/api/users', alleenBeheerder);
app.use('/api/finance', omzetToegang);
app.use('/api', bellerAfscherming);
app.use('/api/beltlijst', beltlijstToegang);

// Queue status
app.get('/api/queues', async (_req, res) => {
  const { queues } = await import('./scheduler/queues');

  const status = await Promise.all(
    queues.map(async ({ name, queue }) => ({
      name,
      waiting: await queue.getWaitingCount(),
      active: await queue.getActiveCount(),
      completed: await queue.getCompletedCount(),
      failed: await queue.getFailedCount(),
      delayed: await queue.getDelayedCount(),
    }))
  );

  res.json({ queues: status });
});

// Diagnose — waarom falen jobs? Vat de failedReason per wachtrij samen.
app.get('/api/queues/failures', async (_req, res) => {
  try {
    const { queues } = await import('./scheduler/queues');
    const out: any[] = [];
    for (const { name, queue } of queues) {
      const failed = await queue.getFailed(0, 30);
      if (!failed.length) continue;
      const redenen: Record<string, number> = {};
      let voorbeeld = '';
      for (const job of failed) {
        const reason = String((job as any).failedReason || 'onbekend').split('\n')[0].slice(0, 160);
        redenen[reason] = (redenen[reason] || 0) + 1;
        if (!voorbeeld) voorbeeld = String((job as any).failedReason || '').slice(0, 400);
      }
      out.push({
        wachtrij: name,
        aantal_bekeken: failed.length,
        redenen: Object.entries(redenen).sort((a, b) => b[1] - a[1]).map(([reden, n]) => ({ reden, n })),
        voorbeeld_stacktrace: voorbeeld,
      });
    }
    res.json({ wachtrijen: out });
  } catch (error) {
    logger.error('Queue failures error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Wis mislukte jobs uit alle wachtrijen (historische ruis opruimen)
app.post('/api/queues/clean-failed', async (_req, res) => {
  try {
    const { queues } = await import('./scheduler/queues');
    let totaal = 0;
    const per: Record<string, number> = {};
    for (const { name, queue } of queues) {
      const removed = await queue.clean(0, 5000, 'failed');
      per[name] = removed.length;
      totaal += removed.length;
    }
    res.json({ gewist: totaal, per });
  } catch (error) {
    logger.error('Queue clean error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// AI-verbruik: geschatte kosten per dag/week/maand (uit AI_Verbruik)
app.get('/api/ai/verbruik', async (_req, res) => {
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const now = new Date();
    const startMaand = new Date(now.getFullYear(), now.getMonth(), 1);
    const startVandaag = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dow = (now.getDay() + 6) % 7; // maandag = 0
    const startWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
    const rows = (await directus.request(readItems('AI_Verbruik', {
      filter: { date_created: { _gte: startMaand.toISOString() } } as any, limit: -1,
      fields: ['kosten_usd', 'input_tokens', 'output_tokens', 'date_created', 'bron'] as any,
    }))) as any[];
    const leeg = () => ({ kosten: 0, calls: 0, input: 0, output: 0 });
    const vandaag = leeg(), week = leeg(), maand = leeg();
    const perBron: Record<string, number> = {};
    for (const r of rows) {
      const t = new Date(r.date_created).getTime();
      const k = Number(r.kosten_usd) || 0;
      const add = (b: any) => { b.kosten += k; b.calls++; b.input += Number(r.input_tokens) || 0; b.output += Number(r.output_tokens) || 0; };
      add(maand);
      if (t >= startWeek.getTime()) add(week);
      if (t >= startVandaag.getTime()) { add(vandaag); const bron = String(r.bron || 'overig'); perBron[bron] = (perBron[bron] || 0) + k; }
    }
    const round = (b: any) => ({ ...b, kosten: Math.round(b.kosten * 100) / 100 });
    res.json({ vandaag: round(vandaag), week: round(week), maand: round(maand), per_bron_vandaag: perBron });
  } catch (error) {
    logger.error('AI-verbruik error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Manually trigger content generation
app.post('/api/generate', async (req, res) => {
  const parsed = generateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  const { bedrijfId, platform, postType } = parsed.data;

  const { contentGenerationQueue } = await import('./scheduler/queues');
  const job = await contentGenerationQueue.add(
    `manual-${bedrijfId}-${platform}`,
    { bedrijfId, platform, postType },
    { priority: 1 }
  );

  res.json({ message: 'Content generation queued', jobId: job.id });
});

// Manually trigger blog generation
app.post('/api/blog/generate', async (req, res) => {
  const parsed = blogGenerateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  const { bedrijfId, keyword, topic, targetWordCount } = parsed.data;

  const { blogGenerationQueue } = await import('./scheduler/queues');
  const job = await blogGenerationQueue.add(
    `blog-${bedrijfId}-${keyword}`,
    { bedrijfId, keyword, topic, targetWordCount },
    { priority: 1 }
  );

  res.json({ message: 'Blog generation queued', jobId: job.id });
});

// Blog dashboard
app.get('/api/blog/dashboard/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { getBlogDashboard } = await import('./blog/blog-analytics');
    const dashboard = await getBlogDashboard(bedrijfId);
    res.json(dashboard);
  } catch (error) {
    logger.error('Blog dashboard error:', error);
    res.status(500).json({ error: 'Failed to load blog dashboard' });
  }
});

// Finance overzicht — Moneybird (boekingen) + Zettle POS gecombineerd
app.get('/api/finance/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }
  try {
    const { getFinanceOverview } = await import('./finance/finance-overview');
    const { posVersheid } = await import('./finance/pos-sync');
    const { factuurVersheid } = await import('./finance/factuur-sync');
    const jaar = req.query.year ? parseInt(req.query.year as string) : undefined;
    const [overzicht, versheid, factVersheid] = await Promise.all([
      getFinanceOverview(bedrijfId, jaar),
      posVersheid(bedrijfId),
      factuurVersheid(bedrijfId),
    ]);
    res.json({ ...overzicht, pos_versheid: versheid, factuur_versheid: factVersheid });
  } catch (error) {
    logger.error('Finance overview error:', error);
    res.status(500).json({ error: 'Failed to load finance overview' });
  }
});

// Sales-agent: offertes die opvolging nodig hebben (de jacht op de lekkage)
app.get('/api/finance/:bedrijfId/opvolg', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getOpvolgLijst } = await import('./finance/sales-agent');
    res.json(await getOpvolgLijst(bedrijfId));
  } catch (error) {
    logger.error('Opvolg-lijst error:', error);
    res.status(500).json({ error: 'Failed to load opvolg-lijst' });
  }
});

// Sales-agent: ruim een dode offerte op (archiveren)
app.post('/api/finance/opvolg/:id/opruimen', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid boeking id required' });
  try {
    const { archiveerBoeking } = await import('./finance/sales-agent');
    await archiveerBoeking(id);
    res.json({ message: 'Opgeruimd' });
  } catch (error) {
    logger.error('Opruimen error:', error);
    res.status(500).json({ error: 'Failed to archive boeking' });
  }
});

// Sales-agent: genereer een opvolg-mail voor een offerte
app.post('/api/finance/opvolg/:id/draft', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid boeking id required' });
  try {
    const { draftOpvolgNaarMailbox } = await import('./finance/sales-agent');
    res.json(await draftOpvolgNaarMailbox(id));
  } catch (error) {
    logger.error('Opvolg-mail draft error:', error);
    res.status(500).json({ error: 'Failed to draft opvolg-mail' });
  }
});

// Finance-agent: debiteuren (openstaande facturen)
app.get('/api/finance/:bedrijfId/debiteuren', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getDebiteuren } = await import('./finance/finance-overview');
    res.json(await getDebiteuren(bedrijfId));
  } catch (error) {
    logger.error('Debiteuren error:', error);
    res.status(500).json({ error: 'Failed to load debiteuren' });
  }
});

// Finance-agent: prognose 2026 (seizoens-projectie + op pace/achter)
app.get('/api/finance/:bedrijfId/forecast', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getForecast } = await import('./finance/finance-overview');
    const { posVersheid } = await import('./finance/pos-sync');
    const [forecast, versheid] = await Promise.all([getForecast(bedrijfId), posVersheid(bedrijfId)]);
    res.json({ ...forecast, pos_versheid: versheid });
  } catch (error) {
    logger.error('Forecast error:', error);
    res.status(500).json({ error: 'Failed to load forecast' });
  }
});

// Meerjaren-omzettrend (historie + live)
app.get('/api/finance/:bedrijfId/historie', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getMeerjarenOmzet } = await import('./finance/finance-overview');
    res.json({ bedrijfId, jaren: await getMeerjarenOmzet(bedrijfId) });
  } catch (error) {
    logger.error('Meerjaren omzet error:', error);
    res.status(500).json({ error: 'Failed to load meerjaren omzet' });
  }
});

// Maestro (dirigent) — de dagelijkse briefing die alle agents samenknoopt
app.get('/api/dirigent/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getDagbriefing } = await import('./dirigent/maestro');
    const { wieIsHet } = await import('./utils/toegang');
    const g = await wieIsHet(req);
    if (g && !g.beheerder && !g.bedrijven.includes(bedrijfId)) return res.status(403).json({ error: 'Geen toegang tot dit bedrijf' });
    const briefing: any = await getDagbriefing(bedrijfId);
    // Wie geen recht op omzet heeft, krijgt de briefing zonder omzetcijfers.
    if (g && !g.beheerder && !g.omzet) {
      briefing.kpis = { ...briefing.kpis, omzet_prognose: null, debiteuren_totaal: null };
      briefing.acties = (briefing.acties || []).filter((a: any) => a.route !== '#/finance');
    }
    res.json(briefing);
  } catch (error) {
    logger.error('Maestro briefing error:', error);
    res.status(500).json({ error: 'Failed to load briefing' });
  }
});

// GEO Radar — word je genoemd in AI-antwoorden?
app.get('/api/geo/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getGeoOverview } = await import('./seo/geo-radar');
    res.json(await getGeoOverview(bedrijfId));
  } catch (error) {
    logger.error('GEO overview error:', error);
    res.status(500).json({ error: 'Failed to load GEO overview' });
  }
});

// GEO Radar — start een scan (draait async op de achtergrond)
app.post('/api/geo/:bedrijfId/scan', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { runGeoScan } = await import('./seo/geo-radar');
    runGeoScan(bedrijfId).catch((e) => logger.error('GEO scan background error:', e));
    res.json({ message: 'GEO scan gestart' });
  } catch (error) {
    logger.error('GEO scan trigger error:', error);
    res.status(500).json({ error: 'Failed to start GEO scan' });
  }
});

// Offerte-sync — getekende Moneybird-offertes -> Boekingen (met offertenummer)
// Factuur-sync handmatig aftrappen (de cron doet dit elk uur op :15)
app.post('/api/finance/facturen/sync/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncFacturen } = await import('./finance/factuur-sync');
    res.json(await syncFacturen(bedrijfId));
  } catch (error) {
    logger.error('Factuur sync error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Kassabonnen markeren die in werkelijkheid een factuurbetaling zijn
app.post('/api/finance/:bedrijfId/dubbele-omzet', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { markeerFactuurBetalingen } = await import('./finance/dubbele-omzet');
    res.json(await markeerFactuurBetalingen(bedrijfId));
  } catch (error) {
    logger.error('Dubbele omzet error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Tools die Bolletje tijdens een telefoongesprek mag aanroepen
app.use('/api/bolletje', (() => {
  const { bolletjeRouter } = require('./leads/bolletje-api');
  return bolletjeRouter;
})());

// Intake-formulier: de klant vult zelf zijn mailadres en adres in
app.get('/intake/:token', (req, res) => {
  const token = String(req.params.token).replace(/[^A-Za-z0-9_-]/g, '');
  res.send(`<!doctype html><html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Je gegevens — IJs uit de Polder</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#faf8f5;color:#2b2b2b}
.wrap{max-width:460px;margin:0 auto;padding:28px 20px}h1{font-size:22px;margin:0 0 6px}
p.sub{color:#777;margin:0 0 22px;line-height:1.5}label{display:block;font-size:13px;color:#555;margin:14px 0 4px}
input,textarea{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #ddd;border-radius:9px;font-size:16px;font-family:inherit}
button{width:100%;margin-top:20px;padding:13px;border:0;border-radius:9px;background:#e8532b;color:#fff;font-size:16px;font-weight:600}
.ok{text-align:center;padding:40px 0}.ok h1{color:#3aa757}</style></head><body><div class="wrap">
<div id="form"><h1>🍦 Nog even je gegevens</h1>
<p class="sub">Dan sturen we je de offerte. Duurt een halve minuut.</p>
<label>Je naam</label><input id="naam" autocomplete="name">
<label>E-mailadres</label><input id="email" type="email" autocomplete="email" inputmode="email">
<label>Adres van de locatie</label><input id="adres" autocomplete="street-address">
<label>Plaats</label><input id="plaats" autocomplete="address-level2">
<label>Nog iets wat we moeten weten?</label><textarea id="opmerking" rows="3"></textarea>
<button onclick="verstuur()">Versturen</button></div>
<div id="klaar" class="ok" style="display:none"><h1>✓ Gelukt</h1><p class="sub">Bedankt! Je hoort snel van ons.</p></div>
</div><script>
async function verstuur(){
  const b=document.querySelector('button');b.disabled=true;b.textContent='Versturen...';
  const d={};['naam','email','adres','plaats','opmerking'].forEach(k=>d[k]=document.getElementById(k).value.trim());
  try{
    const r=await fetch('/api/intake/${token}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});
    if(!r.ok)throw new Error();
    document.getElementById('form').style.display='none';document.getElementById('klaar').style.display='block';
  }catch(e){b.disabled=false;b.textContent='Versturen';alert('Er ging iets mis, probeer het zo nog eens.');}
}
</script></body></html>`);
});

app.post('/api/intake/:token', async (req, res) => {
  try {
    const { verwerkIntake } = await import('./leads/intake-link');
    const r = await verwerkIntake(String(req.params.token), req.body || {});
    if (!r.ok) return res.status(404).json({ error: 'link niet gevonden of verlopen' });
    res.json(r);
  } catch (error) {
    logger.error('Intake verwerken:', error);
    res.status(500).json({ error: 'kon de gegevens niet opslaan' });
  }
});

// Advertentiecijfers: het Google Ads-script levert elke ochtend aan, het dashboard leest
app.post('/api/ads/dagcijfers', async (req, res, next) => {
  const { alleenAdsScript } = await import('./ads/dagcijfers');
  alleenAdsScript(req, res, next);
}, async (req, res) => {
  try {
    const { ontvangDagcijfers } = await import('./ads/dagcijfers');
    res.json(await ontvangDagcijfers(req.body));
  } catch (error) {
    logger.error('Ads-dagcijfers opslaan:', error);
    res.status(500).json({ error: 'kon de cijfers niet opslaan' });
  }
});

app.get('/api/ads/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  const dagen = Math.min(Math.max(parseInt(String(req.query.dagen || '30')) || 30, 1), 365);
  try {
    const { advertentieOverzicht } = await import('./ads/dagcijfers');
    res.json(await advertentieOverzicht(bedrijfId, dagen));
  } catch (error) {
    logger.error('Advertenties-overzicht:', error);
    res.status(500).json({ error: 'kon de advertentiecijfers niet laden' });
  }
});

// Campagnes met hun posts, voor de Campagnes-pagina in het dashboard
app.get('/api/campagnes/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const [campagnes, posts] = await Promise.all([
      // Afgeronde en geannuleerde campagnes horen niet meer in het overzicht.
      directus.request(readItems('Campaigns', { filter: { bedrijf: { _eq: bedrijfId }, status: { _nin: ['completed', 'cancelled'] } }, limit: -1 })) as Promise<any[]>,
      directus.request(readItems('Posts', {
        filter: { bedrijf: { _eq: bedrijfId } }, limit: -1,
        fields: ['id', 'title', 'caption', 'campaign', 'approval_status', 'scheduled_at', 'published_at', 'post_type'],
        sort: ['scheduled_at'],
      })) as Promise<any[]>,
    ]);
    res.json({
      campagnes: campagnes.map((c) => {
        const eigen = posts.filter((p) => Number(p.campaign) === Number(c.id));
        return {
          ...c,
          posts: eigen,
          telling: {
            totaal: eigen.length,
            wacht: eigen.filter((p) => p.approval_status === 'pending_review').length,
            klaar: eigen.filter((p) => p.approval_status === 'approved').length,
            gepubliceerd: eigen.filter((p) => p.approval_status === 'published').length,
          },
        };
      }),
      losse_posts: posts.filter((p) => !p.campaign).length,
    });
  } catch (error) {
    logger.error('Campagnes error:', error);
    res.status(500).json({ error: 'Failed to load campagnes' });
  }
});

// Alle wachtende posts van een campagne in één keer goedkeuren
app.post('/api/campagnes/:id/keur-goed', async (req, res) => {
  try {
    const { readItems, updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const posts = (await directus.request(readItems('Posts', {
      filter: { campaign: { _eq: parseInt(req.params.id) }, approval_status: { _eq: 'pending_review' } } as never,
      limit: -1, fields: ['id'],
    }))) as Array<{ id: number }>;
    for (const p of posts) {
      await directus.request(updateItem('Posts', p.id, { approval_status: 'approved', approved_at: new Date().toISOString() } as never));
    }
    logger.info(`Campagne ${req.params.id}: ${posts.length} posts goedgekeurd`);
    res.json({ goedgekeurd: posts.length });
  } catch (error) {
    logger.error('Campagne goedkeuren:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Staat de telefoonlijn overeind? Zichtbaar op de Bellen-pagina.
app.get('/api/bellen/status', async (_req, res) => {
  try {
    const { belbotStatus } = await import('./leads/belbot');
    res.json(await belbotStatus());
  } catch (error) {
    logger.error('Belbot-status:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Asterisk belt een opdracht uit de wachtrij
app.post('/api/bellen/:id/bel', alleenIngelogd, async (req, res) => {
  try {
    const { belOpdracht } = await import('./leads/belbot');
    res.json(await belOpdracht(parseInt(String(req.params.id), 10)));
  } catch (error) {
    logger.error('Bellen:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Asterisk meldt terug welke toets de ontvanger indrukte
app.post('/api/bellen/:id/toets', async (req, res) => {
  try {
    const { toetsBinnen } = await import('./leads/belbot');
    await toetsBinnen(parseInt(req.params.id), String(req.body?.toets || ''), Boolean(req.body?.opgehangen));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Toets verwerken:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Boekingsformulier op ijsuitdepolder.nl: bevestiging, lead, check en taak
app.post('/api/website/aanvraag', async (req, res) => {
  try {
    const { verwerkWebsiteAanvraag } = await import('./leads/website-aanvraag');
    const r = await verwerkWebsiteAanvraag(req.body || {});
    // Elementor verwacht altijd een 200; een fout hier mag het formulier voor
    // de klant niet laten mislukken.
    res.json(r);
  } catch (error) {
    logger.error('Website-aanvraag:', error);
    res.json({ ok: false, bevestiging_verstuurd: false });
  }
});

// Belmotor: de wachtrij voor uitgaande gesprekken
app.get('/api/bellen/wachtrij', async (req, res) => {
  try {
    const { wachtrij } = await import('./leads/belmotor');
    const rij = await wachtrij(req.query.bedrijf ? Number(req.query.bedrijf) : undefined);
    res.json({ aantal: rij.length, opdrachten: rij });
  } catch (error) {
    logger.error('Belwachtrij:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// De belhistorie: wat er van elke oproep terechtkwam, uit Directus.
app.get('/api/bellen/geschiedenis', async (req, res) => {
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const filter: Record<string, unknown> = {};
    if (req.query.bedrijf) filter.bedrijf = { _eq: Number(req.query.bedrijf) };
    const limiet = Math.min(parseInt(String(req.query.limiet || '50'), 10) || 50, 500);
    const rijen = await directus.request(readItems('Belgeschiedenis', {
      filter: filter as never, limit: limiet, sort: ['-uitgebeld'],
    }));
    const lijst = rijen as Array<Record<string, unknown>>;
    const opgenomen = lijst.filter((r) => r.opgenomen).length;
    const seconden = lijst.reduce((t, r) => t + (Number(r.duur_seconden) || 0), 0);
    res.json({
      aantal: lijst.length,
      opgenomen,
      niet_opgenomen: lijst.length - opgenomen,
      gespreksminuten: Math.round(seconden / 6) / 10,
      oproepen: lijst,
    });
  } catch (error) {
    logger.error('Belgeschiedenis:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Het lijnpaneel: wat Asterisk op dit moment doet. Alleen lezen, en alleen via
// deze server: de centrale zelf staat niet aan het internet en dat blijft zo.
app.get('/api/bellen/asterisk', async (_req, res) => {
  try {
    const { asteriskPaneel } = await import('./leads/belbot');
    res.json(await asteriskPaneel());
  } catch (error) {
    logger.error('Asterisk-paneel:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Is er opgenomen, hoe lang rinkelde het en hoe lang duurde het gesprek?
app.get('/api/bellen/oproepen', async (_req, res) => {
  try {
    const { recenteOproepen } = await import('./leads/belbot-stasis');
    const oproepen = recenteOproepen();
    res.json({ aantal: oproepen.length, oproepen });
  } catch (error) {
    logger.error('Oproepen opvragen:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Eén oproep buiten de wachtrij om: een script voorlezen en ophangen.
app.post('/api/bellen/direct', alleenIngelogd, async (req, res) => {
  try {
    const { belDirect } = await import('./leads/belbot');
    const delen = Array.isArray(req.body?.delen) ? req.body.delen : [];
    res.json(await belDirect(String(req.body?.telefoon || ''), delen));
  } catch (error) {
    logger.error('Losse oproep:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/bellen/plan', alleenIngelogd, async (req, res) => {
  try {
    const { planBelopdracht } = await import('./leads/belmotor');
    const id = await planBelopdracht(req.body);
    res.json({ ok: Boolean(id), id });
  } catch (error) {
    logger.error('Belopdracht plannen:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/bellen/:id/uitkomst', async (req, res) => {
  try {
    const { verwerkUitkomst } = await import('./leads/belmotor');
    await verwerkUitkomst(parseInt(req.params.id), req.body);
    res.json({ ok: true });
  } catch (error) {
    logger.error('Beluitkomst:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/bellen/vul-uit-leads/:bedrijfId', alleenIngelogd, async (req, res) => {
  try {
    const { vulWachtrijUitLeads } = await import('./leads/belmotor');
    res.json(await vulWachtrijUitLeads(parseInt(String(req.params.bedrijfId), 10)));
  } catch (error) {
    logger.error('Wachtrij vullen:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Beltlijst: koude prospects (Mitel CX / MiCC), los van Leads. Zie leads/beltlijst.ts
function beltlijstFout(res: express.Response, error: unknown, wat: string) {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && code >= 400 && code < 500) return res.status(code).json({ error: (error as Error).message });
  logger.error(`Beltlijst ${wat}:`, error);
  return res.status(500).json({ error: 'Er ging iets mis met de beltlijst' });
}

app.get('/api/beltlijst', async (req, res) => {
  try {
    const { lijst } = await import('./leads/beltlijst');
    const q = (k: string) => (typeof req.query[k] === 'string' ? String(req.query[k]) : undefined);
    res.json(await lijst({ prio: q('prio'), status: q('status'), lijst: q('lijst'), zoek: q('zoek') }));
  } catch (error) { beltlijstFout(res, error, 'lijst'); }
});

app.patch('/api/beltlijst/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Ongeldig id' });
  try {
    const { wijzig } = await import('./leads/beltlijst');
    const g = await wieIsHet(req);
    res.json({ data: await wijzig(id, req.body || {}, g?.email || 'onbekend') });
  } catch (error) { beltlijstFout(res, error, 'wijzigen'); }
});

app.post('/api/beltlijst/:id/lead', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Ongeldig id' });
  try {
    const { zetOmNaarLead } = await import('./leads/beltlijst');
    const g = await wieIsHet(req);
    res.json(await zetOmNaarLead(id, req.body || {}, g?.email || 'onbekend'));
  } catch (error) { beltlijstFout(res, error, 'omzetten'); }
});

// Personeelsbot: wie bellen we voor welke klus, en wat zeggen we dan
app.get('/api/personeel/oproepen', async (req, res) => {
  try {
    const { klussenZonderBemensing } = await import('./leads/personeelsbot');
    res.json({ oproepen: await klussenZonderBemensing(Number(req.query.dagen) || 21) });
  } catch (error) {
    logger.error('Personeelsbot oproepen:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.get('/api/personeel/oproep/:boekingId', async (req, res) => {
  try {
    const { maakBeloproep } = await import('./leads/personeelsbot');
    const oproep = await maakBeloproep(parseInt(req.params.boekingId));
    if (!oproep) return res.status(404).json({ error: 'boeking niet gevonden' });
    res.json(oproep);
  } catch (error) {
    logger.error('Personeelsbot oproep:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/personeel/antwoord', async (req, res) => {
  try {
    const { boeking_id, naam, toets } = req.body || {};
    const { verwerkAntwoord } = await import('./leads/personeelsbot');
    res.json(await verwerkAntwoord(Number(boeking_id), String(naam || 'iemand'), String(toets || '')));
  } catch (error) {
    logger.error('Personeelsbot antwoord:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Bolletje: telefoongesprekken van de AI-assistent omzetten naar leads
app.post('/api/leads/bolletje/sync/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncBolletjeLeads } = await import('./leads/bolletje-sync');
    res.json(await syncBolletjeLeads(bedrijfId));
  } catch (error) {
    logger.error('Bolletje sync error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Kasoverzicht: contant versus pin, en wat er in de kas hoort te zitten
app.get('/api/finance/:bedrijfId/kas', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getKasOverzicht } = await import('./finance/kas');
    res.json(await getKasOverzicht(bedrijfId));
  } catch (error) {
    logger.error('Kasoverzicht error:', error);
    res.status(500).json({ error: 'Failed to load kasoverzicht' });
  }
});

// Omzetmix: uitsplitsing naar verdienmodel en middel
app.get('/api/finance/:bedrijfId/mix', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getOmzetMix } = await import('./finance/omzet-mix');
    const jaar = req.query.year ? parseInt(req.query.year as string) : new Date().getFullYear();
    res.json(await getOmzetMix(bedrijfId, jaar));
  } catch (error) {
    logger.error('Omzetmix error:', error);
    res.status(500).json({ error: 'Failed to load omzetmix' });
  }
});

// Kassadagen opnieuw indelen naar verdienmodel (venten / evenement)
app.post('/api/finance/pos/classificeer/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { classificeerPosDagen } = await import('./finance/pos-classificatie');
    res.json(await classificeerPosDagen(bedrijfId));
  } catch (error) {
    logger.error('POS classificatie error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// POS-sync handmatig aftrappen (de cron doet dit elk uur op :45)
app.post('/api/finance/pos/sync/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncPosVerkopen } = await import('./finance/pos-sync');
    res.json(await syncPosVerkopen(bedrijfId));
  } catch (error) {
    logger.error('POS sync error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/finance/offertes/sync/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncOffertes } = await import('./finance/offerte-sync');
    res.json(await syncOffertes(bedrijfId));
  } catch (error) {
    logger.error('Offerte-sync error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Finance — meerjaren marges (officieel uit jaarrekening, opgeslagen in Omzet_Historie)
app.get('/api/finance/marges/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const rows = (await directus.request(readItems('Omzet_Historie', {
      filter: { bedrijf: { _eq: bedrijfId } }, sort: ['jaar'], limit: -1,
    }))) as any[];
    const jaren = rows.map((r) => {
      const omzet = Number(r.omzet_netto || r.omzet) || null;
      const kosten = r.kosten != null ? Number(r.kosten) : null;
      const resultaat = r.resultaat != null ? Number(r.resultaat) : null;
      const marge_pct = omzet && resultaat != null ? Math.round((resultaat / omzet) * 100) : null;
      return { jaar: Number(r.jaar), omzet, kosten, resultaat, marge_pct, bron: r.bron_kosten || null };
    }).filter((j) => j.omzet);
    res.json({ jaren });
  } catch (error) {
    logger.error('Marges error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Finance-controller — volledig beeld: omzet + kosten + marge + groeiadvies
app.get('/api/finance/controller/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getControllerOverzicht } = await import('./finance/controller');
    res.json(await getControllerOverzicht(bedrijfId));
  } catch (error) {
    logger.error('Controller overzicht error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});
app.get('/api/finance/groeiadvies/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getGroeiadvies } = await import('./finance/controller');
    res.json(await getGroeiadvies(bedrijfId));
  } catch (error) {
    logger.error('Groeiadvies error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});
app.post('/api/finance/kosten/sync/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncKostenUitMoneybird } = await import('./finance/controller');
    res.json(await syncKostenUitMoneybird(bedrijfId));
  } catch (error) {
    logger.error('Kosten sync error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Mail-archief — volledige mailhistorie + klantprofielen (Bode's geheugen)
app.post('/api/mail-archief/backfill/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { backfillMailArchief } = await import('./agents/mail-archief');
    res.json(await backfillMailArchief(bedrijfId, { maxPerMap: req.body?.maxPerMap }));
  } catch (error) {
    logger.error('Mail-archief backfill error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});
app.get('/api/mail-archief/profiel/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getKlantProfiel } = await import('./agents/mail-archief');
    res.json(await getKlantProfiel(bedrijfId, String(req.query.email || '')));
  } catch (error) {
    logger.error('Mail-archief profiel error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});
app.get('/api/mail-archief/zoek/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { zoekMail } = await import('./agents/mail-archief');
    res.json({ resultaten: await zoekMail(bedrijfId, String(req.query.q || ''), Number(req.query.limit) || 10) });
  } catch (error) {
    logger.error('Mail-archief zoek error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Bode — laat de mail-agent één mail verwerken (test/handmatig)
app.post('/api/agenten/bode/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { bodeVerwerkMail } = await import('./agents/bode');
    res.json(await bodeVerwerkMail(bedrijfId, req.body || {}));
  } catch (error) {
    logger.error('Bode error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Maestro — laat de dirigent een ronde doen (briefing lezen, prioriteren, uitdelen)
app.post('/api/agenten/maestro/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { maestroDirigeert } = await import('./agents/maestro-agent');
    res.json(await maestroDirigeert(bedrijfId));
  } catch (error) {
    logger.error('Maestro agent error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Marketeer — laat de marketing-agent een ronde doen (kansen bekijken + acties)
app.post('/api/agenten/marketeer/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { marketeerRonde } = await import('./agents/marketeer');
    res.json(await marketeerRonde(bedrijfId));
  } catch (error) {
    logger.error('Marketeer error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Opdracht-console — Luke stelt vrij een vraag of geeft een opdracht aan een agent
app.post('/api/agenten/opdracht/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  const opdracht = String((req.body || {}).opdracht || '').trim();
  const { geldigeAgent } = await import('./agents/opdracht');
  const agent = geldigeAgent((req.body || {}).agent);
  if (!opdracht) return res.status(400).json({ error: 'opdracht required' });
  try {
    const { geefOpdracht } = await import('./agents/opdracht');
    res.json(await geefOpdracht(bedrijfId, agent, opdracht));
  } catch (error) {
    logger.error('Opdracht agent error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Agenten — chat met geheugen: lijst gesprekken
app.get('/api/agenten/gesprekken/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const rows = (await directus.request(readItems('Agent_Gesprekken', {
      filter: { bedrijf: { _eq: bedrijfId } }, sort: ['-date_updated'], limit: 30,
      fields: ['id', 'agent', 'titel', 'date_updated'] as any,
    }))) as any[];
    res.json({ gesprekken: rows });
  } catch (error) {
    logger.error('Gesprekken list error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Agenten — chat met geheugen: één gesprek met alle berichten
app.get('/api/agenten/gesprek/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const g = (await directus.request(readItem('Agent_Gesprekken', id))) as any;
    res.json({ gesprek: { id: g.id, agent: g.agent, titel: g.titel, berichten: g.berichten || [] } });
  } catch (error) {
    logger.error('Gesprek load error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Agenten — chat met geheugen: stuur een beurt (vervolg of nieuw gesprek)
app.post('/api/agenten/gesprek/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  const body = req.body || {};
  const opdracht = String(body.opdracht || '').trim();
  const { geldigeAgent } = await import('./agents/opdracht');
  const agent = geldigeAgent(body.agent);
  const gesprekId = body.gesprekId ? parseInt(String(body.gesprekId)) : null;
  if (!opdracht) return res.status(400).json({ error: 'opdracht required' });
  try {
    const { readItem, createItem, updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const { geefOpdracht } = await import('./agents/opdracht');

    // bestaand gesprek laden of nieuw beginnen
    let berichten: Array<{ rol: string; tekst: string; ts: string }> = [];
    let id = gesprekId;
    if (id) {
      const g = (await directus.request(readItem('Agent_Gesprekken', id))) as any;
      berichten = Array.isArray(g?.berichten) ? g.berichten : [];
    }

    const geschiedenis = berichten.map((b) => ({ role: (b.rol === 'user' ? 'user' : 'assistant') as 'user' | 'assistant', content: String(b.tekst || '') }));
    const result = await geefOpdracht(bedrijfId, agent, opdracht, geschiedenis);
    const antwoord = result.samenvatting || '(geen antwoord)';

    const nu = new Date().toISOString();
    berichten.push({ rol: 'user', tekst: opdracht, ts: nu });
    berichten.push({ rol: 'agent', tekst: antwoord, ts: nu });

    if (id) {
      await directus.request(updateItem('Agent_Gesprekken', id, { berichten } as any));
    } else {
      const titel = opdracht.slice(0, 60);
      const created = (await directus.request(createItem('Agent_Gesprekken', { bedrijf: bedrijfId, agent, titel, berichten } as any))) as any;
      id = created.id;
    }

    res.json({ gesprekId: id, antwoord, acties: result.acties, alerts: result.alerts });
  } catch (error) {
    logger.error('Gesprek beurt error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Integraties — check welke koppelingen ontbreken/verlopen en zet er taken voor klaar
app.post('/api/integraties/check', async (req, res) => {
  try {
    const { checkIntegraties } = await import('./agents/integratie-check');
    const bedrijfId = req.query.bedrijfId ? parseInt(String(req.query.bedrijfId)) : undefined;
    res.json(await checkIntegraties(bedrijfId));
  } catch (error) {
    logger.error('Integratie-check error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Agenten — logboek van alle agent-acties (zichtbaarheid + opvoed-wachtrij)
app.get('/api/agenten/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const acties = (await directus.request(readItems('Agent_Acties', {
      filter: { bedrijf: { _eq: bedrijfId } }, sort: ['-date_created'], limit: 100,
    }))) as any[];
    const alerts = acties.filter((a) => a.status === 'alert');
    res.json({ acties, alerts, aantal: acties.length });
  } catch (error) {
    logger.error('Agenten log error:', error);
    res.status(500).json({ error: 'Failed to load agent log' });
  }
});

// Agenten — feedback geven op een actie (opvoeden in de leerfase)
app.post('/api/agenten/actie/:id/feedback', async (req, res) => {
  const id = parseInt(req.params.id);
  const { feedback } = req.body || {};
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    await directus.request(updateItem('Agent_Acties', id, { feedback: String(feedback || '') } as any));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Agent feedback error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Agenten — een escalatie afhandelen (haalt 'm uit de opvoed-wachtrij). Optioneel met
// een instructie die als feedback wordt bewaard.
app.post('/api/agenten/actie/:id/afgehandeld', async (req, res) => {
  const id = parseInt(req.params.id);
  const { feedback } = req.body || {};
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const patch: any = { status: 'afgehandeld', twijfel: false };
    if (feedback && String(feedback).trim()) patch.feedback = String(feedback).trim();
    await directus.request(updateItem('Agent_Acties', id, patch));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Agent afgehandeld error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Taken — to-do's per bedrijf (Tasks-collectie). Was kapot: frontend riep /api/tasks
// maar er was geen endpoint ("Kon taken niet laden").
app.get('/api/tasks', async (req, res) => {
  const bedrijfId = parseInt(String(req.query.bedrijfId || ''));
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const filter: any = { bedrijf: { _eq: bedrijfId } };
    if (req.query.status) filter.status = { _eq: String(req.query.status) };
    const data = (await directus.request(readItems('Tasks', {
      filter, sort: ['-date_created'], limit: 200,
    }))) as any[];
    res.json({ data });
  } catch (error) {
    logger.error('Tasks load error:', error);
    res.status(500).json({ error: 'Failed to load tasks' });
  }
});

app.post('/api/tasks', async (req, res) => {
  const b = req.body || {};
  if (!b.title || !String(b.title).trim()) return res.status(400).json({ error: 'title required' });
  try {
    const { createItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const item = await directus.request(createItem('Tasks', {
      title: String(b.title).trim(),
      description: b.description ? String(b.description) : null,
      bedrijf: b.bedrijf || null,
      category: b.category || 'other',
      priority: b.priority || 'normal',
      assigned_to: b.assigned_to || null,
      due_date: b.due_date || null,
      status: b.status || 'open',
    } as any));
    res.json({ data: item });
  } catch (error) {
    logger.error('Task create error:', error);
    res.status(500).json({ error: 'Failed to create task' });
  }
});

app.patch('/api/tasks/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const b = req.body || {};
    const patch: any = {};
    for (const k of ['title', 'description', 'category', 'priority', 'assigned_to', 'due_date', 'status']) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    if (patch.status === 'done') patch.completed_at = new Date().toISOString();
    if (patch.status && patch.status !== 'done') patch.completed_at = null;
    const item = await directus.request(updateItem('Tasks', id, patch));
    res.json({ data: item });
  } catch (error) {
    logger.error('Task update error:', error);
    res.status(500).json({ error: 'Failed to update task' });
  }
});

app.delete('/api/tasks/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { deleteItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    await directus.request(deleteItem('Tasks', id));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Task delete error:', error);
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// Gebruikers — platform-teamleden (Directus-users + rollen). Was kapot: pagina riep
// /api/users maar er was geen endpoint ("Kon gebruikers niet laden").
app.get('/api/users', async (req, res) => {
  try {
    const { readUsers, readRoles } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const [users, roles] = await Promise.all([
      directus.request(readUsers({
        fields: ['id', 'first_name', 'last_name', 'email', 'role', 'last_access', 'status'] as any,
        sort: ['first_name'] as any, limit: -1,
      })) as Promise<any[]>,
      directus.request(readRoles({ fields: ['id', 'name'] as any, limit: -1 })).catch(() => []) as Promise<any[]>,
    ]);
    res.json({ users, roles });
  } catch (error) {
    logger.error('Users load error:', error);
    res.status(500).json({ error: 'Failed to load users' });
  }
});

// Gebruiker aanmaken — met een tijdelijk wachtwoord dat de admin eenmalig te zien
// krijgt om veilig door te geven. De gebruiker wijzigt het zelf bij eerste login.
app.post('/api/users', async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Geldig e-mailadres vereist' });
  try {
    const crypto = await import('crypto');
    const { createUser } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    // leesbaar tijdelijk wachtwoord
    const tempWachtwoord = 'IJs-' + crypto.randomBytes(5).toString('hex') + '!';
    const user = (await directus.request(createUser({
      email,
      first_name: b.first_name ? String(b.first_name) : null,
      last_name: b.last_name ? String(b.last_name) : null,
      role: b.role || null,
      status: 'active',
      password: tempWachtwoord,
    } as any))) as any;
    res.json({ data: { id: user.id, email }, tempWachtwoord });
  } catch (error) {
    const msg = (error as any)?.errors?.[0]?.message || (error as Error).message;
    logger.error('User create error:', msg);
    res.status(500).json({ error: /unique|exists|RECORD_NOT_UNIQUE/i.test(String(msg)) ? 'Dit e-mailadres bestaat al' : 'Kon gebruiker niet aanmaken' });
  }
});

// Gebruiker bewerken — naam, rol of status (active/suspended)
app.patch('/api/users/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { updateUser } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const b = req.body || {};
    const patch: any = {};
    for (const k of ['first_name', 'last_name', 'role', 'status']) if (b[k] !== undefined) patch[k] = b[k];
    const user = await directus.request(updateUser(id, patch));
    res.json({ data: user });
  } catch (error) {
    logger.error('User update error:', error);
    res.status(500).json({ error: 'Kon gebruiker niet bijwerken' });
  }
});

// Wachtwoord opnieuw instellen: genereert een vers tijdelijk wachtwoord (eenmalig
// getoond). Zo hoeft niemand een wachtwoord in platte tekst te onthouden of typen.
app.post('/api/users/:id/reset-password', async (req, res) => {
  const id = String(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid id required' });
  try {
    const crypto = await import('crypto');
    const { updateUser } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const tempWachtwoord = 'IJs-' + crypto.randomBytes(5).toString('hex') + '!';
    await directus.request(updateUser(id, { password: tempWachtwoord, status: 'active' } as any));
    res.json({ ok: true, tempWachtwoord });
  } catch (error) {
    logger.error('Reset password error:', error);
    res.status(500).json({ error: 'Kon wachtwoord niet resetten' });
  }
});

// Historie-loader — parse event-info uit bestaande Moneybird-boekingen (referentie)
app.post('/api/agenda/:bedrijfId/laad-historie', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { laadMoneybirdHistorie } = await import('./agents/historie-loader');
    res.json(await laadMoneybirdHistorie(bedrijfId));
  } catch (error) {
    logger.error('Historie-loader error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Spil — bemensing (en optioneel middel/locatie) van een event vastleggen
app.post('/api/planning/event/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid event id required' });
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const patch: Record<string, unknown> = {};
    if (req.body?.bemensing !== undefined) patch.bemensing = String(req.body.bemensing || '');
    if (req.body?.event_type) patch.event_type = String(req.body.event_type);
    if (req.body?.locatie !== undefined) patch.locatie = String(req.body.locatie || '');
    await directus.request(updateItem('Boekingen', id, patch as any));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Bemensing vastleggen error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

// Spil — planning: middel + bemensing per event, met conflict-alerts
app.get('/api/planning/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { planAgenda } = await import('./agents/spil');
    res.json({ dagen: await planAgenda(bedrijfId) });
  } catch (error) {
    logger.error('Planning error:', error);
    res.status(500).json({ error: 'Failed to load planning' });
  }
});

// Agenda — aankomende events (boekingen met eventdatum) per bedrijf
app.get('/api/agenda/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getAgenda } = await import('./agents/aanjager');
    res.json({ events: await getAgenda(bedrijfId) });
  } catch (error) {
    logger.error('Agenda error:', error);
    res.status(500).json({ error: 'Failed to load agenda' });
  }
});

// Agenda — event handmatig toevoegen (bv. boeking die niet in Moneybird staat)
app.post('/api/agenda/:bedrijfId/event', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { voegEventToe } = await import('./agents/aanjager');
    res.json(await voegEventToe(bedrijfId, req.body || {}));
  } catch (error) {
    logger.error('Event toevoegen error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Agenda — een event van de agenda halen (verbergen, raakt offerte-status niet)
app.post('/api/agenda/event/:id/archiveer', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    await directus.request(updateItem('Boekingen', id, { agenda_verborgen: true } as any));
    res.json({ ok: true });
  } catch (error) {
    logger.error('Event archiveer error:', error);
    res.status(500).json({ error: 'Failed to archive event' });
  }
});

// Aanjager — genereer een social-campagne voor een event
app.post('/api/agenda/event/:boekingId/campagne', async (req, res) => {
  const boekingId = parseInt(req.params.boekingId);
  if (!boekingId || boekingId <= 0) return res.status(400).json({ error: 'Valid event id required' });
  try {
    const { maakCampagne } = await import('./agents/aanjager');
    res.json(await maakCampagne(boekingId));
  } catch (error) {
    logger.error('Campagne maken error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// GSC — echte zoekdata (queries, impressies, posities, kansen) per bedrijf
app.get('/api/gsc/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getSpeurderOverzicht } = await import('./seo/page-engine');
    res.json(await getSpeurderOverzicht(bedrijfId));
  } catch (error) {
    logger.error('GSC overview error:', error);
    res.status(500).json({ error: 'Failed to load GSC overview' });
  }
});

// GSC — trend (clicks + impressies per maand) voor de groei-grafiek
app.get('/api/gsc/:bedrijfId/trend', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { getGscTrend } = await import('./seo/gsc-sync');
    res.json({ maanden: await getGscTrend(bedrijfId) });
  } catch (error) {
    logger.error('GSC trend error:', error);
    res.status(500).json({ error: 'Failed to load GSC trend' });
  }
});

// GSC — trigger een sync (haalt verse data op uit Google Search Console)
app.post('/api/gsc/:bedrijfId/sync', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  try {
    const { syncGscVoorBedrijf, gscConfigured } = await import('./seo/gsc-sync');
    if (!gscConfigured()) return res.status(400).json({ error: 'GSC niet geconfigureerd (GSC_SERVICE_ACCOUNT_JSON ontbreekt)' });
    const result = await syncGscVoorBedrijf(bedrijfId);
    res.json(result);
  } catch (error) {
    logger.error('GSC sync error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed to sync GSC' });
  }
});

// GSC — voer de aanbevolen actie uit voor een kanszoekwoord (blog / nieuwe pagina / verbeter pagina)
app.post('/api/gsc/:bedrijfId/schrijf', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  const { query, impressies, aanbeveling, top_url, verbeter_url } = req.body || {};
  if (!bedrijfId || bedrijfId <= 0) return res.status(400).json({ error: 'Valid bedrijfId required' });
  if (!query) return res.status(400).json({ error: 'query required' });
  try {
    const { voerAanbevelingUit } = await import('./seo/page-engine');
    const result = await voerAanbevelingUit(bedrijfId, String(query), {
      impressies: impressies != null ? Number(impressies) : undefined,
      aanbeveling, top_url, verbeter_url,
    });
    res.json(result);
  } catch (error) {
    logger.error('GSC kans-actie error:', error);
    res.status(500).json({ error: (error as Error).message || 'Failed' });
  }
});

// Content Map (topical map) — clusters + topics per bedrijf
app.get('/api/content-map/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { getContentMap } = await import('./seo/content-map');
    const map = await getContentMap(bedrijfId);
    res.json(map);
  } catch (error) {
    logger.error('Content map error:', error);
    res.status(500).json({ error: 'Failed to load content map' });
  }
});

// Content Map — genereer blog voor een topic (hergebruikt blog-generatie pijplijn)
app.post('/api/content-map/topic/:id/generate', async (req, res) => {
  const topicId = parseInt(req.params.id);
  if (!topicId || topicId <= 0) {
    return res.status(400).json({ error: 'Valid topic id required' });
  }

  try {
    const { generateBlogForTopic } = await import('./seo/content-map');
    const result = await generateBlogForTopic(topicId);
    res.json({ message: 'Blog generation queued', ...result });
  } catch (error) {
    logger.error('Topic blog generation error:', error);
    res.status(500).json({ error: 'Failed to queue blog generation' });
  }
});

// SEO dashboard (Rank Math)
app.get('/api/seo/dashboard/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { getSEODashboard } = await import('./seo/rankmath-sync');
    const dashboard = await getSEODashboard(bedrijfId);
    res.json(dashboard);
  } catch (error) {
    logger.error('SEO dashboard error:', error);
    res.status(500).json({ error: 'Failed to load SEO dashboard' });
  }
});

// Manual SEO sync trigger
app.post('/api/seo/sync', async (req, res) => {
  const { bedrijfId } = req.body;
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { seoSyncQueue } = await import('./scheduler/queues');
    const job = await seoSyncQueue.add(
      `manual-seo-sync-${bedrijfId}`,
      { bedrijfId },
      { priority: 1 }
    );
    res.json({ message: 'SEO sync queued', jobId: job.id });
  } catch (error) {
    logger.error('SEO sync trigger error:', error);
    res.status(500).json({ error: 'Failed to queue SEO sync' });
  }
});

// ============================================
// Dashboard API Endpoints
// ============================================

// Handmatig een post inplannen (zonder AI). Voor de zelf-beheerde post-kalender.
app.post('/api/posts', async (req, res) => {
  const b = req.body || {};
  if (!b.title || !String(b.title).trim()) return res.status(400).json({ error: 'Titel vereist' });
  if (!b.bedrijf) return res.status(400).json({ error: 'Bedrijf vereist' });
  try {
    const { createItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const item = await directus.request(createItem('Posts', {
      title: String(b.title).trim(),
      caption: b.caption ? String(b.caption) : null,
      bedrijf: b.bedrijf,
      post_type: b.post_type || 'social',
      scheduled_at: b.scheduled_at || null,
      approval_status: b.approval_status || 'draft',
      hashtags: Array.isArray(b.hashtags) ? b.hashtags : null,
      cta_link: b.cta_link || null,
      cta_text: b.cta_text || null,
      media: b.media || null,
      ai_generated: false,
    } as any));
    res.json({ success: true, post: item });
  } catch (error) {
    logger.error('Manual post create error:', error);
    res.status(500).json({ error: 'Kon post niet aanmaken' });
  }
});

// List posts with filters
app.get('/api/posts', async (req, res) => {
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

    const filter: Record<string, unknown> = {};
    if (req.query.bedrijfId) filter.bedrijf = { _eq: parseInt(req.query.bedrijfId as string) };
    if (req.query.status) filter.approval_status = { _eq: req.query.status as string };
    if (req.query.type) filter.post_type = { _eq: req.query.type as string };

    const fields = [
      'id', 'title', 'post_type', 'approval_status', 'bedrijf', 'date_created',
      'published_at', 'scheduled_at', 'media', 'engagement_likes', 'engagement_comments',
      'engagement_shares', 'engagement_reach', 'seo_score', 'platform_post_url',
    ] as const;

    const { aggregate } = await import('@directus/sdk');
    const countResult = await directus.request(aggregate('Posts', { aggregate: { count: '*' }, query: { filter } as any }));
    const totalCount = parseInt((countResult as any)?.[0]?.count ?? '0', 10);

    const posts = await directus.request(readItems('Posts', {
      fields: fields as any,
      filter,
      sort: ['-date_created'],
      limit,
      offset: (page - 1) * limit,
    })) as any[];

    // Transform field names for dashboard compatibility
    const transformedPosts = posts.map(p => ({
      ...p,
      bedrijf_id: p.bedrijf,
      type: p.post_type,
      status: p.approval_status,
    }));

    res.json({
      posts: transformedPosts,
      meta: {
        total_count: totalCount,
        page,
        pages: Math.ceil(totalCount / limit),
      },
    });
  } catch (error) {
    logger.error('List posts error:', error);
    res.status(500).json({ error: 'Failed to list posts' });
  }
});

// Single post detail
app.get('/api/posts/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) {
    return res.status(400).json({ error: 'Valid post id required' });
  }

  try {
    const { readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const post = await directus.request(readItem('Posts', id));
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json(post);
  } catch (error) {
    logger.error('Get post error:', error);
    res.status(500).json({ error: 'Failed to get post' });
  }
});

// Approve a post
app.patch('/api/posts/:id/approve', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) {
    return res.status(400).json({ error: 'Valid post id required' });
  }

  try {
    const { db } = await import('./config/directus');

    const post = await db.updatePost(id, {
      approval_status: 'approved',
      approved_at: new Date().toISOString(),
    });

    await db.logAction(id, 'approved', 'Post approved via dashboard API', true);

    res.json({ success: true, post });
  } catch (error) {
    logger.error('Approve post error:', error);
    res.status(500).json({ error: 'Failed to approve post' });
  }
});

// Reject a post
const rejectSchema = z.object({
  reason: z.string().min(1).max(1000),
});

app.patch('/api/posts/:id/reject', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) {
    return res.status(400).json({ error: 'Valid post id required' });
  }

  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const { db } = await import('./config/directus');

    const post = await db.updatePost(id, {
      approval_status: 'rejected',
      rejection_reason: parsed.data.reason,
    });

    await db.logAction(id, 'rejected', `Post rejected: ${parsed.data.reason}`, true);

    res.json({ success: true, post });
  } catch (error) {
    logger.error('Reject post error:', error);
    res.status(500).json({ error: 'Failed to reject post' });
  }
});

// Update a post (only allowed fields)
const updatePostSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  caption: z.string().max(50000).optional(),
  hashtags: z.array(z.string()).optional(),
  cta_link: z.string().max(2000).optional(),
  cta_text: z.string().max(200).optional(),
  scheduled_at: z.string().datetime().nullable().optional(),
  media: z.string().uuid().nullable().optional(),
  seo_score: z.number().min(0).max(100).nullable().optional(),
  seo_title: z.string().max(500).nullable().optional(),
  seo_description: z.string().max(1000).nullable().optional(),
  seo_focus_keyword: z.string().max(200).nullable().optional(),
});

app.patch('/api/posts/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) {
    return res.status(400).json({ error: 'Valid post id required' });
  }

  const parsed = updatePostSchema.safeParse(req.body);
  if (!parsed.success) {
    logger.error(`Post update validation failed for post ${id}:`, {
      body: req.body,
      errors: parsed.error.flatten()
    });
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  if (Object.keys(parsed.data).length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  try {
    const { db } = await import('./config/directus');

    const post = await db.updatePost(id, parsed.data as any);

    await db.logAction(id, 'updated', `Post updated fields: ${Object.keys(parsed.data).join(', ')}`, true);

    res.json({ success: true, post });
  } catch (error) {
    logger.error('Update post error:', error);
    res.status(500).json({ error: 'Failed to update post' });
  }
});

// Ruim alle afgewezen posts op (optioneel per bedrijf)
app.post('/api/posts/cleanup-rejected', async (req, res) => {
  try {
    const { readItems, deleteItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const bedrijfId = req.body && req.body.bedrijfId ? parseInt(String(req.body.bedrijfId)) : null;
    const filter: any = { approval_status: { _eq: 'rejected' } };
    if (bedrijfId) filter.bedrijf = { _eq: bedrijfId };
    const rejected = (await directus.request(readItems('Posts', { filter, fields: ['id'], limit: -1 }))) as any[];
    for (const p of rejected) await directus.request(deleteItem('Posts', p.id));
    res.json({ success: true, verwijderd: rejected.length });
  } catch (error) {
    logger.error('Cleanup rejected posts error:', error);
    res.status(500).json({ error: 'Failed to cleanup rejected posts' });
  }
});

// Verwijder een post definitief (o.a. om afgewezen campagne-posts op te ruimen)
app.delete('/api/posts/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid post id required' });
  try {
    const { deleteItem, deleteItems, readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    // De logregels van een post verwijzen naar de post, en de database weigert
    // de post te verwijderen zolang die er nog staan. Eerst de log weg.
    const log = await directus.request(readItems('Post_Log', {
      filter: { post: { _eq: id } } as never, fields: ['id'] as never, limit: -1,
    })) as Array<{ id: number }>;
    if (log.length) await directus.request(deleteItems('Post_Log', log.map((l) => l.id)));
    await directus.request(deleteItem('Posts', id));
    res.json({ success: true });
  } catch (error) {
    logger.error('Delete post error:', error);
    const melding = (error as any)?.errors?.[0]?.message || '';
    res.status(500).json({ error: /foreign key/i.test(melding)
      ? 'Deze post wordt nog ergens anders naar verwezen en kan niet weg'
      : 'Verwijderen mislukt' });
  }
});

// Calendar view
app.get('/api/calendar', async (req, res) => {
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const month = req.query.month as string; // YYYY-MM
    const filter: Record<string, unknown> = {};

    if (req.query.bedrijfId) filter.bedrijf = { _eq: parseInt(req.query.bedrijfId as string) };

    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const startDate = `${month}-01T00:00:00.000Z`;
      const [year, mon] = month.split('-').map(Number);
      const endDate = new Date(year, mon, 1).toISOString(); // first day of next month
      filter.date_created = { _gte: startDate, _lt: endDate };
    }

    const posts = await directus.request(readItems('Posts', {
      fields: ['id', 'date_created', 'published_at', 'scheduled_at', 'title', 'approval_status', 'bedrijf', 'post_type'] as any,
      filter,
      sort: ['scheduled_at', 'date_created'],
      limit: -1,
    })) as any[];

    // Transform field names for dashboard compatibility
    const transformedPosts = posts.map(p => ({
      ...p,
      bedrijf_id: p.bedrijf,
      type: p.post_type,
      status: p.approval_status,
    }));

    // Ook echte events/boekingen uit de planning tonen op de kalender (event_datum in de maand)
    let events: any[] = [];
    try {
      const evFilter: Record<string, unknown> = { event_datum: { _nnull: true } };
      if (req.query.bedrijfId) evFilter.bedrijf = { _eq: parseInt(req.query.bedrijfId as string) };
      if (month && /^\d{4}-\d{2}$/.test(month)) {
        const [year, mon] = month.split('-').map(Number);
        const start = `${month}-01`;
        const end = new Date(year, mon, 1).toISOString().slice(0, 10); // 1e dag volgende maand
        evFilter.event_datum = { _gte: start, _lt: end };
      }
      const boekingen = (await directus.request(readItems('Boekingen', {
        fields: ['id', 'event_datum', 'titel', 'contact_naam', 'locatie', 'contact_plaats', 'event_type', 'offertenummer', 'status', 'bemensing'] as any,
        filter: evFilter, sort: ['event_datum'], limit: -1,
      }))) as any[];
      events = boekingen.map((b) => ({
        id: b.id,
        datum: String(b.event_datum).slice(0, 10),
        titel: b.titel || b.contact_naam || 'Event',
        locatie: b.locatie || b.contact_plaats || '',
        event_type: b.event_type || '',
        offertenummer: b.offertenummer || '',
        status: b.status || '',
        bemensing: b.bemensing || '',
      }));
    } catch (e) {
      logger.warn('Calendar events laden faalde:', e);
    }

    res.json({ posts: transformedPosts, events });
  } catch (error) {
    logger.error('Calendar error:', error);
    res.status(500).json({ error: 'Failed to load calendar data' });
  }
});

// Analytics overview (dashboard KPIs)
app.get('/api/analytics/overview', async (req, res) => {
  try {
    const { readItems, aggregate } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const postFilter: Record<string, unknown> = {};
    const leadFilter: Record<string, unknown> = {};
    if (req.query.bedrijfId) {
      const bedrijfId = parseInt(req.query.bedrijfId as string);
      postFilter.bedrijf = { _eq: bedrijfId };
      leadFilter.bedrijf = { _eq: bedrijfId };
    }

    // Run all aggregate queries in parallel
    const [totalPostsResult, publishedResult, pendingResult, leadsResult, seoResult, blogViewsResult] = await Promise.all([
      // Total posts
      directus.request(aggregate('Posts', { aggregate: { count: '*' }, query: { filter: postFilter } as any })),
      // Published posts
      directus.request(aggregate('Posts', {
        aggregate: { count: '*' },
        query: { filter: { ...postFilter, published_at: { _nnull: true } } } as any,
      })),
      // Pending review
      directus.request(aggregate('Posts', {
        aggregate: { count: '*' },
        query: { filter: { ...postFilter, approval_status: { _eq: 'pending_review' } } } as any,
      })),
      // Total leads
      directus.request(aggregate('Leads', { aggregate: { count: '*' }, query: { filter: leadFilter } as any })),
      // Average SEO score
      directus.request(aggregate('Posts', {
        aggregate: { avg: 'seo_score' as any },
        query: { filter: { ...postFilter, seo_score: { _gt: 0 } } } as any,
      })),
      // Total blog views
      directus.request(aggregate('Posts', {
        aggregate: { sum: 'blog_views' as any },
        query: { filter: { ...postFilter, wp_post_id: { _nnull: true } } } as any,
      })),
    ]);

    res.json({
      total_posts: parseInt((totalPostsResult as any)?.[0]?.count ?? '0', 10),
      published: parseInt((publishedResult as any)?.[0]?.count ?? '0', 10),
      pending_review: parseInt((pendingResult as any)?.[0]?.count ?? '0', 10),
      total_leads: parseInt((leadsResult as any)?.[0]?.count ?? '0', 10),
      avg_seo_score: parseFloat((seoResult as any)?.[0]?.avg?.seo_score ?? '0') || 0,
      total_blog_views: parseInt((blogViewsResult as any)?.[0]?.sum?.blog_views ?? '0', 10),
    });
  } catch (error) {
    logger.error('Analytics overview error:', error);
    res.status(500).json({ error: 'Failed to load analytics overview' });
  }
});

// ============================================
// Auth proxy — forwards to Directus to avoid CORS issues
// ============================================

// Nieuw toegangstoken met het refresh-token. Moet zonder geldig token kunnen,
// want het oude is per definitie verlopen; de rem tegen raden geldt ook hier.
app.post('/api/auth/refresh', remOpInloggen, async (req, res) => {
  try {
    const axios = (await import('axios')).default;
    const response = await axios.post(`${env.DIRECTUS_URL}/auth/refresh`,
      { refresh_token: req.body?.refresh_token, mode: 'json' },
      { headers: { 'Content-Type': 'application/json' }, timeout: 10000 });
    res.json(response.data);
  } catch (error: any) {
    res.status(error.response?.status || 401).json(error.response?.data || { errors: [{ message: 'Sessie verlopen' }] });
  }
});

app.post('/api/auth/login', remOpInloggen, async (req, res) => {
  try {
    const axios = (await import('axios')).default;
    const response = await axios.post(`${env.DIRECTUS_URL}/auth/login`, req.body, {
      headers: { 'Content-Type': 'application/json' },
    });
    res.json(response.data);
  } catch (error: any) {
    const status = error.response?.status || 401;
    const data = error.response?.data || { errors: [{ message: 'Login mislukt' }] };
    res.status(status).json(data);
  }
});

/**
 * Tweestapsverificatie aan- of uitzetten.
 *
 * Directus regelt de sleutel en de controle; wij geven alleen het verzoek door
 * met het token van de ingelogde gebruiker. Het geheim blijft daarmee tussen
 * Directus en de browser, en komt nergens anders langs.
 */
async function naarDirectus(req: Request, res: Response, pad: string): Promise<void> {
  try {
    const axios = (await import('axios')).default;
    const antwoord = await axios.post(`${env.DIRECTUS_URL}${pad}`, req.body, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: req.headers.authorization || '',
      },
      timeout: 15000,
    });
    res.json(antwoord.data ?? { data: true });
  } catch (error: any) {
    res.status(error.response?.status || 400).json(
      error.response?.data || { errors: [{ message: 'Verzoek mislukt' }] },
    );
  }
}

app.post('/api/auth/tfa/generate', (req, res) => { void naarDirectus(req, res, '/users/me/tfa/generate'); });
app.post('/api/auth/tfa/enable', (req, res) => { void naarDirectus(req, res, '/users/me/tfa/enable'); });
app.post('/api/auth/tfa/disable', (req, res) => { void naarDirectus(req, res, '/users/me/tfa/disable'); });

app.get('/api/auth/me', async (req, res) => {
  try {
    const axios = (await import('axios')).default;
    const response = await axios.get(`${env.DIRECTUS_URL}/users/me?fields=first_name,last_name,email,role.name`, {
      headers: { 'Authorization': req.headers.authorization || '' },
    });
    const d = response.data?.data || {};
    // rolnaam platslaan zodat de frontend admin/office kan bepalen
    res.json({ data: { ...d, role_name: d.role?.name || '' } });
  } catch (error: any) {
    res.status(401).json({ errors: [{ message: 'Niet ingelogd' }] });
  }
});

// AI Suggestions dashboard
app.get('/api/suggestions/:bedrijfId', async (req, res) => {
  const bedrijfId = parseInt(req.params.bedrijfId);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { getSuggestionsDashboard } = await import('./ai-engine/suggestion-engine');
    const dashboard = await getSuggestionsDashboard(bedrijfId);
    res.json(dashboard);
  } catch (error) {
    logger.error('Suggestions dashboard error:', error);
    res.status(500).json({ error: 'Failed to load suggestions' });
  }
});

// Generate suggestions manually
app.post('/api/suggestions/generate', async (req, res) => {
  const { bedrijfId } = req.body;
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { suggestionsQueue } = await import('./scheduler/queues');
    const job = await suggestionsQueue.add(
      `manual-suggestions-${bedrijfId}`,
      { bedrijfId },
      { priority: 1 }
    );
    res.json({ message: 'Suggestions generation queued', jobId: job.id });
  } catch (error) {
    logger.error('Suggestions trigger error:', error);
    res.status(500).json({ error: 'Failed to queue suggestions' });
  }
});

// Get leads list (for dashboard)
app.get('/api/leads/list', async (req, res) => {
  const bedrijfId = parseInt(req.query.bedrijfId as string);
  if (!bedrijfId || bedrijfId <= 0) {
    return res.status(400).json({ error: 'Valid bedrijfId required' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { readItems } = await import('@directus/sdk');

    const leads = await directus.request(
      readItems('Leads', {
        filter: { bedrijf: { _eq: bedrijfId } },
        limit: 100,
      })
    ) as any;

    res.json({ data: leads });
  } catch (error) {
    logger.error('Leads list error:', error);
    res.status(500).json({ error: 'Failed to fetch leads' });
  }
});

// Get lead activity
app.get('/api/leads/:id/activity', async (req, res) => {
  const leadId = parseInt(req.params.id);
  if (!leadId || leadId <= 0) {
    return res.status(400).json({ error: 'Valid lead id required' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { readItems } = await import('@directus/sdk');

    const activities = await directus.request(
      readItems('Lead_Activity', {
        filter: { lead: { _eq: leadId } },
      })
    ) as any;

    res.json({ data: activities });
  } catch (error) {
    logger.error('Lead activity error:', error);
    res.status(500).json({ error: 'Failed to fetch activities' });
  }
});

// Add lead activity
app.post('/api/leads/:id/activity', async (req, res) => {
  const leadId = parseInt(req.params.id);
  if (!leadId || leadId <= 0) {
    return res.status(400).json({ error: 'Valid lead id required' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { createItem } = await import('@directus/sdk');

    const activity = await directus.request(
      createItem('Lead_Activity', {
        lead: leadId,
        ...req.body,
      })
    ) as any;

    res.json({ data: activity });
  } catch (error) {
    logger.error('Add lead activity error:', error);
    res.status(500).json({ error: 'Failed to add activity' });
  }
});

// Update lead
app.patch('/api/leads/:id', async (req, res) => {
  const leadId = parseInt(req.params.id);
  if (!leadId || leadId <= 0) {
    return res.status(400).json({ error: 'Valid lead id required' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { updateItem } = await import('@directus/sdk');

    const lead = await directus.request(
      updateItem('Leads', leadId, req.body)
    );

    res.json({ data: lead });
  } catch (error) {
    logger.error('Update lead error:', error);
    res.status(500).json({ error: 'Failed to update lead' });
  }
});

// Delete lead
app.delete('/api/leads/:id', async (req, res) => {
  const leadId = parseInt(req.params.id);
  if (!leadId || leadId <= 0) {
    return res.status(400).json({ error: 'Valid lead id required' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { deleteItem } = await import('@directus/sdk');

    await directus.request(
      deleteItem('Leads', leadId)
    );

    res.json({ success: true });
  } catch (error) {
    logger.error('Delete lead error:', error);
    res.status(500).json({ error: 'Failed to delete lead' });
  }
});

// Lead capture webhook — beschermd met reCAPTCHA v3 (zie src/leads/recaptcha.ts)
app.post('/api/leads', verifyRecaptcha, async (req, res) => {
  const parsed = leadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const lead = await captureLead(parsed.data);

    // Queue lead scoring
    await leadProcessingQueue.add(
      `score-${lead.id}`,
      { leadId: lead.id }
    );

    res.json({ success: true, leadId: lead.id });
  } catch (error) {
    logger.error('Lead capture error:', error);
    res.status(500).json({ error: 'Failed to capture lead' });
  }
});

// Internet lead webhook (from WordPress plugin)
app.post('/api/leads/internet', async (req, res) => {
  try {
    // API key authentication
    const apiKey = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '');

    if (!apiKey || apiKey !== env.WEBHOOK_API_KEY) {
      logger.warn('Unauthorized internet lead webhook attempt');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { leadId } = req.body;

    if (!leadId) {
      return res.status(400).json({ error: 'leadId required' });
    }

    logger.info(`Internet lead webhook received for lead ${leadId}`);

    // Import and trigger internet lead handler
    const { handleInternetLead } = await import('./leads/internet-lead-handler');

    // Queue the lead processing (async, don't wait)
    handleInternetLead(leadId).catch(error => {
      logger.error(`Internet lead processing failed for ${leadId}:`, error);
    });

    // Return immediately
    res.json({
      success: true,
      leadId,
      message: 'Internet lead processing started'
    });

  } catch (error) {
    logger.error('Internet lead webhook error:', error);
    res.status(500).json({ error: 'Failed to process internet lead' });
  }
});

// Get media files from Directus
app.get('/api/media', async (req, res) => {
  try {
    const { directus } = await import('./config/directus');
    const { readFiles, readFolders } = await import('@directus/sdk');

    // Get bedrijfId from query (optional)
    const bedrijfId = req.query.bedrijfId ? parseInt(req.query.bedrijfId as string) : null;

    let filter: any = {
      type: { _starts_with: 'image' }
    };

    // If bedrijfId provided, try to filter by folder
    if (bedrijfId) {
      try {
        // Get all folders to find the bedrijf folder
        const folders = await directus.request(readFolders({
          fields: ['id', 'name']
        }));

        // Find folder matching bedrijf (assuming folder name contains bedrijf name)
        const { db } = await import('./config/directus');
        const bedrijf = await db.getBedrijf(bedrijfId);
        const bedrijfFolder = folders.find((f: any) =>
          f.name && bedrijf?.title && f.name.toLowerCase().includes(bedrijf.title.toLowerCase())
        );

        if (bedrijfFolder) {
          filter.folder = { _eq: bedrijfFolder.id };
        }
      } catch (err) {
        logger.warn('Could not filter media by bedrijf folder:', err);
        // Continue without folder filter
      }
    }

    const files = await directus.request(
      readFiles({
        filter,
        limit: 100,
        sort: ['-uploaded_on'],
        fields: ['id', 'title', 'filename_download', 'type', 'uploaded_on', 'folder']
      })
    );

    res.json({ data: files });
  } catch (error) {
    logger.error('Media list error:', error);
    res.status(500).json({ error: 'Failed to fetch media' });
  }
});

// Proxy Directus assets (to avoid 403)
/**
 * Afbeeldingen voor het dashboard.
 *
 * Een <img> kan geen inlogtoken meesturen, dus deze route staat open. Daarom
 * strak: de ID moet een UUID zijn, alleen bestanden van het type image/* worden
 * uitgeleverd, en alleen de bekende formaatopties gaan door. Zo haalt niemand
 * via deze weg een factuur of ander document uit Directus.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMAAT_OPTIES = ['width', 'height', 'fit', 'quality', 'format'];

app.get('/api/assets/:fileId', async (req, res) => {
  const fileId = String(req.params.fileId);
  if (!UUID.test(fileId)) return res.status(404).send('Asset not found');

  try {
    const { directus } = await import('./config/directus');
    const { readAssetRaw, readFile } = await import('@directus/sdk');

    const bestand = await directus.request(readFile(fileId, { fields: ['type'] as any })) as { type?: string };
    if (!String(bestand?.type || '').startsWith('image/')) return res.status(404).send('Asset not found');

    const opties: Record<string, string> = {};
    for (const k of FORMAAT_OPTIES) if (req.query[k] !== undefined) opties[k] = String(req.query[k]);

    const assetStream = await directus.request(readAssetRaw(fileId, opties as any));

    res.setHeader('Content-Type', String(bestand.type));
    res.setHeader('Cache-Control', 'public, max-age=31536000');

    const chunks: Uint8Array[] = [];
    const reader = assetStream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    res.send(Buffer.concat(chunks));
  } catch (error) {
    logger.error('Asset proxy error:', error);
    res.status(404).send('Asset not found');
  }
});

// Generate AI image for post
app.post('/api/generate-image', async (req, res) => {
  const parsed = z.object({
    prompt: z.string().min(1).max(500),
    bedrijfId: z.number().int().positive(),
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  const { prompt, bedrijfId } = parsed.data;

  try {
    const { db } = await import('./config/directus');

    // Get bedrijf details
    const bedrijf = await db.getBedrijf(bedrijfId);
    if (!bedrijf) {
      return res.status(404).json({ error: 'Bedrijf not found' });
    }

    const { generateAiImage } = await import('./visual-engine/image-generator');

    logger.info(`Generating AI image for bedrijf ${bedrijfId}: ${prompt}`);

    // Geen terugval op het oude Canvas-sjabloon meer: dat leverde een effen
    // gekleurd vlak op waar niemand iets aan had. Lukt het niet, dan zeggen we dat.
    let result;
    try {
      result = await generateAiImage(bedrijf, prompt);
    } catch (fout) {
      const reden = (fout as any)?.response?.data?.error?.message || (fout as Error).message;
      logger.warn(`AI-beeld mislukt: ${reden}`);
      return res.status(502).json({ error: `Beeld maken mislukt: ${reden}` });
    }

    // Upload to Directus and return media ID
    res.json({ success: true, mediaId: result.directusFileId });
  } catch (error) {
    logger.error('Image generation error:', error);
    res.status(500).json({ error: 'Failed to generate image' });
  }
});

// ============================================
// Competitors API
// ============================================

// Get competitors for a bedrijf
app.get('/api/competitors', async (req, res) => {
  const bedrijfId = parseInt(req.query.bedrijfId as string);

  if (!bedrijfId || isNaN(bedrijfId)) {
    return res.status(400).json({ error: 'Invalid bedrijfId' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { readItems } = await import('@directus/sdk');

    const competitors = await directus.request(
      readItems('Competitors', {
        filter: {
          bedrijf: { _eq: bedrijfId }
        },
        sort: ['-date_created']
      })
    );

    res.json({ data: competitors });
  } catch (error) {
    logger.error('Competitors fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch competitors' });
  }
});

// Create competitor
app.post('/api/competitors', async (req, res) => {
  const parsed = z.object({
    naam: z.string().min(1).max(200),
    bedrijf: z.number().int().positive(),
    platform: z.string().max(50).optional(),
    profile_url: z.string().max(500).optional(),
    follower_count: z.number().int().min(0).optional(),
    notes: z.string().max(2000).optional(),
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const { directus } = await import('./config/directus');
    const { createItem } = await import('@directus/sdk');

    const competitor = await directus.request(
      createItem('Competitors', parsed.data)
    );

    res.json({ success: true, data: competitor });
  } catch (error) {
    logger.error('Competitor create error:', error);
    res.status(500).json({ error: 'Failed to create competitor' });
  }
});

// Delete competitor
app.delete('/api/competitors/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  if (!id || isNaN(id)) {
    return res.status(400).json({ error: 'Invalid competitor ID' });
  }

  try {
    const { directus } = await import('./config/directus');
    const { deleteItem } = await import('@directus/sdk');

    await directus.request(
      deleteItem('Competitors', id)
    );

    res.json({ success: true });
  } catch (error) {
    logger.error('Competitor delete error:', error);
    res.status(500).json({ error: 'Failed to delete competitor' });
  }
});

// ============================================
// Knowledge Base API
// ============================================

const KB_TYPE_PRESETS = [
  { value: 'faq', label: 'FAQ — algemene vraag/antwoord' },
  { value: 'service_details', label: 'Dienst details — wat zit incl/excl' },
  { value: 'logistics', label: 'Logistiek — levergebied, set-up, ruimte, stroom' },
  { value: 'pricing', label: 'Prijzen — model, indicaties, supplementen' },
  { value: 'availability', label: 'Beschikbaarheid — seizoen, last-minute, weer' },
  { value: 'policies', label: 'Voorwaarden — annulering, weergarantie, borg' },
  { value: 'dietary', label: 'Dieet — vegan, lactosevrij, allergenen' },
  { value: 'products', label: 'Producten — wagens, smaken, opties' },
  { value: 'company_profile', label: 'Over het bedrijf' },
  { value: 'tone_of_voice', label: 'Tone of voice' },
  { value: 'target_audience', label: 'Doelgroep' },
  { value: 'content_rules', label: 'Content regels — wat wel/niet zeggen' },
  { value: 'market_context', label: 'Marktcontext / concurrenten' },
  { value: 'operations', label: 'Operationeel' },
  { value: 'competitor_intel', label: 'Concurrent intelligence' },
  { value: 'seo_status', label: 'SEO status' },
  { value: 'seo_keywords', label: 'SEO keywords' },
  { value: 'linkbuilding', label: 'Linkbuilding' },
  { value: 'google_business', label: 'Google Business' },
];

app.get('/api/knowledge/types', (_req, res) => {
  res.json({ types: KB_TYPE_PRESETS });
});

app.get('/api/knowledge', async (req, res) => {
  try {
    const { readItems, aggregate } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 100));

    const filter: Record<string, unknown> = {};
    if (req.query.bedrijfId) filter.bedrijf = { _eq: parseInt(req.query.bedrijfId as string) };
    if (req.query.type) filter.knowledge_type = { _eq: req.query.type as string };
    if (req.query.q) {
      const q = req.query.q as string;
      filter._or = [
        { title: { _icontains: q } },
        { content: { _icontains: q } },
      ];
    }

    const countResult = await directus.request(aggregate('AI_Knowledge_Base', { aggregate: { count: '*' }, query: { filter } as any }));
    const totalCount = parseInt((countResult as any)?.[0]?.count ?? '0', 10);

    const entries = await directus.request(readItems('AI_Knowledge_Base', {
      filter,
      sort: ['knowledge_type', '-date_updated'],
      limit,
      offset: (page - 1) * limit,
    })) as any[];

    res.json({
      entries,
      meta: { total_count: totalCount, page, pages: Math.ceil(totalCount / limit) },
    });
  } catch (error) {
    logger.error('List KB error:', error);
    res.status(500).json({ error: 'Failed to list knowledge base' });
  }
});

app.get('/api/knowledge/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const entry = await directus.request(readItem('AI_Knowledge_Base', id));
    res.json(entry);
  } catch (error) {
    logger.error('Get KB error:', error);
    res.status(500).json({ error: 'Failed to get entry' });
  }
});

const kbCreateSchema = z.object({
  bedrijf: z.number().int().positive(),
  knowledge_type: z.string().min(1).max(50),
  title: z.string().min(1).max(500),
  content: z.string().min(1).max(20000),
  source: z.string().max(500).optional().nullable(),
  relevance_score: z.number().int().min(1).max(10).optional().default(1),
});

app.post('/api/knowledge', async (req, res) => {
  const parsed = kbCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }
  try {
    const { createItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const created = await directus.request(createItem('AI_Knowledge_Base', parsed.data));
    res.json({ success: true, entry: created });
  } catch (error) {
    logger.error('Create KB error:', error);
    res.status(500).json({ error: 'Failed to create entry' });
  }
});

const kbUpdateSchema = z.object({
  knowledge_type: z.string().min(1).max(50).optional(),
  title: z.string().min(1).max(500).optional(),
  content: z.string().min(1).max(20000).optional(),
  source: z.string().max(500).optional().nullable(),
  relevance_score: z.number().int().min(1).max(10).optional(),
});

app.patch('/api/knowledge/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  const parsed = kbUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }
  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const updated = await directus.request(updateItem('AI_Knowledge_Base', id, parsed.data));
    res.json({ success: true, entry: updated });
  } catch (error) {
    logger.error('Update KB error:', error);
    res.status(500).json({ error: 'Failed to update entry' });
  }
});

app.delete('/api/knowledge/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid id required' });
  try {
    const { deleteItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    await directus.request(deleteItem('AI_Knowledge_Base', id));
    res.json({ success: true });
  } catch (error) {
    logger.error('Delete KB error:', error);
    res.status(500).json({ error: 'Failed to delete entry' });
  }
});

// Test KB: laat de email-agent een hypothetische klantvraag beantwoorden op basis van de huidige KB
const kbTestSchema = z.object({
  bedrijfId: z.number().int().positive(),
  fromEmail: z.string().email().max(254).optional().default('test@example.com'),
  fromName: z.string().max(200).optional().default('Test Klant'),
  subject: z.string().min(1).max(500),
  body: z.string().min(1).max(8000),
});

app.post('/api/knowledge/test', async (req, res) => {
  const parsed = kbTestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }
  try {
    const { generateEmailReply } = await import('./ai-engine/email-agent');
    const draft = await generateEmailReply(parsed.data.bedrijfId, {
      fromEmail: parsed.data.fromEmail,
      fromName: parsed.data.fromName,
      subject: parsed.data.subject,
      bodyPlain: parsed.data.body,
      receivedAt: new Date(),
    });
    res.json({ draft });
  } catch (error: any) {
    logger.error('KB test error:', error);
    res.status(500).json({ error: error?.message || 'Test failed' });
  }
});

// ============================================
// Theorie Sidekick API (Miles bromfiets oefenapp)
// ============================================

// CORS open op /api/theorie zodat ook subdomein theorie.ipaudio.nl kan praten
app.use('/api/theorie', (_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (_req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.get('/api/theorie/categorieen', async (_req, res) => {
  try {
    const { readItems, aggregate } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const counts = await directus.request(aggregate('Theorie_Vragen', {
      aggregate: { count: '*' },
      query: { filter: { status: { _eq: 'active' } }, groupBy: ['categorie'] } as any,
    } as any));
    res.json({ categorieen: counts });
  } catch (error) {
    logger.error('Theorie categorieen error:', error);
    res.status(500).json({ error: 'Kon categorieen niet ophalen' });
  }
});

app.post('/api/theorie/sessie/start', async (req, res) => {
  try {
    const { createItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const gebruiker = (req.body?.gebruiker as string) || 'miles';
    const categorie = (req.body?.categorie as string) || 'mix';

    // Vandaag al een sessie gedaan? streak ophogen, anders dag 1
    const { readItems } = await import('@directus/sdk');
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const yesterdayStart = new Date(start.getTime() - 86400000);

    const recentSessies = await directus.request(readItems('Theorie_Sessies', {
      filter: { gebruiker: { _eq: gebruiker }, afgerond: { _eq: true } } as any,
      sort: ['-date_created'] as any,
      limit: 1,
      fields: ['streak_dag', 'date_created'] as any,
    })) as Array<{ streak_dag: number; date_created: string }>;

    let streak = 1;
    if (recentSessies[0]) {
      const last = new Date(recentSessies[0].date_created);
      if (last >= yesterdayStart && last < start) streak = (recentSessies[0].streak_dag || 0) + 1;
      else if (last >= start) streak = recentSessies[0].streak_dag || 1;
    }

    const sessie = await directus.request(createItem('Theorie_Sessies', {
      gebruiker,
      categorie_focus: categorie,
      streak_dag: streak,
      afgerond: false,
    })) as any;

    res.json({ sessie_id: sessie.id, streak });
  } catch (error) {
    logger.error('Theorie sessie start error:', error);
    res.status(500).json({ error: 'Kon sessie niet starten' });
  }
});

app.get('/api/theorie/volgende', async (req, res) => {
  try {
    const gebruiker = (req.query.gebruiker as string) || 'miles';
    const categorie = req.query.categorie as string | undefined;
    const exclude = ((req.query.exclude as string) || '')
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => n > 0);

    const { selecteerVolgendeVraag } = await import('./theorie/spaced-repetition');
    const pick = await selecteerVolgendeVraag(gebruiker, categorie, exclude);
    if (!pick) return res.status(404).json({ error: 'Geen vragen meer beschikbaar' });

    const { readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const vraag = await directus.request(readItem('Theorie_Vragen', pick.id)) as any;
    if (!vraag) return res.status(404).json({ error: 'Vraag niet gevonden' });

    // Stuur antwoorden zonder "correct" veld — anders kan klant zelf het antwoord lezen
    // Plus: shuffle elke keer een andere positie van de antwoorden zodat Miles
    // patroon-herkenning niet kan gebruiken. idx blijft de ORIGINELE index voor de DB-check.
    const originalAntwoorden = ((vraag.antwoorden as any[]) || []);
    const shuffled = originalAntwoorden
      .map((a, idx) => ({ idx, tekst: a.tekst }))
      .sort(() => Math.random() - 0.5);
    const safeAntwoorden = shuffled;

    res.json({
      vraag: {
        id: vraag.id,
        categorie: vraag.categorie,
        sub_onderwerp: vraag.sub_onderwerp,
        moeilijkheid: vraag.moeilijkheid,
        vraag: vraag.vraag,
        vraag_kort: vraag.vraag_kort,
        antwoorden: safeAntwoorden,
        visual_type: vraag.visual_type,
        visual_data: vraag.visual_data,
        ezelsbruggetje_preview: vraag.ezelsbruggetje ? true : false,
      },
      reden: pick.reason,
    });
  } catch (error) {
    logger.error('Theorie volgende vraag error:', error);
    res.status(500).json({ error: 'Kon vraag niet ophalen' });
  }
});

const pogingSchema = z.object({
  vraag_id: z.number().int().positive(),
  sessie_id: z.number().int().positive(),
  gebruiker: z.string().default('miles'),
  gekozen_antwoord_index: z.number().int().min(0).max(10),
  tijd_seconden: z.number().int().min(0).max(600).optional(),
});

app.post('/api/theorie/poging', async (req, res) => {
  const parsed = pogingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const { readItem, createItem, updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const vraag = await directus.request(readItem('Theorie_Vragen', parsed.data.vraag_id)) as any;
    if (!vraag) return res.status(404).json({ error: 'Vraag niet gevonden' });

    const antwoorden = (vraag.antwoorden as any[]) || [];
    const gekozen = antwoorden[parsed.data.gekozen_antwoord_index];
    const correct = !!(gekozen && gekozen.correct);
    const correctIdx = antwoorden.findIndex((a) => a.correct);

    // Poging opslaan
    await directus.request(createItem('Theorie_Pogingen', {
      vraag: parsed.data.vraag_id,
      sessie: parsed.data.sessie_id,
      gebruiker: parsed.data.gebruiker,
      gekozen_antwoord_index: parsed.data.gekozen_antwoord_index,
      correct,
      tijd_seconden: parsed.data.tijd_seconden ?? null,
      categorie: vraag.categorie,
      sub_onderwerp: vraag.sub_onderwerp,
    }));

    // Stats bijhouden op vraag (best effort)
    try {
      await directus.request(updateItem('Theorie_Vragen', parsed.data.vraag_id, {
        keer_getoond: (vraag.keer_getoond || 0) + 1,
        keer_correct: (vraag.keer_correct || 0) + (correct ? 1 : 0),
      }));
    } catch (err) {
      logger.warn('Theorie stats update failed:', err);
    }

    // Sessie stats updaten
    try {
      const sessie = await directus.request(readItem('Theorie_Sessies', parsed.data.sessie_id)) as any;
      if (sessie) {
        const vragen_gedaan = (sessie.vragen_gedaan || 0) + 1;
        const correct_count = (sessie.correct_count || 0) + (correct ? 1 : 0);
        const score_percentage = Math.round((correct_count / vragen_gedaan) * 100);
        await directus.request(updateItem('Theorie_Sessies', parsed.data.sessie_id, {
          vragen_gedaan,
          correct_count,
          score_percentage,
        }));
      }
    } catch (err) {
      logger.warn('Theorie sessie update failed:', err);
    }

    res.json({
      correct,
      correct_index: correctIdx,
      uitleg: correct ? vraag.uitleg_correct : (gekozen?.uitleg_bij_fout || `Nope — het juiste antwoord was: "${antwoorden[correctIdx]?.tekst || '?'}".`),
      ezelsbruggetje: vraag.ezelsbruggetje || null,
    });
  } catch (error) {
    logger.error('Theorie poging error:', error);
    res.status(500).json({ error: 'Kon poging niet opslaan' });
  }
});

app.post('/api/theorie/sessie/:id/afronden', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid sessie id required' });
  try {
    const { updateItem, readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const duur = parseInt(req.body?.duur_seconden) || 0;
    const sessie = await directus.request(updateItem('Theorie_Sessies', id, {
      afgerond: true,
      duur_seconden: duur,
    })) as any;
    res.json({ success: true, sessie });
  } catch (error) {
    logger.error('Theorie sessie afronden error:', error);
    res.status(500).json({ error: 'Kon sessie niet afronden' });
  }
});

/**
 * Analyse-endpoint: zoek het patroon achter Miles' fouten.
 * Beantwoordt vraag: zijn plaatjes-vragen het probleem (hypothese), of iets anders?
 */
app.get('/api/theorie/analyse', async (req, res) => {
  try {
    const gebruiker = (req.query.gebruiker as string) || 'miles';
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const pogingen = await directus.request(readItems('Theorie_Pogingen', {
      filter: { gebruiker: { _eq: gebruiker } } as any,
      fields: ['vraag', 'correct', 'tijd_seconden', 'categorie', 'sub_onderwerp', 'date_created'] as any,
      limit: 5000,
    })) as Array<{ vraag: number; correct: boolean; tijd_seconden: number | null; categorie: string; sub_onderwerp: string | null; date_created: string }>;

    if (pogingen.length === 0) {
      return res.json({ message: 'Nog geen pogingen. Doe eerst 1-2 sessies.', pogingen: 0 });
    }

    const vraagIds = [...new Set(pogingen.map((p) => p.vraag))];
    const vragen = await directus.request(readItems('Theorie_Vragen', {
      filter: { id: { _in: vraagIds } } as any,
      fields: ['id', 'visual_type', 'moeilijkheid', 'categorie', 'sub_onderwerp'] as any,
      limit: 500,
    })) as Array<{ id: number; visual_type: string; moeilijkheid: number; categorie: string; sub_onderwerp: string }>;
    const vraagMap = new Map(vragen.map((v) => [v.id, v]));

    // Split: visueel (sign/intersection/road/svg) vs tekst-only (none)
    const visueel = pogingen.filter((p) => {
      const v = vraagMap.get(p.vraag);
      return v && v.visual_type && v.visual_type !== 'none';
    });
    const tekstOnly = pogingen.filter((p) => {
      const v = vraagMap.get(p.vraag);
      return v && (!v.visual_type || v.visual_type === 'none');
    });

    function summarize(arr: typeof pogingen, label: string) {
      const totaal = arr.length;
      const goed = arr.filter((p) => p.correct).length;
      const fout = totaal - goed;
      const pct = totaal > 0 ? Math.round((goed / totaal) * 100) : 0;
      const tijdGoed = arr.filter((p) => p.correct && p.tijd_seconden != null).map((p) => p.tijd_seconden!);
      const tijdFout = arr.filter((p) => !p.correct && p.tijd_seconden != null).map((p) => p.tijd_seconden!);
      const avg = (a: number[]) => a.length > 0 ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : 0;
      return {
        label,
        totaal,
        goed,
        fout,
        percentage: pct,
        gemiddelde_tijd_goed_sec: avg(tijdGoed),
        gemiddelde_tijd_fout_sec: avg(tijdFout),
      };
    }

    const perCategorie: Record<string, ReturnType<typeof summarize>> = {};
    for (const cat of [...new Set(pogingen.map((p) => p.categorie))]) {
      perCategorie[cat] = summarize(pogingen.filter((p) => p.categorie === cat), cat);
    }

    const perVisualType: Record<string, ReturnType<typeof summarize>> = {};
    const typesGevonden = [...new Set(pogingen.map((p) => vraagMap.get(p.vraag)?.visual_type || 'none'))];
    for (const t of typesGevonden) {
      perVisualType[t] = summarize(
        pogingen.filter((p) => (vraagMap.get(p.vraag)?.visual_type || 'none') === t),
        t,
      );
    }

    // Per sub-onderwerp — alleen die met genoeg pogingen
    const perSubOnderwerp: Record<string, ReturnType<typeof summarize>> = {};
    const subs = [...new Set(pogingen.map((p) => p.sub_onderwerp).filter(Boolean))] as string[];
    for (const sub of subs) {
      const subPogingen = pogingen.filter((p) => p.sub_onderwerp === sub);
      if (subPogingen.length >= 2) perSubOnderwerp[sub] = summarize(subPogingen, sub);
    }

    // Snelle klikkers — antwoorden onder 5 sec
    const snel = pogingen.filter((p) => (p.tijd_seconden ?? 999) < 5);
    const langzaam = pogingen.filter((p) => (p.tijd_seconden ?? 0) >= 30);

    const conclusie: string[] = [];

    const visueelDelta = visueel.length >= 3 && tekstOnly.length >= 3
      ? (visueel[0] ? summarize(visueel, 'v').percentage : 0) - summarize(tekstOnly, 't').percentage
      : null;

    if (visueelDelta !== null) {
      if (visueelDelta < -15) {
        conclusie.push(`Bevestigd: plaatjes-vragen zijn ${Math.abs(visueelDelta)}% slechter dan tekst-only. Miles' eigen diagnose klopt — visualiseren is het probleem.`);
      } else if (visueelDelta > 15) {
        conclusie.push(`Verrassend: plaatjes-vragen gaan juist beter dan tekst-only. Misschien is het tekst-interpretatie ipv visueel.`);
      } else {
        conclusie.push(`Plaatjes vs tekst: vergelijkbaar (${visueelDelta} verschil). Probleem zit niet primair in plaatjes.`);
      }
    } else {
      conclusie.push('Nog te weinig data — doe minstens 3 visuele + 3 tekst-only vragen.');
    }

    if (snel.length > 0) {
      const snelPct = Math.round((snel.filter((p) => p.correct).length / snel.length) * 100);
      conclusie.push(`Snelle klikkers (<5 sec): ${snel.length} pogingen, ${snelPct}% goed.`);
    }

    if (langzaam.length > 0) {
      const langPct = Math.round((langzaam.filter((p) => p.correct).length / langzaam.length) * 100);
      conclusie.push(`Lang nadenken (>=30 sec): ${langzaam.length} pogingen, ${langPct}% goed.`);
    }

    // Sub-onderwerp ranking (slechtste eerst)
    const subRanking = Object.values(perSubOnderwerp)
      .sort((a, b) => a.percentage - b.percentage)
      .slice(0, 5);

    res.json({
      gebruiker,
      totaal_pogingen: pogingen.length,
      visueel_vs_tekst: {
        visueel: summarize(visueel, 'met_plaatje'),
        tekst_only: summarize(tekstOnly, 'zonder_plaatje'),
        verschil_in_procent: visueelDelta,
      },
      per_categorie: perCategorie,
      per_visual_type: perVisualType,
      top_5_zwakste_subonderwerpen: subRanking,
      snel_vs_langzaam: {
        snel_lt_5sec: summarize(snel, 'snel'),
        langzaam_ge_30sec: summarize(langzaam, 'langzaam'),
      },
      conclusie,
    });
  } catch (error) {
    logger.error('Theorie analyse error:', error);
    res.status(500).json({ error: 'Kon analyse niet uitvoeren' });
  }
});

/**
 * AI variant-generator: maakt een NIEUWE vraag in CBR-stijl op basis van een
 * bestaande regel/onderwerp. Gebruikt Claude. Antwoorden gerandomiseerd.
 *
 * Miles kan deze vragen niet uit het hoofd leren want elke vraag is uniek.
 */
const generateVraagSchema = z.object({
  categorie: z.string().min(1).max(50).optional(),
  sub_onderwerp: z.string().min(1).max(100).optional(),
  moeilijkheid: z.number().int().min(1).max(3).optional().default(3),
  save: z.boolean().optional().default(false),
});

app.post('/api/theorie/genereer', async (req, res) => {
  const parsed = generateVraagSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const Anthropic = (await import('@anthropic-ai/sdk')).default;
    const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    // Trek 2-3 bestaande vragen als inspiratie voor de stijl/regel
    const sampleFilter: Record<string, unknown> = { status: { _eq: 'active' } };
    if (parsed.data.categorie) sampleFilter.categorie = { _eq: parsed.data.categorie };
    if (parsed.data.sub_onderwerp) sampleFilter.sub_onderwerp = { _eq: parsed.data.sub_onderwerp };

    const samples = await directus.request(readItems('Theorie_Vragen', {
      filter: sampleFilter,
      limit: 50,
      fields: ['categorie', 'sub_onderwerp', 'vraag', 'antwoorden', 'uitleg_correct', 'ezelsbruggetje'] as any,
    })) as any[];

    if (samples.length === 0) {
      return res.status(404).json({ error: 'Geen bestaande vragen gevonden om als basis te gebruiken' });
    }

    // Pak 3 willekeurige als few-shot voorbeelden
    const shuffled = samples.sort(() => Math.random() - 0.5).slice(0, 3);
    const examples = shuffled.map((s, i) => `VOORBEELD ${i + 1}:
Categorie: ${s.categorie} > ${s.sub_onderwerp || 'algemeen'}
Vraag: ${s.vraag}
Antwoorden: ${JSON.stringify(s.antwoorden)}
Uitleg bij goed: ${s.uitleg_correct}
Ezelsbruggetje: ${s.ezelsbruggetje}`).join('\n\n');

    const systemPrompt = `Je bent een ervaren theorie-instructeur voor het Nederlandse bromfiets-theorie examen (CBR AM). Jouw klant is Miles — 17, vmbo basis-kader, dyslexie + dyscalculie. Hij heeft alle vragen van bestaande theorie-apps uit zijn hoofd geleerd maar SNAPT de regels niet goed. We willen dat hij regels gaat snappen, niet vragen herkennen.

Maak een NIEUWE, UNIEKE oefenvraag in CBR-stijl die de regel test maar in een SITUATIE die hij niet eerder gezien heeft. Gebruik andere voertuigen, locaties, getallen, scenarios dan in de voorbeelden — zelfde regel, andere setting.

Belangrijk:
- Plat, dagelijks Nederlands. Korte zinnen. Geen dubbele ontkenningen tenzij je 'm gemeen maakt (max 1 per vraag).
- 4 antwoorden waarvan 1 correct, 3 plausibele afleiders (NIET random opties, ECHT mogelijk te kiezen)
- Uitleg bij goed antwoord: warm, kort, met een vleugje straattaal-humor ("Die zat", "Wallah goed", "Vet"). Geen over-the-top.
- Ezelsbruggetje: kort en visueel onthoudbaar
- Voor visuele situaties: visual_type = 'sign' (verkeersbord), 'intersection' (kruispunt), 'road' (wegsituatie), 'none' (alleen tekst). visual_data optioneel.
- Moeilijkheid: 3 = lastig, met gemene afleider; 2 = middel; 1 = makkelijk.

Antwoord uitsluitend met geldige JSON in dit format:
{
  "categorie": "voorrang|verkeerstekens|gebruik_weg|bijzondere|wetgeving|veilig|gevaarherkenning",
  "sub_onderwerp": "korte snake_case label",
  "moeilijkheid": 1-3,
  "vraag_kort": "korte preview titel",
  "vraag": "de echte vraagtekst",
  "antwoorden": [
    {"tekst": "...", "correct": true|false}
  ],
  "uitleg_correct": "warme uitleg met humor",
  "ezelsbruggetje": "kort + visueel",
  "visual_type": "sign|intersection|road|none",
  "visual_data": {}
}`;

    const userPrompt = `${examples}

OPDRACHT
Maak een ${parsed.data.moeilijkheid === 3 ? 'lastige (moeilijkheid 3)' : parsed.data.moeilijkheid === 2 ? 'middel-moeilijke (moeilijkheid 2)' : 'makkelijke (moeilijkheid 1)'} vraag${parsed.data.categorie ? ` over ${parsed.data.categorie}` : ''}${parsed.data.sub_onderwerp ? ` met sub-onderwerp ${parsed.data.sub_onderwerp}` : ''}. Volledig NIEUWE situatie, niet eerder gezien. Geef alleen JSON terug.`;

    const response = await anthropic.messages.create({
      model: env.ANTHROPIC_MODEL,
      max_tokens: 1200,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const text = response.content
      .filter((b) => b.type === 'text')
      .map((b: any) => b.text)
      .join('');

    // JSON extractie
    const fenced = text.match(/```(?:json)?\s*([\s\S]+?)```/);
    const candidate = fenced ? fenced[1] : text;
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1) {
      throw new Error('AI gaf geen geldig JSON terug');
    }
    const vraag = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));

    // Shuffle antwoorden zodat correct niet altijd op pos 0 staat (Miles' pattern-trick)
    if (Array.isArray(vraag.antwoorden)) {
      vraag.antwoorden = vraag.antwoorden.sort(() => Math.random() - 0.5);
    }

    let saved_id: number | null = null;
    if (parsed.data.save) {
      const { createItem } = await import('@directus/sdk');
      const created = await directus.request(createItem('Theorie_Vragen', {
        ...vraag,
        status: 'active',
        ai_generated: true,
      })) as any;
      saved_id = created.id;
    }

    res.json({ vraag, saved_id });
  } catch (error: any) {
    logger.error('Theorie genereer error:', error);
    res.status(500).json({ error: error?.message || 'Kon vraag niet genereren' });
  }
});

/**
 * Snap-check: Miles typt na een goed antwoord in 1 zin waarom het goed was.
 * Claude evalueert: snap je 't echt of gok je?
 */
const snapCheckSchema = z.object({
  vraag_id: z.number().int().positive(),
  uitleg_van_miles: z.string().min(1).max(500),
});

app.post('/api/theorie/snap-check', async (req, res) => {
  const parsed = snapCheckSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const Anthropic = (await import('@anthropic-ai/sdk')).default;
    const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const { readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const vraag = await directus.request(readItem('Theorie_Vragen', parsed.data.vraag_id)) as any;
    if (!vraag) return res.status(404).json({ error: 'Vraag niet gevonden' });

    const correctAntwoord = (vraag.antwoorden || []).find((a: any) => a.correct);
    const officiele_uitleg = vraag.uitleg_correct || '';
    const ezelsbruggetje = vraag.ezelsbruggetje || '';

    const systemPrompt = `Je bent Miles' AI-coach voor theorie. Miles heeft de vraag GOED beantwoord. Nu heeft hij in eigen woorden uitgelegd WAAROM het antwoord goed is. Jouw taak: beoordeel of hij de onderliggende regel snapt, of dat hij vooral het antwoord heeft gegokt/herinnerd.

Geef terug:
- "snap" als zijn uitleg de echte regel raakt (woorden mogen anders zijn, kern moet kloppen)
- "twijfel" als hij iets correct zegt maar essentie mist
- "niet" als hij gokt, niet uitlegt, of "weet niet" zegt

Reageer met warme, korte feedback in Miles' toon (vmbo, 17, beetje humor). Bij "snap": vier het kort. Bij "twijfel": wijs op de essentie. Bij "niet": leg vriendelijk uit en moedig aan.

Antwoord uitsluitend met JSON:
{
  "score": "snap" | "twijfel" | "niet",
  "feedback": "1-2 zinnen warm",
  "tip": "optionele korte regel-herinnering of ezelsbruggetje"
}`;

    const userPrompt = `VRAAG: ${vraag.vraag}
JUISTE ANTWOORD: ${correctAntwoord?.tekst || '?'}
OFFICIËLE UITLEG: ${officiele_uitleg}
EZELSBRUGGETJE: ${ezelsbruggetje}

MILES SCHREEF: "${parsed.data.uitleg_van_miles}"

Beoordeel.`;

    const response = await anthropic.messages.create({
      model: env.ANTHROPIC_MODEL,
      max_tokens: 400,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const text = response.content
      .filter((b) => b.type === 'text')
      .map((b: any) => b.text)
      .join('');

    const fenced = text.match(/```(?:json)?\s*([\s\S]+?)```/);
    const candidate = fenced ? fenced[1] : text;
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1) {
      throw new Error('AI gaf geen geldig JSON terug');
    }
    const result = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));

    res.json(result);
  } catch (error: any) {
    logger.error('Theorie snap-check error:', error);
    res.status(500).json({ error: error?.message || 'Snap-check mislukt' });
  }
});

app.get('/api/theorie/stats', async (req, res) => {
  try {
    const gebruiker = (req.query.gebruiker as string) || 'miles';
    const { readItems, aggregate } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const sessies = await directus.request(readItems('Theorie_Sessies', {
      filter: { gebruiker: { _eq: gebruiker } } as any,
      sort: ['-date_created'] as any,
      limit: 30,
      fields: ['id', 'vragen_gedaan', 'correct_count', 'score_percentage', 'streak_dag', 'date_created', 'afgerond'] as any,
    })) as any[];

    const pogingen = await directus.request(readItems('Theorie_Pogingen', {
      filter: { gebruiker: { _eq: gebruiker } } as any,
      fields: ['categorie', 'correct', 'date_created'] as any,
      limit: 5000,
    })) as Array<{ categorie: string; correct: boolean; date_created: string }>;

    // Vandaag geoefend (Amsterdamse dag) - voor het dagdoel op het startscherm
    const vandaagStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const vandaagGedaan = pogingen.filter(
      (p) => new Date(p.date_created).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' }) === vandaagStr,
    ).length;

    // Afteller tot het examen (Amsterdam)
    const examenDatum = env.MILES_THEORIE_EXAMEN;
    const dagenTotExamen = Math.round(
      (new Date(`${examenDatum}T00:00:00+02:00`).getTime() - new Date(`${vandaagStr}T00:00:00+02:00`).getTime()) / 86_400_000,
    );

    const perCategorie: Record<string, { totaal: number; goed: number; percentage: number }> = {};
    for (const p of pogingen) {
      const c = perCategorie[p.categorie] || { totaal: 0, goed: 0, percentage: 0 };
      c.totaal += 1;
      if (p.correct) c.goed += 1;
      perCategorie[p.categorie] = c;
    }
    for (const c of Object.keys(perCategorie)) {
      perCategorie[c].percentage = Math.round((perCategorie[c].goed / perCategorie[c].totaal) * 100);
    }

    const huidigeStreak = sessies.find((s) => s.afgerond)?.streak_dag || 0;
    const totaalVragen = pogingen.length;
    const totaalGoed = pogingen.filter((p) => p.correct).length;
    const gemiddeld = totaalVragen > 0 ? Math.round((totaalGoed / totaalVragen) * 100) : 0;

    res.json({
      gebruiker,
      streak: huidigeStreak,
      totaal_vragen: totaalVragen,
      totaal_goed: totaalGoed,
      gemiddeld_percentage: gemiddeld,
      vandaag_gedaan: vandaagGedaan,
      dagdoel: 10,
      examen_datum: examenDatum,
      dagen_tot_examen: dagenTotExamen,
      per_categorie: perCategorie,
      sessies_recent: sessies.slice(0, 10),
    });
  } catch (error) {
    logger.error('Theorie stats error:', error);
    res.status(500).json({ error: 'Kon stats niet ophalen' });
  }
});

// Reminder-mail handmatig afvuren (voor test/controle); cron doet dit dagelijks 18:30.
app.post('/api/theorie/reminder-nu', async (_req, res) => {
  try {
    const { stuurTheorieReminder } = await import('./theorie/reminder');
    await stuurTheorieReminder();
    res.json({ ok: true });
  } catch (error) {
    logger.error('Theorie reminder-nu error:', error);
    res.status(500).json({ error: 'Reminder versturen mislukt' });
  }
});

// ============================================
// Email Inbox API (IJs email agent)
// ============================================

app.get('/api/inbox/threads', async (req, res) => {
  try {
    const { readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 25));

    const filter: Record<string, unknown> = {};
    if (req.query.bedrijfId) filter.bedrijf = { _eq: parseInt(req.query.bedrijfId as string) };
    if (req.query.status) filter.status = { _eq: req.query.status as string };
    if (req.query.category) filter.ai_category = { _eq: req.query.category as string };
    if (req.query.q) {
      const q = req.query.q as string;
      filter._or = [
        { subject: { _icontains: q } },
        { from_email: { _icontains: q } },
        { from_name: { _icontains: q } },
        { ai_summary: { _icontains: q } },
      ];
    }

    const { aggregate } = await import('@directus/sdk');
    const countResult = await directus.request(aggregate('Email_Threads', { aggregate: { count: '*' }, query: { filter } as any }));
    const totalCount = parseInt((countResult as any)?.[0]?.count ?? '0', 10);

    const threads = await directus.request(readItems('Email_Threads', {
      fields: ['id', 'status', 'bedrijf', 'from_email', 'from_name', 'subject', 'ai_category', 'ai_priority', 'ai_summary', 'message_count', 'has_pending_draft', 'last_message_at', 'first_received_at', 'date_created'] as any,
      filter,
      sort: ['-last_message_at', '-date_created'],
      limit,
      offset: (page - 1) * limit,
    })) as any[];

    res.json({
      threads,
      meta: { total_count: totalCount, page, pages: Math.ceil(totalCount / limit) },
    });
  } catch (error) {
    logger.error('List inbox threads error:', error);
    res.status(500).json({ error: 'Failed to list inbox threads' });
  }
});

app.get('/api/inbox/threads/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid thread id required' });

  try {
    const { readItem, readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const [thread, messages] = await Promise.all([
      directus.request(readItem('Email_Threads', id)),
      directus.request(readItems('Email_Messages', {
        filter: { thread: { _eq: id } } as any,
        sort: ['date_created'] as any,
        limit: 100,
      })),
    ]);

    res.json({ thread, messages });
  } catch (error) {
    logger.error('Get inbox thread error:', error);
    res.status(500).json({ error: 'Failed to get inbox thread' });
  }
});

const draftUpdateSchema = z.object({
  subject: z.string().min(1).max(500).optional(),
  body_plain: z.string().min(1).max(60000).optional(),
  body_html: z.string().max(200000).optional(),
});

app.patch('/api/inbox/messages/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid message id required' });

  const parsed = draftUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const { updateItem, readItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const existing = await directus.request(readItem('Email_Messages', id)) as any;
    if (!existing) return res.status(404).json({ error: 'Message not found' });
    if (existing.direction !== 'draft' || existing.status !== 'draft') {
      return res.status(400).json({ error: 'Alleen drafts kunnen bewerkt worden' });
    }

    const updated = await directus.request(updateItem('Email_Messages', id, {
      ...parsed.data,
      edited_by_human: true,
    }));

    res.json({ success: true, message: updated });
  } catch (error) {
    logger.error('Update draft error:', error);
    res.status(500).json({ error: 'Failed to update draft' });
  }
});

app.post('/api/inbox/messages/:id/send', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid message id required' });

  try {
    const { readItem, readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const { sendAndArchive } = await import('./email/inbox-poller');

    const draft = await directus.request(readItem('Email_Messages', id)) as any;
    if (!draft || draft.direction !== 'draft') {
      return res.status(400).json({ error: 'Geen geldig draft bericht' });
    }

    const thread = await directus.request(readItem('Email_Threads', draft.thread)) as any;
    if (!thread) return res.status(404).json({ error: 'Thread niet gevonden' });

    // laatste inkomende bericht voor In-Reply-To
    const lastInbound = await directus.request(readItems('Email_Messages', {
      filter: { thread: { _eq: draft.thread }, direction: { _eq: 'inbound' } } as any,
      sort: ['-date_created'] as any,
      limit: 1,
      fields: ['message_id'] as any,
    })) as any[];

    const toEmail = (draft.to_emails && draft.to_emails[0]) || thread.from_email;
    const sentByUserId = (req.headers['x-user-id'] as string) || undefined;

    const result = await sendAndArchive({
      threadId: draft.thread,
      toEmail,
      cc: draft.cc_emails || undefined,
      subject: draft.subject,
      bodyPlain: draft.body_plain,
      bodyHtml: draft.body_html,
      inReplyTo: lastInbound[0]?.message_id || undefined,
      references: lastInbound[0]?.message_id ? [lastInbound[0].message_id] : undefined,
      aiGenerated: !!draft.ai_generated,
      aiConfidence: draft.ai_confidence,
      aiReasoning: draft.ai_reasoning,
      editedByHuman: !!draft.edited_by_human,
      sentByUserId,
      draftMessageDbId: id,
    });

    if (!result.ok) return res.status(500).json({ error: result.error || 'Versturen mislukt' });

    const { updateItem } = await import('@directus/sdk');
    await directus.request(updateItem('Email_Threads', draft.thread, {
      status: 'sent',
      has_pending_draft: false,
    }));

    res.json({ success: true, messageDbId: result.messageDbId });
  } catch (error) {
    logger.error('Send draft error:', error);
    res.status(500).json({ error: 'Failed to send reply' });
  }
});

app.post('/api/inbox/messages/:id/discard', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid message id required' });

  try {
    const { updateItem, readItem, readItems } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');

    const draft = await directus.request(readItem('Email_Messages', id)) as any;
    if (!draft || draft.direction !== 'draft') return res.status(400).json({ error: 'Geen geldig draft' });

    await directus.request(updateItem('Email_Messages', id, { status: 'discarded' }));

    const remaining = await directus.request(readItems('Email_Messages', {
      filter: { thread: { _eq: draft.thread }, direction: { _eq: 'draft' }, status: { _eq: 'draft' } } as any,
      limit: 1,
      fields: ['id'] as any,
    })) as any[];

    if (remaining.length === 0) {
      await directus.request(updateItem('Email_Threads', draft.thread, { has_pending_draft: false }));
    }

    res.json({ success: true });
  } catch (error) {
    logger.error('Discard draft error:', error);
    res.status(500).json({ error: 'Failed to discard draft' });
  }
});

const threadStatusSchema = z.object({
  status: z.enum(['new', 'awaiting_review', 'auto_replied', 'sent', 'resolved', 'archived', 'spam']),
});

app.patch('/api/inbox/threads/:id/status', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid thread id required' });

  const parsed = threadStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten().fieldErrors });
  }

  try {
    const { updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const thread = await directus.request(updateItem('Email_Threads', id, { status: parsed.data.status }));
    res.json({ success: true, thread });
  } catch (error) {
    logger.error('Update thread status error:', error);
    res.status(500).json({ error: 'Failed to update thread status' });
  }
});

app.post('/api/inbox/threads/:id/regenerate', async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id || id <= 0) return res.status(400).json({ error: 'Valid thread id required' });

  try {
    const { readItem, readItems, createItem, updateItem } = await import('@directus/sdk');
    const { directus } = await import('./config/directus');
    const { generateEmailReply } = await import('./ai-engine/email-agent');

    const thread = await directus.request(readItem('Email_Threads', id)) as any;
    if (!thread) return res.status(404).json({ error: 'Thread niet gevonden' });

    const lastInbound = await directus.request(readItems('Email_Messages', {
      filter: { thread: { _eq: id }, direction: { _eq: 'inbound' } } as any,
      sort: ['-date_created'] as any,
      limit: 1,
    })) as any[];

    if (!lastInbound[0]) return res.status(400).json({ error: 'Geen inkomend bericht in thread' });

    const m = lastInbound[0];
    const draft = await generateEmailReply(thread.bedrijf, {
      fromEmail: m.from_email,
      fromName: m.from_name,
      subject: m.subject,
      bodyPlain: m.body_plain || '',
      receivedAt: new Date(m.received_at || m.date_created),
    });

    // mark older drafts as discarded
    const oldDrafts = await directus.request(readItems('Email_Messages', {
      filter: { thread: { _eq: id }, direction: { _eq: 'draft' }, status: { _eq: 'draft' } } as any,
      fields: ['id'] as any,
    })) as any[];
    for (const d of oldDrafts) {
      await directus.request(updateItem('Email_Messages', d.id, { status: 'discarded' }));
    }

    const created = await directus.request(createItem('Email_Messages', {
      thread: id,
      direction: 'draft',
      status: 'draft',
      from_email: env.IJS_INBOX_USER,
      from_name: env.IJS_FROM_NAME,
      to_emails: [m.from_email],
      subject: draft.subject,
      body_plain: draft.bodyPlain,
      body_html: draft.bodyHtml,
      in_reply_to: m.message_id || null,
      ai_generated: true,
      ai_confidence: draft.confidence,
      ai_reasoning: draft.reasoning,
    })) as any;

    await directus.request(updateItem('Email_Threads', id, {
      status: 'awaiting_review',
      has_pending_draft: true,
      ai_category: draft.category,
      ai_priority: draft.priority,
      ai_summary: draft.summary,
    }));

    res.json({ success: true, draft: created });
  } catch (error) {
    logger.error('Regenerate draft error:', error);
    res.status(500).json({ error: 'Failed to regenerate draft', detail: (error as Error).message });
  }
});

app.post('/api/inbox/poll', async (_req, res) => {
  try {
    if (env.IJS_EMAIL_AGENT_ENABLED !== 'true') {
      return res.status(400).json({ error: 'Email agent is uitgeschakeld (IJS_EMAIL_AGENT_ENABLED=false)' });
    }
    const { emailInboxQueue } = await import('./scheduler/queues');
    const job = await emailInboxQueue.add(`manual-poll-${Date.now()}`, { source: 'manual' }, { priority: 1 });
    res.json({ message: 'Inbox poll queued', jobId: job.id });
  } catch (error) {
    logger.error('Manual inbox poll error:', error);
    res.status(500).json({ error: 'Failed to queue inbox poll' });
  }
});

app.get('/api/inbox/health', async (_req, res) => {
  try {
    const enabled = env.IJS_EMAIL_AGENT_ENABLED === 'true';
    if (!enabled) {
      return res.json({ enabled: false, imap: null, smtp: null, note: 'IJS_EMAIL_AGENT_ENABLED=false' });
    }
    const { getIjsImapConfig, testImapConnection } = await import('./email/imap-client');
    const { getIjsSmtpConfig, testSmtpConnection } = await import('./email/smtp-sender');

    const imapCfg = getIjsImapConfig();
    const smtpCfg = getIjsSmtpConfig();

    if (!imapCfg || !smtpCfg) {
      return res.json({ enabled: true, imap: { ok: false, error: 'IJS_INBOX_PASSWORD missing' }, smtp: null });
    }

    const [imap, smtp] = await Promise.all([
      testImapConnection(imapCfg),
      testSmtpConnection(smtpCfg),
    ]);

    res.json({ enabled: true, imap, smtp, user: env.IJS_INBOX_USER });
  } catch (error: any) {
    logger.error('Inbox health error:', error);
    res.status(500).json({ error: error?.message || 'Health check failed' });
  }
});

// ============================================
// LinkedIn OAuth Login — start de auth flow
// ============================================
app.get('/oauth/linkedin/login', (req, res) => {
  const bedrijfId = parseInt(req.query.bedrijfId as string) || 5; // default: IPVG
  const state = `bedrijf-${bedrijfId}-${Date.now()}`;

  const redirectUri = env.LINKEDIN_REDIRECT_URI || `https://${req.get('host')}/oauth/linkedin/callback`;
  const scopes = ['openid', 'profile', 'email', 'w_member_social'].join(' ');

  const authUrl = new URL('https://www.linkedin.com/oauth/v2/authorization');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', env.LINKEDIN_CLIENT_ID || '');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('scope', scopes);

  res.redirect(authUrl.toString());
});

// OAuth callbacks
app.get('/oauth/:platform/callback', async (req, res) => {
  const { platform } = req.params;
  const { code, state } = req.query;

  if (!code) {
    return res.status(400).send('<h1>OAuth Error</h1><p>Authorization code missing.</p>');
  }

  try {
    const redirectUri = env.LINKEDIN_REDIRECT_URI || `${req.protocol}://${req.get('host')}/oauth/${platform}/callback`;
    const tokens = await handleOAuthCallback(platform, code as string, redirectUri) as any;

    // Voor LinkedIn: automatisch opslaan in Directus Social_Accounts
    if (platform === 'linkedin') {
      const bedrijfMatch = (state as string || '').match(/bedrijf-(\d+)/);
      const bedrijfId = bedrijfMatch ? parseInt(bedrijfMatch[1]) : 5;
      const expiresAt = new Date(Date.now() + (tokens.expiresIn * 1000));

      const { readItems, createItem, updateItem } = await import('@directus/sdk');
      const { directus } = await import('./config/directus');
      const { db } = await import('./config/directus');

      // Bestaand LinkedIn account voor dit bedrijf?
      const existing = await directus.request(readItems('Social_Accounts', {
        filter: { bedrijf: { _eq: bedrijfId }, platform: { _eq: 'linkedin' } } as any,
        limit: 1,
      })) as any[];

      const bedrijf = await db.getBedrijf(bedrijfId);
      const title = `LinkedIn — ${bedrijf?.title || 'Account'} (${tokens.userName || 'persoonlijk'})`;

      const accountData = {
        title,
        platform: 'linkedin',
        bedrijf: bedrijfId,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken || '',
        token_expires: expiresAt.toISOString(),
        platform_user_id: tokens.userId || '',
        is_connected: true,
        posting_enabled: true,
        last_synced: new Date().toISOString(),
        status: 'published',
      };

      let accountId: number;
      if (existing.length > 0) {
        const updated = await directus.request(updateItem('Social_Accounts', existing[0].id, accountData)) as any;
        accountId = updated.id;
      } else {
        const created = await directus.request(createItem('Social_Accounts', accountData)) as any;
        accountId = created.id;
      }

      logger.info(`LinkedIn account opgeslagen voor bedrijf ${bedrijfId}, account #${accountId}, expires ${expiresAt.toISOString()}`);

      return res.send(`
        <!DOCTYPE html>
        <html><head><title>LinkedIn verbonden</title>
        <style>body{font-family:-apple-system,sans-serif;max-width:600px;margin:40px auto;padding:20px;background:#1a1f3a;color:#fff;line-height:1.5;}
        h1{color:#00E676;}a{color:#FF6B35;}.box{background:rgba(255,255,255,0.06);padding:18px;border-radius:12px;margin-top:20px;}</style></head>
        <body>
          <h1>✅ LinkedIn verbonden!</h1>
          <p>Account: <b>${tokens.userName || 'Onbekend'}</b></p>
          <p>Bedrijf: <b>${bedrijf?.title || '?'}</b></p>
          <p>Token verloopt: ${expiresAt.toLocaleString('nl-NL')}</p>
          <div class="box">
            Sla deze sub op voor admin reference: <code>${tokens.userId || '(geen)'}</code><br>
            Account ID in Directus: <code>${accountId}</code>
          </div>
          <p style="margin-top:24px"><a href="https://api.ipaudio.nl/dashboard">→ Naar dashboard</a></p>
        </body></html>
      `);
    }

    res.json({
      success: true,
      platform,
      message: 'OAuth successful. Save these tokens to your Social Account in Directus.',
      userId: tokens.userId,
      expiresIn: tokens.expiresIn,
    });
  } catch (error: any) {
    logger.error(`OAuth callback error (${platform}):`, error?.response?.data || error);
    res.status(500).send(`<h1>OAuth Error</h1><p>${error?.message || 'Unknown error'}</p>`);
  }
});

// ============================================
// Startup
// ============================================

async function start(): Promise<void> {
  logger.info('ÃÂ°ÃÂÃÂÃÂ Social Engine starting...');
  logger.info(`Environment: ${env.NODE_ENV}`);
  logger.info(`Directus: ${env.DIRECTUS_URL}`);

  // Clean stale jobs from queues to prevent duplicates after redeploy
  try {
    const { queues } = await import('./scheduler/queues');
    for (const { name, queue } of queues) {
      const waiting = await queue.getWaiting();
      const delayed = await queue.getDelayed();
      const staleJobs = [...waiting, ...delayed];
      if (staleJobs.length > 0) {
        for (const job of staleJobs) {
          await job.remove();
        }
        logger.info(`Cleaned ${staleJobs.length} stale jobs from queue [${name}]`);
      }
    }
  } catch (error) {
    logger.warn('Failed to clean stale queue jobs:', error);
  }

  // Import workers to register them
  await import('./scheduler/workers');

  // Start cron jobs
  (() => { try { startCronJobs(); } catch(e) { logger.warn("Cron jobs failed to start - Redis may not be available:", e); } })();

  // Belbot: luisteren naar de Asterisk-app, anders hoort de gebelde alleen stilte
  (() => { try { startBelbotStasis(); } catch (e) { logger.warn('Belbot-Stasis niet gestart:', e); } })();

  // Start Express server
  const port = parseInt(env.PORT);
  app.listen(port, '0.0.0.0', () => {
    logger.info(`ÃÂ°ÃÂÃÂÃÂ API server listening on port ${port}`);
    logger.info('ÃÂ¢ÃÂÃÂ Social Engine fully operational!');
  });
}

// ============================================
// Graceful Shutdown
// ============================================

async function shutdown(signal: string): Promise<void> {
  logger.info(`${signal} received. Starting graceful shutdown...`);

  stopCronJobs();
  stopBelbotStasis();
  await shutdownWorkers();
  await redis.quit();

  logger.info('Shutdown complete. Goodbye!');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
  process.exit(1);
});

// Start the engine!
start().catch((error) => {
  logger.error('Fatal startup error:', error);
  process.exit(1);
});
