import { Resend } from 'resend';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import { Bedrijf, Post, Lead, directus } from '../config/directus';
import { createItem } from '@directus/sdk';
import { belslots } from './belslots';
import { isNieuwsbrief, leadBevestiging, nieuwsbriefBevestiging, veilig } from './lead-bevestiging';

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
const FROM_EMAIL = env.RESEND_FROM_EMAIL || 'Luke Breuer <luke@ipvoicegroup.com>';
// Mail aan aanvragers: zelfde adres, maar uit naam van het bedrijf.
const KLANT_FROM = `IP Voice Group <${FROM_EMAIL.match(/<([^>]+)>/)?.[1] || FROM_EMAIL}>`;

async function logLeadActivity(leadId: number, type: string, description: string, status: string = 'completed', scheduledAt?: string) {
  try {
    await directus.request(createItem('Lead_Activity', {
      lead_id: leadId,
      type,
      description,
      status,
      scheduled_at: scheduledAt || null,
      completed_at: status === 'completed' ? new Date().toISOString() : null,
    }));
  } catch (e) {
    logger.warn(`Failed to log lead activity: ${type}`, e);
  }
}

function getRecipient(bedrijf?: Bedrijf): string[] {
  const email = bedrijf?.notification_email || env.ADMIN_EMAIL || 'sales@ipvoicegroup.nl';
  return [email];
}

interface Adviseur {
  naam: string;
  email: string;
}
const TAREK: Adviseur = { naam: 'Tarek', email: 'tarek@ipvoicegroup.nl' };
const LUKE: Adviseur = { naam: 'Luke', email: 'luke@ipvoicegroup.nl' };

// Tarek is Sales: hij belt alle leads en de beltaak staat op zijn naam.
// Bij de Voice AI-productpagina's krijgt Luke de mails ook (keuze Luke, 22-12-2026).
// Een expliciete ?adv=luke|tarek in de bron_url gaat voor.
const LUKE_BRONNEN = ['voice-ai', 'digitale-agent', 'digitale-receptionist'];

function getAdviseurs(lead: Lead): { beller: Adviseur; mailNaar: Adviseur[] } {
  let adv = '';
  try {
    adv = (new URL(lead.bron_url || 'https://x.com').searchParams.get('adv') || '').toLowerCase();
  } catch {}
  if (adv === 'luke') return { beller: LUKE, mailNaar: [LUKE] };
  if (adv === 'tarek') return { beller: TAREK, mailNaar: [TAREK] };
  const bron = (lead.bron || '').toLowerCase();
  if (LUKE_BRONNEN.some((k) => bron.includes(k))) return { beller: TAREK, mailNaar: [TAREK, LUKE] };
  return { beller: TAREK, mailNaar: [TAREK] };
}

// ============================================
// Email Notifications
// ============================================

export async function sendPostReadyForReview(post: Post, bedrijf: Bedrijf): Promise<void> {
  if (!resend) {
    logger.warn('Email not configured, skipping notification');
    return;
  }

  const to = getRecipient(bedrijf);
  if (to.length === 0) return;

  await resend.emails.send({
    from: FROM_EMAIL,
    to,
    subject: `[${bedrijf.title}] Nieuwe post klaar voor review`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a2e;">Nieuwe post klaar voor review</h2>
        <p><strong>Bedrijf:</strong> ${bedrijf.title}</p>
        <p><strong>Titel:</strong> ${post.title}</p>
        <p><strong>AI Confidence:</strong> ${Math.round((post.ai_confidence_score || 0) * 100)}%</p>
        <div style="background: #f5f5f5; padding: 16px; border-radius: 8px; margin: 16px 0;">
          <p style="white-space: pre-wrap;">${post.caption}</p>
        </div>
        <p>
          <a href="${env.DIRECTUS_URL}/admin/content/Posts/${post.id}"
             style="background: #1a1a2e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Review in Directus
          </a>
        </p>
      </div>
    `,
  });

  logger.info(`Review notification sent for post ${post.id}`);
}

export async function sendNewLeadNotification(lead: Lead, bedrijf: Bedrijf): Promise<void> {
  if (!resend) return;

  // Nieuwsbrief is geen verkooplead: alleen een bevestiging, geen melding, beltaak of belafspraken.
  if (isNieuwsbrief(lead)) {
    if (!lead.email) return;
    const { error } = await resend.emails.send({ from: KLANT_FROM, to: [lead.email], replyTo: getRecipient(bedrijf)[0], ...nieuwsbriefBevestiging() });
    if (error) {
      logger.warn(`Failed to send newsletter confirmation for lead ${lead.id}:`, error);
      return;
    }
    logger.info(`Newsletter confirmation sent for lead ${lead.id}`);
    await logLeadActivity(lead.id, 'confirmation_sent', `Nieuwsbriefbevestiging verstuurd naar ${lead.email}`);
    return;
  }

  const to = getRecipient(bedrijf);
  if (to.length === 0) return;

  // Antwoorden van de klant horen bij Sales, niet bij een persoon.
  const antwoordAdres = to[0];
  const [slot1, slot2] = belslots();

  // Sales@ blijft altijd via getRecipient, de adviseur(s) komen erbij.
  const { beller, mailNaar } = getAdviseurs(lead);
  for (const { email } of mailNaar) {
    if (!to.some((e) => e.toLowerCase() === email.toLowerCase())) to.push(email);
  }
  logger.info(`Lead ${lead.id} notificatie naar: ${to.join(', ')} (bron: ${lead.bron})`);

  const tempColors: Record<string, string> = {
    hot: '#e74c3c',
    warm: '#f39c12',
    cold: '#3498db',
  };

  const tempColor = tempColors[lead.lead_temperature] || '#95a5a6';

  // Parse check answers from bron_url query params
  let checkAnswers = '';
  try {
    const url = new URL(lead.bron_url || 'https://x.com');
    const werkplekken = url.searchParams.get('werkplekken');
    const teams = url.searchParams.get('teams');
    const ai = url.searchParams.get('ai');
    const campaign = url.searchParams.get('utm_campaign') || lead.utm_campaign || '';
    if (werkplekken || teams || ai) {
      checkAnswers = `
        <tr><td colspan="2" style="padding: 12px 8px 4px; border-bottom: none;"><strong style="color: #16b3f0; font-size: 15px;">📋 AI-Readiness Check Antwoorden</strong></td></tr>
        ${werkplekken ? `<tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Werkplekken:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${werkplekken}</td></tr>` : ''}
        ${teams ? `<tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Microsoft Teams:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${teams === 'ja' ? 'Ja, dagelijks' : teams === 'beetje' ? 'Ja, beperkt' : teams === 'planning' ? 'Op de planning' : 'Nee'}</td></tr>` : ''}
        ${ai ? `<tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>AI-notulering testen:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${ai === 'ja_graag' ? '✅ Ja, graag!' : ai === 'nieuwsgierig' ? '🤔 Nieuwsgierig' : 'Wil meer info'}</td></tr>` : ''}
      `;
    }
  } catch {}

  // Determine campaign/product from UTM or bron_url
  let campaignLabel = 'Onbekend';
  if (lead.bron_url?.includes('intermedia-elevate')) campaignLabel = '🚀 Intermedia Elevate — AI-Readiness Check';
  else if (lead.bron_url?.includes('telecom-scan')) campaignLabel = '📞 Telecom Scan';
  else if (lead.utm_campaign) campaignLabel = lead.utm_campaign;

  await resend.emails.send({
    from: FROM_EMAIL,
    to,
    subject: `🎯 [${bedrijf.title}] Nieuwe ${lead.lead_temperature} lead: ${lead.naam}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: linear-gradient(135deg, #003366, #004a80); padding: 20px 24px; border-radius: 12px 12px 0 0;">
          <h2 style="color: #fff; margin: 0 0 8px;">Nieuwe Lead</h2>
          <div style="display: inline-block; background: ${tempColor}; color: white; padding: 4px 12px; border-radius: 12px; font-size: 14px;">
            ${lead.lead_temperature.toUpperCase()} (Score: ${lead.lead_score})
          </div>
        </div>
        <div style="padding: 24px; background: #fff; border: 1px solid #eee; border-top: none; border-radius: 0 0 12px 12px;">
        <table style="width: 100%; border-collapse: collapse;">
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Campagne:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: 700; color: #16b3f0;">${campaignLabel}</td></tr>
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Naam:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${lead.naam}</td></tr>
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Email:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;"><a href="mailto:${lead.email}" style="color:#16b3f0">${lead.email}</a></td></tr>
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Telefoon:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${lead.telefoon ? `<a href="tel:${lead.telefoon}" style="color:#16b3f0">${lead.telefoon}</a>` : '-'}</td></tr>
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Bedrijf:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${lead.bedrijf_naam || '-'}</td></tr>
          <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Bron:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${lead.bron}</td></tr>
          ${lead.notities ? `<tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><strong>Aanvraag:</strong></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${veilig(lead.notities)}</td></tr>` : ''}
          ${checkAnswers}
        </table>
        <p style="margin-top: 16px;">
          <a href="${env.DIRECTUS_URL}/admin/content/Leads/${lead.id}"
             style="background: #1a1a2e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Bekijk in Directus
          </a>
        </p>
      </div>
    `,
  });

  logger.info(`Lead notification sent for ${lead.naam} (${lead.lead_temperature})`);
  await logLeadActivity(lead.id, 'lead_received', `Nieuwe ${lead.lead_temperature} lead binnengekomen via ${lead.bron}`);

  // Beltaak: uiterlijk op de dag van de tweede poging
  try {
    const deadline = slot2.start.toISOString().split('T')[0];
    await directus.request(createItem('Tasks', {
      title: `📞 Bel ${lead.naam} — ${lead.lead_temperature} lead`,
      description: `Email: ${lead.email}\nTelefoon: ${lead.telefoon || 'niet opgegeven'}\nBedrijf: ${lead.bedrijf_naam || '-'}\n${lead.notities ? `Aanvraag: ${lead.notities}\n` : ''}Bron: ${lead.bron_url || lead.bron}\n\nBelofte: binnen 24 uur bellen (werkdagen). Lukt bellen niet, stuur dan een mail.`,
      bedrijf: lead.bedrijf,
      status: 'open',
      priority: lead.lead_temperature === 'hot' ? 'urgent' : 'high',
      category: 'campaign',
      assigned_to: beller.naam,
      due_date: deadline,
    }));
    logger.info(`Task created: call ${lead.naam} by ${deadline}`);
  } catch (e) {
    logger.warn('Failed to create call task for lead:', e);
  }

  // Send calendar invites — 2 belslots (backup als eerste mist)
  try {
    const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const leadInfo = `Lead: ${lead.naam}\\nEmail: ${lead.email}\\nTelefoon: ${lead.telefoon || '-'}\\nBedrijf: ${lead.bedrijf_naam || '-'}`;

    const makeIcs = (start: Date, end: Date, slot: number) => [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Social Super Server//Lead Follow-up//NL',
      'BEGIN:VEVENT',
      `DTSTART:${fmt(start)}`,
      `DTEND:${fmt(end)}`,
      `SUMMARY:📞 Bel ${lead.naam} — ${lead.lead_temperature} lead`,
      `DESCRIPTION:${leadInfo}\\n\\nPoging ${slot} van 2. Belofte: binnen 24 uur bellen (werkdagen). Lukt bellen niet, stuur dan een mail.`,
      `LOCATION:Telefoon`,
      'STATUS:CONFIRMED',
      `ORGANIZER;CN=${beller.naam}:mailto:${beller.email}`,
      `UID:lead-${lead.id}-slot${slot}-${Date.now()}@ipvoicegroup.com`,
      'BEGIN:VALARM',
      'TRIGGER:-PT15M',
      'ACTION:DISPLAY',
      `DESCRIPTION:Over 15 min: bel ${lead.naam}`,
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const slug = lead.naam.replace(/\s+/g, '-').toLowerCase();

    await resend.emails.send({
      from: FROM_EMAIL,
      to,
      subject: `📅 Bel ${lead.naam} — 2 afspraken ingepland`,
      html: `<p>Hi ${beller.naam},</p><p>Twee belafspraken voor <strong>${veilig(lead.naam)}</strong>:</p><ul><li>📞 <strong>${slot1.label}</strong> (eerste poging)</li><li>📞 <strong>${slot2.label}</strong> (backup)</li></ul><p>${lead.telefoon ? `Direct bellen: <a href="tel:${lead.telefoon}">${lead.telefoon}</a>` : `Email: ${lead.email}`}</p><p>Open de bijlagen om ze in je agenda te zetten.</p>`,
      attachments: [
        { filename: `bel-${slug}-poging1.ics`, content: Buffer.from(makeIcs(slot1.start, slot1.end, 1)).toString('base64'), contentType: 'text/calendar' },
        { filename: `bel-${slug}-poging2.ics`, content: Buffer.from(makeIcs(slot2.start, slot2.end, 2)).toString('base64'), contentType: 'text/calendar' },
      ],
    });
    logger.info(`Calendar invites (2 slots) sent for lead ${lead.naam}`);
  } catch (e) {
    logger.warn('Failed to send calendar invites:', e);
  }
  await logLeadActivity(lead.id, 'admin_notified', `Notificatie verstuurd naar ${to.join(', ')}`);

  // Schedule follow-up emails
  const day3 = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const day7 = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  await logLeadActivity(lead.id, 'followup_day3', 'Opvolgmail dag 3: tip + waarde', 'scheduled', day3);
  await logLeadActivity(lead.id, 'followup_day7', 'Opvolgmail dag 7: gesprek plannen?', 'scheduled', day7);

  // Send confirmation email to the lead themselves
  if (lead.email) {
    try {
      await resend.emails.send({
        from: KLANT_FROM,
        to: [lead.email],
        replyTo: antwoordAdres,
        ...leadBevestiging(lead),
      });
      logger.info(`Lead confirmation email sent to ${lead.email}`);
      await logLeadActivity(lead.id, 'confirmation_sent', `Bevestigingsmail verstuurd naar ${lead.email}`);
    } catch (error) {
      logger.warn(`Failed to send lead confirmation to ${lead.email}:`, error);
    }
  }
}

export async function sendWeeklyDigest(
  bedrijfTitle: string,
  stats: { posts: number; leads: number; engagement: number; topPost: string }
): Promise<void> {
  if (!resend) return;

  const to = getRecipient();
  if (to.length === 0) return;

  await resend.emails.send({
    from: FROM_EMAIL,
    to,
    subject: `[${bedrijfTitle}] Wekelijkse samenvatting`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a2e;">Wekelijkse Samenvatting - ${bedrijfTitle}</h2>
        <div style="display: flex; gap: 16px; margin: 24px 0;">
          <div style="flex: 1; background: #e8f4f8; padding: 16px; border-radius: 8px; text-align: center;">
            <div style="font-size: 32px; font-weight: bold; color: #1a1a2e;">${stats.posts}</div>
            <div style="color: #666;">Posts gepubliceerd</div>
          </div>
          <div style="flex: 1; background: #e8f8e8; padding: 16px; border-radius: 8px; text-align: center;">
            <div style="font-size: 32px; font-weight: bold; color: #1a1a2e;">${stats.leads}</div>
            <div style="color: #666;">Nieuwe leads</div>
          </div>
          <div style="flex: 1; background: #f8e8f4; padding: 16px; border-radius: 8px; text-align: center;">
            <div style="font-size: 32px; font-weight: bold; color: #1a1a2e;">${stats.engagement}</div>
            <div style="color: #666;">Engagement</div>
          </div>
        </div>
        ${stats.topPost ? `<p><strong>Top post:</strong> ${stats.topPost}</p>` : ''}
        <p>
          <a href="${env.DIRECTUS_URL}/admin/insights"
             style="background: #1a1a2e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Bekijk Dashboard
          </a>
        </p>
      </div>
    `,
  });

  logger.info(`Weekly digest sent for ${bedrijfTitle}`);
}

logger.info('✅ Email Notifications initialized');
