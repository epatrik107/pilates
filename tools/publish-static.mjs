#!/usr/bin/env node
// A keresőknek szóló statikus árlista frissítése az admin adataiból.
//
// Az admin az árakat a settings/pricing dokumentumban szerkeszti, a böngésző
// ezt élőben mutatja. A Google viszont a statikus HTML-t olvassa, ezért ez a
// szkript az élő adatból újraírja:
//   - a prices.html jelölők közti részét (AUTO:pricing START / END),
//   - az index.html "priceRange" mezőjét,
//   - a sitemap.xml megfelelő lastmod dátumait.
// Más fájlhoz nem nyúl. Függősége nincs, Node 22 kell hozzá.
//
// Használat:
//   node tools/publish-static.mjs --dry-run                 élő adat, írás nélkül
//   node tools/publish-static.mjs --write                   élő adat, fájlok írása
//   node tools/publish-static.mjs --input adat.json --dry-run   helyi adat (teszt)
// Élő adathoz az APPCHECK_DEBUG_TOKEN környezeti változó kell. A szkript az
// adatbázist csak olvassa.

import { readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { priceCard, renderPricingCards, squash, PRICING_LIMITS } from '../js/price-render.js';

export const ALLOWED_FILES = Object.freeze(['prices.html', 'index.html', 'sitemap.xml']);
export const MARKER_START = '<!-- AUTO:pricing START: generált rész, kézzel ne szerkeszd (tools/publish-static.mjs) -->';
export const MARKER_END = '<!-- AUTO:pricing END -->';
export const LIMITS = PRICING_LIMITS; // közös az admin űrlappal: js/price-render.js
export const TOKEN_ENV = 'APPCHECK_DEBUG_TOKEN';

const SITE_ORIGIN = 'https://balance-studio.hu';
const REFERER = `${SITE_ORIGIN}/`;
const SITEMAP_LOC = Object.freeze({ 'prices.html': `${SITE_ORIGIN}/prices.html`, 'index.html': `${SITE_ORIGIN}/` });
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_DELAYS_MS = [1000, 3000];

// Olyan hiba, aminek a szövege biztosan kiírható (nincs benne token).
export class PublishError extends Error {}

// ── Kapcsolók ────────────────────────────────────────────────
export function parseArgs(argv) {
  const opts = { input: null, dryRun: false, write: false, root: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--write') opts.write = true;
    else if (arg === '--input' || arg === '--root') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new PublishError(`A(z) ${arg} kapcsoló után elérési út kell.`);
      opts[arg.slice(2)] = value;
    } else throw new PublishError('Ismeretlen kapcsoló. Használható: --input fájl.json, --dry-run, --write.');
  }
  if (opts.dryRun && opts.write) throw new PublishError('A --dry-run és a --write együtt nem adható meg.');
  if (!opts.dryRun && !opts.write) throw new PublishError('Add meg, hogy --dry-run (csak próba) vagy --write (fájlok írása).');
  return opts;
}

// ── Projektazonosítók a js/firebase-config.js szövegéből ─────
// Szövegként olvassuk: importálva a Firebase SDK-t is betöltené.
export function readFirebaseConfig(source) {
  const block = /const firebaseConfig = \{([\s\S]*?)\};/.exec(source);
  if (!block) throw new PublishError('A js/firebase-config.js-ben nincs firebaseConfig.');
  const pick = (key) => new RegExp(`\\b${key}:\\s*"([^"\\n]*)"`).exec(block[1])?.[1] ?? '';
  const config = { apiKey: pick('apiKey'), projectId: pick('projectId'), appId: pick('appId') };
  const number = /^\d+:(\d{6,20}):web:[0-9a-f]{8,40}$/.exec(config.appId)?.[1];
  if (!/^[A-Za-z0-9_-]{20,60}$/.test(config.apiKey) || !/^[a-z][a-z0-9-]{4,29}$/.test(config.projectId) || !number) {
    throw new PublishError('A js/firebase-config.js projektazonosítói nem olvashatók.');
  }
  return { ...config, projectNumber: number };
}

// ── Firestore REST dekóder ───────────────────────────────────
export function decodeValue(value) {
  if (value === null || typeof value !== 'object') throw new PublishError('Ismeretlen Firestore érték.');
  if ('stringValue' in value) return String(value.stringValue);
  if ('booleanValue' in value) return value.booleanValue === true;
  if ('nullValue' in value) return null;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return String(value.timestampValue);
  if ('arrayValue' in value) return (value.arrayValue?.values ?? []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue?.fields);
  throw new PublishError('Ismeretlen Firestore értéktípus.');
}

export function decodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields ?? {})) out[key] = decodeValue(value);
  return out;
}

// Az --input fájl lehet { items: [...] }, puszta tömb, vagy egy Firestore REST dokumentum.
export function itemsFromInput(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && data.fields) return decodeFields(data.fields).items ?? [];
  if (data && typeof data === 'object' && (data.items === undefined || Array.isArray(data.items))) return data.items ?? [];
  throw new PublishError('Az --input fájlban { "items": [...] } alakú adat kell.');
}

// ── Ellenőrzés ───────────────────────────────────────────────
// Hibánál kivétel: ilyenkor semmi nem íródik. A hibaüzenetbe az admin szövege
// nem kerül, csak a tétel sorszáma és a mező neve.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const TEXT_FIELDS = [['title', true], ['price', true], ['unit', false], ['description', false]];

export function validateItems(items) {
  if (!Array.isArray(items)) throw new PublishError('Az árlista (items) nem lista.');
  if (items.length > LIMITS.items) throw new PublishError(`Túl sok tétel: ${items.length}, legfeljebb ${LIMITS.items} lehet.`);
  return items.map((item, index) => {
    const where = `${index + 1}. tétel`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new PublishError(`${where}: nem objektum.`);
    const clean = {};
    for (const [field, required] of TEXT_FIELDS) {
      const value = item[field] ?? '';
      if (typeof value !== 'string') throw new PublishError(`${where}: a(z) ${field} mező nem szöveg.`);
      if (required && !value.trim()) throw new PublishError(`${where}: a(z) ${field} mező üres.`);
      const length = [...value].length;
      if (length > LIMITS[field]) throw new PublishError(`${where}: a(z) ${field} mező ${length} karakter, legfeljebb ${LIMITS[field]} lehet.`);
      if (CONTROL_CHARS.test(value) || !value.isWellFormed()) throw new PublishError(`${where}: a(z) ${field} mezőben vezérlőkarakter van.`);
      clean[field] = value;
    }
    const highlighted = item.highlighted ?? false;
    if (typeof highlighted !== 'boolean') throw new PublishError(`${where}: a highlighted mező nem logikai érték.`);
    clean.highlighted = highlighted;
    return clean;
  });
}

// ── A prices.html generált része ─────────────────────────────
// A jelölők közti teljes szöveg. A kártyák ugyanabból a sablonból jönnek,
// mint a böngészőben (js/price-render.js), csak az üres sablonsorok nélkül.
export function renderStaticRegion(items) {
  const cards = items.map((item) => priceCard(item)).join('').replace(/\n *(?=\n)/g, '');
  const inner = `<div class="row g-4">${cards}\n          </div>`;
  // A böngésző ezt a két alakot hasonlítja össze: ha nem egyezne, az oldal
  // betöltéskor villanna.
  if (squash(inner) !== squash(renderPricingCards(items))) throw new PublishError('A statikus és az élő árlista jelölése eltér.');
  // Az escape miatt az admin szövege megjegyzést nem nyithat és nem zárhat.
  if (inner.includes('<!--') || inner.includes('-->')) throw new PublishError('A generált részben megjegyzésjel van.');
  return `\n        <div id="pricing-container">\n          ${inner}\n        </div>\n        `;
}

const START_RE = /<!-- AUTO:pricing START\b[^>]*-->/g;
const END_RE = /<!-- AUTO:pricing END -->/g;

// A jelölők közti rész helye. Pontosan egy pár kell, jó sorrendben.
export function findRegion(html) {
  const starts = [...html.matchAll(START_RE)];
  const ends = [...html.matchAll(END_RE)];
  if (starts.length !== 1 || ends.length !== 1) {
    throw new PublishError(`A prices.html-ben pontosan egy AUTO:pricing jelölőpár kell (START: ${starts.length}, END: ${ends.length}).`);
  }
  const from = starts[0].index + starts[0][0].length;
  const to = ends[0].index;
  if (to < from) throw new PublishError('A prices.html-ben az AUTO:pricing END jelölő a START előtt áll.');
  return { from, to };
}

export function replaceRegion(html, region) {
  const { from, to } = findRegion(html);
  const out = html.slice(0, from) + region + html.slice(to);
  findRegion(out); // írás előtt: az eredményben is pontosan egy pár maradt
  return out;
}

// ── priceRange az index.html-ben ─────────────────────────────
// A priceRange az alkalmi árak sávja: egy óra legolcsóbb és legdrágább ára,
// "min-max Ft" alakban. A bérletek kimaradnak, mert azok több alkalom árát
// adják meg egyben, és félrevezetően megemelnék a sávot.
//
// Bérletnek számít a tétel, ha a címében
//   - "N alkalmas" áll, ahol N legalább 2 (pl. "5 alkalmas bérlet", "10 alkalmas"),
//   - vagy szerepel a "bérlet" szó (pl. "Havi bérlet").
// Minden más alkalmi ár: az "1 alkalom (...)" és a "Magánóra" is.
// Csak a cím számít, az ár, az egység és a leírás nem.
export function isPassTitle(title) {
  if (typeof title !== 'string') return false;
  const text = title.normalize('NFC').toLocaleLowerCase('hu-HU');
  if (text.includes('bérlet')) return true;
  return [...text.matchAll(/(\d+)[\s-]*alkalmas/g)].some((m) => Number(m[1]) >= 2);
}

// Csak a tisztán értelmezhető árakból: "4000 Ft", "25 000 Ft", "25.000 Ft",
// "4000,- Ft", "4000". Minden más (pl. "4000 Ft-tól", "ingyenes") kimarad.
export function parsePrice(text) {
  if (typeof text !== 'string') return null;
  const m = /^(\d{1,3}(?:[ \u00a0\u202f.]\d{3}){1,2}|\d{1,7})(?:,-)?\s*(?:ft|huf|forint)?\.?$/i.exec(text.trim());
  if (!m) return null;
  const value = Number(m[1].replace(/\D/g, ''));
  return value >= 1 ? value : null;
}

// Az alkalmi (nem bérlet) tételek árai. Az unreadable azoknak az alkalmi
// tételeknek az 1-től számolt sorszáma, amelyek ára nem értelmezhető számként:
// ezek kimaradnak, a többiből számolunk.
export function singleVisitPrices(items) {
  const values = [];
  const unreadable = [];
  let passes = 0;
  items.forEach((item, index) => {
    if (isPassTitle(item.title)) { passes++; return; }
    const value = parsePrice(item.price);
    if (value === null) unreadable.push(index + 1);
    else values.push(value);
  });
  return { values, unreadable, passes };
}

// A priceRange szövege az alkalmi árakból, vagy null, ha egy sincs. Csak
// számjegy, kötőjel és a " Ft" kerülhet bele, admin-szöveg soha.
export function computePriceRange(items) {
  const { values } = singleVisitPrices(items);
  if (!values.length) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = min === max ? `${min} Ft` : `${min}-${max} Ft`;
  if (!/^\d+(-\d+)? Ft$/.test(range)) throw new PublishError('A priceRange értéke nem csak számjegy.');
  return range;
}

const PRICE_RANGE_RE = /("priceRange":\s*")([^"\n]*)(")/g;

// Pontosan egy találatnál cserél. Különben a szöveg érintetlen, és figyelmeztetés jön.
export function replacePriceRange(html, range) {
  const count = [...html.matchAll(PRICE_RANGE_RE)].length;
  if (count !== 1) {
    return { html, warning: `Az index.html-ben a "priceRange" mező ${count} helyen szerepel (pontosan 1 kell), ezért nem módosult.` };
  }
  return { html: html.replace(PRICE_RANGE_RE, (_, before, __, after) => before + range + after), warning: null };
}

// ── sitemap.xml ──────────────────────────────────────────────
export function setSitemapLastmod(xml, loc, date) {
  const escaped = loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(<loc>${escaped}</loc>\\s*<lastmod>)\\d{4}-\\d{2}-\\d{2}(</lastmod>)`, 'g');
  const count = [...xml.matchAll(re)].length;
  if (count !== 1) {
    return { xml, warning: `A sitemap.xml-ben a(z) ${loc} bejegyzés lastmod mezője ${count} helyen található (pontosan 1 kell), ezért nem módosult.` };
  }
  return { xml: xml.replace(re, (_, before, after) => before + date + after), warning: null };
}

// A közzététel napja budapesti idő szerint, ÉÉÉÉ-HH-NN alakban.
export function budapestDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ── A teljes terv: mi változna ───────────────────────────────
// Tiszta függvény: a fájlok mostani szövegéből és a tételekből megadja az új
// szövegeket. Ha az adat nem változott, minden fájl bájtra azonos marad.
export function planChanges({ files, items, today }) {
  const warnings = [];
  const outputs = { ...files };
  const clean = validateItems(items);
  findRegion(files['prices.html']); // hibás jelölőknél akkor is szólunk, ha most nincs mit írni
  if (!clean.length) {
    warnings.push('Az árlista üres vagy hiányzik, ezért a statikus árlista változatlan maradt.');
    return { outputs, changed: [], warnings, itemCount: 0, passCount: 0, priceRange: null };
  }

  outputs['prices.html'] = replaceRegion(files['prices.html'], renderStaticRegion(clean));

  const { unreadable, passes } = singleVisitPrices(clean);
  if (unreadable.length) {
    // Csak a sorszám kerül a naplóba, az admin szövege nem.
    warnings.push(`Nem értelmezhető számként az ára, ezért kimaradt a "priceRange" számításából: ${unreadable.map((n) => `${n}.`).join(', ')} tétel.`);
  }
  const priceRange = computePriceRange(clean);
  if (priceRange === null) {
    warnings.push('Nincs számként értelmezhető alkalmi ár, ezért az index.html "priceRange" mezője nem módosult.');
  } else {
    const result = replacePriceRange(files['index.html'], priceRange);
    if (result.warning) warnings.push(result.warning);
    outputs['index.html'] = result.html;
  }

  for (const name of ['prices.html', 'index.html']) {
    if (outputs[name] === files[name]) continue;
    const result = setSitemapLastmod(outputs['sitemap.xml'], SITEMAP_LOC[name], today);
    if (result.warning) warnings.push(result.warning);
    outputs['sitemap.xml'] = result.xml;
  }

  const changed = ALLOWED_FILES.filter((name) => outputs[name] !== files[name]);
  return { outputs, changed, warnings, itemCount: clean.length, passCount: passes, priceRange };
}

// ── Hálózat: App Check debug token csere, majd Firestore olvasás ──
function googleErrorCode(body) {
  // Csak a Google rögzített hibakódjai (pl. PERMISSION_DENIED), szabad szöveg nem.
  try {
    const error = JSON.parse(body)?.error;
    const codes = [error?.status, ...(error?.details ?? []).map((d) => d?.reason)];
    return codes.filter((c) => typeof c === 'string' && /^[A-Z_]{3,60}$/.test(c)).join(', ');
  } catch { return ''; }
}

async function request(label, url, init, { fetchImpl, sleep }) {
  let last = 'nincs válasz';
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
    let response;
    try {
      // Átirányítást nem követünk: a token csak a megadott Google-címre mehet.
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      last = 'hálózati hiba';
      continue;
    }
    if (response.status >= 500 || response.status === 429) {
      last = `HTTP ${response.status}`;
      continue;
    }
    return response;
  }
  throw new PublishError(`${label}: három próbálkozás után sem sikerült (${last}).`);
}

async function failure(label, response) {
  const code = googleErrorCode(await response.text().catch(() => ''));
  return new PublishError(`${label}: HTTP ${response.status}${code ? ` (${code})` : ''}.`);
}

// Visszaad: { found: true, items } vagy { found: false } (a dokumentum nem létezik).
// Az onSecret megkapja a kapott App Check tokent, hogy a napló kitakarhassa.
export async function fetchPricingItems({ config, debugToken, fetchImpl = globalThis.fetch, sleep = defaultSleep, onSecret = () => {} }) {
  const net = { fetchImpl, sleep };
  const exchangeUrl = `https://firebaseappcheck.googleapis.com/v1/projects/${config.projectNumber}/apps/${config.appId}:exchangeDebugToken?key=${config.apiKey}`;
  const exchange = await request('App Check token csere', exchangeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER },
    body: JSON.stringify({ debugToken })
  }, net);
  if (!exchange.ok) throw await failure('App Check token csere', exchange);
  const appCheckToken = (await exchange.json().catch(() => null))?.token;
  if (typeof appCheckToken !== 'string' || !appCheckToken) throw new PublishError('App Check token csere: a válaszban nincs token.');
  onSecret(appCheckToken);

  const docUrl = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents/settings/pricing`;
  const doc = await request('Árlista olvasása', docUrl, {
    method: 'GET',
    headers: { 'X-Firebase-AppCheck': appCheckToken, 'X-Goog-Api-Key': config.apiKey, Referer: REFERER }
  }, net);
  if (doc.status === 404) return { found: false };
  if (!doc.ok) throw await failure('Árlista olvasása', doc);
  const body = await doc.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new PublishError('Árlista olvasása: a válasz nem értelmezhető.');
  const items = decodeFields(body.fields).items;
  return { found: true, items: items ?? [] };
}

const defaultSleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ── Írás: csak az engedélylistán lévő fájlok ─────────────────
export function writeAllowed(root, name, content) {
  if (!ALLOWED_FILES.includes(name)) throw new PublishError('Ez a fájl nincs az engedélylistán, a szkript nem írhatja.');
  const target = join(root, name);
  if (!lstatSync(target).isFile()) throw new PublishError(`A(z) ${name} nem közönséges fájl, a szkript nem írja.`);
  writeFileSync(target, content, 'utf8');
}

// Az eltérés leírása a naplóba. Szöveggel (withText) soronként, előtaggal: ez
// csak helyi futásra való. GitHub Actions alatt szöveg nélkül kell hívni, mert
// a futtató a naplósor bármely pontján felismeri a "##[parancs]" alakot, így
// az admin szövege naplóparancsot indíthatna. Szöveg nélkül csak a változott
// sorok helye és száma jön vissza.
export function describeDiff(before, after, { withText = true, maxLines = 60 } = {}) {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  if (!withText) return [`    a(z) ${head + 1}. sortól: ${a.length - tail - head} sor helyett ${b.length - tail - head} sor`];
  const lines = [
    ...a.slice(head, a.length - tail).map((line) => `    - ${line.trim()}`),
    ...b.slice(head, b.length - tail).map((line) => `    + ${line.trim()}`)
  ];
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `    ... (még ${lines.length - maxLines} sor)`] : lines;
}

// A GitHub Actions futtató kétféle naplóparancsot ismer: a sor elején álló
// "::parancs::" és a sorban bárhol álló "##[parancs]" alakot. Ez mindkettőt
// széttöri, hogy a szöveg csak szöveg maradjon.
export function defuseLogCommands(text) {
  return String(text).replace(/##\[/g, '## [').replace(/^(\s*)::/gm, '$1: :');
}

// ── Belépési pont ────────────────────────────────────────────
// Visszaadja a kilépési kódot. A tesztek a fetchImpl, sleep, now és env
// paraméterekkel hálózat nélkül futtatják.
export async function run({ argv, env = process.env, fetchImpl = globalThis.fetch, sleep = defaultSleep, now = new Date() }) {
  const secrets = [];
  const redact = (text) => secrets.reduce((out, secret) => (secret ? out.split(secret).join('***') : out), String(text));
  const annotate = env.GITHUB_ACTIONS === 'true';
  // GitHub Actions alatt admin-szöveget nem írunk a naplóba. Ez a második zár:
  // ha mégis odakerülne valami, naplóparancsot akkor se indíthasson.
  const defuse = (text) => (annotate ? defuseLogCommands(redact(text)) : redact(text));
  const info = (text) => console.log(defuse(text));
  const warn = (text) => console.warn(annotate ? `::warning::${defuse(text)}` : `FIGYELEM: ${defuse(text)}`);
  const fail = (text) => console.error(annotate ? `::error::${defuse(text)}` : `HIBA: ${defuse(text)}`);

  try {
    const opts = parseArgs(argv);
    const root = opts.root ? resolve(opts.root) : REPO_ROOT;

    let items;
    if (opts.input) {
      let data;
      try { data = JSON.parse(readFileSync(resolve(opts.input), 'utf8')); } catch { throw new PublishError('Az --input fájl nem olvasható vagy nem érvényes JSON.'); }
      items = itemsFromInput(data);
      info('Adatforrás: helyi fájl (--input).');
    } else {
      const debugToken = (env[TOKEN_ENV] ?? '').trim();
      if (!debugToken) throw new PublishError(`Hiányzik a(z) ${TOKEN_ENV} környezeti változó (App Check debug token).`);
      secrets.push(debugToken);
      if (!/^[A-Za-z0-9-]{16,128}$/.test(debugToken)) throw new PublishError(`A(z) ${TOKEN_ENV} értéke nem debug token alakú.`);
      const config = readFirebaseConfig(readFileSync(join(REPO_ROOT, 'js', 'firebase-config.js'), 'utf8'));
      const result = await fetchPricingItems({ config, debugToken, fetchImpl, sleep, onSecret: (secret) => secrets.push(secret) });
      items = result.found ? result.items : [];
      info(result.found ? 'Adatforrás: élő adatbázis (csak olvasás).' : 'Az élő adatbázisban nincs árlista dokumentum.');
    }

    const files = {};
    for (const name of ALLOWED_FILES) files[name] = readFileSync(join(root, name), 'utf8');
    const plan = planChanges({ files, items, today: budapestDate(now) });

    for (const warning of plan.warnings) warn(warning);
    info(`Tételek száma: ${plan.itemCount}, ebből bérlet: ${plan.passCount}.${plan.priceRange ? ` priceRange (alkalmi árak): ${plan.priceRange}.` : ''}`);
    if (!plan.changed.length) {
      info('Nincs változás: a statikus fájlok egyeznek az adattal.');
      return 0;
    }
    for (const name of plan.changed) {
      info(`${opts.write ? 'Módosul' : 'Módosulna'}: ${name}`);
      // GitHub Actions alatt szöveg nélkül: csak a változott sorok helye és száma.
      for (const line of describeDiff(files[name], plan.outputs[name], { withText: !annotate })) info(line);
    }
    if (!opts.write) {
      info('Próbafutás (--dry-run): egyetlen fájl sem íródott.');
      return 0;
    }
    for (const name of plan.changed) writeAllowed(root, name, plan.outputs[name]);
    info(`Kész: ${plan.changed.length} fájl frissült.`);
    return 0;
  } catch (err) {
    // Csak a saját, ismert szövegű hibáinkat írjuk ki; minden mást általánosan.
    const code = typeof err?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(err.code) ? err.code : err?.name ?? 'ismeretlen';
    fail(err instanceof PublishError ? err.message : `Váratlan hiba (${code}).`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run({ argv: process.argv.slice(2) });
}
