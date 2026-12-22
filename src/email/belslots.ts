// Belmomenten voor nieuwe leads: Nederlandse tijd, alleen op werkdagen.

const ZONE = 'Europe/Amsterdam';
const DAG = 24 * 60 * 60 * 1000;

/** Kalenderdatum in Nederland, als UTC-middernacht zodat rekenen met dagen veilig is. */
function nlDatum(moment: Date): Date {
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(moment);
  return new Date(`${iso}T00:00:00Z`);
}

function paaszondag(jaar: number): Date {
  const a = jaar % 19, b = Math.floor(jaar / 100), c = jaar % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return new Date(Date.UTC(jaar, Math.floor(n / 31) - 1, (n % 31) + 1));
}

function isWerkdag(datum: Date): boolean {
  const dag = datum.getUTCDay();
  if (dag === 0 || dag === 6) return false;
  const jaar = datum.getUTCFullYear();
  const koningsdag = new Date(Date.UTC(jaar, 3, 27)).getUTCDay() === 0 ? '04-26' : '04-27';
  if (['01-01', koningsdag, '12-25', '12-26'].includes(datum.toISOString().slice(5, 10))) return false;
  // Tweede paasdag, Hemelvaart, tweede pinksterdag
  const naPasen = Math.round((datum.getTime() - paaszondag(jaar).getTime()) / DAG);
  return ![1, 39, 50].includes(naPasen);
}

function volgendeWerkdag(datum: Date): Date {
  let d = new Date(datum.getTime() + DAG);
  while (!isWerkdag(d)) d = new Date(d.getTime() + DAG);
  return d;
}

/** Zet een Nederlandse kloktijd op die datum om naar het echte moment (zomer- en wintertijd). */
function opUur(datum: Date, uur: number): Date {
  const gok = new Date(datum.getTime() + uur * 60 * 60 * 1000);
  const nlUur = Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', hourCycle: 'h23' }).format(gok));
  return new Date(gok.getTime() - (nlUur - uur) * 60 * 60 * 1000);
}

export interface Belslot {
  start: Date;
  end: Date;
  label: string;
}

function slot(datum: Date, uur: number): Belslot {
  const start = opUur(datum, uur);
  const dag = new Intl.DateTimeFormat('nl-NL', { timeZone: ZONE, weekday: 'long', day: 'numeric', month: 'long' }).format(start);
  return { start, end: new Date(start.getTime() + 15 * 60 * 1000), label: `${dag} ${uur}:00` };
}

/**
 * Eerste poging altijd binnen 24 uur op werkdagen, want dat beloven we in de mail.
 * Komt de lead op een werkdag voor 10:00 binnen, dan dezelfde dag om 14:00. Anders de volgende werkdag om 10:00.
 */
export function belslots(nu: Date = new Date()): [Belslot, Belslot] {
  const vandaag = nlDatum(nu);
  if (isWerkdag(vandaag) && nu < opUur(vandaag, 10)) {
    return [slot(vandaag, 14), slot(volgendeWerkdag(vandaag), 10)];
  }
  const eerste = volgendeWerkdag(vandaag);
  return [slot(eerste, 10), slot(volgendeWerkdag(eerste), 14)];
}
