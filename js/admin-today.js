// Az admin Órák fülének „Ma" blokkja (AD1). Tiszta függvény: a már letöltött
// órákból és a mai dátumból HTML-t készít, Firebase és lekérdezés nélkül.
//
// Csak a format.js-t importálja, és onnan is csak a régóta meglévő
// escapeHtml-t: ha élesítés után egy régi, gyorsítótárból jövő fájl kerül
// mellé, egy hiányzó nevesített export az egész admin modult megállítaná.
import { escapeHtml } from './format.js';

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const byTime = (a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || '');
const noon = (dateStr) => new Date(dateStr + 'T12:00:00');

// „kedd", „december 22."
const weekday = (d) => d.toLocaleDateString('hu-HU', { weekday: 'long' });
const monthDay = (d) => d.toLocaleDateString('hu-HU', { month: 'long', day: 'numeric' });

// A blokk fejléce: „Ma, kedd, december 22."
export function todayTitle(now = new Date()) {
  return `Ma, ${weekday(now)}, ${monthDay(now)}`;
}

// A következő, nem lemondott óra a mai nap után (a mai órák nem számítanak).
export function nextClassAfterToday(classes, now = new Date()) {
  const today = ymd(now);
  return (classes || []).filter(c => !c.archived && c.date > today).sort(byTime)[0] || null;
}

// „szerda 17:30" egy héten belül, utána „január 5., hétfő 17:30".
function nextLabel(cls, now) {
  const d = noon(cls.date);
  const days = Math.round((d - noon(ymd(now))) / 864e5);
  const day = days <= 6 ? weekday(d) : `${monthDay(d)}, ${weekday(d)}`;
  return `${day} ${cls.startTime || ''}`.trim();
}

function rowHtml(cls) {
  const booked = Number(cls.currentBookings) || 0;
  const max = Number(cls.maxCapacity) || 0;
  const badge = cls.archived
    ? `<span class="badge ${cls.cancelledAt ? 'badge-cancelled' : 'bg-secondary'}">${cls.cancelledAt ? 'Lemondva' : 'Archivált'}</span>`
    : max > 0 && booked >= max ? '<span class="badge badge-full">Betelt</span>' : '';
  // data-waitlist: a „Várólistán: N" helye (egy későbbi lépés tölti ki).
  return `
        <li>
          <button type="button" class="admin-today-row${cls.archived ? ' is-archived' : ''}" data-id="${escapeHtml(String(cls.id || ''))}">
            <span class="admin-today-time">${escapeHtml(cls.startTime || '')}</span>
            <span class="admin-today-name">${escapeHtml(cls.title || '')}</span>
            <span class="admin-today-meta">
              <span class="admin-today-count">${booked}/${max} fő</span>
              ${badge}
              <span class="admin-today-waitlist" data-waitlist hidden></span>
            </span>
          </button>
        </li>`;
}

// A blokk belseje. status: 'loading' | 'loaded' | 'failed'. Hibánál üres
// szöveg (a blokk rejtve marad: az Órák listájának hibaállapota úgyis látszik).
// classes: az összes letöltött óra (archiváltak is), now: a mai nap.
export function renderAdminToday({ classes = [], now = new Date(), status = 'loaded' } = {}) {
  if (status === 'failed') return '';
  const head = `<h2 id="admin-today-title" class="admin-today-title">${escapeHtml(todayTitle(now))}</h2>`;
  if (status === 'loading') return `${head}\n      <p class="admin-today-note mb-0">Mai órák betöltése...</p>`;

  const today = ymd(now);
  const todays = (classes || []).filter(c => c.date === today).sort(byTime);
  let html = head;
  if (!todays.some(c => !c.archived)) {
    const next = nextClassAfterToday(classes, now);
    html += `\n      <p class="admin-today-note mb-0">Ma nincs órád.</p>`;
    if (next) html += `\n      <p class="admin-today-next mb-0">Következő: ${escapeHtml(nextLabel(next, now))}, ${escapeHtml(next.title || '')}</p>`;
  }
  if (todays.length) html += `\n      <ul class="admin-today-list list-unstyled mb-0${todays.some(c => !c.archived) ? '' : ' mt-2'}">${todays.map(rowHtml).join('')}\n      </ul>`;
  return html;
}
