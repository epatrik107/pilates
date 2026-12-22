// „Tedd a kezdőképernyőre" tipp (F6). Firebase nélküli modul, csak a
// Foglalásaim oldal (bookings.html) tölti be. Egyszer jelenik meg: amint
// kint van, a tároló megjegyzi, a következő betöltéskor már nem jön elő.
//
// Mikor látszik: belépett vendégnél (html[data-auth="in"], a theme.js a
// bs-signed-in jelzőből állítja), telefonon vagy tableten, ha az oldal még
// nem telepített appként fut, és nincs kint a sütisáv. Androidos Chrome-on
// csak akkor, ha a böngésző jelzi, hogy telepíthető (beforeinstallprompt):
// ilyenkor a „Telepítés" gomb a böngésző saját ablakát nyitja. iPhone és
// iPad Safarin szöveges útmutató. Minden más esetben nem jelenik meg.

const SEEN_KEY = 'bs-install-tip-seen';

function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* tiltott tároló */ }
}

const root = document.documentElement;
const signedIn = () => root.getAttribute('data-auth') === 'in';

function isStandalone() {
  try {
    if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  } catch { /* régi böngésző */ }
  return window.navigator.standalone === true;
}

// A sütisáv amíg nincs választás, kint van (vagy most kerül ki): a tipp
// ilyenkor nem jelenik meg, a választás utáni következő oldalbetöltéskor jöhet.
function cookieBannerPending() {
  return !storageGet('cookie-consent')
    || document.body.classList.contains('has-cookie-banner')
    || !!document.getElementById('cookie-banner');
}

const ua = navigator.userAgent || '';
const isIOS = /iPhone|iPad|iPod/.test(ua)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Csak a Safari: a többi iOS-böngésző és az alkalmazásokba épített nézetek
// menüje más, ott az útmutató félrevezető lenne.
const isIOSSafari = isIOS && /Safari\//.test(ua)
  && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|YaBrowser|DuckDuckGo|Instagram|FBAN|FBAV|Line\//.test(ua);
const isAndroid = /Android/.test(ua);

function canShow() {
  return signedIn() && !isStandalone() && storageGet(SEEN_KEY) !== '1' && !cookieBannerPending();
}

let tip = null;
let ro = null;

function removeTip() {
  if (!tip) return;
  ro?.disconnect();
  ro = null;
  tip.remove();
  tip = null;
  document.body.classList.remove('has-install-tip');
  root.style.removeProperty('--install-tip-h');
}

function dismiss() {
  storageSet(SEEN_KEY, '1');
  // Ha a fókusz a tippben volt, ne vesszen el a body-n: a fő tartalomra kerül.
  const hadFocus = !!tip && tip.contains(document.activeElement);
  removeTip();
  if (hadFocus) {
    const target = document.querySelector('main h1') || document.querySelector('main');
    if (target) {
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }
  }
}

function showTip({ text, installPrompt = null }) {
  if (tip || !canShow()) return;
  tip = document.createElement('div');
  tip.id = 'install-tip';
  tip.setAttribute('role', 'region');
  tip.setAttribute('aria-label', 'Tipp: kezdőképernyő');
  tip.innerHTML = `
    <div class="install-tip-inner">
      <p class="install-tip-text"><strong>Tedd a kezdőképernyőre!</strong> <span></span></p>
      <div class="install-tip-actions">
        ${installPrompt ? '<button type="button" class="btn btn-sage-outline install-tip-install">Telepítés</button>' : ''}
        <button type="button" class="install-tip-close" aria-label="Tipp bezárása">
          <svg width="20" height="20" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
        </button>
      </div>
    </div>`;
  tip.querySelector('.install-tip-text span').textContent = text;
  tip.querySelector('.install-tip-close').addEventListener('click', dismiss);
  tip.querySelector('.install-tip-install')?.addEventListener('click', async () => {
    // A böngésző ablaka egyszer nyitható meg; a választástól függetlenül a
    // tipp többé nem jön elő.
    dismiss();
    try {
      await installPrompt.prompt();
      await installPrompt.userChoice;
    } catch { /* a böngésző elutasította */ }
  });

  // Rögzített sáv az ablak alján, a sütisávhoz hasonlóan: nem tolja el a
  // tartalmat (nincs elrendezés-ugrás), és az oldal alja a magasságával
  // görgethetőbb lesz, így egy foglalás- vagy lemondásgombot sem takar tartósan.
  document.body.append(tip);
  // Egyszeri tipp: a megjelenést rögtön megjegyezzük.
  storageSet(SEEN_KEY, '1');
  const syncHeight = () => root.style.setProperty('--install-tip-h', `${tip.offsetHeight}px`);
  syncHeight();
  document.body.classList.add('has-install-tip');
  if (window.ResizeObserver) {
    ro = new ResizeObserver(syncHeight);
    ro.observe(tip);
  }
}

// Ha a belépés jelzése közben eltűnik (kijelentkezés, lejárt jelzés), a tipp is.
new MutationObserver(() => { if (!signedIn()) removeTip(); })
  .observe(root, { attributes: true, attributeFilter: ['data-auth'] });

window.addEventListener('appinstalled', () => dismiss());

if (isAndroid) {
  window.addEventListener('beforeinstallprompt', (e) => {
    if (!canShow()) return;
    e.preventDefault();
    showTip({ text: 'Így egy koppintással elérheted a foglalásaidat.', installPrompt: e });
  });
} else if (isIOSSafari) {
  showTip({ text: 'Koppints a Megosztás gombra, majd a Főképernyőhöz adás pontra.' });
}
