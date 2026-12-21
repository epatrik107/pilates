// Firebase nélküli oldalkeret: minden oldal betölti a Bootstrap után
// (<script type="module" src="js/site.js">). A menü a HTML-ben statikus,
// ez a modul csak a viselkedést adja: témaváltó, menügomb tartalék kezelése,
// sütisáv, hozzájárulást igénylő beágyazások, az aktuális oldal jelölése.
// A ui.js innen importál, és a régi neveket újraexportálja.

const SIGNED_IN_KEY = 'bs-signed-in';

function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* tiltott tároló, privát mód */ }
}

// ── Belépett állapot jelzése (a theme.js a head-ben olvassa) ──
// A CSS a html[data-auth="in"] alatt elrejti a vendég menüpontjait, így
// bejelentkezett vendégnél nem villan fel a „Bejelentkezés".
export function setSignedInHint(signedIn) {
  authKnown = true;
  storageSet(SIGNED_IN_KEY, signedIn ? '1' : null);
  if (signedIn) document.documentElement.setAttribute('data-auth', 'in');
  else document.documentElement.removeAttribute('data-auth');
}

// A jelzés túlélheti a munkamenetet (például „Maradjak bejelentkezve" nélkül
// bezárt böngésző). Ha a Firebase nem válaszol időben (lassú hálózat, offline),
// a vendég menüpontjai visszajönnek, hogy a „Bejelentkezés" mindig elérhető legyen.
let authKnown = false;
const AUTH_HINT_TIMEOUT_MS = 4000;
function expireStaleSignedInHint() {
  if (document.documentElement.getAttribute('data-auth') !== 'in') return;
  setTimeout(() => {
    if (!authKnown) document.documentElement.removeAttribute('data-auth');
  }, AUTH_HINT_TIMEOUT_MS);
}

// ── Aktuális oldal ───────────────────────────────────────────
export function currentPage() {
  const last = location.pathname.split('/').pop() || 'index.html';
  return last.includes('.') ? last : `${last}.html`;
}

export function markCurrentNav() {
  const here = currentPage();
  document.querySelectorAll('.navbar .nav-link[href]').forEach((a) => {
    const target = (a.getAttribute('href') || '').split(/[?#]/)[0];
    const isHere = target === here;
    a.classList.toggle('active', isHere);
    if (isHere) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

// ── Témaváltó ────────────────────────────────────────────────
function syncThemeToggle() {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  document.querySelectorAll('#theme-toggle').forEach((btn) => {
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
  });
}

function onThemeClick(e) {
  if (!e.target.closest?.('#theme-toggle')) return;
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  storageSet('theme', next);
  syncThemeToggle();
}

// ── Menügomb tartalék kezelése (ha a Bootstrap nem töltődött be) ──
function initNavbarToggleFallback() {
  const toggler = document.querySelector('.navbar-toggler[data-bs-target]');
  if (!toggler || toggler.dataset.navbarToggleBound === 'true') return;

  const targetSelector = toggler.getAttribute('data-bs-target');
  const collapse = targetSelector ? document.querySelector(targetSelector) : null;
  if (!collapse) return;

  toggler.dataset.navbarToggleBound = 'true';
  toggler.setAttribute('aria-controls', collapse.id);
  toggler.setAttribute('aria-expanded', collapse.classList.contains('show') ? 'true' : 'false');

  if (window.bootstrap?.Collapse) {
    collapse.addEventListener('shown.bs.collapse', () => toggler.setAttribute('aria-expanded', 'true'));
    collapse.addEventListener('hidden.bs.collapse', () => toggler.setAttribute('aria-expanded', 'false'));
    return;
  }

  toggler.addEventListener('click', () => {
    const shouldShow = !collapse.classList.contains('show');
    collapse.classList.toggle('show', shouldShow);
    toggler.setAttribute('aria-expanded', shouldShow ? 'true' : 'false');
  });
}

// ── Sütisáv ─────────────────────────────────────────────────
function getCookieConsent() {
  return storageGet('cookie-consent');
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function initCookieConsent() {
  if (getCookieConsent() || document.getElementById('cookie-banner') || !document.body) return;

  const banner = document.createElement('div');
  banner.id = 'cookie-banner';
  banner.setAttribute('role', 'region');
  banner.setAttribute('aria-label', 'Sütik');
  banner.innerHTML = `
    <div class="cookie-banner-inner">
      <p>Az oldal szükséges sütiket használ. Az „Elfogadom” a Google Térképet is engedélyezi. <a href="privacy.html" class="text-sage fw-medium">Részletek</a></p>
      <div class="cookie-banner-actions">
        <button type="button" id="cookie-reject" class="btn btn-sage-outline">Csak szükségesek</button>
        <button type="button" id="cookie-accept" class="btn btn-sage">Elfogadom</button>
      </div>
    </div>`;
  // Az oldal elejére kerül, hogy billentyűzettel ne csak legutoljára legyen elérhető.
  document.body.prepend(banner);

  // Amíg a sáv látszik, az oldal alja görgethető maradjon (ne takarja a láblécet).
  const root = document.documentElement;
  const syncHeight = () => root.style.setProperty('--cookie-banner-h', `${banner.offsetHeight}px`);
  syncHeight();
  document.body.classList.add('has-cookie-banner');
  const ro = window.ResizeObserver ? new ResizeObserver(syncHeight) : null;
  ro?.observe(banner);

  const dismiss = (val) => {
    storageSet('cookie-consent', val);
    document.dispatchEvent(new CustomEvent('cookie-consent-change', { detail: val }));
    ro?.disconnect();
    document.body.classList.remove('has-cookie-banner');
    root.style.removeProperty('--cookie-banner-h');
    if (reducedMotion()) { banner.remove(); return; }
    banner.classList.add('is-leaving');
    setTimeout(() => banner.remove(), 300);
  };
  banner.querySelector('#cookie-accept').addEventListener('click', () => dismiss('all'));
  banner.querySelector('#cookie-reject').addEventListener('click', () => dismiss('essential'));
}

// ── Hozzájárulást igénylő beágyazások (pl. Google Térkép) ────
// Az <iframe data-consent-src="..."> csak akkor kap src-t, ha a látogató
// az "Elfogadom" gombot választotta, vagy a helyőrzőn rákattint a betöltésre.
export function initConsentEmbeds() {
  const frames = [...document.querySelectorAll('iframe[data-consent-src]')]
    .filter((frame) => frame.dataset.consentBound !== 'true');
  if (!frames.length) return;
  frames.forEach((frame) => { frame.dataset.consentBound = 'true'; });

  const load = (frame) => {
    if (frame.getAttribute('src')) return;
    frame.src = frame.dataset.consentSrc;
    frame.hidden = false;
    frame.parentElement?.querySelector('[data-consent-placeholder]')?.remove();
  };
  const loadAll = () => frames.forEach(load);

  if (getCookieConsent() === 'all') { loadAll(); return; }

  frames.forEach((frame) => {
    frame.parentElement?.querySelector('[data-consent-load]')
      ?.addEventListener('click', () => load(frame));
  });
  document.addEventListener('cookie-consent-change', (e) => {
    if (e.detail === 'all') loadAll();
  });
}

// ── Indítás (egyszer fut, akárhányszor hívják) ──────────────
export function initSite() {
  if (window.__bsSiteInit) return;
  window.__bsSiteInit = true;
  document.addEventListener('click', onThemeClick);
  syncThemeToggle();
  initNavbarToggleFallback();
  markCurrentNav();
  expireStaleSignedInHint();
  initCookieConsent();
  initConsentEmbeds();
}

initSite();
