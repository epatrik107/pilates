// Az órarend állapotlogikája Firebase és DOM nélkül (Node-ban is tesztelhető).
//
// 1. Pillanatkép: a legutóbb sikeresen letöltött nyilvános órarend a
//    localStorage-ban, hogy a visszatérő vendég azonnal lássa az órákat.
//    Csak nyilvános mezők kerülnek bele (fehérlista): fotó, leírás, foglalás,
//    várólista, felhasználói azonosító soha.
// 2. rowAction: egy órasor gombjának állapota. Régi (pillanatképből vett)
//    adatból soha nem ad kattintható foglalás- vagy lemondásgombot.
// 3. seatInfo, resolveTypeParam, filterClasses: a sor helyjelzése, a
//    ?tipus= paraméter feloldása és a szűrés.

export const SNAPSHOT_KEY = 'bs-schedule-v1';
export const SNAPSHOT_VERSION = 1;
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

// ── Idő ─────────────────────────────────────────────────────
export function classStart(cls) {
  return new Date(`${cls.date}T${cls.startTime || '00:00'}`);
}

export function isUpcoming(cls, now = Date.now()) {
  const t = classStart(cls).getTime();
  return Number.isFinite(t) && t > now;
}

export function getEndTime(s, dur) {
  const [h, m] = String(s || '00:00').split(':').map(Number);
  const t = h * 60 + m + (parseInt(dur) || 60);
  return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

export function getDayOfWeek(d) { return new Date(d + 'T00:00:00').getDay(); }

// ── Pillanatkép ─────────────────────────────────────────────
function str(v, max = 200) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

// Egy óra nyilvános mezői. null, ha a kötelező mezők hibásak.
export function pickPublicClass(c) {
  if (!c || typeof c !== 'object') return null;
  if (typeof c.id !== 'string' || !c.id || c.id.length > 200) return null;
  if (typeof c.date !== 'string' || !DATE_RE.test(c.date)) return null;
  if (typeof c.startTime !== 'string' || !TIME_RE.test(c.startTime)) return null;
  const duration = num(c.duration);
  const maxCapacity = num(c.maxCapacity);
  const currentBookings = num(c.currentBookings);
  if (maxCapacity === null || currentBookings === null) return null;
  return {
    id: c.id,
    date: c.date,
    startTime: c.startTime,
    duration: duration === null ? 60 : duration,
    type: str(c.type, 100),
    title: str(c.title),
    instructorName: str(c.instructorName, 100),
    maxCapacity,
    currentBookings
  };
}

function pickClassType(t) {
  if (!t || typeof t.value !== 'string' || typeof t.label !== 'string') return null;
  return { value: t.value.slice(0, 100), label: t.label.slice(0, 100) };
}

function storedSavedAt(storage) {
  try {
    const obj = JSON.parse(storage.getItem(SNAPSHOT_KEY));
    return obj && typeof obj.savedAt === 'number' ? obj.savedAt : 0;
  } catch { return 0; }
}

// { classes, classTypes, savedAt } vagy null. Soha nem dob hibát.
export function readScheduleSnapshot({ storage = defaultStorage(), now = Date.now() } = {}) {
  if (!storage) return null;
  let raw;
  try { raw = storage.getItem(SNAPSHOT_KEY); } catch { return null; }
  if (raw == null) return null;
  const drop = () => { try { storage.removeItem(SNAPSHOT_KEY); } catch { /* privát mód */ } return null; };
  let obj;
  try { obj = JSON.parse(raw); } catch { return drop(); }
  if (!obj || typeof obj !== 'object' || obj.v !== SNAPSHOT_VERSION) return drop();
  const { savedAt } = obj;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return drop();
  if (now - savedAt > MAX_AGE_MS || savedAt - now > MAX_FUTURE_SKEW_MS) return drop();
  if (!Array.isArray(obj.classes)) return drop();
  const classes = obj.classes.map(pickPublicClass).filter(c => c && isUpcoming(c, now));
  if (!classes.length) return null;
  const classTypes = Array.isArray(obj.classTypes) ? obj.classTypes.map(pickClassType).filter(Boolean) : [];
  return { classes, classTypes, savedAt };
}

// A frissen letöltött órarend mentése. fetchedAt: az élő lekérés indulása.
// Régebbi adat nem írja felül az újabbat (több nyitott fül). Üres órarendnél
// a régi pillanatkép törlődik, hogy a következő látogatás ne mutasson
// azóta törölt órákat. Soha nem dob hibát.
// A jövőbeli (hibás órájú gépen írt) tárolt időbélyeg nem tartja vissza az írást.
export function writeScheduleSnapshot(classes, classTypes, fetchedAt, { storage = defaultStorage(), now = Date.now() } = {}) {
  if (!storage || typeof fetchedAt !== 'number') return false;
  try {
    const stored = storedSavedAt(storage);
    if (stored > fetchedAt && stored - now <= MAX_FUTURE_SKEW_MS) return false;
    const list = (Array.isArray(classes) ? classes : []).map(pickPublicClass).filter(Boolean);
    if (!list.length) { storage.removeItem(SNAPSHOT_KEY); return false; }
    const types = (Array.isArray(classTypes) ? classTypes : []).map(pickClassType).filter(Boolean);
    storage.setItem(SNAPSHOT_KEY, JSON.stringify({
      v: SNAPSHOT_VERSION, savedAt: fetchedAt, classes: list, classTypes: types
    }));
    return true;
  } catch { return false; }
}

// ── Frissebb sorok megtartása ───────────────────────────────
// Egy teljes betöltés (indulás: startedAt) eredményébe beírja azokat az órákat,
// amelyekről azóta frissebb adat jött (sorfrissítés, művelet, figyelő).
// fresh: Map(classId -> { at, cls }); cls null, ha az óra kikerült. A betöltésnél
// nem frissebb bejegyzéseket törli a Mapből. Időrendben adja vissza.
export function mergeFreshClasses(classes, fresh, startedAt) {
  let list = Array.isArray(classes) ? classes : [];
  for (const [id, f] of fresh) {
    if (f.at <= startedAt) { fresh.delete(id); continue; }
    list = list.filter(c => c.id !== id);
    if (f.cls) list.push(f.cls);
  }
  return list.sort((a, b) => `${a.date} ${a.startTime || ''}`.localeCompare(`${b.date} ${b.startTime || ''}`));
}

// ── Egy sor gombja ──────────────────────────────────────────
// ctx: { phase, authKnown, signedIn, userStatus, booking, waitlistEntry,
//        pendingKind, now }
//   phase: 'snapshot' | 'live' | 'snapshot-failed'
//   userStatus: 'ready' | 'loading' | 'error' (bejelentkezve a saját adatok állapota)
//   booking: { id, bookedAtMs, freeCancelUntilMs } vagy null
//     freeCancelUntilMs: áthelyezett óránál eddig díjmentesen lemondható (0, ha nincs)
// Visszatér: { kind, label, disabled, action?, title?, bookingId?, waitlistId? }
// Csak a kattintható állapotnak van action mezője.
const PENDING_LABELS = {
  book: 'Foglalás...',
  cancel: 'Lemondás...',
  'wl-join': 'Feliratkozás...',
  'wl-leave': 'Leiratkozás...'
};

export function rowAction(cls, ctx = {}) {
  const now = ctx.now ?? Date.now();
  // Ugyanaz a betelt-fogalom, mint a helyszám kijelzésénél (seatInfo).
  const isFull = seatInfo(cls).isFull;
  const { phase, authKnown, signedIn, userStatus, booking, waitlistEntry, pendingKind } = ctx;

  // 1. Még nincs élő adat, vagy nem tudjuk, ki van bejelentkezve
  if (phase !== 'live' && phase !== 'snapshot-failed') {
    return { kind: 'refreshing', label: 'Frissítés...', disabled: true };
  }
  if (phase === 'live' && (!authKnown || (signedIn && userStatus !== 'ready' && userStatus !== 'error'))) {
    return { kind: 'refreshing', label: 'Frissítés...', disabled: true };
  }
  // 2. Az élő adat (vagy bejelentkezve a saját foglalások) nem jött meg:
  //    a magyarázat és az Újrapróbálom a felső sávban
  if (phase === 'snapshot-failed' || (signedIn && userStatus === 'error')) {
    return {
      kind: 'stale', label: 'Nem frissült', disabled: true,
      title: 'Az órarend nem frissült. Próbáld újra az oldal tetején.'
    };
  }
  // 3. Elkezdődött
  const start = classStart(cls).getTime();
  if (!(start > now)) return { kind: 'started', label: 'Elkezdődött', disabled: true };
  // 4. Folyamatban lévő művelet
  if (pendingKind) return { kind: 'pending', label: PENDING_LABELS[pendingKind] || 'Folyamatban...', disabled: true };
  // 5. Kijelentkezve: a belépésre visz (az index a sor azonosítójával
  //    egészíti ki, hogy belépés után ugyanide jöjjön vissza). Nincs action.
  if (!signedIn) {
    return isFull
      ? { kind: 'login', variant: 'waitlist', label: 'Várólista', disabled: false, href: 'login.html', title: 'Lépj be, és feliratkozhatsz a várólistára' }
      : { kind: 'login', variant: 'book', label: 'Foglalás', disabled: false, href: 'login.html', title: 'A foglaláshoz lépj be' };
  }
  // 6-8. Van foglalása
  if (booking) {
    const hoursUntil = (start - now) / 3600000;
    const bookedAtMs = Number(booking.bookedAtMs) || 0;
    const minsSince = (now - bookedAtMs) / 60000;
    const grace = bookedAtMs > 0 && minsSince < 5;
    if (hoursUntil > 48) {
      return { kind: 'cancel', action: 'cancel', label: 'Lemondás', disabled: false, bookingId: booking.id };
    }
    // Áthelyezett óra (új időpont vagy új helyszín): az értesítés utáni díjmentes
    // ablakban 48 órán belül is lemondható.
    if ((Number(booking.freeCancelUntilMs) || 0) > now) {
      return {
        kind: 'cancel', action: 'cancel', label: 'Lemondás', disabled: false, bookingId: booking.id,
        title: 'Az óra változott, ezért most díjmentesen lemondhatod'
      };
    }
    if (grace) {
      const minsLeft = Math.max(0, Math.ceil(5 - minsSince));
      return { kind: 'cancel', action: 'cancel', label: `Lemondás (${minsLeft} perc)`, disabled: false, bookingId: booking.id };
    }
    return { kind: 'booked', label: 'Foglalva', disabled: true, title: 'Lemondás már nem lehetséges (48 órán belül)' };
  }
  // 9-10. Betelt
  if (isFull && waitlistEntry) {
    return { kind: 'wl-leave', action: 'wl-leave', label: 'Várólistán vagy', disabled: false, title: 'Kattints a leiratkozáshoz', waitlistId: waitlistEntry.id };
  }
  if (isFull) {
    return { kind: 'wl-join', action: 'wl-join', label: 'Várólistára', disabled: false, title: 'Emailt küldünk, ha felszabadul egy hely' };
  }
  // 11. Van szabad hely
  return { kind: 'book', action: 'book', label: 'Foglalás', disabled: false };
}

// ── Szabad helyek ───────────────────────────────────────────
// { free, isFull, level: 'ok' | 'few' | 'full' | 'unknown', label }
// A szín a level-ből jön (seat-ok, seat-few, seat-full osztály).
const finiteNum = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? Number(v) : NaN;

export function seatInfo(cls) {
  const max = finiteNum(cls?.maxCapacity);
  const cur = finiteNum(cls?.currentBookings);
  if (!Number.isFinite(max) || !Number.isFinite(cur)) return { free: null, isFull: false, level: 'unknown', label: '' };
  const free = Math.max(0, max - cur);
  if (free <= 0) return { free: 0, isFull: true, level: 'full', label: 'Betelt' };
  return { free, isFull: false, level: free <= 2 ? 'few' : 'ok', label: `${free} szabad hely` };
}

// ── ?tipus= paraméter ───────────────────────────────────────
// Kisbetű, ékezet nélkül, a nem betű-szám jelek helyett kötőjel, legfeljebb 40 jel.
export function normalizeTypeKey(s) {
  if (typeof s !== 'string') return '';
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

// Rövid nevek: a célnak léteznie kell a típuslistában (az admin átírhatja).
// Map, hogy a ?tipus=constructor vagy __proto__ ne az Object prototípusát adja.
const TYPE_ALIASES = new Map(Object.entries({
  hot: ['hot-pilates'],
  talaj: ['talaj-pilates'],
  kezdo: ['kezdo-talaj-pilates'],
  booty: ['booty-abs'],
  'booty-abs': ['booty-abs'],
  stretching: ['stretching', 'streching'],
  streching: ['streching', 'stretching'],
  maganora: ['maganora']
}));

// A paraméterből a típus value-ja, vagy null. Sorrend: pontos value,
// rövid név, egyértelmű előtag (value vagy címke eleje, legalább 3 jel).
export function resolveTypeParam(param, classTypes) {
  const key = normalizeTypeKey(param);
  if (!key || !Array.isArray(classTypes) || !classTypes.length) return null;
  const types = classTypes.filter(t => t && typeof t.value === 'string' && t.value);
  const values = types.map(t => t.value);
  const exact = values.find(v => v === key) ?? values.find(v => normalizeTypeKey(v) === key);
  if (exact) return exact;
  for (const v of TYPE_ALIASES.get(key) || []) if (values.includes(v)) return v;
  if (key.length < 3) return null;
  const hits = new Set(types
    .filter(t => normalizeTypeKey(t.value).startsWith(key) || normalizeTypeKey(t.label).startsWith(key))
    .map(t => t.value));
  return hits.size === 1 ? [...hits][0] : null;
}

// ── Szűrés ──────────────────────────────────────────────────
// opts: { type: 'all' | value, instructor: 'all' | név, days: Set(0-6) | null,
//         onlyFree: bool, keepIds: Set(classId) | null }
// onlyFree mellett a betelt óra kiesik, kivéve ha a keepIds-ben van (a vendég
// foglalása vagy várólista-bejegyzése).
export function filterClasses(list, { type = 'all', instructor = 'all', days = null, onlyFree = false, keepIds = null } = {}) {
  return (Array.isArray(list) ? list : []).filter(c => {
    if (type !== 'all' && c.type !== type) return false;
    if (instructor !== 'all' && c.instructorName !== instructor) return false;
    if (days && !days.has(getDayOfWeek(c.date))) return false;
    if (onlyFree && seatInfo(c).isFull && !(keepIds && keepIds.has(c.id))) return false;
    return true;
  });
}

// Az óratípus leírásának címe a részletekben. Az id-k (talaj, kezdo, booty-abs,
// stretching, maganora) a class-types.html kártyáin már léteznek (SEO4).
const TYPE_PAGES = new Map(Object.entries({
  'talaj-pilates': 'class-types.html#talaj',
  'kezdo-talaj-pilates': 'class-types.html#kezdo',
  'booty-abs': 'class-types.html#booty-abs',
  streching: 'class-types.html#stretching',
  stretching: 'class-types.html#stretching',
  maganora: 'class-types.html#maganora',
  'hot-pilates': 'hot-pilates.html'
}));
export function typePageHref(type) {
  return (typeof type === 'string' && TYPE_PAGES.get(type)) || 'class-types.html';
}
