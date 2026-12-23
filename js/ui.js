import { auth, onAuthStateChanged } from './firebase-config.js';
import { logoutUser, getUserProfile, ensureUserProfile } from './auth.js';
// Névtér-import, ugyanazért, mint lent a site.js-nél: egy régi, gyorsítótárból
// jövő auth.js-ben még nincs declineTerms, és ettől nem állhat le a menü.
import * as authApi from './auth.js';
import { escapeHtml, formatDate, safeNextPath } from './format.js';
// Névtér-import: ha élesítés után egy régi, gyorsítótárból jövő site.js-ben még
// nincsenek meg az új függvények, az oldal ne álljon le (a nevesített import
// ilyenkor SyntaxErrorral az egész modult megállítaná), csak a menü maradjon
// a régi a következő betöltésig.
import * as site from './site.js';
const { initSite, markCurrentNav, setSignedInHint, currentPage } = site;

// A többi oldal továbbra is innen importálja őket.
export { escapeHtml, formatDate };
export { initCookieConsent, initConsentEmbeds, setSignedInHint } from './site.js';


// ── Password strength validation ────────────────────────────
export function validatePassword(password) {
  const checks = [
    { ok: password.length >= 8,    msg: 'Minimum 8 karakter' },
    { ok: /[A-Z]/.test(password),  msg: 'Legalább egy nagybetű (A-Z)' },
    { ok: /[a-z]/.test(password),  msg: 'Legalább egy kisbetű (a-z)' },
    { ok: /[0-9]/.test(password),  msg: 'Legalább egy szám (0-9)' },
  ];
  const errors = checks.filter(c => !c.ok).map(c => c.msg);
  const strength = checks.filter(c => c.ok).length;
  return { valid: errors.length === 0, errors, strength, checks };
}

// ── Client-side rate limiter (UX only, not a security boundary) ─
// This deters casual abuse but is trivially bypassed (in-memory,
// resets on reload). Real protection comes from Firebase App Check
// (see firebase-config.js) which validates requests server-side.
const rateLimitMap = new Map();

export function checkRateLimit(action, maxAttempts = 5, windowMs = 60000) {
  const now   = Date.now();
  const entry = rateLimitMap.get(action) || { attempts: [], blockedUntil: 0 };

  if (now < entry.blockedUntil) {
    const waitSec = Math.ceil((entry.blockedUntil - now) / 1000);
    return { allowed: false, message: `Túl sok próbálkozás. Várj ${waitSec} másodpercet.` };
  }

  entry.attempts = entry.attempts.filter(t => now - t < windowMs);
  entry.attempts.push(now);

  if (entry.attempts.length > maxAttempts) {
    entry.blockedUntil = now + windowMs;
    entry.attempts = [];
    rateLimitMap.set(action, entry);
    return { allowed: false, message: 'Túl sok próbálkozás. Várj egy percet.' };
  }

  rateLimitMap.set(action, entry);
  return { allowed: true };
}

// ── Toast notifications ─────────────────────────────────────
// duration: meddig látszik (ms). Hosszabb üzenethez adj többet.
// Visszaadja az elemet, így a hívó korábban is leveheti (toast.remove()).
export function showToast(message, type = 'success', duration = 3500) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }
  // Képernyőolvasónak: az értesítések felolvasódnak.
  container.setAttribute('aria-live', 'polite');

  const known = ['success', 'error', 'info', 'warning'];
  const kind = known.includes(type) ? type : 'info';
  const toast = document.createElement('div');
  toast.className = `alert toast-msg toast-${kind} py-2 px-3 rounded shadow-sm small fw-medium`;
  toast.textContent = message;
  container.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add('is-shown'));
  setTimeout(() => {
    toast.classList.remove('is-shown');
    setTimeout(() => toast.remove(), 300);
  }, Number(duration) > 0 ? Number(duration) : 3500);
  return toast;
}

// ── Confirmation modal ──────────────────────────────────────
// Promise<boolean>: igen = true, mégse / Escape / a háttérre kattintás = false.
// Az ablak bent tartja a fókuszt (Tab, Shift+Tab), nyitáskor a „Mégse” gombra
// kerül (a biztonságosabb válasz), záráskor a fókusz oda tér vissza, ahonnan nyitották.
// confirmLabel: az elsődleges gomb felirata (alapból „Igen"). A régi hívások
// egy paraméterrel hívják, ezért a második paraméter elhagyható.
let confirmSeq = 0;
export function showConfirm(message, { confirmLabel = 'Igen' } = {}) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const id = `confirm-${++confirmSeq}`;
    const overlay = document.createElement('div');
    overlay.className = 'modal-backdrop-custom';
    overlay.innerHTML = `
      <div class="bg-white rounded-3 shadow-lg p-4 confirm-dialog" role="alertdialog" aria-modal="true"
           aria-describedby="${id}-text" tabindex="-1">
        <p class="mb-4" id="${id}-text">${escapeHtml(message)}</p>
        <div class="d-flex justify-content-end gap-2">
          <button type="button" id="confirm-no" class="btn btn-outline-secondary btn-sm btn-tap px-3">Mégse</button>
          <button type="button" id="confirm-yes" class="btn btn-danger btn-sm btn-tap px-3">${escapeHtml(String(confirmLabel || 'Igen'))}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const dialog = overlay.querySelector('.confirm-dialog');
    const noBtn = overlay.querySelector('#confirm-no');
    const yesBtn = overlay.querySelector('#confirm-yes');
    // A háttér (és a rajta kívüli tartalom) a képernyőolvasó elől rejtve, amíg nyitva az ablak.
    const hidden = [...document.body.children].filter(el => el !== overlay && !el.hasAttribute('inert'));
    hidden.forEach(el => el.setAttribute('inert', ''));

    let done = false;
    const close = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      hidden.forEach(el => el.removeAttribute('inert'));
      overlay.remove();
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); return; }
      if (e.key !== 'Tab') return;
      const items = [noBtn, yesBtn];
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      if (e.shiftKey) items[i <= 0 ? items.length - 1 : i - 1].focus();
      else items[i === -1 || i === items.length - 1 ? 0 : i + 1].focus();
    };
    document.addEventListener('keydown', onKey, true);
    yesBtn.onclick = () => close(true);
    noBtn.onclick  = () => close(false);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
    noBtn.focus();
  });
}

// ── Loading spinner ─────────────────────────────────────────
export function showLoading(container) {
  container.innerHTML = `
    <div class="d-flex justify-content-center py-5">
      <div class="spinner-border spinner-sage" role="status" style="width:2.5rem;height:2.5rem;border-width:3px">
        <span class="visually-hidden">Betöltés...</span>
      </div>
    </div>`;
}

// ── Navbar initialization (Bootstrap) ───────────────────────
// A menü statikus a HTML-ben (index, árlista, óratípusok, GYIK, Rólam,
// Bejelentkezés, Regisztráció, témaváltó). Belépett vendégnél ez a függvény
// elrejti a [data-nav-guest] pontokat, és [data-nav-user] pontokat ad hozzá.
// Az utolsó ismert állapotból (bs-nav-user) ezeket a theme.js már az első
// festés előtt kiteszi; itt az auth és a profil csak megerősíti vagy javítja,
// így oldalváltáskor nem tűnnek el. A Kijelentkezés gombot a site.js kezeli.
// A belépés és a regisztráció oldalon nem fut (az ensureUserProfile írhat).
export function initNavbar() {
  initSite();

  const navLinks = document.getElementById('nav-links');
  const navRight = document.getElementById('nav-right');
  if (!navLinks || !navRight) return;
  const guestItems = [...navRight.querySelectorAll('[data-nav-guest]')];
  let gen = 0; // kijelentkezés vagy fiókváltás az ensureUserProfile alatt

  // Tartalék: élesítés után egy régi (gyorsítótárból jövő) site.js vagy
  // theme.js mellett a belépett pontokat a ui.js rajzolja ki.
  const fallback = !site.showNavUser || !window.bsNavUser?.render;
  const dropNavUser = () => {
    site.hideNavUser?.();
    document.querySelectorAll('[data-nav-user]').forEach(li => li.remove());
  };
  const drawFallback = (s) => {
    document.querySelectorAll('[data-nav-user]').forEach(li => li.remove());
    const item = (el, cls = '') => {
      const li = document.createElement('li');
      li.className = `nav-item ${cls}`.trim();
      li.setAttribute('data-nav-user', '');
      li.append(el);
      return li;
    };
    const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, textContent: text });
    const link = (href, text) => item(Object.assign(el('a', 'nav-link', text), { href }));
    navLinks.append(s.admin ? link('admin.html', 'Admin') : link('bookings.html', 'Foglalásaim'), link('profile.html', 'Profilom'));
    const btn = Object.assign(el('button', 'nav-link nav-logout fw-medium border-0 bg-transparent', 'Kijelentkezés'), { type: 'button', id: 'logout-btn' });
    // A régi site.js-ben nincs delegált kezelő; az újjal ne fusson kétszer.
    if (!site.showNavUser) btn.addEventListener('click', async () => {
      await logoutUser();
      setSignedInHint(false);
      window.location.href = 'login.html';
    });
    const themeItem = navRight.querySelector('[data-nav-theme]');
    navRight.insertBefore(item(el('span', 'navbar-text small fw-medium text-sage nav-hello', `Szia, ${s.name}!`), 'd-none d-lg-flex align-items-center'), themeItem);
    navRight.insertBefore(item(btn), themeItem);
  };

  onAuthStateChanged(auth, async (user) => {
    const my = ++gen;

    if (!user) {
      guestItems.forEach(li => { li.hidden = false; });
      setSignedInHint(false); // a belépett pontok és a tárolt állapot is törlődik
      if (fallback) dropNavUser();
      markCurrentNav();
      showTermsSignedOutNotice();
      return;
    }

    // Másik fiók lépett be (például egy másik fülön): a régi neve és admin
    // pontja azonnal eltűnik, nem várja meg a profilt. A tárolt és a kitett
    // pontok uid-ját is összevetjük.
    const known = site.readNavUser?.();
    const shownUid = navRight.getAttribute('data-nav-user-uid');
    if ((known && known.uid !== user.uid) || (shownUid && shownUid !== user.uid)) dropNavUser();

    guestItems.forEach(li => { li.hidden = true; });
    setSignedInHint(true);

    const profile = await ensureUserProfile(user).catch(() => null);
    if (my !== gen) return;
    // Google-fiókkal belépett vendég, aki még nem fogadta el a Házirendet:
    // nincs profilja, és amíg el nem fogadja, a belépés oldal lépésére kerül.
    if (profile?._termsPending) {
      const step = termsStep();
      if (step === 'redirect') return;
      // A függő (profil nélküli) fiók törlődik, ha a belépés friss; különben
      // csak kijelentkeztetünk. Ablak itt nem nyílik (nem gombnyomás). Utána az
      // onAuthStateChanged a vendég menüt rajzolja ki, és megmutatja az üzenetet.
      if (step === 'signout') {
        markTermsSignedOut(true);
        await (authApi.declineTerms
          ? authApi.declineTerms(user, { interactive: false })
          : logoutUser()).catch(() => {});
        if (auth.currentUser) markTermsSignedOut(false);
        return;
      }
    }
    // Profilhiba (időtúllépés, offline) esetén ugyanennek a fióknak a tárolt
    // állapota marad, nem írjuk felül az alapértelmezettel (például admin).
    const sameKnown = known && known.uid === user.uid ? known : null;
    const state = (!profile || profile._fallback) && sameKnown ? sameKnown : {
      uid: user.uid,
      admin: profile?.role === 'admin',
      name: profile?.name || user.displayName || 'Felhasználó'
    };
    if (fallback) drawFallback(state);
    site.showNavUser?.(state);
    markCurrentNav();
  });
}

// A Házirend és az Adatvédelmi tájékoztató az elfogadás előtt is olvasható.
const TERMS_FREE_PAGES = new Set(['terms.html', 'privacy.html', 'login.html', 'register.html']);
const TERMS_REDIRECT_KEY = 'bs-terms-redirect';
const TERMS_REDIRECT_PAUSE_MS = 5000;

// 'redirect': elindult az átirányítás az elfogadási lépésre.
// 'signout':  néhány másodpercen belül már volt átirányítás, a vendég mégis
//             itt van (elnavigált a lépésről, vagy egy régi, gyorsítótárból jövő
//             belépés oldal azonnal visszaküldte). Oda-vissza ugrálás helyett
//             kijelentkeztetjük: profil nélkül belépve nem maradhat.
// null:       ezen az oldalon nincs teendő (a két dokumentum olvasható).
function termsStep() {
  if (TERMS_FREE_PAGES.has(currentPage())) return null;
  try {
    const last = Number(sessionStorage.getItem(TERMS_REDIRECT_KEY)) || 0;
    if (Date.now() - last < TERMS_REDIRECT_PAUSE_MS) return 'signout';
    sessionStorage.setItem(TERMS_REDIRECT_KEY, String(Date.now()));
  } catch { /* tároló nélkül is átirányítunk */ }
  window.location.replace(loginUrl('terms=required&'));
  return 'redirect';
}

// A Házirend elfogadása nélküli kijelentkeztetés üzenete. A jelzés a
// munkamenet-tárolóban van, mert védett oldalon a kijelentkezés azonnal a
// belépés oldalra visz: ott is meg kell jelennie. Másfél másodperc múlva törlődik.
const TERMS_SIGNED_OUT_KEY = 'bs-terms-signed-out';
const TERMS_SIGNED_OUT_TEXT = 'Kijelentkeztettünk, mert a Házirendet még nem fogadtad el. Bármikor újra beléphetsz a Google-fiókoddal, és ott elfogadhatod.';
let termsNoticeShown = false;

function markTermsSignedOut(on) {
  try {
    if (on) sessionStorage.setItem(TERMS_SIGNED_OUT_KEY, '1');
    else sessionStorage.removeItem(TERMS_SIGNED_OUT_KEY);
  } catch { /* tároló nélkül nincs üzenet */ }
}

function showTermsSignedOutNotice() {
  if (termsNoticeShown) return;
  try {
    if (!sessionStorage.getItem(TERMS_SIGNED_OUT_KEY)) return;
  } catch { return; }
  termsNoticeShown = true;
  showToast(TERMS_SIGNED_OUT_TEXT, 'info', 9000);
  setTimeout(() => markTermsSignedOut(false), 1500);
}

// A belépés oldalnak (ott nincs initNavbar): ha a vendég az előző oldalon így
// lett kijelentkeztetve, visszaadja az üzenetet, és törli a jelzést.
// keep: false esetén (a vendég mégis be van lépve) csak törli.
export function takeTermsSignedOutNotice(keep = true) {
  try {
    if (!sessionStorage.getItem(TERMS_SIGNED_OUT_KEY)) return null;
    sessionStorage.removeItem(TERMS_SIGNED_OUT_KEY);
  } catch { return null; }
  return keep ? TERMS_SIGNED_OUT_TEXT : null;
}

// A foglalás visszautasítása után (a szerver szerint még nincs elfogadva a
// Házirend): a belépés oldal elfogadási lépésére visz, onnan ide tér vissza.
export function goToTermsStep() {
  window.location.replace(loginUrl('terms=required&'));
}

// A védett oldalról a belépés után ide térünk vissza (login.html?next=...).
function loginUrl(extra = '') {
  const here = currentPage();
  let next = safeNextPath(here + location.search + location.hash);
  if (next === 'index.html') next = safeNextPath(here);
  return `login.html?${extra}next=${encodeURIComponent(next)}`;
}

// ── Page protection (auth guard) ────────────────────────────
export function requireAuth(callback) {
  onAuthStateChanged(auth, (user) => {
    if (!user) { window.location.href = loginUrl(); return; }
    if (!user.emailVerified) {
      window.location.href = loginUrl('verified=required&');
      return;
    }
    callback(user);
  });
}

// Az admin oldal védelme. Kidobni csak akkor szabad, ha a profil megjött a
// kiszolgálótól, és nem admin (vagy nincs profil). Ha a profil lassan jön vagy
// nem tölthető be (gyenge térerő), nincs átirányítás: „Betöltés..." üzenet
// látszik, és a betöltés magától, illetve gombnyomásra újraindul.
const ADMIN_SLOW_NOTICE_MS = 6000;  // ennyi várakozás után jelenik meg az üzenet
// Hiba után ennyit várunk a következő próbáig: 4, 8, 15, 30, 60 mp, utána
// mindig 60 mp. Gyenge térerőnél így nem megy ki percenként 15 kérés.
const ADMIN_RETRY_STEPS_MS = [4000, 8000, 15000, 30000, 60000];
// Ezeknél a hibáknál a kiszolgáló elutasította a kérést. Ez többnyire
// kijelentkezést és belépést kíván, de gyenge térerőnél is előfordulhat (nem
// frissült időben az App Check- vagy a belépési token), ezért lassan, 60
// mp-enként és a hálózat visszatérésekor is újrapróbáljuk, csak más szöveggel.
const ADMIN_DENIED_CODES = new Set(['permission-denied', 'unauthenticated']);
const ADMIN_DENIED_RETRY_MS = 60000;
const ADMIN_WAIT_ID = 'admin-wait-notice';
const ADMIN_WAIT_TEXT = 'Betöltés... Lassú a kapcsolat, a jogosultságodat még nem sikerült ellenőrizni. Az oldal magától is újrapróbálja.';
const ADMIN_DENIED_TEXT = 'A kiszolgáló nem engedte ellenőrizni a jogosultságodat. Töltsd újra az oldalt, és ha így sem megy, jelentkezz ki és be újra, vagy szólj a fejlesztőnek.';

// text: a fő üzenet. retry: hiba utáni várakozásnál a gomb azonnal
// újrapróbál; betöltés közben nincs gomb. next: a következő próba ideje.
// Csak azt írja át, ami változott: a dobozt a képernyőolvasó élő régióként
// figyeli, és a másodpercenkénti, azonos tartalmú újraírást (a fő szöveg, a
// gomb) újabb bejelentésként olvashatná fel.
function showAdminWait({ text = ADMIN_WAIT_TEXT, retry = null, next = '' } = {}) {
  let box = document.getElementById(ADMIN_WAIT_ID);
  if (!box) {
    box = document.createElement('div');
    box.id = ADMIN_WAIT_ID;
    box.className = 'alert alert-sage d-flex flex-wrap align-items-center justify-content-between gap-2';
    box.setAttribute('role', 'status');
    const texts = document.createElement('div');
    const main = document.createElement('p');
    main.className = 'small mb-0 admin-wait-text';
    // A visszaszámlálás másodpercenként frissül: a képernyőolvasó ne olvassa fel minden lépését.
    const countdown = document.createElement('p');
    countdown.className = 'small mb-0 mt-1 admin-wait-next';
    countdown.setAttribute('aria-live', 'off');
    texts.append(main, countdown);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sage-outline btn-tap px-4';
    btn.textContent = 'Újrapróbálom';
    box.append(texts, btn);
    (document.querySelector('main') || document.body).prepend(box);
  }
  const main = box.querySelector('.admin-wait-text');
  if (main.textContent !== text) main.textContent = text;
  const countdown = box.querySelector('.admin-wait-next');
  if (countdown.textContent !== next) countdown.textContent = next;
  if (countdown.hidden !== !next) countdown.hidden = !next;
  const btn = box.querySelector('button');
  if (btn.hidden !== !retry) btn.hidden = !retry;
  if (btn.onclick !== (retry || null)) btn.onclick = retry || null;
}

function hideAdminWait() {
  document.getElementById(ADMIN_WAIT_ID)?.remove();
}

// Várakozás a következő próbáig. Eredménye: 'timer' (letelt az idő), 'online'
// (visszajött a hálózat), 'button' (az admin a gombra nyomott) vagy 'stopped'
// (kijelentkezés, fiókváltás). Rejtett fülön nem indul próba: ha közben letelik
// az idő vagy visszajön a hálózat, a próba akkor indul, amikor a fül újra
// látható.
function waitForAdminRetry(delayMs, text, onStop) {
  return new Promise((resolve) => {
    const due = Date.now() + delayMs;
    let ready = null; // rejtett fülön már esedékes próba oka
    let timer = null;
    let tick = null;
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(tick);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
    const finish = (how) => { cleanup(); resolve(how); };
    const fire = (how) => { if (document.hidden) ready = ready || how; else finish(how); };
    const onOnline = () => fire('online');
    const onVisible = () => { if (!document.hidden && ready) finish(ready); };
    const next = () => {
      const s = Math.max(0, Math.ceil((due - Date.now()) / 1000));
      return s > 0 ? `Újrapróbálom ${s} mp múlva.` : '';
    };
    const retry = () => finish('button'); // egy példány: a gomb kezelője nem cserélődik másodpercenként
    const draw = () => showAdminWait({ text, retry, next: next() });
    onStop(() => finish('stopped'));
    draw();
    timer = setTimeout(() => fire('timer'), delayMs);
    tick = setInterval(draw, 1000);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
  });
}

export function requireAdmin(callback) {
  let gen = 0;          // kijelentkezés vagy fiókváltás a profil betöltése alatt
  let stopWait = null;  // a folyamatban lévő várakozás leállítása
  let doneUid = null;   // ezzel a fiókkal a visszahívás már lefutott
  onAuthStateChanged(auth, async (user) => {
    const my = ++gen;
    stopWait?.();
    stopWait = null;
    if (!user) { hideAdminWait(); window.location.href = loginUrl(); return; }

    // A visszahívás egyszer fut le. Ugyanazzal a fiókkal nincs teendő; másik
    // fióknál az oldal újratöltődik, és elölről ellenőrzi az új fiókot, így a
    // régi fiók adatai és kezelői nem keverednek az újjal.
    if (doneUid) {
      if (doneUid !== user.uid) window.location.reload();
      return;
    }

    let profile;
    let step = 0;
    // A próba alatti szöveg: elutasított jogosultság után is az marad, nem vált
    // 60 mp-enként a „lassú a kapcsolat" szövegre.
    let attemptText = ADMIN_WAIT_TEXT;
    for (;;) {
      const slow = setTimeout(() => { if (my === gen) showAdminWait({ text: attemptText }); }, ADMIN_SLOW_NOTICE_MS);
      let error = null;
      try {
        profile = await getUserProfile(user.uid, { strict: true });
      } catch (err) {
        error = err;
      }
      clearTimeout(slow);
      if (my !== gen) return;
      if (!error) break;

      const denied = ADMIN_DENIED_CODES.has(error?.code);
      const delay = denied ? ADMIN_DENIED_RETRY_MS : ADMIN_RETRY_STEPS_MS[Math.min(step, ADMIN_RETRY_STEPS_MS.length - 1)];
      step++;
      attemptText = denied ? ADMIN_DENIED_TEXT : ADMIN_WAIT_TEXT;
      const how = await waitForAdminRetry(delay, attemptText, (stop) => { stopWait = stop; });
      // Egy újabb belépési állapot már a saját várakozását tarthatja: azt nem töröljük.
      if (my === gen) stopWait = null;
      if (my !== gen || how === 'stopped') return;
      // Visszajött a hálózat: a lépcső elölről kezdődik.
      if (how === 'online') step = 0;
      showAdminWait({ text: attemptText }); // próba közben nincs gomb
    }
    hideAdminWait();

    if (profile?.role !== 'admin') {
      window.location.href = 'index.html';
      showToast('Nincs jogosultságod az oldal megtekintéséhez!', 'error');
      return;
    }
    doneUid = user.uid;
    callback(user, profile);
  });
}

// ── Helper functions ────────────────────────────────────────
export function formatDateShort(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('hu-HU', { month: 'short', day: 'numeric', weekday: 'short' });
}

export function getTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
