import type { Lead } from '../config/directus';

// Teksten van de bevestigingsmail aan de aanvrager zelf.

interface Mail {
  subject: string;
  html: string;
}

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

function voornaam(naam: string): string {
  return veilig((naam || '').trim().split(/\s+/)[0] || '');
}

function kader(titel: string, inhoud: string): string {
  return `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
            <div style="background: #0f2c38; padding: 32px; border-radius: 12px 12px 0 0; text-align: center;">
              <h1 style="color: #fff; margin: 0; font-size: 22px;">${titel}</h1>
            </div>
            <div style="padding: 32px; background: #fff; border: 1px solid #eee; border-top: none; border-radius: 0 0 12px 12px;">
              ${inhoud}
              <p>Groet,</p>
              <p><strong>Luke Breuer</strong><br>IP Voice Group</p>
            </div>
          </div>`;
}

export function nieuwsbriefBevestiging(): Mail {
  return {
    subject: 'Bedankt, je staat op de lijst',
    html: kader('Bedankt, je staat op de lijst', `
              <p>Hoi,</p>
              <p>Je bent aangemeld voor de nieuwsbrief van IP Voice Group. Je hoeft verder niets te doen.</p>
              <p>Toch liever niet? Antwoord op deze mail, dan halen we je eraf.</p>`),
  };
}

export function leadBevestiging(lead: Lead): Mail {
  if (isReadinessCheck(lead)) return readinessBevestiging(lead);
  const vervolg = lead.telefoon
    ? 'We bellen je binnen 48 uur om je vraag door te nemen.'
    : 'We nemen binnen 48 uur contact met je op om je vraag door te nemen.';
  return {
    subject: 'Bedankt voor je aanvraag',
    html: kader('Bedankt voor je aanvraag', `
              <p>Hoi ${voornaam(lead.naam)},</p>
              <p>Je aanvraag is goed binnengekomen. ${vervolg}</p>
              <p>Liever meteen iemand spreken? Bel <a href="tel:0880405858" style="color: #12333f; font-weight: 700;">088 040 58 58</a>.</p>`),
  };
}

function readinessBevestiging(lead: Lead): Mail {
  return {
    subject: `Bedankt voor je aanvraag — IP Voice Group`,
    html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
            <div style="background: linear-gradient(135deg, #003366, #004a80); padding: 32px; border-radius: 12px 12px 0 0; text-align: center;">
              <h1 style="color: #fff; margin: 0; font-size: 22px;">Bedankt voor je interesse!</h1>
            </div>
            <div style="padding: 32px; background: #fff; border: 1px solid #eee; border-top: none; border-radius: 0 0 12px 12px;">
              <p>Hoi ${voornaam(lead.naam)},</p>
              <p>Leuk dat je de AI-Readiness Check hebt ingevuld! Ik heb je gegevens ontvangen en ga er persoonlijk mee aan de slag.</p>
              <p><strong>Wat gebeurt er nu?</strong></p>
              <p>Hier is alvast je <strong>AI-Readiness Check</strong>:</p>
              <p style="text-align: center; margin: 20px 0;">
                <a href="https://ipvoicegroup.com/wp-content/uploads/2026/04/AI-Readiness-Check-2026.pdf" style="background: #003366; color: #fff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: 700; display: inline-block;">
                  📋 Download de AI-Readiness Check (PDF)
                </a>
              </p>
              <p>📞 Ik bel je binnen 48 uur om de resultaten persoonlijk door te nemen — kort, eerlijk en zonder verkooppraatjes.</p>
              <p>In dat gesprek laat ik je in 10 minuten zien:</p>
              <ul style="color: #555; line-height: 1.8;">
                <li>Waar jouw communicatie nu staat</li>
                <li>Wat AI concreet voor jouw situatie kan betekenen</li>
                <li>Of Intermedia Elevate een goede match is (en als het dat niet is, zeg ik dat ook)</li>
              </ul>
              <p>Kan je niet wachten? Bel me gerust:</p>
              <p style="text-align: center; margin: 24px 0;">
                <a href="tel:0880405858" style="background: #16b3f0; color: #fff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: 700; display: inline-block;">
                  📞 088 040 58 58
                </a>
              </p>
              <p>Groet,</p>
              <p><strong>Luke Breuer</strong><br>
              IP Voice Group<br>
              <span style="color: #888;">ISO 27001 gecertificeerd | Intermedia Elevate Partner</span></p>
            </div>
          </div>
        `,
  };
}
