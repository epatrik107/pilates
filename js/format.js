// Firebase nélküli segédfüggvények: a főoldal ezekkel már a Firebase
// betöltése előtt ki tudja rajzolni az órarendet. A ui.js újraexportálja őket.

// ── XSS protection: HTML escape ─────────────────────────────
export function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function formatDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('hu-HU', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'
  });
}

// ── Visszairányítás belépés után (login.html?next=...) ──────
// Csak a saját, felsorolt oldalak engedélyezettek, opcionális ?tipus= és
// #ora- résszel, vagy a felsorolt horgonyokkal (például az admin füleivel).
// Minden más (külső cím, //, \, javascript:, kódolt érték, nagybetű, túl
// hosszú szöveg) az index.html lesz.
const NEXT_PAGES = new Set([
  'index.html', 'bookings.html', 'profile.html', 'admin.html', 'prices.html',
  'class-types.html', 'faq.html', 'about.html', 'hot-pilates.html'
]);
const NEXT_RE = /^([a-z-]+\.html)(\?tipus=[a-z0-9-]{1,40})?(#(?:ora-[A-Za-z0-9_-]{1,64}|notification-section|birthday-section|orak|naptar|berletek|statisztika|beallitasok))?$/;

export function safeNextPath(raw) {
  if (typeof raw !== 'string' || raw.length > 200) return 'index.html';
  const m = NEXT_RE.exec(raw);
  return m && NEXT_PAGES.has(m[1]) ? raw : 'index.html';
}
