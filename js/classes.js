import {
  collection, doc, addDoc, updateDoc, setDoc, writeBatch, deleteField,
  getDocs, getDoc, getDocFromServer, getDocsFromServer, query, where, orderBy, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';

const classesRef = collection(db, 'classes');

// ── Instructor photo (stored in public settings) ────────────
// Hibánál üres szöveget ad (nincs kép). strict: true (admin): a hiba kivételként
// jön, így az admin a „nincs feltöltött kép" és a „nem töltődött be" esetet
// külön tudja jelezni.
export async function getInstructorPhoto({ strict = false } = {}) {
  try {
    const snap = await getDoc(doc(db, 'settings', 'studio'));
    return snap.exists() ? snap.data().instructorPhoto || '' : '';
  } catch (err) {
    if (strict) throw err;
    return '';
  }
}

// Kis, négyzetes avatár az órarendhez (44 px-en jelenik meg, 132 px-es kép a
// háromszoros sűrűségű kijelzőkhöz). Külön dokumentum, hogy a főoldalnak ne
// kelljen a Rólam oldal nagy fotóját letöltenie.
export async function getScheduleAvatar() {
  try {
    const snap = await getDoc(doc(db, 'settings', 'studioAvatar'));
    const photo = snap.exists() ? snap.data().photo || '' : '';
    if (photo) return photo;
  } catch { /* tartalék: a nagy fotó */ }
  // Amíg az admin nem tölt fel új fotót, csak a nagy változat létezik.
  return getInstructorPhoto();
}

export async function saveInstructorPhoto(photoDataURL, avatarDataURL = '') {
  const batch = writeBatch(db);
  batch.set(doc(db, 'settings', 'studio'), { instructorPhoto: photoDataURL }, { merge: true });
  if (avatarDataURL) batch.set(doc(db, 'settings', 'studioAvatar'), { photo: avatarDataURL });
  await batch.commit();
}

// ── Default class types (used when Firestore doc doesn't exist yet) ──
const DEFAULT_CLASS_TYPES = [
  { value: 'talaj-pilates',       label: 'Talaj Pilates',       bgColor: '#ffffff', textColor: '#583300' },
  { value: 'kezdo-talaj-pilates', label: 'Kezdő Talaj Pilates', bgColor: '#ffffff', textColor: '#583300' },
  { value: 'hot-pilates',         label: 'HOT Pilates',         bgColor: '#ffb5af', textColor: '#000000' },
  { value: 'booty-abs',           label: 'Booty & Abs',         bgColor: '#ffecd4', textColor: '#583300' },
  { value: 'streching',           label: 'Stretching',          bgColor: '#fff2d5', textColor: '#583300' },
  { value: 'maganora',            label: 'Magánóra',            bgColor: '#3a87fe', textColor: '#a7c6ff' },
];

// A szigorú (admin) olvasás csak a kiszolgálótól kapott választ fogadja el.
// Ha a Firestore nem éri el a kiszolgálót, a getDoc vagy hibát dob, vagy a
// helyi gyorsítótárból válaszol: szerkesztéshez egyik sem jó kiindulás.
function assertSettingsFromServer(snap, what) {
  if (!snap.metadata.fromCache) return;
  const err = new Error(`${what} nem sikerült letölteni (nincs kapcsolat a kiszolgálóval).`);
  err.code = 'unavailable';
  throw err;
}

// ── Get class types from Firestore ───────────────────────────
// Alapból (vendégoldalak) hibánál is az alaplistát adja, így az órarend
// megjelenik. strict: true (admin): a „nincs adat" (alaplista) és a „nem
// sikerült betölteni" (hiba) külön eset, mert az admin a betöltött listát
// menti vissza, és egy sikertelen betöltés után az alaplistával felülírná
// az éles típusokat.
export async function getClassTypes({ strict = false } = {}) {
  try {
    const snap = await getDoc(doc(db, 'settings', 'classTypes'));
    if (strict) assertSettingsFromServer(snap, 'Az óratípusokat');
    if (snap.exists() && snap.data().types?.length) return snap.data().types;
  } catch (err) {
    if (strict) throw err;
    console.warn('getClassTypes error:', err.message);
  }
  // Másolat: az admin helyben módosítja a listát, az alaplista ne változzon vele.
  return DEFAULT_CLASS_TYPES.map(t => ({ ...t }));
}

// A teljes listát visszaíró admin mentések előtt: a kiszolgáló elérhető-e.
// Offline a Firestore nem dob hibát a setDoc-ra, hanem sorba állítja az írást,
// és csak a kapcsolat visszatértekor küldi el; addig a mentés ígérete függőben
// marad. Az admin így se hibát nem látna, se azt, hogy a mentés késik, és egy
// később, magától lefutó írás meglephetné. Ezért előbb egy kiszolgálói olvasás
// (egy kis dokumentum, olcsó): ha nem sikerül, a mentés el sem indul, és a hívó
// hibát kap. A kettő között megszakadó kapcsolatnál az írás a visszatéréskor megy ki.
function unreachableError(err) {
  const e = new Error('Nincs kapcsolat a kiszolgálóval, a mentés nem indult el.');
  e.code = err?.code || 'unavailable';
  return e;
}
async function assertServerReachable(ref) {
  try {
    await getDocFromServer(ref);
  } catch (err) {
    throw unreachableError(err);
  }
}

// Mentés előtti lekérdezés a kiszolgálóról: ha a kiszolgáló nem érhető el,
// ugyanaz a hiba jön, mint az assertServerReachable-nél, és a mentés el sem
// indul. Ez a lekérdezés maga az elérhetőség ellenőrzése, külön olvasás nem
// kell. Más hiba (például permission-denied) változatlanul megy tovább.
const UNREACHABLE_CODES = new Set(['unavailable', 'deadline-exceeded', 'failed-precondition']);
async function queryFromServerBeforeSave(q) {
  let snap;
  try {
    snap = await getDocsFromServer(q);
  } catch (err) {
    throw UNREACHABLE_CODES.has(err?.code) ? unreachableError(err) : err;
  }
  if (snap.metadata?.fromCache) throw unreachableError({ code: 'unavailable' });
  return snap;
}

// Több új óra egyetlen kötegben (AD8): vagy mind létrejön, vagy egy sem. Ha a
// kapcsolat a mentés közben szakad meg, nem marad félkész hét, és egy
// újrapróbálás sem duplikál. Az azonosítók előre készülnek (doc(classesRef)),
// így a visszatérési érték marad az id-k tömbje. A Firestore egy kötegben 500
// írást enged; egy hét kb. 15 óra, az ismétlés legfeljebb 12 hét.
const MAX_BATCH_CLASSES = 100;
async function commitNewClasses(rows) {
  if (rows.length > MAX_BATCH_CLASSES) throw new Error(`Egyszerre legfeljebb ${MAX_BATCH_CLASSES} óra hozható létre.`);
  if (!rows.length) return [];
  const batch = writeBatch(db);
  const ids = [];
  for (const data of rows) {
    const ref = doc(classesRef);
    batch.set(ref, data);
    ids.push(ref.id);
  }
  await batch.commit();
  return ids;
}

// Egy óra „párja" a célhéten: ugyanaz a nap, kezdés és típus.
const classKey = (date, startTime, type) => `${date}|${startTime || ''}|${type || ''}`;

// A célhét órája akkor számít meglévő párnak, ha meghirdetett (nem archivált),
// vagy le van mondva (cancelledAt), vagy archivált, de a napja ma vagy később
// van: jövőbeli óra archiválása mindig lemondás. A lemondott idősávot a
// másolás így nem hirdeti meg újra.
const blocksCloneSlot = (c, today) => c.archived !== true || !!c.cancelledAt || (c.date || '') >= today;

// ── Save class types to Firestore (admin) ────────────────────
export async function saveClassTypes(types) {
  const ref = doc(db, 'settings', 'classTypes');
  await assertServerReachable(ref);
  await setDoc(ref, { types });
}

// ── Create class (admin) ────────────────────────────────────
export async function createClass(data) {
  return await addDoc(classesRef, {
    title:           data.title,
    type:            data.type,
    date:            data.date,
    startTime:       data.startTime,
    duration:        parseInt(data.duration) || 60,
    maxCapacity:     parseInt(data.maxCapacity) || 10,
    currentBookings: 0,
    instructorId:    data.instructorId,
    instructorName:  data.instructorName,
    description:     data.description || '',
    location:        data.location || 'Stúdió',
    createdAt:       serverTimestamp()
  });
}

// ── Update class (admin) ────────────────────────────────────
export async function updateClass(classId, data) {
  if (data.duration != null) data.duration = parseInt(data.duration) || 60;
  if (data.maxCapacity != null) data.maxCapacity = parseInt(data.maxCapacity) || 10;
  if (data.currentBookings != null) data.currentBookings = parseInt(data.currentBookings) || 0;
  // Az oktató fotója már nem az óra adatában van (a főoldal a közös
  // settings/studioAvatar képet használja). Szerkesztéskor a régi mezőt
  // töröljük, így a régi órák apránként kisebbek lesznek.
  data.instructorPhoto = deleteField();
  const ref = doc(db, 'classes', classId);
  return await updateDoc(ref, data);
}

// ── Archive class (soft-delete, admin) ─────────────────────────
// Már lezajlott óra elrejtése: a foglalók nem kapnak értesítést.
export async function deleteClass(classId) {
  const ref = doc(db, 'classes', classId);
  return await updateDoc(ref, { archived: true });
}

// Jövőbeli óra lemondása (elmarad). A lemondás szándékát a cancelledAt jelzi:
// a szerver csak ettől (archived + cancelledAt, jövőbeli óra) jelöli meg a
// foglalásokat, törli a várólistát, és küld e-mailt a vendégeknek. A sima
// archiválás (deleteClass) cancelledAt nélkül csendes. Az admin felület is
// ebből tudja, hogy az óra „Lemondva", és nem állítható vissza.
export async function cancelClass(classId) {
  const ref = doc(db, 'classes', classId);
  return await updateDoc(ref, { archived: true, cancelledAt: serverTimestamp() });
}

export async function restoreClass(classId) {
  const ref = doc(db, 'classes', classId);
  return await updateDoc(ref, { archived: false, cancelledAt: deleteField() });
}

// ── Get upcoming classes ────────────────────────────────────
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export async function getUpcomingClasses() {
  const today = localToday();
  const q     = query(classesRef, where('date', '>=', today), orderBy('date'), orderBy('startTime'));
  const snap  = await getDocs(q);
  // Ha a Firestore nem éri el a kiszolgálót, offline módba vált, és a getDocs
  // hiba helyett a helyi (memóriás) gyorsítótárból válaszol. Ez az első
  // betöltéskor üres, később lehet elavult (régi szabad helyek) vagy hiányos
  // (csak amit egy figyelő, például a várólista-figyelő tart). Egyik sem
  // mutatható friss órarendként, ezért mindig hibát dobunk: az oldal így nem
  // írja ki tévesen, hogy nincs óra, hanem újrapróbálást kínál.
  if (snap.metadata.fromCache) {
    const err = new Error('Az órarendet nem sikerült letölteni (nincs kapcsolat a kiszolgálóval).');
    err.code = 'unavailable';
    throw err;
  }
  const now   = new Date();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(cls => {
      if (cls.archived) return false;
      const start = new Date(`${cls.date}T${cls.startTime || '00:00'}`);
      return start > now;
    });
}

// ── Get all classes ─────────────────────────────────────────
// Az új admin már nem használja (helyette a js/admin-class-store.js). Azért
// marad, hogy egy régi, gyorsítótárból jövő admin.html az új classes.js-szel
// se álljon le (a hiányzó export az egész modult megállítaná).
export async function getAllClasses(includeArchived = false) {
  const q    = query(classesRef, orderBy('date', 'desc'), orderBy('startTime', 'desc'));
  const snap = await getDocs(q);
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(cls => includeArchived || !cls.archived);
}

// ── Get single class ────────────────────────────────────────
// fromServer: ha a Firestore offline, a getDoc a helyi gyorsítótárból
// válaszolhat (például a várólista-figyelő régebbi példányával). A főoldal
// ilyenkor nem frissíti a sort, hanem jelzi, hogy nem sikerült frissíteni.
export async function getClassById(classId, { fromServer = false } = {}) {
  const snap = await getDoc(doc(db, 'classes', classId));
  if (fromServer && snap.metadata.fromCache) {
    const err = new Error('Az órát nem sikerült letölteni (nincs kapcsolat a kiszolgálóval).');
    err.code = 'unavailable';
    throw err;
  }
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

// ── Clone a week of classes (+7 days) ───────────────────────
// A forráshét (sourceMonday ... +6 nap) meghirdetett óráit a következő hétre
// másolja, egyetlen kötegben. Mindkét hét a kiszolgálóról jön: offline a
// mentés el sem indul. Kimarad az a forrásóra, amelynek a célhéten már van
// párja (nap + kezdés + típus; lásd blocksCloneSlot), így kétszer lefuttatva
// sem duplázódik a hét, és a célhéten lemondott óra sem jön vissza. Eredménye a létrehozott órák id-jeinek tömbje (mint
// eddig), a kihagyottak száma a tömb skipped tulajdonságában: egy régi admin
// a tömböt használja tovább, a tulajdonság nem zavarja.
export async function cloneWeekClasses(sourceMonday, instructorId, instructorName) {
  const sundayStr = addDays(sourceMonday, 6);
  const targetMonday = addDays(sourceMonday, 7);
  const targetSunday = addDays(sourceMonday, 13);
  const [snap, targetSnap] = await Promise.all([
    queryFromServerBeforeSave(query(classesRef, where('date', '>=', sourceMonday), where('date', '<=', sundayStr), orderBy('date'))),
    queryFromServerBeforeSave(query(classesRef, where('date', '>=', targetMonday), where('date', '<=', targetSunday), orderBy('date')))
  ]);

  if (snap.empty) throw new Error('Nincs óra az adott héten!');

  // Az archivált (lemondott) óra nem másolódik: különben a következő héten
  // újra meghirdetett óraként jelenne meg.
  const sources = snap.docs.map(d => d.data()).filter(src => src.archived !== true);
  if (!sources.length) throw new Error('Nincs óra az adott héten!');

  // A célhét meglévő párjai párosával: két egyforma forrásórához két meglévő
  // kell. Előbb a meghirdetett pár fogy, utána a lemondott.
  const today = localToday();
  const live = new Map();
  const cancelled = new Map();
  for (const d of targetSnap.docs) {
    const c = d.data();
    if (!blocksCloneSlot(c, today)) continue;
    const m = c.archived === true ? cancelled : live;
    const k = classKey(c.date, c.startTime, c.type);
    m.set(k, (m.get(k) || 0) + 1);
  }

  const rows = [];
  let skipped = 0;
  let skippedCancelled = 0;
  for (const src of sources) {
    const newDate = addDays(src.date, 7);
    const k = classKey(newDate, src.startTime, src.type);
    if (live.get(k) > 0) {
      live.set(k, live.get(k) - 1);
      skipped++;
      continue;
    }
    if (cancelled.get(k) > 0) {
      cancelled.set(k, cancelled.get(k) - 1);
      skipped++;
      skippedCancelled++;
      continue;
    }
    rows.push({
      title:           src.title,
      type:            src.type,
      date:            newDate,
      startTime:       src.startTime,
      duration:        src.duration,
      maxCapacity:     src.maxCapacity,
      currentBookings: 0,
      instructorId:    instructorId || src.instructorId,
      instructorName:  instructorName || src.instructorName,
      description:     src.description || '',
      location:        src.location || '',
      createdAt:       serverTimestamp()
    });
  }
  const created = await commitNewClasses(rows);
  created.skipped = skipped;                   // ebből
  created.skippedCancelled = skippedCancelled; // a célhéten lemondott idősáv miatt
  return created;
}

// ── Create recurring classes (weekly for N weeks) ───────────
// Egyetlen kötegben, a kiszolgáló elérhetőségének ellenőrzése után.
export async function createRecurringClasses(data, weeks) {
  const n = Math.floor(Number(weeks));
  if (!(n >= 1)) return [];
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      title:           data.title,
      type:            data.type,
      date:            addDays(data.date, i * 7),
      startTime:       data.startTime,
      duration:        parseInt(data.duration) || 60,
      maxCapacity:     parseInt(data.maxCapacity) || 8,
      currentBookings: 0,
      instructorId:    data.instructorId,
      instructorName:  data.instructorName,
      description:     data.description || '',
      location:        data.location || 'Stúdió',
      createdAt:       serverTimestamp()
    });
  }
  if (rows.length > MAX_BATCH_CLASSES) throw new Error(`Egyszerre legfeljebb ${MAX_BATCH_CLASSES} óra hozható létre.`);
  await assertServerReachable(doc(db, 'settings', 'classTypes'));
  return commitNewClasses(rows);
}

// ── Pricing (stored in public settings) ─────────────────
// Alapból (vendégoldalak) hibánál is üres listát ad, ott a statikus árlista
// marad kint. strict: true (admin): a „nincs adat" (üres lista) és a „nem
// sikerült betölteni" (hiba) külön eset, hogy egy sikertelen betöltés utáni
// mentés ne írja felül üres listával az éles árakat.
export async function getPricing({ strict = false } = {}) {
  try {
    const snap = await getDoc(doc(db, 'settings', 'pricing'));
    if (strict) assertSettingsFromServer(snap, 'Az árlistát');
    if (snap.exists() && snap.data().items?.length) return snap.data().items;
  } catch (err) {
    if (strict) throw err;
  }
  return [];
}

export async function savePricing(items) {
  const ref = doc(db, 'settings', 'pricing');
  await assertServerReachable(ref);
  await setDoc(ref, { items });
}

// ── Instagram tiles on the about page (stored in public settings) ──
// tiles: [{ link, image (4:5 data URL), alt }]. Throws on read errors so the
// admin never saves over tiles it could not load.
export async function getInstagramTiles({ strict = false } = {}) {
  const snap = await getDoc(doc(db, 'settings', 'instagram'));
  if (strict) assertSettingsFromServer(snap, 'Az Instagram-csempéket');
  const tiles = snap.exists() ? snap.data().tiles : null;
  return Array.isArray(tiles) ? tiles : [];
}

export async function saveInstagramTiles(tiles) {
  await setDoc(doc(db, 'settings', 'instagram'), { tiles });
}

// ── Közlemény a főoldalon (F1, nyilvános beállítás) ─────────
// settings/announcement = { text (legfeljebb 140), until: 'ÉÉÉÉ-HH-NN' | '', updatedAt }.
// Az érvényességet és a kirajzolást a Firebase nélküli js/announcement.js adja.
// Alapból (főoldal) hibánál null jön vissza: a hívó ilyenkor a legutóbb látott
// állapotot hagyja kint. Offline a getDoc a helyi gyorsítótárból is válaszolhat:
// a „nincs ilyen dokumentum" onnan nem megbízható, az is null. strict: true
// (admin): csak a kiszolgáló válasza jó, a hiba kivételként megy tovább, így
// az admin nem ír felül vakon egy kint lévő közleményt.
// Új exportok: a régi (gyorsítótárból jövő) classes.js-ben nincsenek meg, ezért
// az oldalak névtér-importtal és létezés-ellenőrzéssel használják.
export async function getAnnouncement({ strict = false } = {}) {
  try {
    const snap = await getDoc(doc(db, 'settings', 'announcement'));
    if (strict) assertSettingsFromServer(snap, 'A közleményt');
    else if (snap.metadata.fromCache && !snap.exists()) return null;
    const data = snap.exists() ? snap.data() : {};
    return {
      text: typeof data.text === 'string' ? data.text : '',
      until: typeof data.until === 'string' ? data.until : ''
    };
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

// Levételkor a hívó üres szöveget és üres dátumot ad. Előbb a kiszolgáló
// elérhetősége (lásd assertServerReachable): offline a mentés el sem indul.
export async function saveAnnouncement({ text = '', until = '' } = {}) {
  const ref = doc(db, 'settings', 'announcement');
  await assertServerReachable(ref);
  await setDoc(ref, { text, until, updatedAt: serverTimestamp() });
}

function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}
