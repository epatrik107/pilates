// Az admin oldal közös órakészlete (AD10). Az Órák listája, a Naptár és a
// Statisztika ebből olvas, így ugyanazt az órát nem tölti le többször.
//
// Alapból csak egy ablak töltődik be: az elmúlt ADMIN_WINDOW_DAYS nap és a jövő
// órái. A többi óra így jöhet:
//   - loadOlder(): az összes régebbi óra, egyszer („Korábbiak betöltése", a
//     Statisztika „Minden idők" nézete);
//   - inRange(a, b): csak a kért napok (a Naptár egy régi hete);
//   - dayFromServer(d): egy nap órái mindig frissen (a másolás előtti ellenőrzés).
// A régebbi órák egy közös tárban vannak (id szerint), mindhárom nézet innen olvassa őket.
//
// Csak régóta meglévő exportokat importál (a db-t és a getClassById-t), a
// lekérdezések itt vannak. Ha élesítés után egy régi, gyorsítótárból jövő
// classes.js kerül az új admin.html mellé, egy hiányzó nevesített export
// SyntaxErrorral az egész admin modult megállítaná.
import {
  collection, query, where, orderBy, getDocs
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';
import { getClassById } from './classes.js';

export const ADMIN_WINDOW_DAYS = 60;

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const byDateTime = (a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || '');

function dayBefore(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return ymd(d);
}

// ── Lekérdezések ─────────────────────────────────────────────
// Mindhárom a date mezőre szűr, és date, majd startTime szerint növekvően
// rendez, ahogy a főoldal getUpcomingClasses-e: így ugyanaz az összetett index
// (date ASC, startTime ASC) szolgálja ki őket, új index nem kell. Az archivált
// órák is benne vannak (az admin listája mutatja őket). A helyi gyorsítótárból
// jövő választ (offline) hibának vesszük: a hiányos lista szerkesztéshez és a
// „nincs óra" üzenethez sem jó kiindulás.
async function fetchClasses(constraints, what) {
  const snap = await getDocs(query(collection(db, 'classes'), ...constraints, orderBy('date'), orderBy('startTime')));
  if (snap.metadata.fromCache) {
    const err = new Error(`${what} nem sikerült letölteni (nincs kapcsolat a kiszolgálóval).`);
    err.code = 'unavailable';
    throw err;
  }
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
// A from napon és utána lévő órák (from: ÉÉÉÉ-HH-NN).
const fetchFrom = (from) => fetchClasses([where('date', '>=', from)], 'Az órákat');
// A from nap előtti összes óra.
const fetchBefore = (from) => fetchClasses([where('date', '<', from)], 'A korábbi órákat');
// Az a és b nap közötti órák, a két végpontot is beleértve.
const fetchRange = (a, b) => fetchClasses([where('date', '>=', a), where('date', '<=', b)], 'Az órákat');

export function createAdminClassStore({ windowDays = ADMIN_WINDOW_DAYS, now = new Date() } = {}) {
  // Az ablak kezdőnapja az oldal élete alatt nem változik: így a régi és az
  // ablakbeli órák határa mindig ugyanott van, egy óra sem esik ki közülük.
  const start = new Date(now);
  start.setDate(start.getDate() - windowDays);
  const windowFrom = ymd(start);
  const lastOldDay = dayBefore(windowFrom);

  let windowClasses = null; // null: az ablak még nincs betöltve
  let windowGen = 0;
  let windowPending = null;

  const old = new Map();    // id → óra, csak a windowFrom előtti napokról
  const ranges = [];        // a már lekért régi szakaszok: [a, b]
  let olderLoaded = false;
  let olderPending = null;

  // Egyenként frissített régi órák (refreshOne) sorszámmal. Egy közben futó
  // tömeges lekérés (loadOlder, inRange) régebbi pillanatképe ezeket nem
  // írhatja felül: a lekérés végén a közben frissítettek újra érvényesülnek.
  let refreshSeq = 0;
  const refreshed = new Map(); // id → { seq, cls (null: nincs vagy nem régi) }

  // „Piszkos" régi napok: egy óra frissítése (refreshOne) nem sikerült, ezért
  // a nap tárolt órái lehet, hogy elavultak. Nap → a megjelölés sorszáma. A
  // piszkos nap nem számít lefedettnek: a következő inRange vagy loadOlder
  // csak ezeket a napokat kéri le újra (nem az összes régi órát). Egy közben
  // futó lekérés csak a kezdete előtt megjelölt napokat tisztítja meg.
  const dirty = new Map();
  let dirtySeq = 0;

  const isOld = (date) => !!date && date < windowFrom;
  const loadedSpan = (a, b) => olderLoaded || ranges.some(([x, y]) => x <= a && b <= y);
  const hasDirty = (a, b) => [...dirty.keys()].some(d => a <= d && d <= b);
  const covered = (a, b) => loadedSpan(a, b) && !hasDirty(a, b);

  // A régi tárba csak betöltött szakaszra eső óra kerül (a piszkos nap is az).
  function setOld(id, cls) {
    old.delete(id);
    if (cls && isOld(cls.date) && loadedSpan(cls.date, cls.date)) old.set(id, cls);
  }

  function reapplyRefreshedSince(seq) {
    for (const [id, r] of refreshed) if (r.seq > seq) setOld(id, r.cls);
  }

  function markDirty(dates) {
    for (const d of dates) if (isOld(d)) dirty.set(d, ++dirtySeq);
  }

  // Az a és b közötti napok tiszták, ha a megjelölésük a lekérés kezdete (seq) előtti.
  function cleanDirty(a, b, seq) {
    for (const [d, s] of dirty) if (s <= seq && a <= d && d <= b) dirty.delete(d);
  }

  // Egy régi nap óráinak cseréje a frissen lekértekre.
  function replaceDays(a, b, list) {
    for (const [id, cls] of old) if (cls.date >= a && cls.date <= b) old.delete(id);
    for (const cls of list) old.set(cls.id, cls);
  }

  // Az ablak (újra)töltése. Egymás utáni hívásoknál mindig a legutóbbi
  // eredménye marad meg, egy korábbi, később megérkező válasz nem írja felül.
  function loadWindow() {
    const my = ++windowGen;
    const p = fetchFrom(windowFrom).then((list) => {
      if (my === windowGen) windowClasses = list;
    });
    windowPending = p;
    p.finally(() => { if (windowPending === p) windowPending = null; }).catch(() => {});
    return p;
  }

  // Ha egy újratöltés nem sikerül, de van már betöltött ablak, azzal dolgozunk
  // tovább (a hívó a sikertelen újratöltést maga jelzi).
  async function ensureWindow() {
    if (windowPending) {
      try { await windowPending; } catch (err) { if (!windowClasses) throw err; }
    }
    if (!windowClasses) await loadWindow();
  }

  // Az összes régi óra, egyszer. Ha már betöltődtek, csak a piszkos napok
  // jönnek le újra. Ha közben egy óra frissítése nem sikerül, a lekérés nem
  // hibázik: az a nap piszkos lesz, és a lekérés végén (a csatlakozó hívóknak
  // is) még egyszer lejön, legfeljebb néhány körben, hogy ne lehessen végtelen.
  let olderPendingDseq = 0; // a futó lekérés indulásakor érvényes jelölési sorszám
  async function loadOlder() {
    for (let round = 0; round < 3; round++) {
      if (olderLoaded && !dirty.size) return;
      if (!olderPending) startOlderFetch();
      const startedAt = olderPendingDseq;
      await olderPending;
      // A lekérés indulása után megjelölt nap a pillanatképben még a régi lehet.
      if (!olderLoaded || ![...dirty.values()].some(v => v > startedAt)) return;
    }
  }

  function startOlderFetch() {
    const seq = refreshSeq;
    const dseq = dirtySeq;
    olderPendingDseq = dseq;
    if (olderLoaded) {
      const days = [...dirty.keys()];
      olderPending = Promise.all(days.map(d => fetchRange(d, d).then(list => [d, list]))).then((results) => {
        for (const [d, list] of results) {
          if (dirty.has(d) && dirty.get(d) > dseq) continue; // közben újra piszkos lett
          replaceDays(d, d, list);
          cleanDirty(d, d, dseq);
        }
        reapplyRefreshedSince(seq);
      });
    } else {
      olderPending = fetchBefore(windowFrom).then((list) => {
        old.clear();
        for (const cls of list) old.set(cls.id, cls);
        olderLoaded = true;
        cleanDirty('', lastOldDay, dseq);
        reapplyRefreshedSince(seq);
      });
    }
    olderPending = olderPending.finally(() => { olderPending = null; });
  }

  // Az a és b nap közötti órák (archiváltak is). Az ablakon belüli napokra nem
  // kérdez újra; régebbi napokra csak a hiányzó szakaszt kéri le, egyszer.
  async function inRange(a, b) {
    if (b >= windowFrom) await ensureWindow();
    if (a < windowFrom) {
      const end = b < windowFrom ? b : lastOldDay;
      if (!covered(a, end)) {
        const seq = refreshSeq;
        const dseq = dirtySeq;
        const list = await fetchRange(a, end);
        if (!covered(a, end)) {
          replaceDays(a, end, list);
          if (!loadedSpan(a, end)) ranges.push([a, end]);
          // A közben piszkosnak jelölt nap az marad: a következő kirajzolás újra lekéri.
          cleanDirty(a, end, dseq);
          reapplyRefreshedSince(seq);
        }
      }
    }
    const inside = (c) => c.date >= a && c.date <= b;
    const fromOld = a < windowFrom ? [...old.values()].filter(inside) : [];
    const fromWindow = b >= windowFrom ? (windowClasses || []).filter(inside) : [];
    return [...fromOld, ...fromWindow].sort(byDateTime);
  }

  // Egy óra módosítása vagy létrehozása után: ha az óra régi napra esik (vagy
  // esett), a tárolt példányát a kiszolgálóról frissíti. Az ablakot a hívó
  // tölti újra. dates: az óra régi és új napja. Eredménye: true, ha sikerült.
  // Hibánál (például elment a térerő) az óra érintett napjai piszkosak lesznek:
  // a következő megjelenítés újra lekéri őket (csak ezeket a napokat), és ha
  // az sem sikerül, látható hibát ad. Így nem marad csendben egy hiányos hét,
  // amely miatt Szonja újra létrehozná a már elmentett órát. A hívó jelez.
  async function refreshOne(id, dates = []) {
    let fresh;
    try {
      fresh = await getClassById(id, { fromServer: true });
    } catch (err) {
      console.warn('Az óra frissítése nem sikerült:', err.message);
      markDirty([...dates, old.get(id)?.date].filter(Boolean));
      return false;
    }
    refreshed.set(id, { seq: ++refreshSeq, cls: fresh });
    setOld(id, fresh);
    return true;
  }

  return {
    windowFrom,
    windowDays,
    isOld,
    loadWindow,
    loadOlder,
    inRange,
    dayFromServer: (d) => fetchRange(d, d),
    refreshOne,
    hasWindow: () => windowClasses !== null,
    olderLoaded: () => olderLoaded,
    // Van-e piszkos régi nap (egy óra frissítése nem sikerült): a loadOlder ezeket újra lekéri.
    hasDirtyOld: () => dirty.size > 0,
    olderClasses: () => (olderLoaded ? [...old.values()].sort(byDateTime) : []),
    // Az Órák listája: az ablak, és ha már betöltődtek, a régebbi órák is.
    // A Naptárból egyenként lekért régi hetek itt nem jelennek meg, így a
    // „Korábbi órák" rész nem mutat hiányos, foltokban betöltött múltat.
    list: () => [...(olderLoaded ? old.values() : []), ...(windowClasses || [])].sort(byDateTime)
  };
}
