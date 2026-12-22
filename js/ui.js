import { auth, onAuthStateChanged } from './firebase-config.js';
import { logoutUser, getUserProfile, ensureUserProfile } from './auth.js';
import { escapeHtml, formatDate, safeNextPath } from './format.js';
import { initSite, markCurrentNav, setSignedInHint, currentPage } from './site.js';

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
export function showToast(message, type = 'success') {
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
  }, 3500);
}

// ── Confirmation modal ──────────────────────────────────────
// Promise<boolean>: igen = true, mégse / Escape / a háttérre kattintás = false.
// Az ablak bent tartja a fókuszt (Tab, Shift+Tab), nyitáskor a „Mégse” gombra
// kerül (a biztonságosabb válasz), záráskor a fókusz oda tér vissza, ahonnan nyitották.
let confirmSeq = 0;
export function showConfirm(message) {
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
          <button type="button" id="confirm-no" class="btn btn-outline-secondary btn-sm">Mégse</button>
          <button type="button" id="confirm-yes" class="btn btn-danger btn-sm">Igen</button>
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
// A belépés és a regisztráció oldalon nem fut (az ensureUserProfile írhat).
export function initNavbar() {
  initSite();

  const navLinks = document.getElementById('nav-links');
  const navRight = document.getElementById('nav-right');
  if (!navLinks || !navRight) return;
  const guestItems = [...navRight.querySelectorAll('[data-nav-guest]')];
  const themeItem = navRight.querySelector('[data-nav-theme]');
  let gen = 0; // kijelentkezés vagy fiókváltás az ensureUserProfile alatt

  const item = (html) => {
    const li = document.createElement('li');
    li.className = 'nav-item';
    li.setAttribute('data-nav-user', '');
    li.innerHTML = html;
    return li;
  };

  onAuthStateChanged(auth, async (user) => {
    const my = ++gen;
    document.querySelectorAll('[data-nav-user]').forEach(li => li.remove());

    if (!user) {
      guestItems.forEach(li => { li.hidden = false; });
      setSignedInHint(false);
      markCurrentNav();
      return;
    }

    guestItems.forEach(li => { li.hidden = true; });
    setSignedInHint(true);

    const profile = await ensureUserProfile(user).catch(() => null);
    if (my !== gen) return;
    const role = profile?.role || 'user';
    const name = profile?.name || user.displayName || 'Felhasználó';

    navLinks.append(
      role === 'admin'
        ? item('<a href="admin.html" class="nav-link">Admin</a>')
        : item('<a href="bookings.html" class="nav-link">Foglalásaim</a>'),
      item('<a href="profile.html" class="nav-link">Profilom</a>')
    );

    const hello = item(`<span class="navbar-text small fw-medium text-sage">Szia, ${escapeHtml(name)}!</span>`);
    hello.classList.add('d-none', 'd-lg-flex', 'align-items-center');
    const logout = item('<button type="button" id="logout-btn" class="nav-link nav-logout fw-medium border-0 bg-transparent">Kijelentkezés</button>');
    navRight.insertBefore(hello, themeItem);
    navRight.insertBefore(logout, themeItem);
    logout.querySelector('button').addEventListener('click', async () => {
      await logoutUser();
      setSignedInHint(false);
      window.location.href = 'login.html';
    });

    markCurrentNav();
  });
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

export function requireAdmin(callback) {
  onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.href = loginUrl(); return; }
    const profile = await getUserProfile(user.uid);
    if (profile?.role !== 'admin') {
      window.location.href = 'index.html';
      showToast('Nincs jogosultságod az oldal megtekintéséhez!', 'error');
      return;
    }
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
