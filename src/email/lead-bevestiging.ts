import type { Lead } from '../config/directus';

// Teksten en opmaak van de bevestigingsmail aan de aanvrager zelf (u-vorm, net als de site).

interface Mail {
  subject: string;
  html: string;
}

const LOGO = 'https://ipvoicegroup.com/wp-content/uploads/2019/11/Logo_ip-voice-group_white-1400x305.png';
const CHECK_PDF = 'https://ipvoicegroup.com/wp-content/uploads/2026/04/AI-Readiness-Check-2026.pdf';

export function isNieuwsbrief(lead: Lead): boolean {
  return /newsletter|nieuwsbrief/i.test(lead.bron || '');
}

// Alleen de landingspagina /intermedia-elevate-ai/ biedt de AI-Readiness Check aan.
function isReadinessCheck(lead: Lead): boolean {
  return (lead.bron_url || '').includes('intermedia-elevate');
}

export function veilig(tekst: string): string {
  return tekst.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function aanhef(naam: string): string {
  return `Beste ${veilig((naam || '').trim())},`;
}

const alinea = (tekst: string) => `<p style="margin:0 0 18px;font-size:16px;line-height:1.6;color:#4f6571;">${tekst}</p>`;

const knop = (url: string, tekst: string) => `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 26px;"><tr>
<td bgcolor="#16b3f0" style="border-radius:999px;"><a href="${url}" style="display:inline-block;padding:14px 28px;font-family:Montserrat,Arial,sans-serif;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;">${tekst}</a></td>
</tr></table>`;

const stappen = (regels: string[]) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#eef8fd" style="margin:4px 0 26px;border-radius:12px;"><tr><td style="padding:22px 24px 8px;">
<p style="margin:0 0 14px;font-size:16px;font-weight:700;color:#12333f;">Zo gaat het verder</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0">${regels.map((r, i) => `
<tr><td valign="top" width="30" style="padding:0 0 14px;font-size:16px;line-height:1.5;font-weight:700;color:#16b3f0;">${i + 1}</td>
<td valign="top" style="padding:0 0 14px;font-size:16px;line-height:1.5;color:#12333f;">${r}</td></tr>`).join('')}
</table></td></tr></table>`;

// Tabellen en inline stijl: Outlook begrijpt niets anders. Wit logo op donker blijft ook in donkere modus leesbaar.
function kader(titel: string, voorproef: string, inhoud: string): string {
  return `<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titel}</title></head>
<body style="margin:0;padding:0;background:#f3f7f9;">
<div style="display:none;max-height:0;overflow:hidden;">${voorproef}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f7f9"><tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;font-family:Montserrat,Arial,sans-serif;">
<tr><td bgcolor="#0f2c38" style="padding:28px 36px;border-radius:14px 14px 0 0;border-bottom:4px solid #16b3f0;">
<a href="https://ipvoicegroup.com/"><img src="${LOGO}" width="220" alt="IP Voice Group" style="display:block;width:220px;max-width:100%;height:auto;border:0;color:#ffffff;font-size:22px;font-weight:700;"></a></td></tr>
<tr><td bgcolor="#ffffff" style="padding:36px 36px 18px;">
<h1 style="margin:0 0 20px;font-size:26px;line-height:1.25;font-weight:800;color:#12333f;">${titel}</h1>
${inhoud}
${alinea('Met vriendelijke groet,<br><strong style="color:#12333f;">Team IP Voice Group</strong>')}
</td></tr>
<tr><td bgcolor="#ffffff" style="padding:18px 36px 26px;border-top:1px solid #dbe7ed;border-radius:0 0 14px 14px;font-size:13px;line-height:1.7;color:#5f7681;">
IP Voice Group &nbsp;|&nbsp; <a href="tel:+31880405858" style="color:#12333f;text-decoration:none;">088 040 58 58</a> &nbsp;|&nbsp; <a href="https://ipvoicegroup.com/" style="color:#12333f;text-decoration:none;">ipvoicegroup.com</a><br>ISO 27001 gecertificeerd</td></tr>
</table></td></tr></table></body></html>`;
}

export function nieuwsbriefBevestiging(): Mail {
  return {
    subject: 'Bedankt voor uw aanmelding',
    html: kader('Bedankt voor uw aanmelding', 'U ontvangt voortaan onze nieuwsbrief.',
      alinea('U staat op de lijst voor de nieuwsbrief van IP Voice Group. U hoeft verder niets te doen.')
      + alinea('Toch liever niet? Antwoord op deze mail, dan halen wij u eraf.')),
  };
}

export function leadBevestiging(lead: Lead): Mail {
  const belStappen = lead.telefoon
    ? ['Wij bellen u binnen 24 uur, op werkdagen.', 'Lukt bellen niet? Dan sturen wij u een mail.']
    : ['Wij sturen u binnen 24 uur een mail, op werkdagen.'];
  const bellen = alinea('Liever meteen iemand spreken?') + knop('tel:+31880405858', 'Bel 088 040 58 58');

  if (isReadinessCheck(lead)) {
    return {
      subject: 'Uw AI-Readiness Check',
      html: kader('Uw AI-Readiness Check', 'Download de check. Wij nemen de resultaten graag met u door.',
        alinea(aanhef(lead.naam))
        + alinea('Bedankt voor het invullen van de AI-Readiness Check. U kunt hem hieronder downloaden.')
        + knop(CHECK_PDF, 'Download de check (PDF)')
        + stappen([...belStappen, 'In 10 minuten laten wij zien waar uw communicatie nu staat, wat AI voor u kan betekenen en of Intermedia Elevate bij u past. Past het niet, dan zeggen wij dat ook.'])
        + alinea('Liever meteen iemand spreken? Bel <a href="tel:+31880405858" style="color:#12333f;font-weight:700;">088 040 58 58</a>.')),
    };
  }
  return {
    subject: 'Bedankt voor uw aanvraag',
    html: kader('Bedankt voor uw aanvraag', 'Uw aanvraag is goed ontvangen. Wij nemen binnen 24 uur contact met u op, op werkdagen.',
      alinea(aanhef(lead.naam)) + alinea('Uw aanvraag is goed bij ons binnengekomen.') + stappen(belStappen) + bellen),
  };
}
