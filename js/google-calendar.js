// ═══════════════════════════════════════════════════════════
//  ÁTMENETI CSONK (H5): a Google Naptár szinkron megszűnt.
//  Az oldalak már nem töltik be ezt a fájlt. Csak azért maradt meg, hogy az
//  élesítés előtti, gyorsítótárból jövő bookings.html és js/bookings.js (amelyek
//  még innen importálnak) ne álljanak le, ha az új fájlokkal keverednek.
//  2027. február 1. után törölhető (addigra a régi gyorsítótár mindenhol
//  lecserélődik), a firebase-config.js
//  googleCalendarConfig és a bookings.js saveCalendarEventId exportjával együtt.
// ═══════════════════════════════════════════════════════════

// A régi oldal „Naptár" linkje: előre kitöltött esemény a Google Naptár weboldalán.
export function generateGoogleCalendarUrl(classData) {
  const stamp = (addMinutes = 0) => {
    const [y, m, d] = classData.date.split('-').map(Number);
    const [h, min]  = classData.startTime.split(':').map(Number);
    const dt = new Date(y, m - 1, d, h, min + addMinutes);
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}${pad(dt.getMonth()+1)}${pad(dt.getDate())}T${pad(dt.getHours())}${pad(dt.getMinutes())}00`;
  };
  const params = new URLSearchParams({
    action:   'TEMPLATE',
    text:     classData.title,
    dates:    `${stamp()}/${stamp(classData.duration || 60)}`,
    details:  `Edzo: ${classData.instructorName || ''}\n${classData.description || ''}\n\nFoglalva a Balance Studio alkalmazasbol`,
    location: classData.location || 'Balance Studio',
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// A szinkron soha nem áll készen: a régi oldal a sima linket mutatja.
export function isGoogleCalendarAPIConfigured() { return false; }
export async function initGoogleCalendarAPI() { return false; }
export async function addEventToGoogleCalendar() { throw new Error('A naptárszinkron megszűnt.'); }
export async function removeEventFromGoogleCalendar() { return false; }
