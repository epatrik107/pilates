'use strict';

// Emlékeztető e-mail kikapcsolása (F7) és az értékeléskérő sor (F8).
// Valódi hálózati hívás nincs, a fetch mindenhol csere.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createFirestoreMock, loadFunctions } = require('./helpers/load-functions');

const FORBIDDEN_TEXT = /[\u2013\u2014]|Reformer|Tower/;
const REVIEW_URL = 'https://www.google.com/maps?cid=14158521812655912157';

function budapestDay(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

// A budapesti holnap (a függvényektől eltérő úton: 12 órás lépésekkel keresi a következő napot).
function tomorrowString() {
  const today = budapestDay(Date.now());
  let ms = Date.now();
  while (budapestDay(ms) === today) ms += 12 * 60 * 60 * 1000;
  return budapestDay(ms);
}

function classDoc(date) {
  return { title: 'Talaj Pilates', date, startTime: '18:00', duration: 55, location: 'Stúdió', instructorName: 'Szonja' };
}

function bookingDoc(userId, date, overrides = {}) {
  return {
    userId,
    userName: `Teszt ${userId}`,
    userEmail: `${userId}@example.com`,
    classId: 'class-1',
    classTitle: 'Talaj Pilates',
    classDate: date,
    classStartTime: '18:00',
    reminderSent: false,
    ...overrides
  };
}

function userDoc(uid, overrides = {}) {
  return { name: `Teszt ${uid}`, email: `${uid}@example.com`, role: 'user', createdAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

async function withMail(run) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const mail = { sent: [], errors: [] };
  try {
    console.log = () => {};
    console.error = (...args) => mail.errors.push(args.join(' '));
    globalThis.fetch = async (_url, options) => {
      mail.sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ id: 'mail-1' }) };
    };
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
  return mail;
}

// Feljegyzi, melyik kollekcióból hányszor indult lekérdezés.
function countQueries(firestore) {
  const counts = {};
  const realCollection = firestore.db.collection.bind(firestore.db);
  firestore.db.collection = (name) => {
    const ref = realCollection(name);
    const realWhere = ref.where.bind(ref);
    ref.where = (...args) => {
      counts[name] = (counts[name] || 0) + 1;
      return realWhere(...args);
    };
    return ref;
  };
  return counts;
}

test('F7 aki kikapcsolta, nem kap emlékeztetőt, a többiek változatlanul kapnak', async () => {
  const date = tomorrowString();
  const firestore = createFirestoreMock({
    'classes/class-1': classDoc(date),
    'users/u-off': userDoc('u-off', { reminderEmailOptOut: true }),
    'users/u-on': userDoc('u-on', { reminderEmailOptOut: false }),
    'users/u-default': userDoc('u-default'),
    'bookings/b-off': bookingDoc('u-off', date),
    'bookings/b-on': bookingDoc('u-on', date),
    'bookings/b-default': bookingDoc('u-default', date),
    // Profil nélküli foglaló (például törölt profil): alapból kap emlékeztetőt.
    'bookings/b-no-profile': bookingDoc('u-ghost', date)
  });
  const functions = loadFunctions({ db: firestore.db });
  const counts = countQueries(firestore);

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.deepEqual(mail.sent.map((email) => email.to).sort(), ['u-default@example.com', 'u-ghost@example.com', 'u-on@example.com']);
  assert.equal(firestore.getData('bookings/b-off').reminderSent, false, 'a kihagyott foglalás nem kap „elküldve" jelölést');
  assert.equal(firestore.getData('bookings/b-on').reminderSent, true);
  assert.equal(firestore.getData('bookings/b-default').reminderSent, true);
  assert.equal(counts.users, 1, 'futásonként egyetlen lekérdezés a kikapcsoltakra');
  assert.deepEqual(mail.errors, []);
});

test('F7 ha nincs kinek emlékeztetőt küldeni, a profilokat nem is kérdezi le', async () => {
  const date = tomorrowString();
  const firestore = createFirestoreMock({
    'classes/class-1': classDoc(date),
    'users/u-off': userDoc('u-off', { reminderEmailOptOut: true }),
    'bookings/b-sent': bookingDoc('u-1', date, { reminderSent: true }),
    'bookings/b-cancelled': bookingDoc('u-2', date, { classCancelled: true })
  });
  const functions = loadFunctions({ db: firestore.db });
  const counts = countQueries(firestore);

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.equal(mail.sent.length, 0);
  assert.equal(counts.users || 0, 0);
});

test('F7 ha a kikapcsoltak lekérdezése hibázik, az emlékeztetők ettől még kimennek', async () => {
  const date = tomorrowString();
  const firestore = createFirestoreMock({
    'classes/class-1': classDoc(date),
    'users/u-off': userDoc('u-off', { reminderEmailOptOut: true }),
    'bookings/b-1': bookingDoc('u-1', date)
  });
  const functions = loadFunctions({ db: firestore.db });
  const realCollection = firestore.db.collection.bind(firestore.db);
  firestore.db.collection = (name) => {
    const ref = realCollection(name);
    if (name === 'users') ref.where = () => ({ get: async () => { throw new Error('14 UNAVAILABLE'); } });
    return ref;
  };

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.deepEqual(mail.sent.map((email) => email.to), ['u-1@example.com']);
  assert.equal(firestore.getData('bookings/b-1').reminderSent, true);
  assert.equal(mail.errors.length, 1);
  assert.match(mail.errors[0], /Reminder opt-out lookup failed/);
});

test('F7 és F8 az emlékeztető levélben ott a kikapcsolás és az értékelés linkje', () => {
  const { __test } = loadFunctions();
  const base = {
    userName: 'Teszt Anna',
    classTitle: 'Talaj Pilates',
    classDate: '2999-06-30',
    dateStr: '2999. június 30.',
    classStartTime: '18:00',
    classDuration: 55,
    classLocation: 'Stúdió',
    instructorName: 'Szonja'
  };
  const now = new Date('2999-06-29T06:00:00.000Z');
  const variants = [
    __test.reminderHtml(base, now),
    // Áthelyezett óra, nyitott díjmentes lemondási ablakkal.
    __test.reminderHtml({ ...base, freeCancelUntil: new Date('2999-06-29T20:00:00.000Z') }, now)
  ];

  for (const html of variants) {
    assert.ok(html.includes(`<a href="${REVIEW_URL}"`), 'értékelés linkje');
    assert.match(html, /Jártál már nálunk, és tetszett az óra\?/);
    assert.match(html, />Értékelj minket a Google-ön<\/a>, sokat segítesz vele\./);
    assert.ok(html.includes('<a href="https://balance-studio.hu/profile.html#notification-section"'), 'kikapcsolás linkje');
    assert.match(html, /Nem szeretnél több emlékeztető emailt\?/);
    assert.match(html, />A Profil oldalon kikapcsolhatod\.<\/a>/);
    assert.doesNotMatch(html, FORBIDDEN_TEXT);
  }
});

test('F8 az értékeléskérő sor csak az emlékeztetőben szerepel, más vendéglevélben nem', () => {
  const { __test } = loadFunctions();
  const data = {
    userName: 'Teszt Anna',
    classTitle: 'Talaj Pilates',
    classDate: '2999-06-30',
    dateStr: '2999. június 30.',
    classStartTime: '18:00',
    classDuration: 55,
    classLocation: 'Stúdió',
    instructorName: 'Szonja'
  };

  for (const html of [
    __test.bookingConfirmationHtml(data),
    __test.birthdayHtml({ userName: 'Teszt Anna' }),
    __test.waitlistSpotHtml(data),
    __test.classCancelledHtml(data)
  ]) {
    assert.ok(!html.includes('google.com/maps'), 'máshol nincs értékeléskérés');
  }
});
