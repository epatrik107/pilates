// A főoldali közlemény (F1) Firebase nélküli része: az érvényesség, a helyi
// tároló és a kirajzolás. A főoldal ezzel már a Firebase betöltése előtt ki
// tudja tenni a legutóbb látott közleményt, így a friss adat megérkezésekor
// nem ugrik az órarend. Az adat a settings/announcement dokumentumban van:
// { text (legfeljebb 140 karakter), until: 'ÉÉÉÉ-HH-NN' vagy '', updatedAt }.
// Node-ban is futtatható (DOM csak a renderNotice-ban kell).

export const NOTICE_KEY = 'bs-home-notice';
export const NOTICE_MAX = 140;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad2 = (n) => String(n).padStart(2, '0');

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

// Létező naptári nap-e (a 2026-02-31 nem az).
function isRealDate(ymd) {
  if (typeof ymd !== 'string' || !DATE_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// A mai nap Budapesten, ÉÉÉÉ-HH-NN alakban: a közlemény a stúdió napja
// szerint jár le, nem a vendég készülékének időzónája szerint. Ha a böngésző
// nem ismeri az időzónát, a készülék napja a tartalék.
export function budapestToday(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    const get = (type) => parts.find(p => p.type === type)?.value;
    const ymd = `${get('year')}-${get('month')}-${get('day')}`;
    if (DATE_RE.test(ymd)) return ymd;
  } catch { /* tartalék: a készülék napja */ }
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

// Naptári nap eltolása (ÉÉÉÉ-HH-NN), időzónától függetlenül.
export function addDaysYMD(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

// A szöveg egy sorban, szélein levágva, a szóközök és sortörések egy szóközzé.
export function cleanNoticeText(raw) {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

// Bármilyen bemenetből (kiszolgáló, helyi tároló) szabályos közlemény:
// { text, until }. Hibás mezőből üres érték lesz, a túl hosszú szöveg 140
// karakternél végződik. null: a bemenet nem objektum. Az index.html rövid,
// festés előtti szkriptje ugyanezt a szabályt követi: ha itt változik, ott is.
export function normalizeNotice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    text: cleanNoticeText(raw.text).slice(0, NOTICE_MAX),
    until: typeof raw.until === 'string' && DATE_RE.test(raw.until) ? raw.until : ''
  };
}

// Lejárt: van záró nap, és az már elmúlt. A záró napon még látszik.
export function isNoticeExpired(notice, today = budapestToday()) {
  return !!notice?.until && notice.until < today;
}

// A főoldalon most látható szöveg; üres, ha nincs közlemény vagy lejárt.
export function visibleNoticeText(notice, today = budapestToday()) {
  const n = normalizeNotice(notice);
  return n && n.text && !isNoticeExpired(n, today) ? n.text : '';
}

// ── Helyi tároló ────────────────────────────────────────────
// Hibás, sérült vagy tiltott tároló soha nem dob hibát: null jön vissza.
export function readStoredNotice(storage = defaultStorage()) {
  try {
    return normalizeNotice(JSON.parse(storage.getItem(NOTICE_KEY)));
  } catch { return null; }
}

// Üres szövegű (levett) közleménynél a kulcs törlődik.
export function writeStoredNotice(notice, storage = defaultStorage()) {
  try {
    const n = normalizeNotice(notice);
    if (n && n.text) storage.setItem(NOTICE_KEY, JSON.stringify(n));
    else storage.removeItem(NOTICE_KEY);
  } catch { /* tiltott vagy betelt tároló */ }
}

// ── Kirajzolás ──────────────────────────────────────────────
// Csak textContent: a szöveg soha nem kerül HTML-ként az oldalra. Csak azt
// írja át, ami változott. Eredménye a kitett szöveg (üres, ha rejtve maradt).
export function renderNotice(el, notice, today = budapestToday()) {
  if (!el) return '';
  const text = visibleNoticeText(notice, today);
  if (el.textContent !== text) el.textContent = text;
  if (el.hidden !== !text) el.hidden = !text;
  return text;
}

// „dec. 27." alakú rövid dátum az admin állapotsorához.
export function formatNoticeDay(ymd) {
  if (!isRealDate(ymd)) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('hu-HU', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
