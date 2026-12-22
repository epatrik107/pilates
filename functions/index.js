// ============================================================
//  BALANCE STUDIO: Firebase Cloud Functions
//
//  1. onBookingCreated  - foglalás visszaigazoló email
//  2. sendDailyReminders - 24 órás emlékeztető (naponta 08:00)
//  3. sendBirthdayEmails - születésnapi email (naponta 09:00)
//     A végén egyszeri takarítás fut: a régi órák instructorPhoto
//     mezőjének törlése (cleanupClassInstructorPhotos).
//  4. notifyWaitlistOnSpotFreed - az óra módosulásakor fut:
//     a) elmaradó vagy áthelyezett óra: a foglalások frissítése és
//        a foglalók, várólistások értesítése,
//     b) email a várólistásoknak, ha egy betelt órán felszabadul
//        egy hely
//
//  Deploy:
//    firebase functions:secrets:set RESEND_API_KEY
//    firebase deploy --only functions
// ============================================================

const { onDocumentCreated, onDocumentDeleted, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { onSchedule }        = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret }      = require('firebase-functions/params');
const admin                 = require('firebase-admin');
const { FieldValue, FieldPath, Timestamp } = require('firebase-admin/firestore');
const { isDeepStrictEqual } = require('node:util');

admin.initializeApp();
const db = admin.firestore();

// API kulcs Firebase Secret-ként tárolva (nem kódban!)
const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

const RESEND_FROM = 'Balance Studio <noreply@balance-studio.hu>';
const ADMIN_EMAIL = 'balance.szonja@gmail.com'; // Átírható az admin valós email címére
const SITE_URL    = 'https://balance-studio.hu';
// A stúdió Google-profilja (ugyanez a cím áll az oldal láblécében).
const GOOGLE_REVIEW_URL = 'https://www.google.com/maps?cid=14158521812655912157';
const REGION      = 'europe-west1';
const CANCELLATION_CUTOFF_HOURS = 48;
// Ugyanaz a várólistás ennyi percen belül nem kap újabb értesítést
// ugyanarról az óráról (ha a hely gyorsan betelik és újra felszabadul).
const WAITLIST_NOTIFY_COOLDOWN_MINUTES = 30;
const RESEND_BATCH_SIZE = 100; // Resend batch API maximum
// Áthelyezett óra: az értesítéstől ennyi óráig (de legfeljebb az új kezdésig)
// a foglalás a 48 órás szabálytól függetlenül, díjmentesen lemondható.
const RESCHEDULE_FREE_CANCEL_HOURS = 48;
// Egy Firestore tranzakció legfeljebb 500 írást bír el, ennél jóval kevesebbet kap.
const MAX_TX_WRITES = 400;
// A reggeli söprés csak az ennél régebbi függő értesítéseket pótolja,
// a frissebbeket a trigger még intézheti.
const NOTICE_SWEEP_MIN_AGE_MINUTES = 15;
// A reggeli söprés (sendDailyReminders) budapesti időpontja.
const NOTICE_SWEEP_TIME = '08:00';
// Egy még ki nem ment áthelyezési értesítést csak akkor von össze a következő
// áthelyezéssel, ha ennél régebbi. A frissebb levele még úton lehet: ilyenkor
// új értesítés készül (két levél jobb, mint egy téves).
const NOTICE_MERGE_MIN_AGE_MINUTES = 2;
const EMAIL_RETRY_DELAY_MS = 1500;
// Címzettenkénti küldésnél ennyi szünet van két levél között (a Resend kéréskorlátja miatt).
const EMAIL_SINGLE_GAP_MS = 600;
// Egyszeri takarítás (régi órák instructorPhoto mezője), lásd cleanupClassInstructorPhotos.
// Egy lap = egy köteg: jóval a kötegenkénti MAX_TX_WRITES alatt, és a fotókkal
// együtt is csak néhány MB kerül egyszerre a memóriába.
const CLASS_PHOTO_CLEANUP_PAGE_SIZE = 100;
// A takarítás saját időkerete, és a function indulásától számított legkésőbbi
// vége. Az ütemezett function időkorlátja 60 másodperc (nincs külön beállítva).
const CLASS_PHOTO_CLEANUP_BUDGET_MS = 25 * 1000;
const CLASS_PHOTO_CLEANUP_LATEST_END_MS = 45 * 1000;

// A helyi Firebase emulátorban soha nem megy ki valódi email.
const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';

// ── Magyar hónapnevek ────────────────────────────────────────
const HU_MONTHS = [
  'január','február','március','április','május','június',
  'július','augusztus','szeptember','október','november','december'
];

function htmlEscape(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function icsEscape(value = '') {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/([;,])/g, '\\$1');
}

function singleLineText(value = '') {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeDisplayName(name) {
  return String(name || 'Felhasználó')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, 100) || 'Felhasználó';
}

function requireAuth(request, { verified = false } = {}) {
  const auth = request.auth;
  if (!auth?.uid) {
    throw new HttpsError('unauthenticated', 'Bejelentkezés szükséges.');
  }
  if (verified && auth.token.email_verified !== true) {
    throw new HttpsError('failed-precondition', 'Csak megerősített email címmel használható.');
  }
  return auth.uid;
}

// Fiók törléséhez ennyi időn belüli belépés vagy újbóli megerősítés kell.
const RECENT_SIGN_IN_MS = 10 * 60 * 1000;
// A szerver és a tokent kiállító szolgáltatás órája közti eltérésre hagyott türelem.
const AUTH_TIME_SKEW_MS = 60 * 1000;

function requireRecentSignIn(request, now = Date.now()) {
  const authTime = request.auth?.token?.auth_time;
  const ageMs = typeof authTime === 'number' && Number.isFinite(authTime) ? now - authTime * 1000 : NaN;
  if (!(ageMs >= -AUTH_TIME_SKEW_MS && ageMs <= RECENT_SIGN_IN_MS)) {
    throw new HttpsError('failed-precondition', 'A fiók törléséhez erősítsd meg újra, hogy te vagy az, majd próbáld újra.');
  }
}

// Profil nélküli vendég foglalása előtt: ha a fiók csak Google-fiókos (van
// google.com, nincs password szolgáltatója), a Házirendet még nem fogadta el,
// ezért hibát kap (details.reason: 'terms-required', a kliens ebből ismeri fel).
// A token csak azt mutatja, hogy van Google-azonosító; azt, hogy jelszó is
// tartozik-e a fiókhoz, az Auth-fiók mondja meg. Ez a lekérdezés csak ebben a
// ritka esetben fut (nincs profil, és a tokenben van google.com).
async function requireTermsAccepted(request) {
  const uid = request.auth.uid;
  if (!request.auth.token?.firebase?.identities?.['google.com']) return;
  let providers;
  try {
    const record = await admin.auth().getUser(uid);
    providers = (record.providerData || []).map((provider) => provider.providerId);
  } catch (err) {
    console.error('createBooking: provider lookup failed:', err?.code || err?.message);
    throw new HttpsError('unavailable', 'Most nem sikerült a foglalás. Kérjük, próbáld újra.');
  }
  if (providers.includes('google.com') && !providers.includes('password')) {
    throw new HttpsError(
      'failed-precondition',
      'A foglaláshoz előbb fogadd el a Házirendet és az Adatvédelmi tájékoztatót a Bejelentkezés oldalon.',
      { reason: 'terms-required' }
    );
  }
}

// A belépési (Auth) fiók törlése az adatok után. Igazat ad, ha a fiók már
// nincs meg. Hiba esetén hamisat: az adatok ekkor már törlődtek, a kliens a
// friss megerősítés birtokában maga is törölheti a fiókot.
async function deleteAuthAccount(uid) {
  try {
    await admin.auth().deleteUser(uid);
    return true;
  } catch (err) {
    if (err?.code === 'auth/user-not-found') return true;
    console.error('deleteOwnAccountData: auth account delete failed:', err?.code || err?.message);
    return false;
  }
}

function requireString(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpsError('invalid-argument', `Hiányzó vagy hibás mező: ${fieldName}.`);
  }
  return value.trim();
}

async function isAdminUser(uid) {
  const snap = await db.collection('users').doc(uid).get();
  return snap.exists && snap.data().role === 'admin';
}

// Budapesti falióra-idő és az UTC különbsége egy adott időpontban
// (télen +1 óra, nyáron +2 óra), ezredmásodpercben.
const BUDAPEST_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function budapestOffsetMs(utcMs) {
  const clock = {};
  for (const part of BUDAPEST_CLOCK.formatToParts(new Date(utcMs))) clock[part.type] = Number(part.value);
  const wall = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second);
  return wall - Math.floor(utcMs / 1000) * 1000;
}

// Az óra kezdete. A nap (YYYY-MM-DD) és a kezdés (HH:MM) budapesti idő szerint
// értendő, bármi is a szerver időzónája (élesben UTC). Hibás adatra Invalid Date.
function getClassStartDate(classData) {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(classData?.date || '');
  const time = /^(\d{1,2}):(\d{2})$/.exec(classData?.startTime || '00:00');
  if (!day || !time) return new Date(NaN);
  const [year, month, dayOfMonth] = day.slice(1).map(Number);
  const [hour, minute] = time.slice(1).map(Number);
  if (month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31 || hour > 23 || minute > 59) return new Date(NaN);
  const wall = Date.UTC(year, month - 1, dayOfMonth, hour, minute);
  // Két lépés: az óraátállítás körül az első becslés eltolása még a másik oldalé lehet.
  const guess = wall - budapestOffsetMs(wall);
  return new Date(wall - budapestOffsetMs(guess));
}

// A foglalás órájának kezdete a foglalásba másolt napból és kezdésből. A tárolt
// classStartTimestamp csak tartalék: a régi foglalásokon még a korábbi,
// UTC-ként értelmezett érték áll (1-2 órával a valódi kezdés után).
function bookingStartDate(booking) {
  if (booking?.classDate && booking?.classStartTime) {
    const start = getClassStartDate({ date: booking.classDate, startTime: booking.classStartTime });
    if (!Number.isNaN(start.getTime())) return start;
  }
  return toDateOrNull(booking?.classStartTimestamp);
}

// A foglalás órája elkezdődött-e már. Régi foglalásnál, ahol a kezdés időpontja
// hiányzik, csak a nap ismert: az a nap végéig (budapesti idő) nem számít
// lezajlottnak. Ha a nap sem értelmezhető, a válasz nem (marad a régi viselkedés).
function bookingClassHasStarted(booking, now = new Date()) {
  const start = bookingStartDate(booking);
  if (start) return start <= now;
  const dayEnd = getClassStartDate({ date: booking?.classDate, startTime: '23:59' });
  return !Number.isNaN(dayEnd.getTime()) && dayEnd <= now;
}

function canCancelBookingData(data, now = new Date()) {
  if (!data.classStartTimestamp) return true;
  const classStart = bookingStartDate(data) || new Date(NaN);
  const bookedAt = data.bookedAt?.toDate
    ? data.bookedAt.toDate()
    : data.bookedAt
      ? new Date(data.bookedAt)
      : null;
  // Áthelyezett óra: az értesítés után a díjmentes ablak végéig lemondható.
  const freeCancelUntil = toDateOrNull(data.freeCancelUntil);
  return now < new Date(classStart.getTime() - CANCELLATION_CUTOFF_HOURS * 60 * 60 * 1000)
    || (bookedAt && now < new Date(bookedAt.getTime() + 5 * 60 * 1000))
    || Boolean(freeCancelUntil && now < freeCancelUntil);
}

// A foglalásba másolt óraadatok. Ugyanaz a leképezés, mint amit a
// createBooking és a createAdminBooking ír (teszt: class-changes T13).
function bookingFieldsFromClass(cls, classStartDate = getClassStartDate(cls)) {
  return {
    classTitle: cls.title || '',
    classDate: cls.date || '',
    classStartTime: cls.startTime || '',
    classDuration: Number(cls.duration) || 60,
    classLocation: cls.location || '',
    instructorName: cls.instructorName || '',
    classDescription: cls.description || '',
    classStartTimestamp: Timestamp.fromDate(classStartDate)
  };
}

// Mi történt az órával egy módosításkor? Tiszta függvény.
//   'cancelled': jövőbeli órát most mondott le az admin (archived + cancelledAt).
//                A szándékot a cancelledAt jelzi: enélkül az archiválás csendes
//                (múltbeli óra, vagy az admin oldal egy régi példánya).
//   'moved':     jövőbeli óra napja, kezdése vagy (nem üres) helyszíne változott
//   'sync':      a foglalásokba másolt adat változott, de levél nem jár érte
//   'none':      semmi, ami a foglalásokat érintené (például csak a létszám)
function classChangeKind(before, after, now = new Date()) {
  if (!before || !after) return 'none';
  const isFuture = (cls) => {
    const start = getClassStartDate(cls);
    return !Number.isNaN(start.getTime()) && start > now;
  };
  if (after.archived === true) {
    return before.archived !== true && Boolean(after.cancelledAt) && isFuture(after) ? 'cancelled' : 'none';
  }
  const text = (value) => value || '';
  const scheduleChanged = text(before.date) !== text(after.date)
    || text(before.startTime) !== text(after.startTime)
    || (text(after.location) !== '' && text(before.location) !== text(after.location));
  if (before.archived !== true && scheduleChanged && isFuture(before) && isFuture(after)) return 'moved';
  const copiedChanged = before.archived === true
    || scheduleChanged
    || text(before.title) !== text(after.title)
    || text(before.location) !== text(after.location)
    || text(before.instructorName) !== text(after.instructorName)
    || text(before.description) !== text(after.description)
    || (Number(before.duration) || 60) !== (Number(after.duration) || 60);
  return copiedChanged ? 'sync' : 'none';
}

// Igaz, ha az óra módosításában az instructorPhoto mezőn kívül semmi nem
// változott (például az egyszeri fotótakarítás). Ilyenkor a triggernek nincs
// dolga. Mélyen hasonlít, mert az esemény két oldala külön példány: a
// classChangeKind egy objektum típusú mezőt (például helyszínt) itt is
// változásnak látna, és levelet küldene.
function onlyInstructorPhotoChanged(before, after) {
  if (!before || !after) return false;
  const rest = ({ instructorPhoto, ...others }) => others;
  return isDeepStrictEqual(rest(before), rest(after));
}

function isClassFull(cls) {
  return (Number(cls?.currentBookings) || 0) >= (Number(cls?.maxCapacity) || 0);
}

// Igaz, ha az óra tele volt, és most lett benne szabad hely
// (lemondás, admin általi törlés, létszámemelés vagy fióktörlés miatt).
function spotWasFreed(before, after) {
  return Boolean(before && after) && isClassFull(before) && !isClassFull(after);
}

function toDateOrNull(value) {
  if (!value) return null;
  const date = value.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// entries: [{ ref, data }]: egy óra várólista-bejegyzései.
// Kiszűri a hibás email címeket, a már foglalókat, a duplikált
// felhasználókat és a nemrég értesítetteket; feliratkozási sorrendben ad vissza.
function selectWaitlistRecipients(entries, bookedUserIds, now = new Date()) {
  const cooldownMs = WAITLIST_NOTIFY_COOLDOWN_MINUTES * 60 * 1000;
  const addedAtMs = (entry) => toDateOrNull(entry.data.addedAt)?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const seenUserIds = new Set();

  return entries
    .filter(({ data }) => data
      && typeof data.userId === 'string' && data.userId
      && typeof data.userEmail === 'string' && data.userEmail.includes('@'))
    .sort((a, b) => addedAtMs(a) - addedAtMs(b))
    .filter(({ data }) => {
      if (bookedUserIds.has(data.userId) || seenUserIds.has(data.userId)) return false;
      seenUserIds.add(data.userId);
      const lastNotified = toDateOrNull(data.lastNotifiedAt);
      return !lastNotified || now.getTime() - lastNotified.getTime() >= cooldownMs;
    });
}

function formatHungarianDate(dateStr) {
  // dateStr: YYYY-MM-DD → "2026. április 14."
  const [year, month, day] = dateStr.split('-').map(Number);
  return `${year}. ${HU_MONTHS[month - 1]} ${day}.`;
}

// Időpont budapesti idő szerint: "2026. december 24. 14:30"
function formatBudapestDateTime(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Budapest', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${Number(get('year'))}. ${HU_MONTHS[Number(get('month')) - 1]} ${Number(get('day'))}. ${get('hour')}:${get('minute')}`;
}

// A következő reggeli söprés, amelyik egy most keletkező függő értesítést már
// pótolni tud (budapesti 08:00, és addigra az értesítés elég régi).
function nextNoticeSweepAt(now = new Date()) {
  const minAgeMs = NOTICE_SWEEP_MIN_AGE_MINUTES * 60 * 1000;
  // Naptári napot lépünk, nem 24 órát: óraátállításkor a nap 23 vagy 25 órás.
  for (let dayOffset = 0; dayOffset < 3; dayOffset += 1) {
    const sweep = getClassStartDate({ date: budapestDateString(now, dayOffset), startTime: NOTICE_SWEEP_TIME });
    if (sweep.getTime() - now.getTime() >= minAgeMs) return sweep;
  }
  return new Date(now.getTime() + 24 * 60 * 60 * 1000);
}

// A Resend hibája a HTTP státusszal együtt, hogy a hívó dönthessen.
function resendError(prefix, res, text) {
  const error = new Error(`${prefix}: ${text}`);
  error.status = res.status;
  return error;
}

// 4xx, amin az újrapróbálás nem segít (jellemzően hibás címzett). A 401/403
// (kulcs) és a 429 (túl sok kérés) nem ilyen: azokat később érdemes újrapróbálni.
function isResendRequestError(err) {
  const status = Number(err?.status);
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

// ── Resend API hívás (Node 22 beépített fetch) ───────────────
async function sendEmail({ apiKey, to, subject, html, attachments }) {
  if (IS_EMULATOR) {
    console.log(`[emulator] email skipped: ${subject}`);
    return { id: 'emulator-skipped' };
  }
  const body = { from: RESEND_FROM, to, subject, html };
  if (attachments && attachments.length) body.attachments = attachments;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type':  'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    throw resendError('Resend API error', res, await res.text());
  }
  return res.json();
}

// Több külön email egyetlen API hívásban (max. 100). Minden címzett
// saját levelet kap, így senki nem látja a többiek email címét.
async function sendEmailBatch({ apiKey, emails }) {
  if (IS_EMULATOR) {
    console.log(`[emulator] ${emails.length} batch email(s) skipped`);
    emails.forEach(({ subject }) => console.log(`[emulator] batch email skipped: ${subject}`));
    return { data: emails.map(() => ({ id: 'emulator-skipped' })) };
  }
  const res = await fetch('https://api.resend.com/emails/batch', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type':  'application/json'
    },
    body: JSON.stringify(emails.map(({ to, subject, html }) => ({ from: RESEND_FROM, to, subject, html })))
  });
  if (!res.ok) {
    throw resendError('Resend batch API error', res, await res.text());
  }
  return res.json();
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Átmeneti hiba ellen: egy újrapróbálás rövid várakozás után. Ha az is
// hibázik, a hívó dönt (az óraváltozás értesítéseit a reggeli söprés pótolja).
// Hibás kérésre (4xx) nincs újrapróbálás: ugyanaz a csomag ugyanúgy bukna.
async function sendEmailBatchWithRetry(args) {
  try {
    return await sendEmailBatch(args);
  } catch (err) {
    if (isResendRequestError(err)) throw err;
    console.warn('Email batch failed, retrying once:', err.message);
    await pause(EMAIL_RETRY_DELAY_MS);
    return sendEmailBatch(args);
  }
}

// ── iCal (.ics) generálás ────────────────────────────────────
function buildICS({ classTitle, classDate, classStartTime, classDuration, classLocation, instructorName }) {
  const [year, month, day] = classDate.split('-').map(Number);
  const [startHour, startMin] = (classStartTime || '09:00').split(':').map(Number);
  const durationMin = parseInt(classDuration) || 60;

  const pad = n => String(n).padStart(2, '0');
  const startDt = `${year}${pad(month)}${pad(day)}T${pad(startHour)}${pad(startMin)}00`;

  const endDate = new Date(year, month - 1, day, startHour, startMin + durationMin);
  const endDt   = `${endDate.getFullYear()}${pad(endDate.getMonth()+1)}${pad(endDate.getDate())}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;

  const uid = `booking-${classDate}-${Date.now()}@balance-studio.hu`;
  const desc = `${classTitle} Pilates óra, Balance Studio${instructorName ? ` (Oktató: ${instructorName})` : ''}`;

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Balance Studio//HU',
    'CALSCALE:GREGORIAN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTART;TZID=Europe/Budapest:${startDt}`,
    `DTEND;TZID=Europe/Budapest:${endDt}`,
    `SUMMARY:${icsEscape(classTitle)} (Balance Studio)`,
    `DESCRIPTION:${icsEscape(desc)}`,
    ...(classLocation ? [`LOCATION:${icsEscape(classLocation)}`] : []),
    `URL:${SITE_URL}/bookings.html`,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

// ── Google Calendar link generálás ──────────────────────────
function googleCalendarUrl({ classTitle, classDate, classStartTime, classDuration, classLocation, instructorName }) {
  const [year, month, day] = classDate.split('-').map(Number);
  const [sh, sm] = (classStartTime || '09:00').split(':').map(Number);
  const durationMin = parseInt(classDuration) || 60;
  const pad = n => String(n).padStart(2, '0');
  const start = `${year}${pad(month)}${pad(day)}T${pad(sh)}${pad(sm)}00`;
  const endDate = new Date(year, month - 1, day, sh, sm + durationMin);
  const end = `${endDate.getFullYear()}${pad(endDate.getMonth()+1)}${pad(endDate.getDate())}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;
  const params = new URLSearchParams({
    action:   'TEMPLATE',
    text:     `${classTitle} (Balance Studio)`,
    dates:    `${start}/${end}`,
    details:  `Pilates óra a Balance Studioban${instructorName ? `. Oktató: ${instructorName}` : ''}`,
    location: classLocation || '2500 Esztergom, Batthyány Lajos u. 11.',
    ctz:      'Europe/Budapest'
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// ═══════════════════════════════════════════════════════════
//  EMAIL SABLONOK
// ═══════════════════════════════════════════════════════════

function emailWrapper(content) {
  return `<!DOCTYPE html>
<html lang="hu">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Balance Studio</title>
</head>
<body style="margin:0;padding:0;background:#fdf0e4;font-family:'Helvetica Neue',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fdf0e4;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fdfaf6;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(94,66,41,0.10);">
        <tr>
          <td style="background:#5e4229;padding:28px 32px;text-align:center;">
            <h1 style="margin:0;font-size:22px;font-weight:700;color:#fdf8f2;letter-spacing:1px;font-family:Georgia,serif;">Balance Studio</h1>
            <p style="margin:6px 0 0;font-size:12px;color:#d4b896;letter-spacing:3px;text-transform:uppercase;">pilates</p>
          </td>
        </tr>
        <tr>
          <td style="padding:32px;">
            ${content}
          </td>
        </tr>
        <tr>
          <td style="background:#f5ece0;padding:20px 32px;text-align:center;border-top:1px solid #e8d5be;">
            <p style="margin:0;font-size:13px;color:#9a7251;">Hamarosan találkozunk!</p>
            <p style="margin:4px 0 0;font-size:13px;color:#7d5a3c;font-weight:600;">Üdv: Szonja 🤍</p>
            <p style="margin:12px 0 0;font-size:11px;color:#b8916a;">
              <a href="${SITE_URL}" style="color:#7d5a3c;text-decoration:none;">balance-studio.hu</a>
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function classDetailsTable({ classTitle, dateStr, classStartTime, classDuration, classLocation, instructorName }) {
  return `
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f5ece0;border-radius:8px;padding:20px;margin-bottom:24px;">
      <tr><td style="padding:6px 0;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Óra neve</span><br>
        <strong style="font-size:16px;color:#3f2b17;">${htmlEscape(classTitle)}</strong>
      </td></tr>
      <tr><td style="padding:6px 0;border-top:1px solid #e8d5be;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Időpont</span><br>
        <strong style="font-size:15px;color:#3f2b17;">${htmlEscape(dateStr)} ${htmlEscape(classStartTime)}</strong>
        ${classDuration ? `<span style="font-size:13px;color:#b8916a;"> (${htmlEscape(classDuration)} perc)</span>` : ''}
      </td></tr>
      ${classLocation ? `<tr><td style="padding:6px 0;border-top:1px solid #e8d5be;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Helyszín</span><br>
        <strong style="font-size:15px;color:#3f2b17;">${htmlEscape(classLocation)}</strong>
      </td></tr>` : ''}
      ${instructorName ? `<tr><td style="padding:6px 0;border-top:1px solid #e8d5be;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Oktató</span><br>
        <strong style="font-size:15px;color:#3f2b17;">${htmlEscape(instructorName)}</strong>
      </td></tr>` : ''}
    </table>`;
}

function adminBookingNotificationHtml(data, isCancellation = false) {
  const title = isCancellation ? '❌ Óra lemondás történt' : '✅ Új foglalás történt';
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves Admin!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      <strong>${title}</strong>
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f5ece0;border-radius:8px;padding:20px;margin-bottom:24px;">
      <tr><td style="padding:6px 0;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Felhasználó</span><br>
        <strong style="font-size:16px;color:#3f2b17;">${htmlEscape(data.userName)} (${htmlEscape(data.userEmail)})</strong>
      </td></tr>
      <tr><td style="padding:6px 0;border-top:1px solid #e8d5be;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Óra neve</span><br>
        <strong style="font-size:15px;color:#3f2b17;">${htmlEscape(data.classTitle)}</strong>
      </td></tr>
      <tr><td style="padding:6px 0;border-top:1px solid #e8d5be;">
        <span style="font-size:12px;color:#9a7251;text-transform:uppercase;letter-spacing:0.5px;">Időpont</span><br>
        <strong style="font-size:15px;color:#3f2b17;">${htmlEscape(data.dateStr)} ${htmlEscape(data.classStartTime)}</strong>
      </td></tr>
    </table>
  `);
}

function cancellationHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Sikeresen lemondtad az alábbi órádat. Sajnáljuk, hogy most nem tudsz jönni, reméljük hamarosan újra látunk!
    </p>
    ${classDetailsTable(data)}
  `);
}

// ── 1. Foglalás visszaigazolás (lemondás gomb + naptár) ──────
function bookingConfirmationHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  const gcalUrl = googleCalendarUrl(data);
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Bejelentkeztél egy órára, amelyet ezúton megerősítek neked:
    </p>
    ${classDetailsTable(data)}

    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">
      <tr>
        <td align="center" style="padding-bottom:10px;">
          <a href="${gcalUrl}" target="_blank"
             style="display:inline-block;background:#7d5a3c;color:#fdf8f2;text-decoration:none;
                    font-size:14px;font-weight:600;padding:11px 28px;border-radius:50px;">
            📅 Hozzáadás Google Naptárhoz
          </a>
        </td>
      </tr>
      <tr>
        <td align="center">
          <p style="margin:0;font-size:12px;color:#b8916a;">
            Vagy nyisd meg a mellékelt <strong>.ics</strong> fájlt az Apple / Outlook naptárhoz
          </p>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Amennyiben meggondolod magad és érvényteleníteni szeretnéd a bejelentkezésedet,
      ezt az óra kezdete előtt <strong>48 órával</strong> megteheted az alábbi gombra kattintva.
      Ha ezt követően mondanád le az órát, kérünk jelezd nekünk, azonban ilyen esetben
      (48 órán belüli lemondás vagy lemondás nélküli mulasztás) ez fizetési kötelezettséggel járhat.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;">
      <tr><td align="center">
        <a href="${SITE_URL}/bookings.html"
           style="display:inline-block;background:#c0392b;color:#ffffff;text-decoration:none;
                  font-size:15px;font-weight:600;padding:12px 32px;border-radius:50px;">
          Foglalás törlése
        </a>
      </td></tr>
    </table>
  `);
}

// ── 2. 24 órás emlékeztető (lemondás gomb NÉLKÜL) ───────────
// data.freeCancelUntil (Date): áthelyezett óra díjmentes lemondási ablaka. Amíg
// nyitva van, a levél nem állítja, hogy az online lemondás határideje lejárt.
function reminderHtml(data, now = new Date()) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  const freeUntil = toDateOrNull(data.freeCancelUntil);
  let closing = `
    <p style="margin:0;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Ha már nem tudsz részt venni, kérünk jelezd nekünk telefonon vagy emailben, mert a 48 órás online
      lemondási határidő már lejárt, és a késői lemondás fizetési kötelezettséggel járhat.
    </p>`;
  if (freeUntil && freeUntil > now) {
    const classStart = getClassStartDate({ date: data.classDate, startTime: data.classStartTime });
    const untilStart = Number.isNaN(classStart.getTime()) || freeUntil.getTime() >= classStart.getTime();
    const deadline = untilStart ? 'az óra kezdetéig' : `${htmlEscape(formatBudapestDateTime(freeUntil))}-ig`;
    closing = `
    <p style="margin:0;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Az óra nemrég változott, ezért ha már nem tudsz részt venni,
      <strong>${deadline}</strong> még díjmentesen lemondhatod a Foglalásaim oldalon.${untilStart ? '' : `
      Ezután kérünk, jelezd nekünk telefonon vagy emailben, mert a késői lemondás fizetési kötelezettséggel járhat.`}
    </p>`;
  }
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Emlékeztetünk, hogy holnap Pilates óra vár rád! 🧘
    </p>
    ${classDetailsTable(data)}${closing}
    <p style="margin:24px 0 0;font-size:13px;color:#7d5a3c;text-align:center;line-height:1.6;">
      Jártál már nálunk, és tetszett az óra?
      <a href="${GOOGLE_REVIEW_URL}" target="_blank" style="color:#7d5a3c;font-weight:600;">Értékelj minket a Google-ön</a>, sokat segítesz vele.
    </p>
    <p style="margin:12px 0 0;font-size:12px;color:#8a6a4f;text-align:center;line-height:1.6;">
      Nem szeretnél több emlékeztető emailt?
      <a href="${SITE_URL}/profile.html#notification-section" style="color:#7d5a3c;">A Profil oldalon kikapcsolhatod.</a>
    </p>
  `);
}

// ── 3. Születésnapi email (50% kedvezmény email felmutatással) ──
function birthdayHtml({ userName }) {
  const firstName = htmlEscape((userName || 'Kedves').split(' ').slice(-1)[0]);
  return emailWrapper(`
    <p style="margin:0 0 8px;font-size:28px;text-align:center;">🎂</p>
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 16px;font-size:18px;font-weight:700;color:#7d5a3c;">
      Boldog születésnapot kívánok! 🎉
    </p>
    <p style="margin:0 0 20px;font-size:15px;color:#5c3d2e;line-height:1.7;">
      Születésnapod alkalmából ajándékba kapod a következő
      <strong>Talaj Pilates</strong> órádat <strong style="color:#7d5a3c;">50% kedvezménnyel!</strong>
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f5ece0;border-radius:8px;padding:24px;margin-bottom:24px;text-align:center;">
      <tr><td>
        <p style="margin:0 0 8px;font-size:15px;color:#5e4229;font-weight:600;">Hogyan váltsd be?</p>
        <p style="margin:0;font-size:14px;color:#5c3d2e;line-height:1.7;">
          Mutasd fel ezt az emailt az óra előtt személyesen, és érvényesítjük a kedvezményt.
          Az ajándék egyszer használható, és a születésnapodat követő 30 napig érvényes.
        </p>
      </td></tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center">
        <a href="${SITE_URL}/"
           style="display:inline-block;background:#7d5a3c;color:#fdf8f2;text-decoration:none;
                  font-size:15px;font-weight:600;padding:12px 32px;border-radius:50px;">
          Foglalj most
        </a>
      </td></tr>
    </table>
    <p style="margin:24px 0 0;font-size:12px;color:#8a6a4f;text-align:center;line-height:1.6;">
      Nem szeretnél több születésnapi emailt?
      <a href="${SITE_URL}/profile.html#birthday-section" style="color:#7d5a3c;">A Profil oldalon kikapcsolhatod.</a>
    </p>
  `);
}

// ── Születésnapi címzettek kiválasztása ──────────────────────
// A dátumot mindig budapesti idő szerint számoljuk, nem a szerver (UTC) órájából.
function budapestDateParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const get = (type) => parts.find(p => p.type === type).value;
  return { year: Number(get('year')), month: get('month'), day: get('day') };
}

// A budapesti naptári nap (YYYY-MM-DD), dayOffset naptári nappal eltolva.
function budapestDateString(now = new Date(), dayOffset = 0) {
  const { year, month, day } = budapestDateParts(now);
  return new Date(Date.UTC(year, Number(month) - 1, Number(day) + dayOffset)).toISOString().slice(0, 10);
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// A mai napon köszöntendő "MM-DD" értékek. Nem szökőévben február 28-án
// a február 29-én születetteket is köszöntjük, különben kimaradnának.
function birthdayMonthDaysFor(now = new Date()) {
  const { year, month, day } = budapestDateParts(now);
  const monthDays = [`${month}-${day}`];
  if (month === '02' && day === '28' && !isLeapYear(year)) monthDays.push('02-29');
  return monthDays;
}

// Kinek menjen ma születésnapi email? Kihagyja:
//  - akinek nincs érvényes email címe,
//  - aki kikapcsolta a születésnapi emailt (birthdayEmailOptOut),
//  - akinek ebben az évben már ment,
//  - akinél a hónap-nap nem egyezik a megadott születési dátummal (manipulált adat).
function selectBirthdayRecipients(users, currentYear) {
  return users.filter(({ id, data }) => {
    if (!data || typeof data.email !== 'string' || !data.email.includes('@')) return false;
    if (data.birthdayEmailOptOut === true) return false;
    if (data.lastBirthdayEmailYear === currentYear) return false;
    if (typeof data.birthdayDate !== 'string' || data.birthdayDate.slice(5) !== data.birthdayMonthDay) {
      console.warn(`Birthday skipped: inconsistent birthday fields for user ${id}`);
      return false;
    }
    return true;
  });
}

// ── 4. Várólista: felszabadult egy hely ──────────────────────
function waitlistSpotHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Jó hír: felszabadult egy hely az alábbi órán, amelynek a várólistáján szerepelsz.
    </p>
    ${classDetailsTable(data)}
    <p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      A várólistán szereplők egyszerre kapják meg ezt az értesítést,
      ezért a helyet az kapja, aki elsőként lefoglalja.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">
      <tr><td align="center">
        <a href="${SITE_URL}/"
           style="display:inline-block;background:#7d5a3c;color:#fdf8f2;text-decoration:none;
                  font-size:15px;font-weight:600;padding:12px 32px;border-radius:50px;">
          Foglalás most
        </a>
      </td></tr>
    </table>
    <p style="margin:0;font-size:12px;color:#b8916a;line-height:1.6;text-align:center;">
      Ha már nem szeretnél értesítést kapni erről az óráról, a
      <a href="${SITE_URL}/bookings.html" style="color:#7d5a3c;">Foglalásaim</a>
      oldalon leiratkozhatsz a várólistáról.
    </p>
  `);
}

// ── 5. Elmaradó és áthelyezett órák ──────────────────────────
function emailButton(href, label) {
  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">
      <tr><td align="center">
        <a href="${href}"
           style="display:inline-block;background:#7d5a3c;color:#fdf8f2;text-decoration:none;
                  font-size:15px;font-weight:600;padding:12px 32px;border-radius:50px;">
          ${label}
        </a>
      </td></tr>
    </table>`;
}

// Az áthelyezésnél a nap vagy a kezdés változott-e (vagy csak a helyszín).
function noticeTimeChanged(data) {
  return (data.oldDate || '') !== (data.classDate || '')
    || (data.oldStartTime || '') !== (data.classStartTime || '');
}

function classCancelledHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Sajnáljuk, de az alábbi óra elmarad. A foglalásod ezzel megszűnik, neked nincs teendőd.
    </p>
    ${classDetailsTable(data)}
    <p style="margin:0 0 16px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Az elmaradt óra miatt nem keletkezik fizetési kötelezettséged, és a bérletedből sem vonunk le alkalmat.
    </p>
    <p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Nézz körül az órarendben, és foglalj egy másik időpontot.
    </p>
    ${emailButton(`${SITE_URL}/`, 'Órarend megnyitása')}
    <p style="margin:0;font-size:13px;color:#7d5a3c;line-height:1.6;text-align:center;">
      Ha az órát elmentetted a naptáradba, kérünk, töröld onnan.
    </p>
  `);
}

// data: az óra új adatai (classDetailsTable mezői + classDate), a régiek
// (oldDate, oldStartTime, oldLocation) és freeCancelUntil (Date).
function classMovedHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  const timeChanged = noticeTimeChanged(data);
  const what = timeChanged ? 'az időpontja' : 'a helyszíne';
  const oldLine = timeChanged
    ? `Korábbi időpont: <strong>${htmlEscape(formatHungarianDate(data.oldDate))} ${htmlEscape(data.oldStartTime)}</strong>`
    : data.oldLocation
      ? `Korábbi helyszín: <strong>${htmlEscape(data.oldLocation)}</strong>`
      : '';
  const newName = timeChanged ? 'új időpontra' : 'új helyszínre';
  const notGood = timeChanged ? 'az új időpont' : 'az új helyszín';

  const classStart = getClassStartDate({ date: data.classDate, startTime: data.classStartTime });
  const freeUntil = toDateOrNull(data.freeCancelUntil);
  const untilStart = !freeUntil || freeUntil.getTime() >= classStart.getTime();
  const deadline = untilStart ? 'az óra kezdetéig' : `${htmlEscape(formatBudapestDateTime(freeUntil))}-ig`;

  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 12px;font-size:15px;color:#5e4229;">
      Megváltozott annak az órának ${what}, amelyre foglalásod van.
    </p>
    ${oldLine ? `<p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;">${oldLine}</p>` : ''}
    ${classDetailsTable(data)}
    <p style="margin:0 0 12px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      A foglalásod az ${newName} érvényes. Ha így is jó neked, nincs teendőd.
    </p>
    <p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      Ha ${notGood} nem megfelelő, <strong>${deadline}</strong> díjmentesen lemondhatod a Foglalásaim oldalon.
    </p>
    ${emailButton(`${SITE_URL}/bookings.html`, 'Foglalásaim megnyitása')}
    ${untilStart ? '' : `<p style="margin:0 0 16px;font-size:13px;color:#7d5a3c;line-height:1.6;">
      Ezután a szokásos szabály érvényes: online az óra kezdete előtt 48 órával mondható le.
    </p>`}
    ${timeChanged ? `<p style="margin:0 0 12px;font-size:13px;color:#7d5a3c;line-height:1.6;text-align:center;">
      Ha a régi időpontot elmentetted a naptáradba, kérünk, javítsd át.
    </p>
    <p style="margin:0;font-size:13px;text-align:center;">
      <a href="${googleCalendarUrl(data)}" target="_blank" style="color:#7d5a3c;font-weight:600;">Új időpont a Google Naptárba</a>
    </p>` : ''}
  `);
}

function waitlistClassCancelledHtml(data) {
  const firstName = htmlEscape((data.userName || 'Kedves').split(' ').slice(-1)[0]);
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves <strong>${firstName}</strong>!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;">
      Az alábbi óra, amelynek a várólistáján szerepeltél, elmarad. A várólistáról levettünk, nincs teendőd.
    </p>
    ${classDetailsTable(data)}
    ${emailButton(`${SITE_URL}/`, 'Órarend megnyitása')}
  `);
}

// A vendégnek szóló levél tárgya. kind: 'cancelled' | 'moved'.
function classChangeSubject({ kind, details }) {
  const title = singleLineText(details.classTitle);
  const when = `${singleLineText(details.dateStr)} ${singleLineText(details.classStartTime)}`;
  if (kind === 'cancelled') return `Elmarad az óra: ${title} (${when})`;
  return noticeTimeChanged(details) ? `Új időpont: ${title}, ${when}` : `Új helyszín: ${title} (${when})`;
}

function adminClassChangeSubject({ kind, details, notifiedCount, failedCount = 0, timeChanged = true }) {
  const title = singleLineText(details.classTitle);
  const when = `${singleLineText(details.dateStr)} ${singleLineText(details.classStartTime)}`;
  // A tárgyból is látsszon, ha valakit nem sikerült értesíteni.
  const tail = `${notifiedCount} foglaló értesítve${failedCount > 0 ? `, ${failedCount} értesítés sikertelen` : ''}`;
  if (kind === 'cancelled') return `Óra lemondva: ${title} (${when}), ${tail}`;
  return timeChanged
    ? `Óra áthelyezve: ${title}, új időpont ${when}, ${tail}`
    : `Óra helyszíne módosult: ${title} (${when}), ${tail}`;
}

// Egy összesítő az adminnak eseményenként. notified: akik levelet kaptak;
// retry: akiknek a levelét a reggeli söprés még időben pótolja; lost: akiknél
// az óra a következő söprés előtt kezdődik; invalid: akiknek nincs használható címük.
function adminClassChangeHtml({ kind, details, timeChanged = true, notified = [], retry = [], lost = [], invalid = [], waitlistRemoved = 0, waitlistEmailFailed = false }) {
  const person = (p) => `${htmlEscape(p.userName || 'Névtelen')} (${htmlEscape(p.userEmail || 'nincs e-mail-cím')})`;
  const list = (people) => `
    <ul style="margin:0 0 20px;padding-left:20px;font-size:14px;color:#3f2b17;line-height:1.7;">
      ${people.map((p) => `<li>${person(p)}</li>`).join('')}
    </ul>`;
  const warning = (text) => `<p style="margin:0 0 8px;font-size:14px;color:#a02c20;">${text}</p>`;
  const headline = kind === 'cancelled' ? 'Óra lemondva' : timeChanged ? 'Óra áthelyezve' : 'Óra helyszíne módosult';
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves Admin!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#5e4229;"><strong>${headline}</strong></p>
    ${classDetailsTable(details)}
    ${notified.length ? `<p style="margin:0 0 8px;font-size:14px;color:#5c3d2e;">Az alábbi vendégek kaptak értesítést:</p>${list(notified)}` : ''}
    ${kind === 'cancelled' ? `<p style="margin:0 0 20px;font-size:14px;color:#5c3d2e;">Várólistáról levéve: ${Number(waitlistRemoved) || 0} fő.</p>` : ''}
    ${waitlistEmailFailed ? '<p style="margin:0 0 20px;font-size:14px;color:#a02c20;">Figyelem: a várólistásoknak szóló e-mailt nem sikerült elküldeni.</p>' : ''}
    ${retry.length ? `${warning(`Figyelem: ${retry.length} címzettnek nem sikerült elküldeni az e-mailt, a rendszer reggel 8 órakor újra megpróbálja:`)}${list(retry)}` : ''}
    ${lost.length ? `${warning(`Figyelem: ${lost.length} címzettnek nem sikerült elküldeni az e-mailt. Ezeket a vendégeket a rendszer már nem tudja időben értesíteni, kérlek, szólj nekik.`)}${list(lost)}` : ''}
    ${invalid.length ? `${warning('Ezeknek a vendégeknek nincs érvényes e-mail-címük, ezért nem kaptak értesítést, kérlek, szólj nekik:')}${list(invalid)}` : ''}
    ${kind === 'cancelled' ? `<p style="margin:0;font-size:13px;color:#7d5a3c;line-height:1.6;">
      A vendégeknek azt írtuk, hogy a bérletükből nem vonunk le alkalmat. Ha valakinél már levontad, kérlek, írd vissza.
    </p>` : ''}
  `);
}

// Ha a foglalások frissítése (és így az értesítés) el sem indult: az adminnak kell szólnia.
function adminClassSyncFailedSubject({ details }) {
  const title = singleLineText(details.classTitle);
  const when = `${singleLineText(details.dateStr)} ${singleLineText(details.classStartTime)}`;
  return `Nem sikerült értesíteni a foglalókat: ${title} (${when})`;
}

function adminClassSyncFailedHtml({ kind, details }) {
  const what = kind === 'cancelled' ? 'Az órát lemondtad.' : 'Az óra időpontja vagy helyszíne megváltozott.';
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:16px;color:#3f2b17;">Kedves Admin!</p>
    <p style="margin:0 0 20px;font-size:15px;color:#a02c20;">
      <strong>Nem sikerült értesíteni a foglalókat erről az óráról, kérlek, szólj nekik.</strong>
    </p>
    ${classDetailsTable(details)}
    <p style="margin:0 0 12px;font-size:14px;color:#5c3d2e;line-height:1.7;">
      ${what} A rendszer hibája miatt a foglalók nem, vagy nem mind kaptak erről e-mailt,
      és lehet, hogy a Foglalásaim oldalon még a korábbi állapotot látják.
    </p>
    <p style="margin:0;font-size:14px;color:#5c3d2e;line-height:1.7;">
      A foglalók névsorát az admin felületen, az óra résztvevőinél találod.
    </p>
  `);
}

// Aki lefoglalt egy órát, lekerül annak az órának a várólistájáról.
// Hibája csak naplóba kerül, a foglalást és az emaileket nem érinti.
async function removeWaitlistEntriesForBooking(booking) {
  if (!booking?.userId || !booking?.classId) return 0;
  try {
    const snap = await db.collection('waitlist')
      .where('userId', '==', booking.userId)
      .where('classId', '==', booking.classId)
      .get();
    await Promise.all(snap.docs.map((docSnap) => docSnap.ref.delete()));
    if (snap.size) console.log(`Removed ${snap.size} waitlist entr(y/ies) after booking for class ${booking.classId}`);
    return snap.size;
  } catch (err) {
    console.error('Waitlist cleanup error:', err.message);
    return 0;
  }
}

// ═══════════════════════════════════════════════════════════
//  SECURE CLIENT OPERATIONS
//  Foglalas/lemondas csak szerveroldali tranzakcioban tortenik.
// ═══════════════════════════════════════════════════════════
exports.createBooking = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request, { verified: true });
  const classId = requireString(request.data?.classId, 'classId');
  const userRef = db.collection('users').doc(uid);
  const classRef = db.collection('classes').doc(classId);
  const existingQuery = db.collection('bookings')
    .where('userId', '==', uid)
    .where('classId', '==', classId)
    .limit(1);

  return db.runTransaction(async (transaction) => {
    const [userSnap, classSnap, existingSnap] = await Promise.all([
      transaction.get(userRef),
      transaction.get(classRef),
      transaction.get(existingQuery)
    ]);

    if (!classSnap.exists) {
      throw new HttpsError('not-found', 'Az óra nem található.');
    }
    if (!existingSnap.empty) {
      throw new HttpsError('already-exists', 'Már foglaltál erre az órára.');
    }

    const cls = classSnap.data();
    const classStartDate = getClassStartDate(cls);
    if (cls.archived === true || Number.isNaN(classStartDate.getTime()) || classStartDate <= new Date()) {
      throw new HttpsError('failed-precondition', 'Erre az órára már nem lehet foglalni.');
    }

    const current = Number(cls.currentBookings) || 0;
    const max = Number(cls.maxCapacity) || 0;
    if (current >= max) {
      throw new HttpsError('resource-exhausted', 'Az óra már betelt.');
    }

    // Hiányzó profil pótlása. Csak Google-fiókos vendégnél a profil megléte
    // jelzi a Házirend elfogadását (lásd js/auth.js): neki itt nem jön létre
    // profil, előbb a belépés oldal elfogadási lépése kell.
    if (!userSnap.exists) await requireTermsAccepted(request);
    const profile = userSnap.exists ? userSnap.data() : {
      name: sanitizeDisplayName(request.auth.token.name),
      email: request.auth.token.email || '',
      role: 'user',
      createdAt: new Date().toISOString()
    };
    if (!userSnap.exists) {
      transaction.set(userRef, profile);
    }

    const bookingRef = db.collection('bookings').doc();
    transaction.set(bookingRef, {
      userId: uid,
      userName: sanitizeDisplayName(profile.name),
      userEmail: request.auth.token.email || profile.email || '',
      classId,
      classTitle: cls.title || '',
      classDate: cls.date || '',
      classStartTime: cls.startTime || '',
      classDuration: Number(cls.duration) || 60,
      classLocation: cls.location || '',
      instructorName: cls.instructorName || '',
      classDescription: cls.description || '',
      classStartTimestamp: admin.firestore.Timestamp.fromDate(classStartDate),
      calendarEventId: null,
      reminderSent: false,
      bookedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    transaction.update(classRef, { currentBookings: current + 1 });

    return { bookingId: bookingRef.id };
  });
});

exports.createAdminBooking = onCall({ region: REGION }, async (request) => {
  const adminUid = requireAuth(request, { verified: true });
  if (!(await isAdminUser(adminUid))) {
    throw new HttpsError('permission-denied', 'Admin jogosultság szükséges.');
  }

  const targetUserId = requireString(request.data?.targetUserId, 'targetUserId');
  const classId = requireString(request.data?.classId, 'classId');
  const targetUserRef = db.collection('users').doc(targetUserId);
  const classRef = db.collection('classes').doc(classId);
  const existingQuery = db.collection('bookings')
    .where('userId', '==', targetUserId)
    .where('classId', '==', classId)
    .limit(1);

  return db.runTransaction(async (transaction) => {
    const [targetUserSnap, classSnap, existingSnap] = await Promise.all([
      transaction.get(targetUserRef),
      transaction.get(classRef),
      transaction.get(existingQuery)
    ]);

    if (!targetUserSnap.exists) {
      throw new HttpsError('not-found', 'A felhasználó nem található.');
    }
    if (!classSnap.exists) {
      throw new HttpsError('not-found', 'Az óra nem található.');
    }
    if (!existingSnap.empty) {
      throw new HttpsError('already-exists', 'A felhasználónak már van foglalása erre az órára.');
    }

    const cls = classSnap.data();
    if (cls.archived === true) {
      throw new HttpsError('failed-precondition', 'Lemondott vagy archivált órára nem lehet foglalni.');
    }
    const current = Number(cls.currentBookings) || 0;
    const max = Number(cls.maxCapacity) || 0;
    if (current >= max) {
      throw new HttpsError('resource-exhausted', 'Az óra már betelt.');
    }

    const targetUser = targetUserSnap.data();
    const classStartDate = getClassStartDate(cls);
    if (Number.isNaN(classStartDate.getTime())) {
      throw new HttpsError('failed-precondition', 'Az óra időpontja hibás.');
    }
    const bookingRef = db.collection('bookings').doc();
    transaction.set(bookingRef, {
      userId: targetUserId,
      userName: sanitizeDisplayName(targetUser.name),
      userEmail: targetUser.email || '',
      classId,
      classTitle: cls.title || '',
      classDate: cls.date || '',
      classStartTime: cls.startTime || '',
      classDuration: Number(cls.duration) || 60,
      classLocation: cls.location || '',
      instructorName: cls.instructorName || '',
      classDescription: cls.description || '',
      classStartTimestamp: admin.firestore.Timestamp.fromDate(classStartDate),
      calendarEventId: null,
      reminderSent: false,
      bookedAt: admin.firestore.FieldValue.serverTimestamp(),
      bookedByAdmin: true
    });
    transaction.update(classRef, { currentBookings: current + 1 });

    return { bookingId: bookingRef.id };
  });
});

exports.cancelBooking = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request, { verified: true });
  const bookingId = requireString(request.data?.bookingId, 'bookingId');
  const actorIsAdmin = await isAdminUser(uid);
  const bookingRef = db.collection('bookings').doc(bookingId);

  return db.runTransaction(async (transaction) => {
    const bookingSnap = await transaction.get(bookingRef);
    if (!bookingSnap.exists) {
      throw new HttpsError('not-found', 'A foglalás nem található.');
    }

    const booking = bookingSnap.data();
    if (!actorIsAdmin && booking.userId !== uid) {
      throw new HttpsError('permission-denied', 'Ehhez a foglaláshoz nincs jogosultságod.');
    }
    // Elmaradt óra: a foglalás már megszűnt, a vendégnek nincs mit lemondania.
    if (!actorIsAdmin && booking.classCancelled === true) {
      throw new HttpsError('failed-precondition', 'Ez az óra elmaradt, nincs teendőd.');
    }
    if (!actorIsAdmin && !canCancelBookingData(booking)) {
      throw new HttpsError('failed-precondition', 'A foglalás már nem mondható le online.');
    }

    const classRef = db.collection('classes').doc(booking.classId);
    const classSnap = await transaction.get(classRef);
    transaction.delete(bookingRef);
    if (classSnap.exists) {
      const current = Number(classSnap.data().currentBookings) || 0;
      transaction.update(classRef, { currentBookings: Math.max(0, current - 1) });
    }

    return { cancelled: true };
  });
});

// A fiók adatainak törlése: a vendég minden foglalása, várólista-bejegyzése,
// bérlete és a profilja. Egy tranzakcióban minden olvasás megelőzi az írásokat
// (az Admin SDK írás után nem enged olvasni), ezért az érintett órákat előre,
// egyszerre olvassa be. Nagyon sok foglalásnál több körben töröl, a profil az
// utolsó körben megy, így egy megszakadt törlés újrapróbálható.
//
// Az óra létszáma csak élő, jövőbeli foglalásnál csökken: elmaradt óra
// (classCancelled) és már elkezdődött óra létszámához nem nyúl.
//
// Védelem: a törlés csak friss megerősítés után indul el. A token auth_time
// mezője az utolsó tényleges belépés (jelszó vagy Google) ideje, ezt a kliens
// nem tudja átírni, így egy nyitva felejtett vagy ellopott munkamenet magában
// nem elég a fiók törléséhez.
//
// Az Auth-fiók törlése: ha a kérésben deleteAuth: true áll, az adatok után a
// függvény a belépési fiókot is törli, a válasz authDeleted mezője jelzi az
// eredményt. A paraméter nélküli hívás (régi, gyorsítótárból futó oldal) csak
// adatot töröl, ott a kliens maga törli a fiókot, mint korábban.
exports.deleteOwnAccountData = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request);
  requireRecentSignIn(request);
  const deleteAuth = request.data?.deleteAuth === true;
  const bookingsQuery = db.collection('bookings').where('userId', '==', uid);
  const waitlistQuery = db.collection('waitlist').where('userId', '==', uid);
  const userRef = db.collection('users').doc(uid);
  const passesQuery = userRef.collection('passes');
  const totals = { deletedBookings: 0, deletedWaitlistEntries: 0 };

  // Egy vendégnek ennél jóval kevesebb köre van; a korlát csak végtelen ciklus ellen véd.
  for (let round = 0; round < 50; round += 1) {
    const outcome = await db.runTransaction(async (transaction) => {
      const [bookingsSnap, waitlistSnap, passesSnap] = await Promise.all([
        transaction.get(bookingsQuery),
        transaction.get(waitlistQuery),
        transaction.get(passesQuery)
      ]);
      const now = new Date();
      // Előbb azok a foglalások, amelyek órát is érintenek: ezek mindig beférnek egy körbe.
      const isLive = (docSnap) => {
        const booking = docSnap.data();
        if (booking.classCancelled === true || typeof booking.classId !== 'string' || !booking.classId) return false;
        return !bookingClassHasStarted(booking, now);
      };
      const liveDocs = bookingsSnap.docs.filter(isLive);
      const classIds = [...new Set(liveDocs.map((docSnap) => docSnap.data().classId))];
      const ordered = [...liveDocs, ...bookingsSnap.docs.filter((docSnap) => !isLive(docSnap))];
      const others = [...waitlistSnap.docs, ...passesSnap.docs];
      // Egy körben legfeljebb MAX_TX_WRITES írás: az órák és a profil helyét előre lefoglalja.
      const room = Math.max(1, MAX_TX_WRITES - classIds.length - 1);
      const bookingDocs = ordered.slice(0, room);
      const otherDocs = others.slice(0, Math.max(0, room - bookingDocs.length));
      const done = bookingDocs.length === ordered.length && otherDocs.length === others.length;

      // Minden olvasás itt ér véget, innentől csak írás következik.
      const classRefs = classIds.map((classId) => db.collection('classes').doc(classId));
      const classSnaps = classRefs.length ? await transaction.getAll(...classRefs) : [];

      const freed = new Map();
      for (const docSnap of bookingDocs) {
        if (isLive(docSnap)) {
          const classId = docSnap.data().classId;
          freed.set(classId, (freed.get(classId) || 0) + 1);
        }
        transaction.delete(docSnap.ref);
      }
      classSnaps.forEach((classSnap, index) => {
        const count = freed.get(classIds[index]) || 0;
        if (!count || !classSnap.exists) return;
        const cls = classSnap.data();
        // Már elkezdődött óra létszáma a múlt része, nem változik.
        const classStart = getClassStartDate(cls);
        if (!Number.isNaN(classStart.getTime()) && classStart <= now) return;
        const current = Number(cls.currentBookings) || 0;
        transaction.update(classRefs[index], { currentBookings: Math.max(0, current - count) });
      });
      otherDocs.forEach((docSnap) => transaction.delete(docSnap.ref));
      if (done) transaction.delete(userRef);

      return {
        done,
        deletedBookings: bookingDocs.length,
        deletedWaitlistEntries: otherDocs.filter((docSnap) => waitlistSnap.docs.includes(docSnap)).length
      };
    });
    totals.deletedBookings += outcome.deletedBookings;
    totals.deletedWaitlistEntries += outcome.deletedWaitlistEntries;
    if (outcome.done) {
      return { ...totals, authDeleted: deleteAuth ? await deleteAuthAccount(uid) : false };
    }
  }
  throw new HttpsError('internal', 'A fiók adatainak törlése nem fejeződött be. Kérjük, próbáld újra.');
});

// ═══════════════════════════════════════════════════════════
//  1. FOGLALÁS VISSZAIGAZOLÁS
//     Firestore trigger: új /bookings/{id} dokumentum létrejön
// ═══════════════════════════════════════════════════════════
exports.onBookingCreated = onDocumentCreated(
  { document: 'bookings/{bookingId}', secrets: [RESEND_API_KEY], region: REGION },
  async (event) => {
    const data = event.data.data();
    const { userEmail, userName, classTitle, classDate, classStartTime, classDuration, classLocation, instructorName } = data;

    await removeWaitlistEntriesForBooking(data);

    if (!userEmail || !classDate) {
      console.warn('onBookingCreated: missing email or date, skipping');
      return;
    }

    const dateStr = formatHungarianDate(classDate);
    const icsContent = buildICS({ classTitle, classDate, classStartTime, classDuration, classLocation, instructorName });
    const icsBase64  = Buffer.from(icsContent).toString('base64');

    try {
      await sendEmail({
        apiKey:   RESEND_API_KEY.value(),
        to:       userEmail,
        subject:  `Foglalás visszaigazolva: ${singleLineText(classTitle)} (${dateStr} ${singleLineText(classStartTime)})`,
        html:     bookingConfirmationHtml({ userName, classTitle, classDate, dateStr, classStartTime, classDuration, classLocation, instructorName }),
        attachments: [{
          filename: 'Balance-Studio-foglalás.ics',
          content:  icsBase64
        }]
      });
      console.log(`Booking confirmation sent to ${userEmail}`);
    } catch (err) {
      console.error('onBookingCreated email error:', err.message);
    }

    try {
      await sendEmail({
        apiKey:   RESEND_API_KEY.value(),
        to:       ADMIN_EMAIL,
        subject:  `Új foglalás: ${singleLineText(userName)}, ${singleLineText(classTitle)} (${dateStr})`,
        html:     adminBookingNotificationHtml({ ...data, dateStr })
      });
      console.log(`Booking admin notification sent to ${ADMIN_EMAIL}`);
    } catch (err) {
      console.error('onBookingCreated admin email error:', err.message);
    }
  }
);

// ═══════════════════════════════════════════════════════════
//  1.1 FOGLALÁS TÖRLÉS
//     Firestore trigger: /bookings/{id} dokumentum törlődik
// ═══════════════════════════════════════════════════════════
exports.onBookingDeleted = onDocumentDeleted(
  { document: 'bookings/{bookingId}', secrets: [RESEND_API_KEY], region: REGION },
  async (event) => {
    const data = event.data.data();
    if (!data) return;
    // Elmaradt óra foglalása (például fióktörléskor): a vendég már kapott
    // levelet arról, hogy az óra elmarad, „Sikeresen lemondtad" levél nem jár.
    if (data.classCancelled === true) return;
    // Már elkezdődött óra foglalása (fióktörléskor a régi foglalások is törlődnek,
    // vagy az admin takarít): erről sem a vendégnek, sem az adminnak nem jár levél.
    // Régi, kezdési időpont nélküli foglalásnál a nap dönt (lásd bookingClassHasStarted).
    if (bookingClassHasStarted(data)) return;

    const { userEmail, userName, classTitle, classDate, classStartTime, classDuration, classLocation, instructorName } = data;

    if (!userEmail || !classDate) return;

    const dateStr = formatHungarianDate(classDate);

    try {
      await sendEmail({
        apiKey:   RESEND_API_KEY.value(),
        to:       userEmail,
        subject:  `Foglalás lemondva: ${singleLineText(classTitle)} (${dateStr})`,
        html:     cancellationHtml({ userName, classTitle, classDate, dateStr, classStartTime, classDuration, classLocation, instructorName })
      });
      console.log(`Cancellation confirmation sent to ${userEmail}`);
    } catch (err) {
      console.error('onBookingDeleted user email error:', err.message);
    }

    try {
      await sendEmail({
        apiKey:   RESEND_API_KEY.value(),
        to:       ADMIN_EMAIL,
        subject:  `Lemondás: ${singleLineText(userName)}, ${singleLineText(classTitle)} (${dateStr})`,
        html:     adminBookingNotificationHtml({ ...data, dateStr }, true)
      });
      console.log(`Cancellation admin notification sent to ${ADMIN_EMAIL}`);
    } catch (err) {
      console.error('onBookingDeleted admin email error:', err.message);
    }
  }
);

// ═══════════════════════════════════════════════════════════
//  1.2 ELMARADÓ ÉS ÁTHELYEZETT ÓRÁK
//     A classes trigger első fele. Az óra az igazság forrása: a
//     foglalásokba másolt adatokat (cím, nap, kezdés, helyszín...)
//     mindig az óra MOSTANI állapotához igazítja, tranzakcióban
//     újraolvasva. Levél csak akkor megy, ha maga az esemény is
//     elmaradás vagy áthelyezés volt.
//
//     Idempotencia: a foglaláson a noticePending jelzi, hogy levél
//     jár. Egy foglalást csak az a futás „szerez meg", amelyik a
//     tranzakcióban beírta rá a jelölést, így ismételt vagy
//     párhuzamos futás nem küld második levelet. Ha a küldés nem
//     sikerül, a jelölés marad, és a reggeli söprés pótolja. Ha
//     pótolni már nem lehet (az óra előbb kezdődik, vagy nincs
//     használható cím), a foglalás noticeFailedAt jelölést kap,
//     és az admin összesítője kéri, hogy ő szóljon a vendégnek.
// ═══════════════════════════════════════════════════════════
function hasValidEmail(value) {
  return typeof value === 'string' && value.includes('@');
}

function newNoticeId() {
  return globalThis.crypto.randomUUID();
}

// A foglalás másolt mezői közül azok, amelyek eltérnek az órától.
function bookingFieldDiff(booking, fields) {
  const patch = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'classStartTimestamp') {
      const current = toDateOrNull(booking.classStartTimestamp);
      if (!current || current.getTime() !== value.toDate().getTime()) patch[key] = value;
    } else if (booking[key] !== value) {
      patch[key] = value;
    }
  }
  return patch;
}

// Áthelyezett óra díjmentes lemondási határideje: a levél idejétől 48 óra,
// de legfeljebb az óra kezdete.
function freeCancelDeadline(now, classStart) {
  return new Date(Math.min(now.getTime() + RESCHEDULE_FREE_CANCEL_HOURS * 60 * 60 * 1000, classStart.getTime()));
}

// Egy tranzakció: az óra mostani állapotához igazítja a foglalásokat és a
// várólistát. Visszaadja, mely foglalásokra jár levél (acquired), mely
// várólista-bejegyzések törlődtek (removed), és maradt-e még tennivaló (capped).
// eventBefore: az óra állapota az esemény előtt (a trigger before adata).
async function syncClassCopiesOnce(classId, kind, eventBefore = null) {
  const classRef = db.collection('classes').doc(classId);
  const bookingsQuery = db.collection('bookings').where('classId', '==', classId);
  const waitlistQuery = db.collection('waitlist').where('classId', '==', classId);

  return db.runTransaction(async (transaction) => {
    const [classSnap, bookingsSnap, waitlistSnap] = await Promise.all([
      transaction.get(classRef),
      transaction.get(bookingsQuery),
      transaction.get(waitlistQuery)
    ]);
    const outcome = { cls: null, acquired: [], removed: [], capped: false };
    if (!classSnap.exists) return outcome;

    const cls = classSnap.data();
    const classStart = getClassStartDate(cls);
    if (Number.isNaN(classStart.getTime())) return outcome;
    outcome.cls = cls;

    const now = new Date();
    const nowStamp = Timestamp.fromDate(now);
    const fields = bookingFieldsFromClass(cls, classStart);
    // Az esemény előtt már lezajlott órát írt-e át az admin?
    const beforeStart = eventBefore ? getClassStartDate(eventBefore) : new Date(NaN);
    const classWasPast = !Number.isNaN(beforeStart.getTime()) && beforeStart <= now;
    const isOwnPast = (booking) => {
      const ownStart = bookingStartDate(booking);
      return Boolean(ownStart) && ownStart <= now;
    };
    let writes = 0;
    const hasRoom = () => {
      if (writes < MAX_TX_WRITES) return true;
      outcome.capped = true;
      return false;
    };

    if (cls.archived === true) {
      // Elmaradás: csak ha az esemény is az volt, az admin kifejezetten lemondta
      // (cancelledAt), és az óra még nem kezdődött el.
      if (kind !== 'cancelled' || !cls.cancelledAt || classStart <= now) return outcome;

      for (const docSnap of bookingsSnap.docs) {
        const booking = docSnap.data();
        if (booking.classCancelled === true) continue;
        // Egy korábbi, már lezajlott alkalom foglalása nem ehhez az alkalomhoz
        // tartozik: nem kap levelet, és a múltja (nap, statisztika) érintetlen marad.
        if (isOwnPast(booking)) continue;
        if (!hasRoom()) break;
        const patch = {
          ...bookingFieldDiff(booking, fields),
          classCancelled: true,
          classCancelledAt: nowStamp,
          noticePending: true,
          notice: { id: newNoticeId(), kind: 'cancelled', createdAt: nowStamp }
        };
        const local = { ...booking, ...patch };
        // Egy korábbi áthelyezés díjmentes ablakának itt már nincs értelme.
        if ('freeCancelUntil' in booking) {
          patch.freeCancelUntil = FieldValue.delete();
          delete local.freeCancelUntil;
        }
        transaction.update(docSnap.ref, patch);
        writes += 1;
        outcome.acquired.push({ ref: docSnap.ref, booking: local });
      }
      for (const docSnap of waitlistSnap.docs) {
        if (!hasRoom()) break;
        transaction.delete(docSnap.ref);
        writes += 1;
        outcome.removed.push(docSnap.data());
      }
      return outcome;
    }

    for (const docSnap of bookingsSnap.docs) {
      const booking = docSnap.data();
      if (booking.classCancelled === true) continue;
      const patch = bookingFieldDiff(booking, fields);
      // Ha az admin egy már lezajlott órát ír át új napra, a régi résztvevők
      // foglalása a saját napján marad, és emlékeztetőt sem kap többé. A múltba
      // írt óra sem viszi magával a foglalásokat.
      // Jövőbeli óránál viszont az elmúlt napot őrző foglalás is az órához
      // igazodik: az ilyen foglalás egy korábbi, még nem szinkronizált
      // áthelyezésből maradt hátra, a vendég valójában erre az órára jön.
      const ownPast = isOwnPast(booking);
      const finished = classWasPast && ownPast;
      if (finished || classStart <= now) {
        delete patch.classDate;
        delete patch.classStartTime;
        delete patch.classStartTimestamp;
      }
      if (finished && booking.reminderSent !== true) patch.reminderSent = true;
      if (!Object.keys(patch).length) continue;
      if (!hasRoom()) break;
      // Új napra új emlékeztető jár.
      if ('classDate' in patch) patch.reminderSent = false;

      if (kind === 'moved') {
        // Ha az előző áthelyezés levele régóta nem ment ki, a vendég a legelső
        // időpontot ismeri: az marad a „korábbi" a levélben. A friss függő
        // értesítés levele viszont még úton lehet, ahhoz nem nyúlunk: új
        // értesítés készül a foglalás mostani értékeiből.
        const pendingSince = booking.noticePending === true && booking.notice?.kind === 'moved'
          ? toDateOrNull(booking.notice.createdAt)
          : null;
        const unsent = Boolean(pendingSince)
          && now.getTime() - pendingSince.getTime() >= NOTICE_MERGE_MIN_AGE_MINUTES * 60 * 1000;
        // Az elmúlt napot őrző (elcsúszott) foglalásnál a „korábbi" az óra esemény
        // előtti állapota: így csak arról megy levél, amit ez az esemény változtatott.
        const old = unsent
          ? { oldDate: booking.notice.oldDate || '', oldStartTime: booking.notice.oldStartTime || '', oldLocation: booking.notice.oldLocation || '' }
          : ownPast && eventBefore
            ? { oldDate: eventBefore.date || '', oldStartTime: eventBefore.startTime || '', oldLocation: eventBefore.location || '' }
            : { oldDate: booking.classDate || '', oldStartTime: booking.classStartTime || '', oldLocation: booking.classLocation || '' };
        const oldStart = getClassStartDate({ date: old.oldDate, startTime: old.oldStartTime });
        const timeChanged = old.oldDate !== fields.classDate || old.oldStartTime !== fields.classStartTime;
        const placeChanged = fields.classLocation !== '' && old.oldLocation !== fields.classLocation;

        if (unsent && !timeChanged && old.oldLocation === fields.classLocation) {
          // Az óra visszakerült oda, ahol a vendég tudja: nincs miről írni.
          patch.noticePending = false;
          patch.notice = FieldValue.delete();
          patch.freeCancelUntil = FieldValue.delete();
        } else if ((timeChanged || placeChanged) && classStart > now && oldStart > now) {
          patch.noticePending = true;
          patch.notice = { id: newNoticeId(), kind: 'moved', createdAt: nowStamp, ...old };
          patch.freeCancelUntil = Timestamp.fromDate(freeCancelDeadline(now, classStart));
          outcome.acquired.push({ ref: docSnap.ref, booking: { ...booking, ...patch } });
        }
      }
      transaction.update(docSnap.ref, patch);
      writes += 1;
    }

    // A várólista-bejegyzés csendben követi az órát (a Foglalásaim oldal ebből ír dátumot).
    const waitlistTitle = String(cls.title || '').slice(0, 200);
    for (const docSnap of waitlistSnap.docs) {
      const entry = docSnap.data();
      const patch = {};
      if (entry.classDate !== fields.classDate) patch.classDate = fields.classDate;
      if (entry.classTitle !== waitlistTitle) patch.classTitle = waitlistTitle;
      if (!Object.keys(patch).length) continue;
      if (!hasRoom()) break;
      transaction.update(docSnap.ref, patch);
      writes += 1;
    }
    return outcome;
  });
}

// A levél csak akkor számít elküldöttnek, ha a foglaláson még ugyanaz az
// értesítés függ (közben jöhetett újabb áthelyezés, annak saját levele lesz).
// failed: a levél nem ment ki, és már nem is fog (az admin felület ezt mutatja).
async function markNoticeSent(ref, noticeId, { sent = true, failed = false } = {}) {
  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (!snap.exists) return false;
    const data = snap.data();
    if (data.noticePending !== true || data.notice?.id !== noticeId) return false;
    const patch = { noticePending: false };
    if (sent) {
      patch.noticeSentAt = FieldValue.serverTimestamp();
      if ('noticeFailedAt' in data) patch.noticeFailedAt = FieldValue.delete();
    } else if (failed) {
      patch.noticeFailedAt = FieldValue.serverTimestamp();
    }
    transaction.update(ref, patch);
    return true;
  });
}

// A késve küldött áthelyezési levél előtt: a díjmentes ablak a levéltől számít.
// false, ha a foglaláson közben már másik értesítés függ.
async function renewFreeCancelWindow(ref, noticeId, freeCancelUntil) {
  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (!snap.exists) return false;
    const data = snap.data();
    if (data.noticePending !== true || data.notice?.id !== noticeId) return false;
    transaction.update(ref, { freeCancelUntil });
    return true;
  });
}

// Levelek küldése százas csomagokban. Minden elem (item.email) kap egy
// delivery értéket:
//   'sent'    elment,
//   'retry'   átmeneti hiba, később érdemes újrapróbálni,
//   'invalid' erre a címre nem lehet levelet küldeni.
// Ha a csomag hibás kérés miatt bukik (jellemzően egyetlen rossz cím miatt),
// címzettenként megy újra, hogy a többiek megkapják a levelet.
// Egy levél külön: 429-re (túl sok kérés) egy újrapróba rövid várakozás után.
async function deliverSingleEmail({ apiKey, email }) {
  let error;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await sendEmail({ apiKey, ...email });
      return 'sent';
    } catch (err) {
      error = err;
      if (Number(err?.status) !== 429 || attempt > 0) break;
      await pause(EMAIL_RETRY_DELAY_MS);
    }
  }
  const delivery = isResendRequestError(error) ? 'invalid' : 'retry';
  console.error(`Class change single email error (${delivery}):`, error.message);
  return delivery;
}

async function deliverEmails({ apiKey, items }) {
  for (let i = 0; i < items.length; i += RESEND_BATCH_SIZE) {
    const chunk = items.slice(i, i + RESEND_BATCH_SIZE);
    try {
      await sendEmailBatchWithRetry({ apiKey, emails: chunk.map((item) => item.email) });
      chunk.forEach((item) => { item.delivery = 'sent'; });
      continue;
    } catch (err) {
      console.error('Class change email error:', err.message);
      if (!isResendRequestError(err)) {
        chunk.forEach((item) => { item.delivery = 'retry'; });
        continue;
      }
    }
    for (const item of chunk) {
      await pause(EMAIL_SINGLE_GAP_MS);
      item.delivery = await deliverSingleEmail({ apiKey, email: item.email });
    }
    // A következő hívás (újabb csomag vagy az admin összesítője) előtt is szünet.
    await pause(EMAIL_SINGLE_GAP_MS);
    // Ha több címzett közül senkinek nem ment el a levél, az nem a címek hibája,
    // hanem a kérésé: ezek függőben maradnak, az újrapróbálás szabálya szerint.
    if (chunk.length > 1 && !chunk.some((item) => item.delivery === 'sent')) {
      chunk.forEach((item) => { if (item.delivery === 'invalid') item.delivery = 'retry'; });
    }
  }
}

// A foglalásból (az óra friss másolatából) és a rajta lévő értesítésből
// a vendégnek szóló levél. null, ha az értesítés hibás.
function buildBookingNoticeEmail(booking) {
  const notice = booking.notice;
  if (!notice || !booking.classDate || (notice.kind !== 'cancelled' && notice.kind !== 'moved')) return null;
  const details = {
    userName:       booking.userName,
    classTitle:     booking.classTitle || '',
    classDate:      booking.classDate,
    dateStr:        formatHungarianDate(booking.classDate),
    classStartTime: booking.classStartTime || '',
    classDuration:  booking.classDuration,
    classLocation:  booking.classLocation || '',
    instructorName: booking.instructorName || ''
  };
  if (notice.kind === 'cancelled') {
    return { to: booking.userEmail, subject: classChangeSubject({ kind: 'cancelled', details }), html: classCancelledHtml(details) };
  }
  const moved = {
    ...details,
    oldDate:         notice.oldDate || booking.classDate,
    oldStartTime:    notice.oldStartTime || '',
    oldLocation:     notice.oldLocation || '',
    freeCancelUntil: toDateOrNull(booking.freeCancelUntil)
  };
  return { to: booking.userEmail, subject: classChangeSubject({ kind: 'moved', details: moved }), html: classMovedHtml(moved) };
}

function classDetailsFromClass(cls) {
  return {
    classTitle:     cls.title || '',
    dateStr:        formatHungarianDate(cls.date),
    classStartTime: cls.startTime || '',
    classDuration:  Number(cls.duration) || 60,
    classLocation:  cls.location || '',
    instructorName: cls.instructorName || ''
  };
}

// Soha nem dob hibát: a trigger második felét (felszabadult hely) nem akaszthatja meg.
async function handleClassScheduleChange(classId, before, after) {
  const kind = classChangeKind(before, after);
  if (kind === 'none') return;

  try {
    let cls = null;
    const acquired = [];
    const removed = [];
    let syncFailed = false;
    // Egy tranzakció legfeljebb MAX_TX_WRITES írást visz, a többit a következő kör.
    for (let round = 0; round < 10; round += 1) {
      let outcome;
      try {
        outcome = await syncClassCopiesOnce(classId, kind, before);
      } catch (err) {
        syncFailed = true;
        console.error(`Class ${kind} sync failed for class ${classId}:`, err.message);
        break;
      }
      cls = outcome.cls || cls;
      acquired.push(...outcome.acquired);
      removed.push(...outcome.removed);
      if (!outcome.capped) break;
    }

    const apiKey = RESEND_API_KEY.value();

    // Ha a foglalások frissítése elbukott, a foglalók (vagy egy részük) nem kap
    // levelet, és pótlás sincs: az admin tudjon róla, hogy neki kell szólnia.
    if (syncFailed && (kind === 'cancelled' || kind === 'moved')) {
      try {
        const details = classDetailsFromClass(cls || after);
        await sendEmail({
          apiKey,
          to: ADMIN_EMAIL,
          subject: adminClassSyncFailedSubject({ details }),
          html: adminClassSyncFailedHtml({ kind, details })
        });
      } catch (err) {
        console.error('Class sync failure admin email error:', err.message);
      }
    }
    if (!cls || (!acquired.length && !removed.length)) return;

    const queue = [];
    const invalidItems = [];
    for (const item of acquired) {
      const email = hasValidEmail(item.booking.userEmail) ? buildBookingNoticeEmail(item.booking) : null;
      if (email) queue.push({ ...item, email });
      else invalidItems.push(item); // nincs kinek írni
    }

    // Az elmaradó óra várólistásai ugyanabban a csomagban kapnak levelet.
    const details = classDetailsFromClass(cls);
    const seenWaitlistUsers = new Set();
    for (const entry of removed) {
      if (!hasValidEmail(entry.userEmail) || seenWaitlistUsers.has(entry.userId)) continue;
      seenWaitlistUsers.add(entry.userId);
      queue.push({
        waitlist: true,
        email: {
          to: entry.userEmail,
          subject: classChangeSubject({ kind: 'cancelled', details }),
          html: waitlistClassCancelledHtml({ ...details, userName: entry.userName })
        }
      });
    }

    const sweepAt = nextNoticeSweepAt(new Date());
    await deliverEmails({ apiKey, items: queue });

    const bookers = queue.filter((item) => !item.waitlist);
    const sentItems = bookers.filter((item) => item.delivery === 'sent');
    const retryItems = bookers.filter((item) => item.delivery === 'retry');
    invalidItems.push(...bookers.filter((item) => item.delivery === 'invalid'));
    const waitlistEmailFailed = queue.some((item) => item.waitlist && item.delivery !== 'sent');
    // A reggeli söprés csak el nem kezdődött óráról küld levelet: ha az óra
    // előbb kezdődik, a ki nem ment levél már nem pótolható.
    const recoverable = getClassStartDate(cls) > sweepAt;
    const lostItems = recoverable ? [] : retryItems;

    // A pótolható hibáknál a noticePending marad, azt a reggeli söprés intézi.
    const marks = await Promise.allSettled([
      ...sentItems.map((item) => markNoticeSent(item.ref, item.booking.notice.id)),
      ...[...lostItems, ...invalidItems].map((item) => markNoticeSent(item.ref, item.booking.notice.id, { sent: false, failed: true }))
    ]);
    const failedMarks = marks.filter((result) => result.status === 'rejected').length;
    console.log(`Class ${kind} notice for class ${classId}: ${queue.filter((item) => item.delivery === 'sent').length} sent, `
      + `${retryItems.length} failed, ${invalidItems.length} without usable address${failedMarks ? ` (${failedMarks} mark(s) failed)` : ''}`);

    // Egy összesítő az adminnak, ha volt (vagy lett volna) kinek írni.
    if (!queue.length && !invalidItems.length) return;
    try {
      const timeChanged = acquired.some((item) => item.booking.notice.kind === 'moved'
        && noticeTimeChanged({ ...item.booking.notice, classDate: item.booking.classDate, classStartTime: item.booking.classStartTime }));
      const people = (items) => items.map((item) => item.booking);
      await sendEmail({
        apiKey,
        to: ADMIN_EMAIL,
        subject: adminClassChangeSubject({
          kind, details, timeChanged,
          notifiedCount: sentItems.length,
          failedCount: retryItems.length + invalidItems.length
        }),
        html: adminClassChangeHtml({
          kind, details, timeChanged,
          notified: people(sentItems),
          retry: recoverable ? people(retryItems) : [],
          lost: people(lostItems),
          invalid: people(invalidItems),
          waitlistRemoved: removed.length,
          waitlistEmailFailed
        })
      });
    } catch (err) {
      console.error('Class change admin email error:', err.message);
    }
  } catch (err) {
    console.error(`handleClassScheduleChange error for class ${classId}:`, err.message);
  }
}

// ═══════════════════════════════════════════════════════════
//  1.3 VÁRÓLISTA ÉRTESÍTÉS
//     Firestore trigger: /classes/{id} módosul. Ha az óra tele
//     volt és most van benne szabad hely, a várólistán lévők
//     mindegyike egyszerre kap emailt (aki először foglal, azé).
//
//     FONTOS: ez a függvény SOHA nem írhat a classes dokumentumba,
//     különben önmagát indítaná újra. Csak a foglalásokra
//     (másolt óraadatok, értesítési mezők) és a waitlist
//     bejegyzésekre ír (lastNotifiedAt, notifyCount, törlés).
// ═══════════════════════════════════════════════════════════
exports.notifyWaitlistOnSpotFreed = onDocumentUpdated(
  { document: 'classes/{classId}', secrets: [RESEND_API_KEY], region: REGION },
  async (event) => {
    const before = event.data?.before?.data();
    const after  = event.data?.after?.data();
    const classId = event.params.classId;

    if (onlyInstructorPhotoChanged(before, after)) return;

    await handleClassScheduleChange(classId, before, after);

    if (!spotWasFreed(before, after) || after.archived === true) return;

    const classStart = getClassStartDate(after);
    if (Number.isNaN(classStart.getTime()) || classStart <= new Date()) return;

    const [waitlistSnap, bookingsSnap] = await Promise.all([
      db.collection('waitlist').where('classId', '==', classId).get(),
      db.collection('bookings').where('classId', '==', classId).get()
    ]);

    const bookedUserIds = new Set(bookingsSnap.docs.map((docSnap) => docSnap.data().userId));
    const recipients = selectWaitlistRecipients(
      waitlistSnap.docs.map((docSnap) => ({ ref: docSnap.ref, data: docSnap.data() })),
      bookedUserIds
    );
    if (!recipients.length) {
      console.log(`Spot freed in class ${classId}, nobody to notify (${waitlistSnap.size} waitlist entries)`);
      return;
    }

    const details = {
      classTitle:     after.title || '',
      dateStr:        formatHungarianDate(after.date),
      classStartTime: after.startTime || '',
      classDuration:  Number(after.duration) || 60,
      classLocation:  after.location || '',
      instructorName: after.instructorName || ''
    };
    const subject = `Felszabadult egy hely: ${singleLineText(details.classTitle)} (${details.dateStr} ${singleLineText(details.classStartTime)})`;

    for (let i = 0; i < recipients.length; i += RESEND_BATCH_SIZE) {
      const chunk = recipients.slice(i, i + RESEND_BATCH_SIZE);
      try {
        await sendEmailBatch({
          apiKey: RESEND_API_KEY.value(),
          emails: chunk.map(({ data }) => ({
            to: data.userEmail,
            subject,
            html: waitlistSpotHtml({ ...details, userName: data.userName })
          }))
        });
      } catch (err) {
        // Nem jelöljük értesítettnek, így a következő felszabaduláskor újra próbálja.
        console.error('notifyWaitlistOnSpotFreed email error:', err.message);
        continue;
      }

      const marks = await Promise.allSettled(chunk.map(({ ref }) => ref.update({
        lastNotifiedAt: FieldValue.serverTimestamp(),
        notifyCount:    FieldValue.increment(1)
      })));
      const failedMarks = marks.filter((result) => result.status === 'rejected').length;
      console.log(`Waitlist notification sent to ${chunk.length} user(s) for class ${classId}${failedMarks ? ` (${failedMarks} mark(s) failed)` : ''}`);
    }
  }
);

// ═══════════════════════════════════════════════════════════
//  2. 24 ÓRÁS EMLÉKEZTETŐ
//     Minden nap 08:00-kor (Budapest) küldi el a másnapi
//     órák foglalóinak az emlékeztetőt. Az órákból indul (nem a
//     foglalásokba másolt dátumból), ezért archivált (elmaradt)
//     órára nem megy, áthelyezett óránál az új időponttal megy.
//     Egyszeri küldés garantálva a reminderSent flag-gel.
//     Aki a Profil oldalon kikapcsolta (reminderEmailOptOut), nem kap.
//
//     Utána pótolja az elmaradó vagy áthelyezett órákról szóló,
//     korábban el nem küldött értesítéseket (noticePending).
// ═══════════════════════════════════════════════════════════
// Akik a Profil oldalon kikapcsolták az emlékeztetőt (reminderEmailOptOut).
// Futásonként egyetlen lekérdezés, amely csak a kikapcsolt profilokat olvassa:
// ez olcsóbb, mint foglalásonként egy profilt olvasni. Ha a lekérdezés hibázik,
// az emlékeztetők ettől még kimennek (egy fölös levél kisebb baj, mint ha senki nem kap).
async function reminderOptOutUserIds() {
  try {
    const snap = await db.collection('users').where('reminderEmailOptOut', '==', true).get();
    return new Set(snap.docs.map((docSnap) => docSnap.id));
  } catch (err) {
    console.error('Reminder opt-out lookup failed, sending to everyone:', err.message);
    return new Set();
  }
}

async function sendClassReminders(now = new Date()) {
  // A budapesti holnap dátuma YYYY-MM-DD formátumban
  const tomorrowStr = budapestDateString(now, 1);

  const classesSnap = await db.collection('classes')
    .where('date', '==', tomorrowStr)
    .get();
  const classDocs = classesSnap.docs.filter((docSnap) => docSnap.data().archived !== true);

  const perClass = await Promise.all(classDocs.map(async (classSnap) => {
    const cls = classSnap.data();
    const bookingsSnap = await db.collection('bookings').where('classId', '==', classSnap.id).get();
    return bookingsSnap.docs
      // Az elmúlt napot őrző foglalás is kap emlékeztetőt (egy korábbi áthelyezésből
      // maradhatott hátra). A lezajlott alkalmak foglalásait a szinkron jelöli reminderSent-tel.
      .filter((docSnap) => {
        const booking = docSnap.data();
        return booking.reminderSent !== true && booking.classCancelled !== true;
      })
      .map((docSnap) => ({ docSnap, cls }));
  }));
  const pending = perClass.flat();
  const optedOut = pending.length ? await reminderOptOutUserIds() : new Set();
  const toRemind = pending.filter(({ docSnap }) => !optedOut.has(docSnap.data().userId));
  const skipped = pending.length - toRemind.length;
  console.log(`Sending reminders for ${toRemind.length} bookings on ${tomorrowStr} (${classDocs.length} class(es) tomorrow${skipped ? `, ${skipped} skipped: reminders turned off` : ''})`);

  const results = await Promise.allSettled(
    toRemind.map(async ({ docSnap, cls }) => {
      const d = docSnap.data();
      if (!d.userEmail) return;

      await sendEmail({
        apiKey:  RESEND_API_KEY.value(),
        to:      d.userEmail,
        subject: `Emlékeztető: ${singleLineText(cls.title)}, holnap ${singleLineText(cls.startTime)}`,
        html:    reminderHtml({
          userName:       d.userName,
          classTitle:     cls.title || '',
          classDate:      cls.date,
          dateStr:        formatHungarianDate(cls.date),
          classStartTime: cls.startTime || '',
          classDuration:  Number(cls.duration) || 60,
          classLocation:  cls.location || '',
          instructorName: cls.instructorName || '',
          // Áthelyezett óra: amíg a díjmentes ablak nyitva van, a levél azt írja.
          freeCancelUntil: toDateOrNull(d.freeCancelUntil)
        })
      });

      await docSnap.ref.update({ reminderSent: true });
      console.log(`Reminder sent to ${d.userEmail} for ${cls.title}`);
    })
  );

  const errors = results.filter(r => r.status === 'rejected');
  if (errors.length) console.error(`${errors.length} reminder(s) failed`);
}

// Az elmaradó vagy áthelyezett óráról szóló levél, ha a módosításkor nem
// sikerült elküldeni. Elkezdődött óráról vagy használható cím nélkül már nem
// megy levél: ott a jelölés lekerül, és a foglalás noticeFailedAt-et kap.
async function sweepPendingClassNotices() {
  const snap = await db.collection('bookings').where('noticePending', '==', true).get();
  const now = new Date();
  const minAgeMs = NOTICE_SWEEP_MIN_AGE_MINUTES * 60 * 1000;
  const queue = [];
  let dropped = 0;

  const prepared = await Promise.allSettled(snap.docs.map(async (docSnap) => {
    const booking = docSnap.data();
    const noticeId = booking.notice?.id;
    const createdAt = toDateOrNull(booking.notice?.createdAt);
    // A friss jelölést a trigger még intézheti.
    if (createdAt && now.getTime() - createdAt.getTime() < minAgeMs) return;

    const classStart = bookingStartDate(booking);
    const sendable = hasValidEmail(booking.userEmail) && classStart && classStart > now
      && buildBookingNoticeEmail(booking) !== null;
    if (!sendable) {
      if (noticeId) await markNoticeSent(docSnap.ref, noticeId, { sent: false, failed: true });
      else await docSnap.ref.update({ noticePending: false, noticeFailedAt: FieldValue.serverTimestamp() });
      dropped += 1;
      return;
    }

    let current = booking;
    if (booking.notice.kind === 'moved') {
      // A díjmentes lemondási idő a levéltől számít: a késve küldött levél
      // előtt újraszámoljuk, és a foglalásba is ezt írjuk.
      const freeCancelUntil = Timestamp.fromDate(freeCancelDeadline(now, classStart));
      if (!(await renewFreeCancelWindow(docSnap.ref, noticeId, freeCancelUntil))) return;
      current = { ...booking, freeCancelUntil };
    }
    queue.push({ ref: docSnap.ref, noticeId, classStart, email: buildBookingNoticeEmail(current) });
  }));

  if (queue.length) {
    await deliverEmails({ apiKey: RESEND_API_KEY.value(), items: queue });
    const nextSweep = nextNoticeSweepAt(new Date());
    await Promise.allSettled(queue.map((item) => {
      if (item.delivery === 'sent') return markNoticeSent(item.ref, item.noticeId);
      // Rossz cím, vagy az óra a következő söprés előtt kezdődik: nincs több próba.
      if (item.delivery === 'invalid' || item.classStart <= nextSweep) {
        return markNoticeSent(item.ref, item.noticeId, { sent: false, failed: true });
      }
      return null; // marad függőben, a következő söprés újra megpróbálja
    }));
  }

  const sent = queue.filter((item) => item.delivery === 'sent').length;
  const failed = queue.length - sent;
  const errors = prepared.filter(r => r.status === 'rejected');
  if (snap.size) console.log(`Pending class notices: ${snap.size} found, ${sent} sent, ${dropped} dropped`);
  if (failed) console.error(`${failed} pending class notice(s) could not be sent`);
  if (errors.length) console.error(`${errors.length} pending class notice(s) failed`, errors.map(e => e.reason?.message));
}

exports.sendDailyReminders = onSchedule(
  { schedule: 'every day 08:00', timeZone: 'Europe/Budapest', secrets: [RESEND_API_KEY], region: REGION },
  async () => {
    try {
      await sendClassReminders();
    } catch (err) {
      console.error('sendDailyReminders error:', err.message);
    }
    try {
      await sweepPendingClassNotices();
    } catch (err) {
      console.error('Pending class notice sweep error:', err.message);
    }
  }
);

// ═══════════════════════════════════════════════════════════
//  3. SZÜLETÉSNAPI EMAIL
//     Minden nap 09:00-kor (Budapest) megnézi, kinek van ma
//     születésnapja (birthdayMonthDay == "MM-DD"), és küld
//     egy 50% kedvezményes emailt. Évente egyszer küld
//     (lastBirthdayEmailYear flag).
//
//     A levelek után, tőlük függetlenül fut az egyszeri órafotó-takarítás
//     (runClassPhotoCleanup). Azért itt, mert ez a legkönnyebb ütemezett
//     function: a 60 másodperces időkorlátjából szinte semmit nem használ el.
// ═══════════════════════════════════════════════════════════
async function sendTodaysBirthdayEmails() {
  const now         = new Date();
  const monthDays   = birthdayMonthDaysFor(now);
  const currentYear = budapestDateParts(now).year;

  const snaps = await Promise.all(
    monthDays.map(monthDay => db.collection('users').where('birthdayMonthDay', '==', monthDay).get())
  );
  const users = snaps.flatMap(snap => snap.docs.map(docSnap => ({ id: docSnap.id, ref: docSnap.ref, data: docSnap.data() })));
  const recipients = selectBirthdayRecipients(users, currentYear);

  console.log(`Birthday check: ${users.length} users have birthday on ${monthDays.join(', ')}, ${recipients.length} to email`);

  const results = await Promise.allSettled(
    recipients.map(async ({ id, ref, data }) => {
      await sendEmail({
        apiKey:  RESEND_API_KEY.value(),
        to:      data.email,
        subject: 'Boldog születésnapot! 🎂 Ajándék vár rád a Balance Studióban',
        html:    birthdayHtml({ userName: data.name })
      });

      await ref.update({ lastBirthdayEmailYear: currentYear });
      console.log(`Birthday email sent to user ${id}`);
    })
  );

  const errors = results.filter(r => r.status === 'rejected');
  if (errors.length) console.error(`${errors.length} birthday email(s) failed`, errors.map(e => e.reason?.message));
}

// ── Egyszeri takarítás: a régi órák instructorPhoto mezője ──────
// Régen minden új óra dokumentumába bekerült az oktató fotója (adat-URL,
// óránként kb. 35 KB). Az oldal ezt sehol nem használja (a fotó a
// settings/studio dokumentumból jön), csak az órák letöltését lassítja.
//
// A takarítás a classes kollekciót lapozza végig a dokumentum azonosítója
// szerint, és ahol a mező létezik, ott törli (más mezőhöz nem nyúl). Ha egy
// teljes végigolvasás minden írása sikerült, a maintenance/classPhotoCleanup
// dokumentumba jelzőt ír: onnantól a napi költség ennek az egy dokumentumnak
// az olvasása. A maintenance kollekcióra nincs szabály a firestore.rules-ban,
// így a kliens nem éri el, csak az Admin SDK.
//
// Félbeszakadt futás (hiba vagy időkorlát) után nincs jelző: a következő
// futás elölről olvas, de már csak a még fotós órákat írja, így egy sem marad ki.
// Újrafuttatás (például egy régi biztonsági mentés visszatöltése után): a
// maintenance/classPhotoCleanup dokumentum törlése.
//
// A törlés az órák onUpdate triggerét (notifyWaitlistOnSpotFreed) is
// elindítja, de az ilyen módosításra nem tesz semmit: a classChangeKind
// 'none', és hely sem szabadult fel.

// Legfeljebb a határidőig vár a műveletre. Ha addig nem végez, hibát dob: a
// művelet a háttérben még befejeződhet, ami itt nem baj (a mezőtörlés ismételhető).
function withCleanupDeadline(promise, deadlineAt, now) {
  promise.catch(() => {}); // a határidő után érkező hiba ne legyen kezeletlen
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('class photo cleanup time limit reached'), { cleanupDeadline: true })),
      Math.max(0, deadlineAt - now())
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Visszaadja: 'already-done' (a jelző megvan), 'done' (most lett kész) vagy
// 'paused' (időkorlát, a következő futás folytatja). Hibánál dob, a hívó naplóz.
// progress: a hívó számlálói, hogy hiba után is látsszon, meddig jutott.
async function cleanupClassInstructorPhotos({ deadlineAt, progress = { scanned: 0, cleaned: 0 }, now = Date.now }) {
  if (now() >= deadlineAt) return 'paused';
  try {
    const markerRef = db.collection('maintenance').doc('classPhotoCleanup');
    const marker = await withCleanupDeadline(markerRef.get(), deadlineAt, now);
    if (marker.exists) return 'already-done';

    let lastDoc = null;
    for (;;) {
      if (now() >= deadlineAt) return 'paused';
      // select(): a találat csak az instructorPhoto mezőt hordozza, az óra többi adatát nem.
      let query = db.collection('classes')
        .select('instructorPhoto')
        .orderBy(FieldPath.documentId())
        .limit(CLASS_PHOTO_CLEANUP_PAGE_SIZE);
      if (lastDoc) query = query.startAfter(lastDoc);
      const page = await withCleanupDeadline(query.get(), deadlineAt, now);

      // Csak az kerül a kötegbe, amin a mező ténylegesen létezik (üresen is).
      const withPhoto = page.docs.filter((docSnap) => Object.hasOwn(docSnap.data() || {}, 'instructorPhoto'));
      if (withPhoto.length) {
        const batch = db.batch();
        // update: csak ezt az egy mezőt érinti, és nem létező órát nem hoz létre.
        withPhoto.forEach((docSnap) => batch.update(docSnap.ref, { instructorPhoto: FieldValue.delete() }));
        await withCleanupDeadline(batch.commit(), deadlineAt, now);
        progress.cleaned += withPhoto.length;
      }
      progress.scanned += page.docs.length;

      if (page.docs.length < CLASS_PHOTO_CLEANUP_PAGE_SIZE) break;
      lastDoc = page.docs[page.docs.length - 1];
    }

    // Idáig csak akkor jut, ha minden lap és minden köteg sikerült.
    await withCleanupDeadline(markerRef.set({
      doneAt:  FieldValue.serverTimestamp(),
      cleaned: progress.cleaned,
      scanned: progress.scanned
    }), deadlineAt, now);
    return 'done';
  } catch (err) {
    if (err?.cleanupDeadline) return 'paused';
    throw err;
  }
}

// Soha nem dob hibát: a levélküldést nem akaszthatja meg. Egy összefoglaló
// sort naplóz (számokkal, személyes adat és fotó nélkül); ha a takarítás már
// korábban kész lett, semmit.
async function runClassPhotoCleanup(functionStartedAt = Date.now()) {
  const progress = { scanned: 0, cleaned: 0 };
  try {
    const deadlineAt = Math.min(
      Date.now() + CLASS_PHOTO_CLEANUP_BUDGET_MS,
      functionStartedAt + CLASS_PHOTO_CLEANUP_LATEST_END_MS
    );
    const status = await cleanupClassInstructorPhotos({ deadlineAt, progress });
    if (status === 'done') {
      console.log(`Class photo cleanup finished: instructorPhoto removed from ${progress.cleaned} of ${progress.scanned} class(es), it will not run again`);
    } else if (status === 'paused') {
      console.warn(`Class photo cleanup paused at its time limit: instructorPhoto removed from ${progress.cleaned} of ${progress.scanned} class(es) read, continues on the next run`);
    }
    return status;
  } catch (err) {
    const reason = String(err?.message || err).slice(0, 200);
    console.error(`Class photo cleanup failed after removing instructorPhoto from ${progress.cleaned} class(es), continues on the next run: ${reason}`);
    return 'failed';
  }
}

exports.sendBirthdayEmails = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'Europe/Budapest', secrets: [RESEND_API_KEY], region: REGION },
  async () => {
    const startedAt = Date.now();
    let birthdayFailed = false;
    let birthdayError;
    try {
      await sendTodaysBirthdayEmails();
    } catch (err) {
      birthdayFailed = true;
      birthdayError = err;
    }

    // Egyszeri takarítás a levelek után, tőlük függetlenül (soha nem dob hibát).
    await runClassPhotoCleanup(startedAt);

    // A születésnapi hiba ugyanúgy a function hibája marad, mint a takarítás előtt.
    if (birthdayFailed) throw birthdayError;
  }
);
