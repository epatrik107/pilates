'use strict';

// H6: az óra napját és kezdését a szerver Europe/Budapest szerint értelmezi,
// bármi is a folyamat időzónája. Élesben a függvények UTC-ben futnak, ezért
// ez a fájl UTC-re állítja a folyamatot, mielőtt bármit betöltene.
process.env.TZ = 'UTC';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  TestTimestamp,
  createFirestoreMock,
  loadFunctions
} = require('./helpers/load-functions');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const iso = (date) => date.toISOString();

// Budapesti nap és kezdés egy adott időpontból (a függvényektől független úton).
function budapestSlot(ms) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((part) => part.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, startTime: `${get('hour')}:${get('minute')}` };
}

// Egész percre eső időpont a mostanihoz képest.
function minuteFromNow(offsetMs) {
  return Math.floor((Date.now() + offsetMs) / MINUTE) * MINUTE;
}

function classDoc(overrides = {}) {
  return {
    title: 'Talaj Pilates', type: 'talaj-pilates', date: '2999-12-23', startTime: '18:00', duration: 55,
    location: 'Stúdió', instructorName: 'Szonja', description: '', maxCapacity: 8, currentBookings: 1,
    ...overrides
  };
}

// A javítás előtti foglalás: a tárolt kezdés a napot és az időt UTC-ként értelmezte.
function legacyTimestamp(cls) {
  return new TestTimestamp(`${cls.date}T${cls.startTime}:00.000Z`);
}

function bookingDoc(userId, cls, overrides = {}) {
  return {
    userId, userName: `Teszt ${userId}`, userEmail: `${userId}@example.com`, classId: 'class-1',
    classTitle: cls.title, classDate: cls.date, classStartTime: cls.startTime, classDuration: cls.duration,
    classLocation: cls.location, instructorName: cls.instructorName, classDescription: cls.description,
    classStartTimestamp: legacyTimestamp(cls), calendarEventId: null, reminderSent: false,
    bookedAt: new TestTimestamp(Date.now() - 5 * 24 * HOUR),
    ...overrides
  };
}

function classUpdateEvent(before, after) {
  return { params: { classId: 'class-1' }, data: { before: { data: () => before }, after: { data: () => after } } };
}

function request(uid, data) {
  return { auth: { uid, token: { email_verified: true, email: `${uid}@example.com`, name: 'Teszt Elek' } }, data };
}

async function withMail(run) {
  const originals = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  const mail = { batches: [], singles: [] };
  try {
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.endsWith('/batch')) { mail.batches.push(body); return { ok: true, status: 200, json: async () => ({ data: [] }) }; }
      mail.singles.push(body);
      return { ok: true, status: 200, json: async () => ({ id: 'x' }) };
    };
    await run(mail);
  } finally {
    globalThis.fetch = originals.fetch;
    console.log = originals.log;
    console.warn = originals.warn;
    console.error = originals.error;
  }
  return mail;
}

const CANCELLED = { archived: true, cancelledAt: new TestTimestamp('2026-06-01T10:00:00.000Z') };

test('Z1 getClassStartDate budapesti idő szerint számol, téli és nyári időszámítással', () => {
  const { __test } = loadFunctions();
  const start = (date, startTime) => iso(__test.getClassStartDate({ date, startTime }));

  assert.equal(start('2026-12-23', '18:00'), '2026-12-23T17:00:00.000Z', 'tél: UTC+1');
  assert.equal(start('2026-07-01', '18:00'), '2026-07-01T16:00:00.000Z', 'nyár: UTC+2');
  assert.equal(start('2027-01-01', '00:30'), '2026-12-31T23:30:00.000Z', 'éjfél utáni kezdés az előző UTC napra esik');
  assert.equal(iso(__test.getClassStartDate({ date: '2026-07-01' })), '2026-06-30T22:00:00.000Z', 'kezdés nélkül a nap eleje');

  // Tavaszi óraátállítás: 2026. március 29., 02:00 -> 03:00.
  assert.equal(start('2026-03-29', '01:30'), '2026-03-29T00:30:00.000Z');
  assert.equal(start('2026-03-29', '03:30'), '2026-03-29T01:30:00.000Z');
  assert.equal(start('2026-03-29', '18:00'), '2026-03-29T16:00:00.000Z');
  // Őszi óraátállítás: 2026. október 25., 03:00 -> 02:00.
  assert.equal(start('2026-10-25', '01:30'), '2026-10-24T23:30:00.000Z');
  assert.equal(start('2026-10-25', '03:30'), '2026-10-25T02:30:00.000Z');
  assert.equal(start('2026-10-25', '18:00'), '2026-10-25T17:00:00.000Z');
  assert.ok(['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z'].includes(start('2026-10-25', '02:30')), 'a kétszer előforduló óra valamelyike');

  for (const bad of [{}, { date: '' }, { date: 'holnap', startTime: '18:00' }, { date: '2026-13-01', startTime: '18:00' }, { date: '2026-12-23', startTime: 'este' }, { date: '2026-12-23', startTime: '25:00' }]) {
    assert.ok(Number.isNaN(__test.getClassStartDate(bad).getTime()), JSON.stringify(bad));
  }
});

test('Z2 az eredmény nem függ a folyamat időzónájától', () => {
  const expected = ['2026-12-23T17:00:00.000Z', '2026-07-01T16:00:00.000Z', '2026-03-29T01:30:00.000Z'];
  const offsets = new Set();
  try {
    for (const zone of ['UTC', 'America/Los_Angeles', 'Europe/Budapest', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
      process.env.TZ = zone;
      offsets.add(new Date(2026, 0, 1, 12).getTimezoneOffset());
      const { __test } = loadFunctions();
      const got = [['2026-12-23', '18:00'], ['2026-07-01', '18:00'], ['2026-03-29', '03:30']]
        .map(([date, startTime]) => iso(__test.getClassStartDate({ date, startTime })));
      assert.deepEqual(got, expected, zone);
    }
  } finally {
    process.env.TZ = 'UTC';
  }
  assert.ok(offsets.size >= 4, 'a folyamat időzónája tényleg váltott');
});

test('Z3 a 48 órás lemondási határ a valódi kezdéstől számol, télen és nyáron is', async (t) => {
  const seasons = [
    ['tél', classDoc({ date: '2999-12-23', startTime: '18:00' }), Date.parse('2999-12-23T17:00:00.000Z')],
    ['nyár', classDoc({ date: '2999-07-01', startTime: '18:00' }), Date.parse('2999-07-01T16:00:00.000Z')]
  ];
  for (const [name, cls, realStart] of seasons) {
    await t.test(`${name}: új foglalás`, async () => {
      const firestore = createFirestoreMock({
        'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
        'classes/class-1': cls
      });
      const functions = loadFunctions({ db: firestore.db });
      const { bookingId } = await functions.createBooking(request('u-1', { classId: 'class-1' }));
      const booking = { ...firestore.getData(`bookings/${bookingId}`), bookedAt: new TestTimestamp('2999-01-01T00:00:00.000Z') };

      assert.equal(booking.classStartTimestamp.toDate().getTime(), realStart, 'a tárolt kezdés a valódi időpont');
      const can = (ms) => Boolean(functions.__test.canCancelBookingData(booking, new Date(ms)));
      assert.equal(can(realStart - 48 * HOUR - 1000), true, '48 óra 1 másodperccel előtte még lemondható');
      assert.equal(can(realStart - 48 * HOUR + 1000), false, '47 óra 59 perccel előtte már nem');
      assert.equal(can(realStart - 47 * HOUR), false, '47 órával előtte már nem');
    });

    await t.test(`${name}: admin foglalása ugyanazt a kezdést kapja`, async () => {
      const firestore = createFirestoreMock({
        'users/admin-1': { role: 'admin' },
        'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
        'classes/class-1': cls
      });
      const functions = loadFunctions({ db: firestore.db });
      const { bookingId } = await functions.createAdminBooking(request('admin-1', { targetUserId: 'u-1', classId: 'class-1' }));
      assert.equal(firestore.getData(`bookings/${bookingId}`).classStartTimestamp.toDate().getTime(), realStart);
    });

    await t.test(`${name}: régi foglalás (UTC-ként tárolt kezdés) is a napból és az időből számol`, () => {
      const { __test } = loadFunctions();
      const legacy = bookingDoc('u-1', cls, { bookedAt: new TestTimestamp('2999-01-01T00:00:00.000Z') });
      assert.notEqual(legacy.classStartTimestamp.toDate().getTime(), realStart);
      assert.equal(Boolean(__test.canCancelBookingData(legacy, new Date(realStart - 48 * HOUR - 1000))), true);
      assert.equal(Boolean(__test.canCancelBookingData(legacy, new Date(realStart - 48 * HOUR + 1000))), false);
    });
  }

  await t.test('a cancelBooking is a valódi kezdéshez mér: 47,5 órával előtte elutasít, 48,5 órával előtte enged', async () => {
    const near = classDoc(budapestSlot(minuteFromNow(47.5 * HOUR)));
    const far = classDoc(budapestSlot(minuteFromNow(48.5 * HOUR)));
    for (const [cls, allowed] of [[near, false], [far, true]]) {
      const firestore = createFirestoreMock({
        'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
        'classes/class-1': cls
      });
      const functions = loadFunctions({ db: firestore.db });
      const { bookingId } = await functions.createBooking(request('u-1', { classId: 'class-1' }));
      // A foglalás utáni 5 perces türelmi idő ne számítson.
      await firestore.db.collection('bookings').doc(bookingId).update({ bookedAt: new TestTimestamp(Date.now() - 24 * HOUR) });
      if (allowed) {
        assert.deepEqual(await functions.cancelBooking(request('u-1', { bookingId })), { cancelled: true });
      } else {
        await assert.rejects(() => functions.cancelBooking(request('u-1', { bookingId })), (error) => {
          assert.equal(error.code, 'failed-precondition');
          assert.equal(error.message, 'A foglalás már nem mondható le online.');
          return true;
        });
      }
    }
  });
});

test('Z4 „jövőbeli-e" a valódi kezdés szerint: elkezdődött órára nincs foglalás, lemondás és várólista-értesítés', async () => {
  const { __test } = loadFunctions();
  const summer = classDoc({ date: '2026-07-01', startTime: '18:00' });
  const winter = classDoc({ date: '2026-12-23', startTime: '18:00' });
  const kind = (cls, nowIso) => __test.classChangeKind(cls, { ...cls, ...CANCELLED }, new Date(nowIso));
  assert.equal(kind(summer, '2026-07-01T15:30:00.000Z'), 'cancelled', 'fél órával a kezdés előtt még elmaradás');
  assert.equal(kind(summer, '2026-07-01T17:30:00.000Z'), 'none', 'nyáron 90 perccel a kezdés után már nem');
  assert.equal(kind(winter, '2026-12-23T17:45:00.000Z'), 'none', 'télen 45 perccel a kezdés után már nem');
  assert.equal(__test.classChangeKind(winter, { ...winter, startTime: '19:00' }, new Date('2026-12-23T17:45:00.000Z')), 'sync', 'folyamatban lévő óra átírása nem áthelyezés');

  // 30 perce elkezdődött óra (a régi, UTC-s értelmezés szerint még 30 perc múlva kezdődne).
  const started = classDoc({ ...budapestSlot(minuteFromNow(-30 * MINUTE)), currentBookings: 0, maxCapacity: 1 });
  const firestore = createFirestoreMock({
    'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
    'classes/class-1': started,
    'waitlist/class-1_w-1': { userId: 'w-1', userName: 'Váró', userEmail: 'w-1@example.com', classId: 'class-1', classTitle: started.title, classDate: started.date, addedAt: new TestTimestamp('2026-01-01T10:00:00.000Z') }
  });
  const functions = loadFunctions({ db: firestore.db });
  await assert.rejects(() => functions.createBooking(request('u-1', { classId: 'class-1' })), (error) => error.code === 'failed-precondition');

  const mail = await withMail(async () => {
    // Felszabadul egy hely az elkezdődött órán.
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent({ ...started, currentBookings: 1 }, started));
    // Az elkezdődött óra „lemondása" már csak archiválás.
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(started, { ...started, ...CANCELLED }));
  });
  assert.equal(mail.batches.length + mail.singles.length, 0);
});

test('Z5 áthelyezés 48 valódi órán belülre: a díjmentes lemondás az óra valódi kezdetéig tart', async () => {
  const before = classDoc();
  const realStart = minuteFromNow(47.5 * HOUR);
  const after = classDoc(budapestSlot(realStart));
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  const booking = firestore.getData('bookings/b-1');
  assert.equal(booking.classStartTimestamp.toDate().getTime(), realStart);
  assert.equal(booking.freeCancelUntil.toDate().getTime(), realStart, 'nem nyúlik a kezdés utánra');
  const [email] = mail.batches[0];
  assert.match(email.html, /<strong>az óra kezdetéig<\/strong> díjmentesen lemondhatod/);
  assert.doesNotMatch(email.html, /Ezután a szokásos szabály/);
  assert.equal(Boolean(functions.__test.canCancelBookingData(booking, new Date(realStart - MINUTE))), true);
  assert.equal(Boolean(functions.__test.canCancelBookingData(booking, new Date(realStart + MINUTE))), false, 'a kezdés után már nem mondható le');
});

test('Z6 régi foglalás UTC-ként tárolt kezdése: a szinkron csendben javítja, levél nem megy érte', async (t) => {
  await t.test('csendes módosítás (cím): a kezdés is helyreáll', async () => {
    const before = classDoc();
    const after = classDoc({ title: 'Talaj Pilates haladó' });
    const firestore = createFirestoreMock({ 'classes/class-1': after, 'bookings/b-1': bookingDoc('u-1', before) });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    });
    const booking = firestore.getData('bookings/b-1');
    assert.equal(mail.batches.length + mail.singles.length, 0);
    assert.equal(iso(booking.classStartTimestamp.toDate()), '2999-12-23T17:00:00.000Z');
    assert.equal(booking.noticePending, undefined);
    assert.equal(booking.freeCancelUntil, undefined);
    assert.equal(booking.reminderSent, false);
  });

  await t.test('áthelyezés ismételt futása: a nap és az idő már egyezik, csak a tárolt kezdés tér el', async () => {
    const before = classDoc();
    const after = classDoc({ startTime: '19:00' });
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      // Egy korábbi futás már átírta a napot és az időt, a kezdés még a régi értelmezésű.
      'bookings/b-1': bookingDoc('u-1', after, { reminderSent: true })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    });
    const booking = firestore.getData('bookings/b-1');
    assert.equal(mail.batches.length + mail.singles.length, 0, 'a levél a naphoz, az időhöz és a helyszínhez kötött');
    assert.equal(iso(booking.classStartTimestamp.toDate()), '2999-12-23T18:00:00.000Z');
    assert.equal(booking.noticePending, undefined);
    assert.equal(booking.reminderSent, true);
  });

  await t.test('valódi áthelyezés régi foglalással: egy levél, helyes új kezdés', async () => {
    const before = classDoc();
    const after = classDoc({ date: '2999-07-01' });
    const firestore = createFirestoreMock({ 'classes/class-1': after, 'bookings/b-1': bookingDoc('u-1', before) });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    });
    assert.equal(mail.batches.flat().length, 1);
    assert.equal(iso(firestore.getData('bookings/b-1').classStartTimestamp.toDate()), '2999-07-01T16:00:00.000Z');
  });
});

test('Z7 a reggeli pótlás a valódi kezdést nézi: elkezdődött óráról nem megy „Új időpont" levél', async () => {
  const started = classDoc(budapestSlot(minuteFromNow(-30 * MINUTE)));
  const firestore = createFirestoreMock({
    // Régi foglalás: a tárolt kezdés szerint az óra még 30 (nyáron 90) perc múlva kezdődne.
    'bookings/b-1': bookingDoc('u-1', started, {
      noticePending: true,
      notice: { id: 'n-1', kind: 'moved', createdAt: new TestTimestamp(Date.now() - 20 * HOUR), oldDate: '2999-01-01', oldStartTime: '10:00', oldLocation: 'Stúdió' }
    })
  });
  const functions = loadFunctions({ db: firestore.db });
  const mail = await withMail(async () => { await functions.sendDailyReminders(); });
  assert.equal(mail.batches.length + mail.singles.length, 0);
  assert.equal(firestore.getData('bookings/b-1').noticePending, false);
});
