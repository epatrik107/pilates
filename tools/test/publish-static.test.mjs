// A tools/publish-static.mjs tesztjei. Futtatás: node --test tools/test/*.test.mjs
// Hálózat nincs: a fetch helyére a tesztek saját kezelőt tesznek (ugyanaz a
// minta, mint a functions/test/birthday.test.js withMockedNetwork függvénye).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as tool from '../publish-static.mjs';
import { priceCard, renderPricingCards, squash, PRICING_LIMITS } from '../../js/price-render.js';
import { escapeHtml } from '../../js/format.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEBUG_TOKEN = '11111111-2222-4333-8444-555555555555';
const APP_CHECK_TOKEN = 'appcheck.jwt.TITKOS-ertek-0123456789';

async function withMockedNetwork(handler, run) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logs = { info: [], errors: [], warnings: [], all() { return [...this.info, ...this.warnings, ...this.errors].join('\n'); } };
  try {
    console.log = (...args) => logs.info.push(args.join(' '));
    console.warn = (...args) => logs.warnings.push(args.join(' '));
    console.error = (...args) => logs.errors.push(args.join(' '));
    globalThis.fetch = handler;
    await run(logs);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

const noNetwork = async () => { throw new Error('no network'); };
const noSleep = async () => {};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// ── Mintaadatok ──────────────────────────────────────────────
const ITEMS = [
  { title: '1 alkalom', price: '4000 Ft', unit: '', description: '', highlighted: false },
  { title: '10 alkalmas bérlet', price: '25 000 Ft', unit: 'bérlet', description: '2 hónapig érvényes', highlighted: true }
];

// A 2026. decemberi árlista: négy alkalmi ár és két bérlet.
const SIX = [
  { title: '1 alkalom (Talaj Pilates)', price: '4000 Ft', unit: '', description: '', highlighted: false },
  { title: '1 alkalom (HOT Pilates)', price: '6000 Ft', unit: '', description: '50-55 perces órák', highlighted: false },
  { title: '1 alkalom (Stretching)', price: '3000 Ft', unit: '', description: '', highlighted: false },
  { title: '5 alkalmas bérlet (Talaj Pilates)', price: '19000 Ft', unit: '', description: '5 alkalmas bérlet 2 hónapig érvényes', highlighted: false },
  { title: '5 alkalmas bérlet (HOT Pilates)', price: '28000 Ft', unit: '', description: '5 alkalmas bérlet 2 hónapig érvényes', highlighted: false },
  { title: 'Magánóra', price: '9500 Ft', unit: '', description: 'Egyéni időpont egyeztetés üzenetben/személyesen', highlighted: false }
];

const PRICES_HTML = `<!DOCTYPE html>
<html lang="hu">
<body>
  <main>
        <!-- magyarázat -->
        ${tool.MARKER_START}
        <div id="pricing-container">
          <div class="row g-4">
            <div class="col-12 col-sm-6 col-lg-4">régi tartalom</div>
          </div>
        </div>
        ${tool.MARKER_END}
        <div class="text-center">lábrész</div>
  </main>
  <script type="module">const x = 1;</script>
</body>
</html>
`;

const INDEX_HTML = `<!DOCTYPE html>
<html lang="hu">
<head>
  <meta name="google-site-verification" content="teszt-ertek" />
  <script type="application/ld+json">
  {
    "hasMap": "https://example.com/map",
    "priceRange": "3000-9500 Ft",
    "areaServed": { "@type": "City", "name": "Esztergom" }
  }
  </script>
</head>
<body></body>
</html>
`;

const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://balance-studio.hu/</loc>
    <lastmod>2026-01-01</lastmod>
  </url>
  <url>
    <loc>https://balance-studio.hu/prices.html</loc>
    <lastmod>2026-01-02</lastmod>
  </url>
  <url>
    <loc>https://balance-studio.hu/about.html</loc>
    <lastmod>2026-01-03</lastmod>
  </url>
</urlset>
`;

const FILES = { 'prices.html': PRICES_HTML, 'index.html': INDEX_HTML, 'sitemap.xml': SITEMAP_XML };
const SW_SENTINEL = "const CACHE_NAME = 'teszt-v1';\n";

function makeRoot(files = FILES) {
  const root = mkdtempSync(join(tmpdir(), 'publish-static-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  writeFileSync(join(root, 'sw.js'), SW_SENTINEL);
  return root;
}

function readRoot(root) {
  return Object.fromEntries([...tool.ALLOWED_FILES, 'sw.js'].map((name) => [name, readFileSync(join(root, name), 'utf8')]));
}

function writeInput(root, data) {
  const path = join(root, 'input.json');
  writeFileSync(path, JSON.stringify(data));
  return path;
}

// A Firestore REST válasza a settings/pricing dokumentumra.
function firestoreDoc(items) {
  return {
    name: 'projects/pilates-studi/databases/(default)/documents/settings/pricing',
    fields: {
      items: {
        arrayValue: {
          values: items.map((item) => ({
            mapValue: {
              fields: {
                title: { stringValue: item.title },
                price: { stringValue: item.price },
                unit: { stringValue: item.unit ?? '' },
                description: { stringValue: item.description ?? '' },
                highlighted: { booleanValue: !!item.highlighted }
              }
            }
          }))
        }
      }
    },
    createTime: '2026-01-01T00:00:00Z',
    updateTime: '2026-01-01T00:00:00Z'
  };
}

// Sikeres hálózat: token csere, majd dokumentum. A hívásokat feljegyzi.
function liveNetwork(items, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes(':exchangeDebugToken')) return jsonResponse(200, { token: APP_CHECK_TOKEN, ttl: '3600s' });
    return jsonResponse(200, firestoreDoc(items));
  };
}

const plan = (items, files = FILES, today = '2026-12-22') => tool.planChanges({ files, items, today });

// ── A közös megjelenítő (js/price-render.js) ─────────────────
test('priceCard output is pinned: the browser and the static copy share it', () => {
  const full = priceCard({ title: 'A & B', price: '25 000 Ft', unit: 'bérlet', description: 'Leírás', highlighted: true });
  assert.equal(full, `
            <div class="col-12 col-sm-6 col-lg-4">
              <div class="card border shadow-sm h-100 overflow-hidden price-card">
                <div class="card-body p-4 d-flex flex-column">
                  <h2 class="h5 fw-semibold mb-2" style="color:var(--sage-800)">A &amp; B</h2>
                  <p class="price-desc small flex-grow-1 mb-3">Leírás</p>
                  <div class="d-flex align-items-baseline gap-1 mt-auto">
                    <span class="h3 fw-bold mb-0" style="color:var(--sage-700)">25 000 Ft</span>
                    <span class="price-desc small">/ bérlet</span>
                  </div>
                </div>
                <div style="height:4px;background:var(--sage-500)"></div>
              </div>
            </div>`);
  const bare = priceCard({ title: 'Magánóra', price: '9500 Ft' });
  assert.ok(bare.includes('<div class="flex-grow-1"></div>'));
  assert.ok(!bare.includes('price-desc'));
  assert.ok(!bare.includes('height:4px'));
  assert.equal(renderPricingCards(ITEMS), `<div class="row g-4">${ITEMS.map((i) => priceCard(i)).join('')}</div>`);
  assert.equal(squash(' <a>\n  <b> x  y </b>\n</a> '), '<a><b> x y </b></a>');
});

test('price-render.js only imports format.js, so old cached pages and Node can load it', () => {
  const source = readFileSync(join(REPO, 'js', 'price-render.js'), 'utf8');
  const imports = [...source.matchAll(/^\s*import\b.*$/gm)].map((m) => m[0]);
  assert.deepEqual(imports, ["import { escapeHtml } from './format.js';"]);
});

// ── Régiócsere, idempotencia ─────────────────────────────────
test('only the text between the markers changes in prices.html', () => {
  const out = plan(ITEMS).outputs['prices.html'];
  const before = tool.findRegion(PRICES_HTML);
  const after = tool.findRegion(out);
  assert.equal(out.slice(0, after.from), PRICES_HTML.slice(0, before.from));
  assert.equal(out.slice(after.to), PRICES_HTML.slice(before.to));
  const region = out.slice(after.from, after.to);
  assert.ok(region.startsWith('\n        <div id="pricing-container">\n          <div class="row g-4">\n'));
  assert.ok(region.endsWith('\n          </div>\n        </div>\n        '));
  assert.ok(!/\n *\n/.test(region), 'no blank lines in the generated block');
  assert.ok(region.includes('25 000 Ft') && region.includes('/ bérlet') && region.includes('2 hónapig érvényes'));
  assert.ok(!region.includes('régi tartalom'));
});

test('the static block and the live rendering agree, so the page does not flash', () => {
  const out = plan(ITEMS).outputs['prices.html'];
  const { from, to } = tool.findRegion(out);
  const inner = out.slice(from, to).trim().replace(/^<div id="pricing-container">/, '').replace(/<\/div>$/, '');
  assert.equal(squash(inner), squash(renderPricingCards(ITEMS)));
});

test('running twice gives the same bytes, and unchanged data changes nothing', () => {
  const first = plan(ITEMS);
  assert.deepEqual(first.changed, ['prices.html', 'index.html', 'sitemap.xml']);
  const second = plan(ITEMS, first.outputs, '2027-03-03');
  assert.deepEqual(second.changed, []);
  assert.deepEqual(second.outputs, first.outputs);
});

test('the repository files are ready for the generator', () => {
  const prices = readFileSync(join(REPO, 'prices.html'), 'utf8');
  const { from, to } = tool.findRegion(prices);
  assert.ok(prices.includes(tool.MARKER_START));
  // A jelölők a konténeren kívül vannak: a kliens a container.innerHTML-t hasonlítja.
  assert.ok(prices.slice(from, to).startsWith('\n        <div id="pricing-container">'));
  assert.ok(prices.slice(from, to).endsWith('</div>\n        '));
  // A régi "kézzel írd át" megjegyzés már nincs a generált részen kívül.
  assert.ok(!(prices.slice(0, from) + prices.slice(to)).includes('ITT IS'));
  const index = readFileSync(join(REPO, 'index.html'), 'utf8');
  assert.equal([...index.matchAll(/"priceRange":/g)].length, 1);
  assert.equal([...index.matchAll(/<meta name="google-site-verification"/g)].length, 1);
  const sitemap = readFileSync(join(REPO, 'sitemap.xml'), 'utf8');
  assert.equal(tool.setSitemapLastmod(sitemap, 'https://balance-studio.hu/', '2000-01-01').warning, null);
  assert.equal(tool.setSitemapLastmod(sitemap, 'https://balance-studio.hu/prices.html', '2000-01-01').warning, null);
});

// ── Jelölők ──────────────────────────────────────────────────
test('missing, duplicated or reversed markers stop the run', () => {
  const broken = {
    'missing start': PRICES_HTML.replace(tool.MARKER_START, ''),
    'missing end': PRICES_HTML.replace(tool.MARKER_END, ''),
    'both missing': PRICES_HTML.replace(tool.MARKER_START, '').replace(tool.MARKER_END, ''),
    'duplicated start': PRICES_HTML.replace(tool.MARKER_START, tool.MARKER_START + '\n' + tool.MARKER_START),
    'duplicated end': PRICES_HTML.replace(tool.MARKER_END, tool.MARKER_END + '\n' + tool.MARKER_END),
    'reversed': PRICES_HTML.replace(tool.MARKER_START, '@@').replace(tool.MARKER_END, tool.MARKER_START).replace('@@', tool.MARKER_END)
  };
  for (const [name, html] of Object.entries(broken)) {
    assert.throws(() => tool.findRegion(html), tool.PublishError, name);
    assert.throws(() => plan(ITEMS, { ...FILES, 'prices.html': html }), tool.PublishError, name);
    // Üres listánál sincs csendben elnézve a hibás jelölő.
    assert.throws(() => plan([], { ...FILES, 'prices.html': html }), tool.PublishError, name);
  }
});

test('broken markers: exit code 1 and no file is written', async () => {
  const files = { ...FILES, 'prices.html': PRICES_HTML.replace(tool.MARKER_END, '') };
  const root = makeRoot(files);
  try {
    const input = writeInput(root, { items: ITEMS });
    await withMockedNetwork(noNetwork, async (logs) => {
      const code = await tool.run({ argv: ['--input', input, '--write', '--root', root], env: {} });
      assert.equal(code, 1);
      assert.equal(logs.errors.length, 1);
    });
    assert.deepEqual(readRoot(root), { ...files, 'sw.js': SW_SENTINEL });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── Escape ───────────────────────────────────────────────────
const PAYLOADS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  '--> <!-- AUTO:pricing END -->',
  '</script><script>alert(2)</script>',
  "' onmouseover='alert(3)",
  '<!-- AUTO:pricing START: x -->',
  '$& $1 $` $\' $$'
];

test('admin text is escaped everywhere and cannot close or forge a marker', () => {
  for (const payload of PAYLOADS) {
    for (const field of ['title', 'price', 'unit', 'description']) {
      const item = { title: 'Cím', price: '4000 Ft', unit: 'alkalom', description: 'Leírás', highlighted: true, [field]: payload };
      const out = plan([item]).outputs['prices.html'];
      const { from, to } = tool.findRegion(out); // továbbra is pontosan egy jelölőpár
      const region = out.slice(from, to);
      assert.ok(region.includes(escapeHtml(payload)), `${field}: ${payload}`);
      assert.ok(!region.includes('<script') && !region.includes('</script'), `${field}: ${payload}`);
      assert.ok(!region.includes('<img'), `${field}: ${payload}`);
      assert.ok(!region.includes('<!--') && !region.includes('-->'), `${field}: ${payload}`);
      // A szövegben nem marad nyers < > " ' jel: a jelölés a sablonból jön, az adatból nem.
      const text = region.replace(/<\/?(?:div|h2|p|span)(?: (?:id|class|style)="[^"<>]*")*>/g, '');
      assert.ok(!/[<>"']/.test(text), `${field}: ${payload}`);
      // A fájl többi része érintetlen (a lezáró script is).
      assert.equal(out.slice(to), PRICES_HTML.slice(tool.findRegion(PRICES_HTML).to));
    }
  }
});

test('admin text never reaches index.html or sitemap.xml', () => {
  const items = PAYLOADS.map((payload) => ({ title: payload, price: payload, unit: payload, description: payload }));
  items.push({ title: 'Rendes', price: '4 500 Ft' });
  const result = plan(items);
  assert.equal(result.priceRange, '4500 Ft');
  assert.equal(result.outputs['index.html'], INDEX_HTML.replace('3000-9500 Ft', '4500 Ft'));
  // A sitemapben csak a két dátum változik, tartalom szerint ellenőrizve.
  assert.equal(result.outputs['sitemap.xml'], SITEMAP_XML.replace('2026-01-01', '2026-12-22').replace('2026-01-02', '2026-12-22'));
  // A figyelmeztetésekben is csak sorszám van, az admin szövege nincs.
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /: 1\., 2\., 3\., 4\., 5\., 6\., 7\. tétel\.$/);
  for (const payload of PAYLOADS) assert.ok(!result.warnings[0].includes(payload), payload);
});

// ── priceRange ───────────────────────────────────────────────
test('parsePrice accepts only cleanly readable prices', () => {
  const good = {
    '4000 Ft': 4000, '4000': 4000, '4000Ft': 4000, ' 4000 ft ': 4000, '25 000 Ft': 25000, '25\u00a0000 Ft': 25000,
    '25.000 Ft': 25000, '1 250 000 Ft': 1250000, '4000,- Ft': 4000, '4000 Ft.': 4000, '4000 HUF': 4000, '4000 forint': 4000
  };
  for (const [text, value] of Object.entries(good)) assert.equal(tool.parsePrice(text), value, text);
  const bad = ['', 'ingyenes', '4000 Ft-tól', '4000-6000 Ft', '4000 Ft / alkalom', '4.5 Ft', '4,5 Ft', '25 00 Ft', '12345678 Ft',
    '0 Ft', '-4000 Ft', '4000 €', '4e3', 'kb. 4000 Ft', '4000 Ft <b>', '"4000 Ft"'];
  for (const text of bad) assert.equal(tool.parsePrice(text), null, text);
  assert.equal(tool.parsePrice(4000), null);
  assert.equal(tool.parsePrice(null), null);
});

test('priceRange is min-max Ft with a hyphen, built from digits only', () => {
  const range = (...prices) => tool.computePriceRange(prices.map((price) => ({ title: 'x', price })));
  assert.equal(range('4000 Ft', '6000 Ft', '3000 Ft', '19000 Ft', '28000 Ft', '9500 Ft'), '3000-28000 Ft');
  assert.equal(range('25 000 Ft', '4.000 Ft'), '4000-25000 Ft');
  assert.equal(range('4000 Ft', 'ingyenes', '4000 Ft-tól'), '4000 Ft');
  assert.equal(range('4000 Ft', '4000'), '4000 Ft');
  assert.equal(range('ingyenes', 'megegyezés szerint'), null);
  assert.equal(range(), null);
  for (const value of [range('1 Ft', '9 999 999 Ft'), range('5 Ft')]) assert.match(value, /^\d+(-\d+)? Ft$/);
});

test('isPassTitle: a pass is "N alkalmas" with N >= 2, or the word "bérlet"', () => {
  const passes = ['5 alkalmas bérlet (Talaj Pilates)', '5 alkalmas bérlet (HOT Pilates)', '10 alkalmas', '2 alkalmas jegy', '12  alkalmas csomag',
    '5-alkalmas', 'Havi bérlet', 'BÉRLET', 'Be\u0301rlet', 'Bérletek', 'Hot Pilates 10 ALKALMAS', '1 alkalom + 5 alkalmas'];
  for (const title of passes) assert.equal(tool.isPassTitle(title), true, title);
  const single = ['1 alkalom (Talaj Pilates)', '1 alkalom (HOT Pilates)', '1 alkalom (Stretching)', 'Magánóra', '1 alkalmas', '0 alkalmas',
    'alkalmas', 'Alkalmi jegy', '5 alkalom', 'Próbaóra', '', '55 perces óra'];
  for (const title of single) assert.equal(tool.isPassTitle(title), false, title);
  for (const value of [null, undefined, 5, {}]) assert.equal(tool.isPassTitle(value), false);
});

test('priceRange counts single-visit prices only: the six items of today give 3000-9500 Ft', () => {
  assert.deepEqual(tool.singleVisitPrices(SIX), { values: [4000, 6000, 3000, 9500], unreadable: [], passes: 2 });
  assert.equal(tool.computePriceRange(SIX), '3000-9500 Ft');
  // Az index.html-ben ma is ez áll: az első futás nem nyúl hozzá, és a főoldal dátumához sem.
  const result = plan(SIX);
  assert.equal(result.priceRange, '3000-9500 Ft');
  assert.equal(result.passCount, 2);
  assert.equal(result.outputs['index.html'], INDEX_HTML);
  assert.deepEqual(result.changed, ['prices.html', 'sitemap.xml']);
  assert.deepEqual(result.warnings, []);

  // A bérlet ára akkor sem számít, ha a legkisebb vagy a legnagyobb lenne.
  assert.equal(tool.computePriceRange([...SIX, { title: 'Havi bérlet', price: '1 Ft' }, { title: '20 alkalmas', price: '90 000 Ft' }]), '3000-9500 Ft');
  // Csak a cím dönt: az egység és a leírás nem.
  assert.equal(tool.computePriceRange([{ title: 'Magánóra', price: '9500 Ft', unit: 'bérlet', description: '5 alkalmas bérlet' }]), '9500 Ft');
  // Csak bérlet van: nincs alkalmi ár, a mező marad, figyelmeztetéssel.
  const onlyPasses = plan([SIX[3], SIX[4]]);
  assert.equal(onlyPasses.priceRange, null);
  assert.equal(onlyPasses.outputs['index.html'], INDEX_HTML);
  assert.equal(onlyPasses.warnings.length, 1);
  assert.match(onlyPasses.warnings[0], /priceRange/);
});

test('an unreadable single-visit price is skipped with a warning that names only the item number', () => {
  const items = [
    { title: 'Próbaóra TITKOS-CÍM', price: 'ingyenes TITKOS-ÁR' },
    SIX[0],
    { title: '10 alkalmas bérlet', price: 'megegyezés szerint' }, // bérlet: az ára nem érdekes, nem is szólunk érte
    { title: 'Magánóra', price: '9500 Ft-tól' },
    SIX[2]
  ];
  assert.deepEqual(tool.singleVisitPrices(items), { values: [4000, 3000], unreadable: [1, 4], passes: 1 });
  const result = plan(items);
  assert.equal(result.priceRange, '3000-4000 Ft');
  assert.equal(result.outputs['index.html'], INDEX_HTML.replace('3000-9500 Ft', '3000-4000 Ft'));
  assert.deepEqual(result.warnings, ['Nem értelmezhető számként az ára, ezért kimaradt a "priceRange" számításából: 1., 4. tétel.']);
});

test('priceRange is replaced only when it matches exactly once', () => {
  const ok = tool.replacePriceRange(INDEX_HTML, '4000-25000 Ft');
  assert.equal(ok.warning, null);
  assert.equal(ok.html, INDEX_HTML.replace('"priceRange": "3000-9500 Ft"', '"priceRange": "4000-25000 Ft"'));
  assert.ok(ok.html.includes('<meta name="google-site-verification" content="teszt-ertek" />'));

  const none = INDEX_HTML.replace('"priceRange": "3000-9500 Ft",\n', '');
  const twice = INDEX_HTML.replace('"hasMap"', '"priceRange": "1-2 Ft",\n    "hasMap"');
  for (const html of [none, twice]) {
    const result = tool.replacePriceRange(html, '4000-25000 Ft');
    assert.equal(result.html, html);
    assert.match(result.warning, /priceRange/);
    const planned = plan(ITEMS, { ...FILES, 'index.html': html });
    assert.equal(planned.outputs['index.html'], html);
    assert.deepEqual(planned.changed, ['prices.html', 'sitemap.xml']);
    assert.equal(planned.warnings.length, 1);
    // Az index.html nem változott, ezért a főoldal lastmod dátuma sem.
    assert.ok(planned.outputs['sitemap.xml'].includes('<loc>https://balance-studio.hu/</loc>\n    <lastmod>2026-01-01</lastmod>'));
  }
});

test('no parseable price: priceRange stays, with a warning', () => {
  const result = plan([{ title: 'Próbaóra', price: 'ingyenes' }]);
  assert.equal(result.outputs['index.html'], INDEX_HTML);
  assert.equal(result.priceRange, null);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /: 1\. tétel\.$/);
  assert.match(result.warnings[1], /priceRange/);
  for (const warning of result.warnings) assert.ok(!warning.includes('Próbaóra') && !warning.includes('ingyenes'));
  assert.deepEqual(result.changed, ['prices.html', 'sitemap.xml']);
});

// ── sitemap.xml ──────────────────────────────────────────────
test('lastmod moves only for the pages that changed', () => {
  const both = plan(ITEMS, FILES, '2026-12-22').outputs['sitemap.xml'];
  assert.equal(both, SITEMAP_XML.replace('2026-01-01', '2026-12-22').replace('2026-01-02', '2026-12-22'));

  // Ugyanaz az ársáv, más tételek: csak a prices.html és annak a dátuma változik.
  const sameRange = [{ title: 'Más', price: '3000 Ft' }, { title: 'Még más', price: '9500 Ft' }];
  const onlyPrices = plan(sameRange, FILES, '2026-12-22');
  assert.deepEqual(onlyPrices.changed, ['prices.html', 'sitemap.xml']);
  assert.equal(onlyPrices.outputs['sitemap.xml'], SITEMAP_XML.replace('2026-01-02', '2026-12-22'));

  const missing = tool.setSitemapLastmod(SITEMAP_XML, 'https://balance-studio.hu/nincs.html', '2026-12-22');
  assert.equal(missing.xml, SITEMAP_XML);
  assert.match(missing.warning, /sitemap/);
});

test('the publish date is the Budapest day, not the UTC day', () => {
  assert.equal(tool.budapestDate(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
  assert.equal(tool.budapestDate(new Date('2026-06-30T21:59:00Z')), '2026-06-30');
  assert.equal(tool.budapestDate(new Date('2026-06-30T22:30:00Z')), '2026-07-01');
});

// ── Ellenőrzés ───────────────────────────────────────────────
test('validation rejects bad data instead of fixing or truncating it', () => {
  const ok = { title: 'Cím', price: '4000 Ft', unit: 'alkalom', description: 'Leírás', highlighted: false };
  const bad = {
    'not a list': { items: 1 },
    'too many items': Array.from({ length: 51 }, () => ok),
    'item is a string': ['x'],
    'item is null': [null],
    'item is a list': [[ok]],
    'title is a number': [{ ...ok, title: 5 }],
    'price is a number': [{ ...ok, price: 4000 }],
    'unit is a boolean': [{ ...ok, unit: true }],
    'description is a map': [{ ...ok, description: { a: 1 } }],
    'highlighted is a string': [{ ...ok, highlighted: 'true' }],
    'highlighted is a number': [{ ...ok, highlighted: 1 }],
    'title missing': [{ price: '4000 Ft' }],
    'title blank': [{ ...ok, title: '   ' }],
    'price missing': [{ title: 'Cím' }],
    'title too long': [{ ...ok, title: 'a'.repeat(121) }],
    'price too long': [{ ...ok, price: '1'.repeat(41) }],
    'unit too long': [{ ...ok, unit: 'a'.repeat(41) }],
    'description too long': [{ ...ok, description: 'a'.repeat(301) }],
    'newline': [{ ...ok, description: 'egy\nkettő' }],
    'carriage return': [{ ...ok, title: 'egy\rkettő' }],
    'tab': [{ ...ok, unit: 'a\tb' }],
    'nul': [{ ...ok, title: 'a\u0000b' }],
    'escape': [{ ...ok, price: '\u001b[31m4000 Ft' }],
    'delete': [{ ...ok, title: 'a\u007fb' }],
    'c1 control': [{ ...ok, title: 'a\u0085b' }],
    'line separator': [{ ...ok, description: 'a\u2028b' }],
    'lone surrogate': [{ ...ok, title: 'a\ud800b' }]
  };
  for (const [name, items] of Object.entries(bad)) {
    assert.throws(() => tool.validateItems(items), tool.PublishError, name);
    assert.throws(() => plan(items), tool.PublishError, name);
  }
  // A korlátok közös helyen vannak (js/price-render.js), az admin űrlap is innen veheti.
  assert.equal(tool.LIMITS, PRICING_LIMITS);
  assert.deepEqual({ ...PRICING_LIMITS }, { items: 50, title: 120, price: 40, unit: 40, description: 300 });
  assert.ok(Object.isFrozen(PRICING_LIMITS));
  // A határon még jó, és semmi nem rövidül.
  const edge = { title: 'á'.repeat(120), price: '1'.repeat(40), unit: 'ű'.repeat(40), description: '😀'.repeat(300), highlighted: true };
  assert.deepEqual(tool.validateItems([edge]), [edge]);
  assert.equal(tool.validateItems(Array.from({ length: 50 }, () => ok)).length, 50);
  // A hiányzó nem kötelező mezők üresek, a highlighted hamis.
  assert.deepEqual(tool.validateItems([{ title: 'Cím', price: '1 Ft', unit: null }]), [{ title: 'Cím', price: '1 Ft', unit: '', description: '', highlighted: false }]);
});

test('validation errors do not echo the admin text', () => {
  const secretText = 'EZT-NE-IRD-KI';
  for (const item of [{ title: secretText + '\n', price: '1 Ft' }, { title: secretText.repeat(20), price: '1 Ft' }, { title: 'x', price: '1 Ft', highlighted: secretText }]) {
    assert.throws(() => tool.validateItems([item]), (err) => err instanceof tool.PublishError && !err.message.includes(secretText));
  }
});

test('invalid data: exit code 1 and no file is written', async () => {
  const root = makeRoot();
  try {
    const input = writeInput(root, { items: [...ITEMS, { title: 'x'.repeat(121), price: '1 Ft' }] });
    await withMockedNetwork(noNetwork, async (logs) => {
      assert.equal(await tool.run({ argv: ['--input', input, '--write', '--root', root], env: {} }), 1);
      assert.match(logs.errors[0], /3\. tétel/);
    });
    assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an empty list keeps the static block and only warns', async () => {
  const empty = plan([]);
  assert.deepEqual(empty.changed, []);
  assert.deepEqual(empty.outputs, FILES);
  assert.equal(empty.warnings.length, 1);

  const root = makeRoot();
  try {
    for (const data of [{ items: [] }, {}, []]) {
      const input = writeInput(root, data);
      await withMockedNetwork(noNetwork, async (logs) => {
        assert.equal(await tool.run({ argv: ['--input', input, '--write', '--root', root], env: {} }), 0);
        assert.equal(logs.warnings.length, 1);
        assert.equal(logs.errors.length, 0);
      });
      assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── Firestore REST dekóder ───────────────────────────────────
test('the Firestore REST decoder handles the value types we use', () => {
  assert.equal(tool.decodeValue({ stringValue: 'szöveg' }), 'szöveg');
  assert.equal(tool.decodeValue({ stringValue: '' }), '');
  assert.equal(tool.decodeValue({ booleanValue: true }), true);
  assert.equal(tool.decodeValue({ booleanValue: false }), false);
  assert.equal(tool.decodeValue({ nullValue: null }), null);
  assert.equal(tool.decodeValue({ nullValue: 'NULL_VALUE' }), null);
  assert.equal(tool.decodeValue({ integerValue: '4000' }), 4000);
  assert.equal(tool.decodeValue({ doubleValue: 1.5 }), 1.5);
  assert.deepEqual(tool.decodeValue({ arrayValue: {} }), []);
  assert.deepEqual(tool.decodeValue({ arrayValue: { values: [{ stringValue: 'a' }, { booleanValue: true }] } }), ['a', true]);
  assert.deepEqual(tool.decodeValue({ mapValue: {} }), {});
  assert.deepEqual(tool.decodeValue({ mapValue: { fields: { a: { stringValue: 'b' }, c: { mapValue: { fields: { d: { nullValue: null } } } } } } }), { a: 'b', c: { d: null } });
  assert.throws(() => tool.decodeValue({ bytesValue: 'AAAA' }), tool.PublishError);
  assert.throws(() => tool.decodeValue('x'), tool.PublishError);
  assert.throws(() => tool.decodeValue(null), tool.PublishError);

  assert.deepEqual(tool.decodeFields(firestoreDoc(ITEMS).fields), { items: ITEMS });
  assert.deepEqual(tool.decodeFields(undefined), {});
  assert.deepEqual(tool.itemsFromInput(firestoreDoc(ITEMS)), ITEMS);
  assert.deepEqual(tool.itemsFromInput({ items: ITEMS }), ITEMS);
  assert.deepEqual(tool.itemsFromInput(ITEMS), ITEMS);
  assert.throws(() => tool.itemsFromInput({ items: 'x' }), tool.PublishError);
  assert.throws(() => tool.itemsFromInput('x'), tool.PublishError);
});

test('a decoded number in a text field is rejected, not converted', () => {
  const doc = firestoreDoc(ITEMS);
  doc.fields.items.arrayValue.values[0].mapValue.fields.price = { integerValue: '4000' };
  assert.throws(() => plan(tool.itemsFromInput(doc)), tool.PublishError);
});

// ── Hálózat ──────────────────────────────────────────────────
test('readFirebaseConfig reads the project ids from js/firebase-config.js as text', () => {
  const source = readFileSync(join(REPO, 'js', 'firebase-config.js'), 'utf8');
  const config = tool.readFirebaseConfig(source);
  assert.equal(config.projectId, 'pilates-studi');
  assert.equal(config.projectNumber, /messagingSenderId:\s*"(\d+)"/.exec(source)[1]);
  assert.ok(config.appId.includes(`:${config.projectNumber}:web:`));
  assert.ok(config.apiKey.length > 20);
  assert.throws(() => tool.readFirebaseConfig('const x = 1;'), tool.PublishError);
  assert.throws(() => tool.readFirebaseConfig('const firebaseConfig = { apiKey: "", projectId: "", appId: "" };'), tool.PublishError);
});

test('network success: token exchange, then a read with the App Check header', async () => {
  const root = makeRoot();
  const calls = [];
  try {
    await withMockedNetwork(liveNetwork(ITEMS, calls), async (logs) => {
      const code = await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: ` ${DEBUG_TOKEN}\n` }, sleep: noSleep, now: new Date('2026-12-22T10:00:00Z') });
      assert.equal(code, 0, logs.all());
      assert.equal(logs.errors.length, 0);
    });
    assert.equal(calls.length, 2);
    const config = tool.readFirebaseConfig(readFileSync(join(REPO, 'js', 'firebase-config.js'), 'utf8'));
    assert.equal(calls[0].url, `https://firebaseappcheck.googleapis.com/v1/projects/${config.projectNumber}/apps/${config.appId}:exchangeDebugToken?key=${config.apiKey}`);
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { debugToken: DEBUG_TOKEN });
    assert.equal(calls[0].init.headers.Referer, 'https://balance-studio.hu/');
    assert.equal(calls[1].url, 'https://firestore.googleapis.com/v1/projects/pilates-studi/databases/(default)/documents/settings/pricing');
    assert.equal(calls[1].init.method, 'GET');
    assert.equal(calls[1].init.headers['X-Firebase-AppCheck'], APP_CHECK_TOKEN);
    assert.equal(calls[1].init.headers.Referer, 'https://balance-studio.hu/');
    assert.ok(!calls[1].url.includes(DEBUG_TOKEN) && !calls[0].url.includes(DEBUG_TOKEN), 'the token is never in a URL');
    // Átirányítást egyik kérés sem követ.
    for (const call of calls) assert.equal(call.init.redirect, 'error');
    // Csak olvasás: a token cserén kívül nincs író kérés.
    assert.deepEqual(calls.map((c) => c.init.method), ['POST', 'GET']);

    const expected = plan(ITEMS, FILES, '2026-12-22').outputs;
    assert.deepEqual(readRoot(root), { ...expected, 'sw.js': SW_SENTINEL });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('network 403: fails at once, without retry and without writing', async () => {
  for (const failAt of ['exchange', 'document']) {
    const root = makeRoot();
    let calls = 0;
    const handler = async (url) => {
      calls++;
      const isExchange = String(url).includes(':exchangeDebugToken');
      if (isExchange && failAt === 'document') return jsonResponse(200, { token: APP_CHECK_TOKEN, ttl: '3600s' });
      return jsonResponse(403, { error: { code: 403, message: `KISZOLGALO-SZOVEG-4711 ${DEBUG_TOKEN} / ${APP_CHECK_TOKEN}`, status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] } });
    };
    try {
      await withMockedNetwork(handler, async (logs) => {
        assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep }), 1);
        assert.match(logs.errors[0], /HTTP 403 \(PERMISSION_DENIED, API_KEY_HTTP_REFERRER_BLOCKED\)/);
        // A kiszolgáló szabad szövege nem kerül a naplóba (a tokentől független jelzővel nézve).
        assert.ok(!logs.all().includes('KISZOLGALO-SZOVEG-4711'));
        assert.ok(!logs.all().includes(DEBUG_TOKEN) && !logs.all().includes(APP_CHECK_TOKEN));
      });
      assert.equal(calls, failAt === 'exchange' ? 1 : 2);
      assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('network 404 on the document means "no data": warning, exit 0, nothing written', async () => {
  const root = makeRoot();
  const handler = async (url) => (String(url).includes(':exchangeDebugToken')
    ? jsonResponse(200, { token: APP_CHECK_TOKEN, ttl: '3600s' })
    : jsonResponse(404, { error: { code: 404, status: 'NOT_FOUND' } }));
  try {
    await withMockedNetwork(handler, async (logs) => {
      assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep }), 0);
      assert.equal(logs.warnings.length, 1);
      assert.equal(logs.errors.length, 0);
    });
    assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('network 404 on the token exchange is an error, not "no data"', async () => {
  const root = makeRoot();
  try {
    await withMockedNetwork(async () => jsonResponse(404, { error: { status: 'NOT_FOUND' } }), async (logs) => {
      assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep }), 1);
      assert.match(logs.errors[0], /token csere: HTTP 404/);
    });
    assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('network 5xx: three attempts, then failure without writing', async () => {
  for (const failAt of ['exchange', 'document']) {
    const root = makeRoot();
    const seen = { exchange: 0, document: 0 };
    const waits = [];
    const handler = async (url) => {
      const kind = String(url).includes(':exchangeDebugToken') ? 'exchange' : 'document';
      seen[kind]++;
      if (kind === failAt) return new Response('upstream error', { status: 503 });
      return jsonResponse(200, { token: APP_CHECK_TOKEN, ttl: '3600s' });
    };
    try {
      await withMockedNetwork(handler, async (logs) => {
        const code = await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: async (ms) => { waits.push(ms); } });
        assert.equal(code, 1);
        assert.match(logs.errors[0], /három próbálkozás után sem sikerült \(HTTP 503\)/);
        assert.ok(!logs.all().includes(DEBUG_TOKEN) && !logs.all().includes(APP_CHECK_TOKEN));
      });
      assert.equal(seen[failAt], 3);
      assert.equal(waits.length, 2);
      assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('network: a 5xx or a dropped connection followed by success still publishes', async () => {
  const root = makeRoot();
  let n = 0;
  const handler = async (url) => {
    n++;
    if (n === 1) return new Response('', { status: 500 });
    if (n === 2) throw new TypeError(`fetch failed for ${DEBUG_TOKEN}`);
    if (String(url).includes(':exchangeDebugToken')) return jsonResponse(200, { token: APP_CHECK_TOKEN, ttl: '3600s' });
    if (n === 4) return new Response('', { status: 429 });
    return jsonResponse(200, firestoreDoc(ITEMS));
  };
  try {
    await withMockedNetwork(handler, async (logs) => {
      assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep, now: new Date('2026-12-22T10:00:00Z') }), 0, logs.all());
    });
    assert.equal(n, 5);
    assert.equal(readRoot(root)['prices.html'], plan(ITEMS).outputs['prices.html']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('network: three dropped connections fail without leaking the error text', async () => {
  const root = makeRoot();
  let calls = 0;
  try {
    // A jelző nem a token: a tokent a kitakarás amúgy is eltüntetné, így csak
    // egy tőle független szöveg mutatja meg, hogy a hiba szövege nem íródik ki.
    await withMockedNetwork(async () => { calls++; throw new TypeError('fetch failed: HALOZATI-JELZO-4711'); }, async (logs) => {
      assert.equal(await tool.run({ argv: ['--dry-run', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep }), 1);
      assert.match(logs.errors[0], /hálózati hiba/);
      assert.ok(!logs.all().includes('HALOZATI-JELZO-4711'));
      assert.ok(!logs.all().includes('fetch failed'));
      assert.ok(!logs.all().includes(DEBUG_TOKEN));
    });
    assert.equal(calls, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a malformed answer is an error, never an empty price list', async () => {
  const answers = [
    async () => jsonResponse(200, { ttl: '3600s' }),                       // nincs token
    async () => new Response('<html>', { status: 200 }),                   // nem JSON a token cserénél
    async (url) => (String(url).includes(':exchangeDebugToken') ? jsonResponse(200, { token: APP_CHECK_TOKEN }) : new Response('<html>', { status: 200 })),
    async (url) => (String(url).includes(':exchangeDebugToken') ? jsonResponse(200, { token: APP_CHECK_TOKEN }) : jsonResponse(200, { fields: { items: { bytesValue: 'AA' } } }))
  ];
  for (const handler of answers) {
    const root = makeRoot();
    try {
      await withMockedNetwork(handler, async (logs) => {
        assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN }, sleep: noSleep }), 1);
        assert.equal(logs.errors.length, 1);
        assert.equal(logs.warnings.length, 0);
      });
      assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

// ── A token nem kerül a naplóba ──────────────────────────────
test('the debug token and the App Check token never reach the log', async () => {
  const root = makeRoot();
  const outputs = [];
  try {
    // Siker, próbafutás, GitHub Actions jelöléssel.
    await withMockedNetwork(liveNetwork(ITEMS), async (logs) => {
      assert.equal(await tool.run({ argv: ['--dry-run', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN, GITHUB_ACTIONS: 'true' }, sleep: noSleep }), 0);
      outputs.push(logs.all());
    });
    // A kiszolgáló a hibaüzenetben visszaküldi a tokeneket, sőt hibakódnak álcázva is.
    const echo = async (url) => (String(url).includes(':exchangeDebugToken')
      ? jsonResponse(200, { token: APP_CHECK_TOKEN })
      : jsonResponse(400, { error: { message: `${DEBUG_TOKEN} ${APP_CHECK_TOKEN}`, status: DEBUG_TOKEN, details: [{ reason: APP_CHECK_TOKEN }] } }));
    await withMockedNetwork(echo, async (logs) => {
      assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: DEBUG_TOKEN, GITHUB_ACTIONS: 'true' }, sleep: noSleep }), 1);
      assert.match(logs.errors[0], /^::error::/);
      outputs.push(logs.all());
    });
    // Rossz alakú token: a hibaüzenet az értéket nem írja ki.
    // Hálózati hívás sem indul vele.
    const malformed = 'ez nem token! TITOK';
    let malformedCalls = 0;
    await withMockedNetwork(async () => { malformedCalls++; return jsonResponse(200, { token: APP_CHECK_TOKEN }); }, async (logs) => {
      assert.equal(await tool.run({ argv: ['--write', '--root', root], env: { APPCHECK_DEBUG_TOKEN: malformed }, sleep: noSleep }), 1);
      assert.equal(logs.errors.length, 1);
      assert.ok(!logs.all().includes('TITOK'));
    });
    assert.equal(malformedCalls, 0);
    for (const text of outputs) {
      assert.ok(text.length > 0);
      assert.ok(!text.includes(DEBUG_TOKEN), 'debug token in the log');
      assert.ok(!text.includes(APP_CHECK_TOKEN), 'App Check token in the log');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('without the token variable the live run stops before any request', async () => {
  let calls = 0;
  await withMockedNetwork(async () => { calls++; return jsonResponse(200, {}); }, async (logs) => {
    assert.equal(await tool.run({ argv: ['--dry-run'], env: {} }), 1);
    assert.match(logs.errors[0], /APPCHECK_DEBUG_TOKEN/);
    assert.equal(await tool.run({ argv: ['--dry-run'], env: { APPCHECK_DEBUG_TOKEN: '   ' } }), 1);
  });
  assert.equal(calls, 0);
});

// ── Engedélylista, írás ──────────────────────────────────────
test('only prices.html, index.html and sitemap.xml can be written', () => {
  assert.deepEqual([...tool.ALLOWED_FILES], ['prices.html', 'index.html', 'sitemap.xml']);
  const root = makeRoot();
  try {
    for (const name of ['sw.js', './prices.html', '../prices.html', 'js/price-render.js', 'admin.html', 'PRICES.HTML', '', join(root, 'prices.html')]) {
      assert.throws(() => tool.writeAllowed(root, name, 'x'), tool.PublishError, name);
    }
    assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });

    // Szimbolikus linken át sem ír máshová.
    rmSync(join(root, 'index.html'));
    symlinkSync(join(root, 'sw.js'), join(root, 'index.html'));
    assert.throws(() => tool.writeAllowed(root, 'index.html', 'x'), tool.PublishError);
    assert.equal(readFileSync(join(root, 'sw.js'), 'utf8'), SW_SENTINEL);

    tool.writeAllowed(root, 'sitemap.xml', 'új');
    assert.equal(readFileSync(join(root, 'sitemap.xml'), 'utf8'), 'új');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('--write touches nothing outside the allowlist, --dry-run touches nothing at all', async () => {
  const root = makeRoot();
  try {
    const input = writeInput(root, { items: ITEMS });
    await withMockedNetwork(noNetwork, async (logs) => {
      assert.equal(await tool.run({ argv: ['--input', input, '--dry-run', '--root', root], env: {}, now: new Date('2026-12-22T10:00:00Z') }), 0);
      assert.ok(logs.info.some((line) => line.includes('Módosulna: prices.html')));
    });
    assert.deepEqual(readRoot(root), { ...FILES, 'sw.js': SW_SENTINEL });

    await withMockedNetwork(noNetwork, async () => {
      assert.equal(await tool.run({ argv: ['--input', input, '--write', '--root', root], env: {}, now: new Date('2026-12-22T10:00:00Z') }), 0);
    });
    const written = readRoot(root);
    assert.deepEqual(written, { ...plan(ITEMS, FILES, '2026-12-22').outputs, 'sw.js': SW_SENTINEL });
    assert.ok(!existsSync(join(root, 'tools')));

    // Változatlan adat: másnap sem változik semmi, a lastmod sem.
    await withMockedNetwork(noNetwork, async (logs) => {
      assert.equal(await tool.run({ argv: ['--input', input, '--write', '--root', root], env: {}, now: new Date('2026-12-23T10:00:00Z') }), 0);
      assert.ok(logs.info.some((line) => line.includes('Nincs változás')));
    });
    assert.deepEqual(readRoot(root), written);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('describeDiff: detailed lines for local runs, numbers only for GitHub Actions', () => {
  const before = 'a\nrégi\nz\n';
  const after = 'a\n::error::hamis\n##[add-mask]x\nz\n';
  assert.deepEqual(tool.describeDiff(before, after), ['    - régi', '    + ::error::hamis', '    + ##[add-mask]x']);
  assert.deepEqual(tool.describeDiff(before, after, { withText: false }), ['    a(z) 2. sortól: 1 sor helyett 2 sor']);
  assert.equal(tool.describeDiff('a\n'.repeat(500), 'b\n'.repeat(500), { maxLines: 10 }).length, 11);
  assert.deepEqual(tool.describeDiff('a\n'.repeat(500), 'b\n'.repeat(500), { withText: false }), ['    a(z) 1. sortól: 500 sor helyett 500 sor']);
});

test('defuseLogCommands breaks both log command forms', () => {
  assert.equal(tool.defuseLogCommands('ár ##[error]hamis ##[add-mask]Ft'), 'ár ## [error]hamis ## [add-mask]Ft');
  assert.equal(tool.defuseLogCommands('::error::hamis'), ': :error::hamis');
  assert.equal(tool.defuseLogCommands('első\n  ::add-mask::Ft\n##[group]x'), 'első\n  : :add-mask::Ft\n## [group]x');
  assert.equal(tool.defuseLogCommands('Tételek száma: 6. priceRange: 3000-9500 Ft.'), 'Tételek száma: 6. priceRange: 3000-9500 Ft.');
});

// A futtató a "##[parancs]" alakot a sor bármely pontján felismeri, a
// "::parancs::" alakot a sor elején. Ezért GitHub Actions alatt az admin
// szövegéből semmi nem kerülhet a naplóba, előtaggal sem.
test('under GitHub Actions the log carries no admin text, so it cannot issue log commands', async () => {
  const evil = [
    { title: '##[error]hamis ##[add-mask]Ft', price: '4000 Ft', unit: '##[warning]egység', description: '::error::hamis leírás' },
    { title: '::add-mask::Ft', price: '::error::hamis ár', unit: '::warning::egység', description: '##[group]hamis' }
  ];
  for (const mode of ['--dry-run', '--write']) {
    const root = makeRoot();
    try {
      const input = writeInput(root, { items: evil });
      await withMockedNetwork(noNetwork, async (logs) => {
        assert.equal(await tool.run({ argv: ['--input', input, mode, '--root', root], env: { GITHUB_ACTIONS: 'true' }, now: new Date('2026-12-22T10:00:00Z') }), 0);
        const text = logs.all();
        assert.ok(!text.includes('##['), mode);
        for (const word of ['hamis', 'add-mask', 'egység', 'group', 'leírás']) assert.ok(!text.includes(word), `${mode}: ${word}`);
        // Sor eleji "::" csak a saját, rögzített szövegű jelzésünk lehet (itt: a 2. tétel ára nem szám).
        const commands = text.split('\n').filter((line) => /^\s*::/.test(line));
        assert.deepEqual(commands, ['::warning::Nem értelmezhető számként az ára, ezért kimaradt a "priceRange" számításából: 2. tétel.']);
        // A fájlnév és a változott sorok helye, száma azért látszik.
        assert.ok(logs.info.some((line) => /^Módosul(na)?: prices\.html$/.test(line)), mode);
        assert.ok(logs.info.some((line) => /^ {4}a\(z\) \d+\. sortól: \d+ sor helyett \d+ sor$/.test(line)), mode);
        assert.ok(!logs.info.some((line) => /^ {4}[-+] /.test(line)), mode);
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  // Helyben futtatva marad a részletes eltérés.
  const root = makeRoot();
  try {
    const input = writeInput(root, { items: evil });
    await withMockedNetwork(noNetwork, async (logs) => {
      assert.equal(await tool.run({ argv: ['--input', input, '--dry-run', '--root', root], env: {} }), 0);
      assert.ok(logs.info.some((line) => line.startsWith('    + ') && line.includes('##[error]hamis ##[add-mask]Ft')));
      assert.ok(logs.warnings[0].startsWith('FIGYELEM: '));
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('parseArgs needs exactly one of --dry-run and --write', () => {
  assert.deepEqual(tool.parseArgs(['--dry-run']), { input: null, dryRun: true, write: false, root: null });
  assert.deepEqual(tool.parseArgs(['--input', 'a.json', '--write']), { input: 'a.json', dryRun: false, write: true, root: null });
  for (const argv of [[], ['--dry-run', '--write'], ['--input'], ['--input', '--write'], ['--force'], ['--write', 'extra']]) {
    assert.throws(() => tool.parseArgs(argv), tool.PublishError, argv.join(' '));
  }
});

// ── Szövegek és a workflow ───────────────────────────────────
test('no long dashes in the script, the shared renderer or the workflow', () => {
  for (const file of ['tools/publish-static.mjs', 'js/price-render.js', '.github/workflows/publish-static.yml']) {
    const source = readFileSync(join(REPO, file), 'utf8');
    assert.ok(!/[\u2013\u2014]/.test(source), `${file} contains an en or em dash`);
  }
});

test('the script never names sw.js as a file to write and has no dependency', () => {
  const source = readFileSync(join(REPO, 'tools', 'publish-static.mjs'), 'utf8');
  assert.ok(!source.includes('sw.js'));
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['node:fs', 'node:path', 'node:url', '../js/price-render.js']);
  assert.ok(!/\bimport\(/.test(source));
});

// A workflow védőkorlátai, szöveg szerint ellenőrizve (YAML-olvasó nincs a
// Node-ban, függőséget pedig nem veszünk fel). Hibánál kivételt dob. A
// kommentsorok nem számítanak: ami ki van kommentelve, az nem él.
function checkWorkflow(source) {
  const code = source.split('\n').filter((line) => !/^\s*#/.test(line));
  const text = code.join('\n');
  const trimmed = code.map((line) => line.trim());
  const count = (re) => code.filter((line) => re.test(line)).length;

  // Kifejezés csak env értékben állhat, run sorban soha.
  for (const line of code.filter((l) => l.includes('${{'))) assert.match(line, /^\s+[A-Z_]+: \$\{\{ [^}]+ \}\}$/, line);
  // Titok csak egyféle van, és csak env-en át jön.
  for (const line of code.filter((l) => l.includes('secrets.'))) assert.equal(line.trim(), 'APPCHECK_DEBUG_TOKEN: ${{ secrets.APPCHECK_DEBUG_TOKEN }}');

  // Az actionök teljes commit SHA-ra rögzítve, mellettük a verzió.
  const uses = code.filter((l) => /^\s*-?\s*uses:/.test(l));
  assert.equal(uses.length, 2);
  for (const line of uses) assert.match(line, /uses: actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line);

  // Indítás: kézzel mindig, ütemezve csak óránként a 23. percben. Más indító nincs.
  const onStart = code.indexOf('on:');
  const onEnd = code.findIndex((line, i) => i > onStart && /^\S/.test(line));
  assert.ok(onStart !== -1 && onEnd > onStart);
  const triggers = code.slice(onStart + 1, onEnd).filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim());
  assert.ok(triggers.includes('workflow_dispatch:'));
  for (const trigger of triggers) assert.ok(['workflow_dispatch:', 'schedule:'].includes(trigger), trigger);
  const crons = trimmed.filter((line) => line.includes('cron:'));
  if (triggers.includes('schedule:')) {
    assert.deepEqual(crons, ['- cron: "23 * * * *"']);
    assert.equal(code[code.indexOf('  schedule:') + 1], '    - cron: "23 * * * *"');
  } else {
    assert.deepEqual(crons, []);
  }
  assert.ok(text.includes('\n      dry_run:\n') && text.includes('\n        type: boolean\n        default: true\n'));

  // Jogosultság: felül semmi, a jobon csak a kettő, ami kell.
  assert.ok(code.includes('permissions: {}'));
  assert.equal(count(/^\s*permissions:/), 2);
  assert.ok(text.includes('\n    permissions:\n      contents: write\n      pages: write\n    steps:\n'));
  assert.equal(count(/:\s*write\b/), 2);
  assert.ok(!text.includes('write-all'));

  // Csak ebben a repóban, csak a main ágról, egyszerre egy futás, 5 perc.
  assert.ok(code.includes("    if: github.ref == 'refs/heads/main' && github.repository == 'epatrik107/pilates'"));
  assert.ok(text.includes('\nconcurrency:\n  group: publish-static\n  cancel-in-progress: false\n'));
  assert.ok(code.includes('    timeout-minutes: 5'));

  // Commit: csak a három engedélyezett fájl, név szerint, a kétféle ellenőrzés után.
  assert.deepEqual(trimmed.filter((line) => /\bgit add\b/.test(line)), ['git add -- prices.html index.html sitemap.xml']);
  assert.ok(text.includes([
    '                prices.html|index.html|sitemap.xml) ;;',
    '                *)',
    '                  echo "::error::Nem engedélyezett fájl változott, nincs commit."',
    '                  exit 1',
    '                  ;;'
  ].join('\n')));
  assert.equal(count(/\) ;;$/), 1);
  const order = [
    'set -euo pipefail',
    'node tools/publish-static.mjs --write',
    'untracked="$(git ls-files --others --exclude-standard)"',
    'changed="$(git diff --name-only)"',
    'done <<< "$changed"',
    'git add -- prices.html index.html sitemap.xml',
    'git commit --quiet -m "$COMMIT_MESSAGE"',
    'if git push --quiet origin HEAD:refs/heads/main; then'
  ].map((line) => trimmed.indexOf(line));
  assert.ok(order.every((index) => index !== -1), `missing step: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(code.includes('          COMMIT_MESSAGE: "Update the static price list from the admin data"'));
  assert.equal(count(/\bgit commit\b/), 1);

  // Push: egyetlen, erőltetés nélkül.
  assert.equal(count(/\bgit push\b/), 1);
  assert.ok(!/--force|--force-with-lease|\s-f\b|\+HEAD|\+refs|--mirror|--no-verify/.test(text));

  // Pages build: akkor is kér, ha az utolsó build hibával ért véget.
  assert.ok(text.includes('if [ "$built" = "$head" ] && [ "$status" != "errored" ]; then'));
  assert.ok(text.includes('gh api --method POST "repos/$GITHUB_REPOSITORY/pages/builds"'));
}

const readWorkflow = () => readFileSync(join(REPO, '.github', 'workflows', 'publish-static.yml'), 'utf8');
const enableSchedule = (source) => source.replace('  # schedule:\n  #   - cron: "23 * * * *"', '  schedule:\n    - cron: "23 * * * *"');

test('the workflow keeps its guard rails', () => {
  checkWorkflow(readWorkflow());
});

test('the workflow may run by hand only or hourly at minute 23, nothing else', () => {
  // A repóban bármelyik állapot lehet: kikommentelve vagy bekapcsolva.
  const source = readWorkflow();
  const off = source.replace('  schedule:\n    - cron: "23 * * * *"', '  # schedule:\n  #   - cron: "23 * * * *"');
  const on = enableSchedule(off);
  assert.notEqual(on, off);
  checkWorkflow(off);
  checkWorkflow(on);
  for (const cron of ['"* * * * *"', '"23 */2 * * *"', '"0 * * * *"']) {
    assert.throws(() => checkWorkflow(on.replace('"23 * * * *"', cron)), cron);
  }
  assert.throws(() => checkWorkflow(on.replace('    - cron: "23 * * * *"', '    - cron: "23 * * * *"\n    - cron: "53 * * * *"')));
  assert.throws(() => checkWorkflow(off.replace('  workflow_dispatch:', '  push:\n    branches: [main]\n  workflow_dispatch:')));
  assert.throws(() => checkWorkflow(off.replace('  workflow_dispatch:', '  pull_request_target:\n  workflow_dispatch:')));
});

test('weakening any guard rail of the workflow is caught', () => {
  const source = readWorkflow();
  const mutations = {
    'git add -u': (s) => s.replace('git add -- prices.html index.html sitemap.xml', 'git add -u'),
    'git add -A': (s) => s.replace('git add -- prices.html index.html sitemap.xml', 'git add -A'),
    'git add .': (s) => s.replace('git add -- prices.html index.html sitemap.xml', 'git add .'),
    'git add with one more file': (s) => s.replace('git add -- prices.html index.html sitemap.xml', 'git add -- prices.html index.html sitemap.xml sw.js'),
    'second git add': (s) => s.replace('            git commit --quiet', '            git add -u\n            git commit --quiet'),
    'case allowlist widened': (s) => s.replace('prices.html|index.html|sitemap.xml) ;;', 'prices.html|index.html|sitemap.xml|sw.js) ;;'),
    'case allowlist accepts everything': (s) => s.replace('                *)\n                  echo "::error::Nem engedélyezett fájl változott, nincs commit."\n                  exit 1', '                *)\n                  true'),
    'case allowlist removed': (s) => s.replace(/            while IFS= read -r file; do[\s\S]*?done <<< "\$changed"\n/, ''),
    'allowlist check after the commit': (s) => s.replace('            git add -- prices.html index.html sitemap.xml\n            git commit --quiet -m "$COMMIT_MESSAGE"\n', '').replace('            changed="$(git diff --name-only)"', '            git add -- prices.html index.html sitemap.xml\n            git commit --quiet -m "$COMMIT_MESSAGE"\n            changed="$(git diff --name-only)"'),
    'untracked check removed': (s) => s.replace('untracked="$(git ls-files --others --exclude-standard)"', 'untracked=""'),
    'errexit removed': (s) => s.replace('          set -euo pipefail\n\n          git config', '          git config'),
    'top-level permissions removed': (s) => s.replace('permissions: {}\n', ''),
    'top-level permissions write-all': (s) => s.replace('permissions: {}', 'permissions: write-all'),
    'extra job permission': (s) => s.replace('      pages: write\n', '      pages: write\n      actions: write\n'),
    'job permissions dropped': (s) => s.replace('    permissions:\n      contents: write\n      pages: write\n', ''),
    'push --force': (s) => s.replace('git push --quiet origin', 'git push --quiet --force origin'),
    'push --force-with-lease': (s) => s.replace('git push --quiet origin', 'git push --force-with-lease origin'),
    'push -f': (s) => s.replace('git push --quiet origin', 'git push -f origin'),
    'push +HEAD': (s) => s.replace('origin HEAD:refs/heads/main', 'origin +HEAD:refs/heads/main'),
    'second push': (s) => s.replace('            attempt=$((attempt + 1))', '            git push origin HEAD:refs/heads/other\n            attempt=$((attempt + 1))'),
    'main condition removed': (s) => s.replace("github.ref == 'refs/heads/main' && ", ''),
    'repository condition removed': (s) => s.replace(" && github.repository == 'epatrik107/pilates'", ''),
    'job condition removed': (s) => s.replace(/    if: github\.ref == .*\n/, ''),
    'concurrency removed': (s) => s.replace('concurrency:\n  group: publish-static\n  cancel-in-progress: false\n', ''),
    'concurrency cancels the running job': (s) => s.replace('cancel-in-progress: false', 'cancel-in-progress: true'),
    'timeout raised': (s) => s.replace('timeout-minutes: 5', 'timeout-minutes: 60'),
    'expression in a run line': (s) => s.replace('run: node tools/publish-static.mjs --dry-run', 'run: node tools/publish-static.mjs --dry-run ${{ inputs.dry_run }}'),
    'secret in a run line': (s) => s.replace('run: node tools/publish-static.mjs --dry-run', 'run: echo "${{ secrets.APPCHECK_DEBUG_TOKEN }}"'),
    'action by tag': (s) => s.replace(/actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/, 'actions/checkout@v7'),
    'commit message from data': (s) => s.replace('COMMIT_MESSAGE: "Update the static price list from the admin data"', 'COMMIT_MESSAGE: ${{ github.event.head_commit.message }}'),
    'dry run off by default': (s) => s.replace('        default: true', '        default: false'),
    'errored Pages build ignored': (s) => s.replace(' && [ "$status" != "errored" ]', '')
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const mutated = mutate(source);
    assert.notEqual(mutated, source, `the mutation "${name}" changed nothing`);
    assert.throws(() => checkWorkflow(mutated), `not caught: ${name}`);
  }
});
