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
