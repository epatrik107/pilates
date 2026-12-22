'use strict';

// Elmaradó és áthelyezett órák (AD4, H4, F2, AD5).
// T1-T13: a terv tesztjei. Valódi hálózati hívás nincs, a fetch mindenhol csere.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  TestTimestamp,
  createFirestoreMock,
  loadFunctions
} = require('./helpers/load-functions');

const HOUR = 60 * 60 * 1000;
const FUTURE_DATE = '2999-06-30';
const MOVED_DATE = '2999-07-01';
const FORBIDDEN_TEXT = /[\u2013\u2014]|Reformer|Tower/;

// A budapesti holnap (a függvényektől eltérő úton: 12 órás lépésekkel keresi a következő napot).
function budapestDay(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function tomorrowString(nowMs = Date.now()) {
  const today = budapestDay(nowMs);
  let ms = nowMs;
  while (budapestDay(ms) === today) ms += 12 * 60 * 60 * 1000;
  return budapestDay(ms);
}

// Budapesti falióra-idő, a szerver időzónájától függetlenül (a függvényektől
// eltérő úton számolva: az Intl longOffset nevéből).
function budapestOffsetMs(utcMs) {
  const name = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Budapest', timeZoneName: 'longOffset' })
    .formatToParts(new Date(utcMs)).find((part) => part.type === 'timeZoneName').value;
  const match = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name);
  if (!match[1]) return 0;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60 * 1000;
}

// Egy budapesti nap és kezdés valódi időpontja.
function startOf(date, startTime) {
  const wall = Date.parse(`${date}T${startTime}:00.000Z`);
  const guess = wall - budapestOffsetMs(wall);
  return new Date(wall - budapestOffsetMs(guess));
}

// Egy óra a mostanihoz képest megadott távolságban (budapesti nap és kezdés).
function slotIn(offsetMs) {
  const d = new Date(Date.now() + offsetMs);
  d.setSeconds(0, 0);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d);
  const get = (type) => parts.find((part) => part.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, startTime: `${get('hour')}:${get('minute')}` };
}

// Az új admin oldal így mond le jövőbeli órát: archived + cancelledAt.
const CANCELLED = { archived: true, cancelledAt: new TestTimestamp('2026-12-20T10:00:00.000Z') };

function classDoc(overrides = {}) {
  return {
    title: 'Talaj Pilates',
    type: 'talaj-pilates',
    date: FUTURE_DATE,
    startTime: '18:00',
    duration: 55,
    location: 'Stúdió',
    instructorName: 'Szonja',
    description: 'Kis csoportos óra',
    maxCapacity: 8,
    currentBookings: 2,
    ...overrides
  };
}

function bookingDoc(userId, cls = classDoc(), overrides = {}) {
  return {
    userId,
    userName: `Teszt ${userId}`,
    userEmail: `${userId}@example.com`,
    classId: 'class-1',
    classTitle: cls.title,
    classDate: cls.date,
    classStartTime: cls.startTime,
    classDuration: cls.duration,
    classLocation: cls.location,
    instructorName: cls.instructorName,
    classDescription: cls.description,
    classStartTimestamp: new TestTimestamp(startOf(cls.date, cls.startTime)),
    calendarEventId: null,
    reminderSent: false,
    bookedAt: new TestTimestamp(Date.now() - 3 * 24 * HOUR),
    ...overrides
  };
}

function waitlistDoc(userId, cls = classDoc(), overrides = {}) {
  return {
    userId,
    userName: `Váró ${userId}`,
    userEmail: `${userId}@example.com`,
    classId: 'class-1',
    classTitle: cls.title,
    classDate: cls.date,
    addedAt: new TestTimestamp('2026-12-01T10:00:00.000Z'),
    ...overrides
  };
}

function classUpdateEvent(before, after, classId = 'class-1') {
  return {
    params: { classId },
    data: {
      before: { data: () => before },
      after: { data: () => after }
    }
  };
}

function callableRequest({ uid = 'user-1', verified = true, email = 'user@example.com', name = 'Teszt Elek', data = {} } = {}) {
  return { auth: { uid, token: { email_verified: verified, email, name } }, data };
}

function assertHttpsCode(expectedCode) {
  return (error) => {
    assert.equal(error.code, expectedCode);
    return true;
  };
}

const BATCH_URL = 'https://api.resend.com/emails/batch';
const SINGLE_URL = 'https://api.resend.com/emails';

// Minden hívást feljegyez. failBatch(n, body): az n. batch hívás (1-től) hibázzon-e;
// true = hálózati jellegű hiba (nincs státusz), szám = HTTP státusz. onBatch: mellékhatás küldés közben.
async function withMail(run, { failBatch = () => false, failSingle = () => false, onBatch = null } = {}) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const mail = { calls: [], batches: [], singles: [], errors: [], warnings: [] };
  const failure = (result, text) => (typeof result === 'number'
    ? { ok: false, status: result, text: async () => text }
    : { ok: false, text: async () => text });
  try {
    console.log = () => {};
    console.warn = (...args) => mail.warnings.push(args.join(' '));
    console.error = (...args) => mail.errors.push(args.join(' '));
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      mail.calls.push({ url, body, headers: options.headers, at: Date.now() });
      if (url === BATCH_URL) {
        mail.batches.push(body);
        if (onBatch) await onBatch(body, mail.batches.length);
        const failed = failBatch(mail.batches.length, body);
        if (failed) return failure(failed, 'mocked batch outage');
        return { ok: true, status: 200, json: async () => ({ data: body.map((_, i) => ({ id: `batch-${i}` })) }) };
      }
      mail.singles.push(body);
      const failed = failSingle(mail.singles.length, body);
      if (failed) return failure(failed, 'mocked outage');
      return { ok: true, status: 200, json: async () => ({ id: `single-${mail.singles.length}` }) };
    };
    await run(mail);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
  return mail;
}

const classWrites = (firestore) => firestore.writes.filter((write) => write.ref.path.startsWith('classes/'));

// ── T1 ───────────────────────────────────────────────────────
test('T1 a napi emlékeztető archivált (elmaradt) órára nem megy ki', async () => {
  const date = tomorrowString();
  const cancelled = classDoc({ date, ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': cancelled,
    'bookings/b-archived': bookingDoc('u-1', cancelled),
    'bookings/b-cancelled': bookingDoc('u-2', cancelled, { classCancelled: true }),
    'classes/class-2': classDoc({ date }),
    'bookings/b-marked': bookingDoc('u-3', classDoc({ date }), { classId: 'class-2', classCancelled: true })
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.equal(mail.calls.length, 0, 'elmaradt órára nem megy emlékeztető');
  assert.equal(firestore.getData('bookings/b-archived').reminderSent, false);
  assert.equal(firestore.getData('bookings/b-cancelled').reminderSent, false);
  assert.equal(firestore.getData('bookings/b-marked').reminderSent, false);
});

// ── T2 ───────────────────────────────────────────────────────
test('T2 az emlékeztető az óra mostani adataival megy, nem a foglalás régi másolatával', async () => {
  const date = tomorrowString();
  const firestore = createFirestoreMock({
    // Az óra holnapra került, a foglalás másolata még a régi napot mutatja.
    'classes/class-1': classDoc({ date, startTime: '18:30', location: 'Nagyterem' }),
    'bookings/b-stale': bookingDoc('u-1', classDoc({ date: '2999-01-01', startTime: '09:00', title: 'Régi cím' })),
    // Ez az óra elkerült holnapról: a foglalás másolata hiába holnapi.
    'classes/class-2': classDoc({ date: '2999-03-03' }),
    'bookings/b-moved-away': bookingDoc('u-2', classDoc({ date }), { classId: 'class-2' })
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.equal(mail.singles.length, 1);
  assert.equal(mail.batches.length, 0);
  const [email] = mail.singles;
  assert.equal(email.to, 'u-1@example.com');
  assert.equal(email.subject, 'Emlékeztető: Talaj Pilates, holnap 18:30');
  assert.match(email.html, /18:30/);
  assert.match(email.html, /Nagyterem/);
  assert.doesNotMatch(email.html, /Régi cím|09:00|2999\. január 1\./);
  assert.equal(firestore.getData('bookings/b-stale').reminderSent, true);
  assert.equal(firestore.getData('bookings/b-moved-away').reminderSent, false);
});

// ── T3 ───────────────────────────────────────────────────────
test('T3 elmaradó óra: a foglalók és a várólistások levelet kapnak, a foglalás megmarad jelölve', async () => {
  const before = classDoc();
  const after = classDoc({ ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before, { userName: 'Kovács <Anna>' }),
    'bookings/b-2': bookingDoc('u-2', before),
    'bookings/b-other': bookingDoc('u-9', before, { classId: 'class-2' }),
    'waitlist/class-1_w-1': waitlistDoc('w-1'),
    'waitlist/class-1_w-2': waitlistDoc('w-2'),
    'waitlist/class-2_w-3': waitlistDoc('w-3', before, { classId: 'class-2' })
  });
  const functions = loadFunctions({ db: firestore.db, secretValue: 'isolated-test-key' });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  // Egy batch a vendégeknek (2 foglaló + 2 várólistás), egy összesítő az adminnak.
  assert.equal(mail.batches.length, 1);
  assert.equal(mail.singles.length, 1);
  const batch = mail.batches[0];
  assert.deepEqual(batch.map((email) => email.to).sort(), ['u-1@example.com', 'u-2@example.com', 'w-1@example.com', 'w-2@example.com']);
  for (const email of batch) {
    assert.equal(email.subject, 'Elmarad az óra: Talaj Pilates (2999. június 30. 18:00)');
    assert.doesNotMatch(email.html, FORBIDDEN_TEXT);
  }
  const anna = batch.find((email) => email.to === 'u-1@example.com');
  assert.match(anna.html, /Kedves <strong>&lt;Anna&gt;<\/strong>/);
  assert.match(anna.html, /Sajnáljuk, de az alábbi óra elmarad\. A foglalásod ezzel megszűnik, neked nincs teendőd\./);
  assert.match(anna.html, /Az elmaradt óra miatt nem keletkezik fizetési kötelezettséged, és a bérletedből sem vonunk le alkalmat\./);
  const waiting = batch.find((email) => email.to === 'w-1@example.com');
  assert.match(waiting.html, /amelynek a várólistáján szerepeltél, elmarad\. A várólistáról levettünk, nincs teendőd\./);
  assert.doesNotMatch(waiting.html, /bérletedből/);

  // A foglalás megmarad, jelölve, a levél elküldve.
  for (const id of ['b-1', 'b-2']) {
    const booking = firestore.getData(`bookings/${id}`);
    assert.equal(booking.classCancelled, true);
    assert.ok(booking.classCancelledAt);
    assert.equal(booking.noticePending, false);
    assert.equal(booking.notice.kind, 'cancelled');
    assert.ok(booking.noticeSentAt);
  }
  assert.equal(firestore.getData('bookings/b-other').classCancelled, undefined);

  // A várólista-bejegyzések törlődtek, más óráé nem.
  assert.equal(firestore.hasDocument('waitlist/class-1_w-1'), false);
  assert.equal(firestore.hasDocument('waitlist/class-1_w-2'), false);
  assert.equal(firestore.hasDocument('waitlist/class-2_w-3'), true);

  // Egy admin összesítő a nevekkel.
  const [adminMail] = mail.singles;
  assert.equal(adminMail.to, 'balance.szonja@gmail.com');
  assert.equal(adminMail.subject, 'Óra lemondva: Talaj Pilates (2999. június 30. 18:00), 2 foglaló értesítve');
  assert.match(adminMail.html, /Kovács &lt;Anna&gt; \(u-1@example\.com\)/);
  assert.match(adminMail.html, /Teszt u-2 \(u-2@example\.com\)/);
  assert.match(adminMail.html, /Várólistáról levéve: 2 fő\./);
  assert.doesNotMatch(adminMail.html, FORBIDDEN_TEXT);

  assert.equal(classWrites(firestore).length, 0, 'a trigger soha nem ír az órára');
});

// ── T4 ───────────────────────────────────────────────────────
test('T4 áthelyezett óra: a foglalás mezői frissülnek, a foglaló levelet és díjmentes lemondási ablakot kap', async () => {
  const before = classDoc();
  const after = classDoc({ date: MOVED_DATE, startTime: '19:00', title: 'Talaj Pilates haladó', duration: 60 });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before, { reminderSent: true }),
    'bookings/b-other': bookingDoc('u-9', before, { classId: 'class-2' }),
    'waitlist/class-1_w-1': waitlistDoc('w-1')
  });
  const functions = loadFunctions({ db: firestore.db });
  const startedAt = Date.now();

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  const booking = firestore.getData('bookings/b-1');
  assert.equal(booking.classDate, MOVED_DATE);
  assert.equal(booking.classStartTime, '19:00');
  assert.equal(booking.classTitle, 'Talaj Pilates haladó');
  assert.equal(booking.classDuration, 60);
  assert.equal(booking.classStartTimestamp.toDate().getTime(), startOf(MOVED_DATE, '19:00').getTime());
  assert.equal(booking.reminderSent, false, 'új napra új emlékeztető jár');
  assert.equal(booking.classCancelled, undefined);
  assert.equal(booking.noticePending, false);
  assert.ok(booking.noticeSentAt);
  assert.equal(booking.notice.kind, 'moved');
  assert.equal(booking.notice.oldDate, FUTURE_DATE);
  assert.equal(booking.notice.oldStartTime, '18:00');
  const freeUntil = booking.freeCancelUntil.toDate().getTime();
  assert.ok(Math.abs(freeUntil - (startedAt + 48 * HOUR)) < 60 * 1000, 'értesítés + 48 óra');
  assert.equal(firestore.getData('bookings/b-other').classDate, FUTURE_DATE, 'más óra foglalása érintetlen');
  assert.equal(firestore.getData('bookings/b-other').noticePending, undefined);

  // A várólista-bejegyzés csendben követi az órát.
  const entry = firestore.getData('waitlist/class-1_w-1');
  assert.equal(entry.classDate, MOVED_DATE);
  assert.equal(entry.classTitle, 'Talaj Pilates haladó');

  assert.equal(mail.batches.length, 1);
  assert.equal(mail.batches[0].length, 1, 'a várólistás áthelyezéskor nem kap levelet');
  const [email] = mail.batches[0];
  assert.equal(email.to, 'u-1@example.com');
  assert.equal(email.subject, 'Új időpont: Talaj Pilates haladó, 2999. július 1. 19:00');
  assert.match(email.html, /Korábbi időpont: <strong>2999\. június 30\. 18:00<\/strong>/);
  assert.match(email.html, /2999\. július 1\. 19:00/);
  assert.match(email.html, /A foglalásod az új időpontra érvényes\. Ha így is jó neked, nincs teendőd\./);
  assert.match(email.html, /-ig<\/strong> díjmentesen lemondhatod a Foglalásaim oldalon/);
  assert.match(email.html, /calendar\.google\.com\/calendar\/render\?/);
  assert.doesNotMatch(email.html, FORBIDDEN_TEXT);

  assert.equal(mail.singles.length, 1);
  assert.equal(mail.singles[0].subject, 'Óra áthelyezve: Talaj Pilates haladó, új időpont 2999. július 1. 19:00, 1 foglaló értesítve');
  assert.equal(classWrites(firestore).length, 0);

  // A foglalás az új időpontból számol: a díjmentes ablakban lemondható.
  assert.equal(functions.__test.canCancelBookingData(firestore.getData('bookings/b-1')), true);
});

test('T4b 48 órán belüli új időpont: a díjmentes lemondás az óra kezdetéig tart, és a szerveren is átmegy', async () => {
  const before = classDoc({ ...slotIn(6 * 24 * HOUR) });
  const after = classDoc({ ...slotIn(30 * HOUR) });
  const firestore = createFirestoreMock({
    'users/u-1': { role: 'user' },
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  const booking = firestore.getData('bookings/b-1');
  const newStart = startOf(after.date, after.startTime).getTime();
  assert.equal(booking.freeCancelUntil.toDate().getTime(), newStart, 'legfeljebb az új kezdésig');
  assert.match(mail.batches[0][0].html, /<strong>az óra kezdetéig<\/strong> díjmentesen lemondhatod/);

  // A régi szabály szerint (48 órán belül) már nem lehetne lemondani.
  const result = await functions.cancelBooking(callableRequest({ uid: 'u-1', data: { bookingId: 'b-1' } }));
  assert.deepEqual(result, { cancelled: true });
  assert.equal(firestore.hasDocument('bookings/b-1'), false);
});

test('T4c csak a helyszín változik: „Új helyszín" levél, üres helyszínre nincs levél', async () => {
  const before = classDoc();
  const after = classDoc({ location: 'Nagyterem' });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  assert.equal(mail.batches.length, 1);
  assert.equal(mail.batches[0][0].subject, 'Új helyszín: Talaj Pilates (2999. június 30. 18:00)');
  assert.match(mail.batches[0][0].html, /Korábbi helyszín: <strong>Stúdió<\/strong>/);
  assert.equal(firestore.getData('bookings/b-1').classLocation, 'Nagyterem');
  assert.equal(firestore.getData('bookings/b-1').notice.oldLocation, 'Stúdió');
});

// ── T5 ───────────────────────────────────────────────────────
test('T5 kétszeri és párhuzamos futás: egy foglaló egy levelet kap', async (t) => {
  const before = classDoc();
  const cases = [
    ['elmaradás', classDoc({ ...CANCELLED })],
    ['áthelyezés', classDoc({ date: MOVED_DATE })]
  ];

  for (const [name, after] of cases) {
    await t.test(`${name}: egymás után kétszer`, async () => {
      const firestore = createFirestoreMock({
        'classes/class-1': after,
        'bookings/b-1': bookingDoc('u-1', before),
        'waitlist/class-1_w-1': waitlistDoc('w-1')
      });
      const functions = loadFunctions({ db: firestore.db });
      const mail = await withMail(async () => {
        await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
        await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
      });
      assert.equal(mail.batches.length, 1);
      assert.equal(mail.batches[0].filter((email) => email.to === 'u-1@example.com').length, 1);
      assert.equal(mail.singles.length, 1, 'egy admin összesítő');
    });

    await t.test(`${name}: párhuzamosan`, async () => {
      const firestore = createFirestoreMock({
        'classes/class-1': after,
        'bookings/b-1': bookingDoc('u-1', before),
        'bookings/b-2': bookingDoc('u-2', before),
        'waitlist/class-1_w-1': waitlistDoc('w-1')
      });
      const functions = loadFunctions({ db: firestore.db });
      const mail = await withMail(async () => {
        await Promise.all([
          functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)),
          functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)),
          functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after))
        ]);
      });
      const recipients = mail.batches.flat().map((email) => email.to);
      assert.equal(recipients.filter((to) => to === 'u-1@example.com').length, 1);
      assert.equal(recipients.filter((to) => to === 'u-2@example.com').length, 1);
      assert.equal(mail.singles.length, 1, 'egy admin összesítő');
      assert.equal(firestore.getData('bookings/b-1').noticePending, false);
      assert.equal(firestore.getData('bookings/b-2').noticePending, false);
    });
  }

  await t.test('fordított sorrend: mindkét futás a mostani órát olvassa', async () => {
    // 1. mentés: 18:00 -> 19:00, 2. mentés: 19:00 -> 20:00. A 2. esemény ér ide előbb.
    const middle = classDoc({ startTime: '19:00' });
    const latest = classDoc({ startTime: '20:00' });
    const firestore = createFirestoreMock({
      'classes/class-1': latest,
      'bookings/b-1': bookingDoc('u-1', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(middle, latest));
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, middle));
    });
    assert.equal(mail.batches.length, 1);
    assert.equal(mail.batches[0][0].subject, 'Új időpont: Talaj Pilates, 2999. június 30. 20:00');
    assert.match(mail.batches[0][0].html, /Korábbi időpont: <strong>2999\. június 30\. 18:00<\/strong>/);
    assert.equal(firestore.getData('bookings/b-1').classStartTime, '20:00');
  });
});

// ── T6 ───────────────────────────────────────────────────────
test('T6 nincs levél: létszámváltozás, csendes szinkron, múltbeli archiválás, múltbeli vagy üres helyszínű módosítás', async (t) => {
  const past = classDoc({ date: '2000-01-01' });
  const cases = [
    {
      name: 'csak a létszám változik: a trigger semmit nem olvas és nem ír',
      before: classDoc(), after: classDoc({ currentBookings: 3 }),
      stale: classDoc({ title: 'Régi cím' }),
      expectTitle: 'Régi cím', expectWrites: 0
    },
    {
      name: 'cím, hossz, oktató, leírás: csak szinkron',
      before: classDoc(), after: classDoc({ title: 'Új cím', duration: 45, instructorName: 'Más Oktató', description: 'Új leírás' }),
      expectTitle: 'Új cím', expectWrites: 1
    },
    {
      name: 'a helyszín üresre változik: csak szinkron',
      before: classDoc(), after: classDoc({ location: '' }),
      expectTitle: 'Talaj Pilates', expectWrites: 1
    },
    {
      name: 'múltbeli óra archiválása: nincs jelölés',
      before: past, after: { ...past, ...CANCELLED },
      expectTitle: 'Talaj Pilates', expectWrites: 0, expectNotCancelled: true
    },
    {
      name: 'múltbeli óra áthelyezése a jövőbe: a régi foglalás a saját napján marad',
      before: past, after: classDoc({ date: MOVED_DATE }),
      // Egyetlen írás: a lezajlott alkalom foglalása lezárul (nem kap több emlékeztetőt).
      expectTitle: 'Talaj Pilates', expectWrites: 1, expectDate: '2000-01-01', expectReminderSent: true
    },
    {
      name: 'jövőbeli óra múltba írása (elírás): a foglalás a saját napján marad',
      before: classDoc(), after: past,
      expectTitle: 'Talaj Pilates', expectWrites: 0, expectDate: FUTURE_DATE
    },
    {
      name: 'már archivált óra módosítása: semmi',
      before: classDoc({ archived: true }), after: classDoc({ archived: true, title: 'Más cím' }),
      expectTitle: 'Talaj Pilates', expectWrites: 0, expectNotCancelled: true
    }
  ];

  for (const c of cases) {
    await t.test(c.name, async () => {
      const firestore = createFirestoreMock({
        'classes/class-1': c.after,
        'bookings/b-1': bookingDoc('u-1', c.stale || c.before),
        'waitlist/class-1_w-1': waitlistDoc('w-1', c.stale || c.before)
      });
      const functions = loadFunctions({ db: firestore.db });
      const mail = await withMail(async () => {
        await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(c.before, c.after));
      });
      assert.equal(mail.calls.length, 0, 'nem megy levél');
      const booking = firestore.getData('bookings/b-1');
      assert.equal(booking.classTitle, c.expectTitle);
      if (c.expectDate) assert.equal(booking.classDate, c.expectDate);
      if (c.expectReminderSent) assert.equal(booking.reminderSent, true);
      assert.equal(booking.noticePending, undefined);
      assert.equal(booking.freeCancelUntil, undefined);
      assert.equal(booking.classCancelled, undefined);
      assert.equal(firestore.writes.filter((write) => write.ref.path.startsWith('bookings/')).length, c.expectWrites);
      assert.equal(firestore.hasDocument('waitlist/class-1_w-1'), true);
      assert.equal(classWrites(firestore).length, 0);
    });
  }

  await t.test('elmaradó óra foglaló és várólista nélkül: admin levél sincs', async () => {
    const after = classDoc({ ...CANCELLED });
    const firestore = createFirestoreMock({ 'classes/class-1': after });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(classDoc(), after));
    });
    assert.equal(mail.calls.length, 0);
    assert.equal(firestore.writes.length, 0);
  });

  await t.test('classChangeKind: a tiszta döntés', () => {
    const { __test } = loadFunctions();
    const now = new Date('2026-12-22T10:00:00.000Z');
    const kind = (before, after) => __test.classChangeKind(before, after, now);
    assert.equal(kind(classDoc(), classDoc({ currentBookings: 5, maxCapacity: 12 })), 'none');
    assert.equal(kind(classDoc(), classDoc({ ...CANCELLED })), 'cancelled');
    assert.equal(kind(classDoc(), classDoc({ archived: true })), 'none', 'cancelledAt nélkül sima archiválás');
    assert.equal(kind(past, { ...past, ...CANCELLED }), 'none');
    assert.equal(kind(classDoc({ archived: true }), classDoc({ archived: true, startTime: '19:00' })), 'none');
    assert.equal(kind(classDoc(), classDoc({ date: MOVED_DATE })), 'moved');
    assert.equal(kind(classDoc(), classDoc({ startTime: '19:00' })), 'moved');
    assert.equal(kind(classDoc(), classDoc({ location: 'Nagyterem' })), 'moved');
    assert.equal(kind(classDoc(), classDoc({ location: '' })), 'sync');
    assert.equal(kind(classDoc(), classDoc({ title: 'Új cím' })), 'sync');
    assert.equal(kind(past, classDoc()), 'sync');
    assert.equal(kind(classDoc({ archived: true }), classDoc()), 'sync');
    assert.equal(kind(undefined, classDoc()), 'none');
  });
});

// ── T7 ───────────────────────────────────────────────────────
test('T7 a lemondási szabály figyelembe veszi a díjmentes ablakot (freeCancelUntil)', () => {
  const { __test } = loadFunctions();
  const now = new Date('2026-06-22T10:00:00.000Z');
  const timestamp = (value) => ({ toDate: () => new Date(value) });
  const within48h = {
    classStartTimestamp: timestamp('2026-06-23T16:00:00.000Z'),
    bookedAt: timestamp('2026-06-01T09:00:00.000Z')
  };

  assert.equal(Boolean(__test.canCancelBookingData(within48h, now)), false);
  assert.equal(__test.canCancelBookingData({ ...within48h, freeCancelUntil: timestamp('2026-06-22T10:00:01.000Z') }, now), true);
  assert.equal(Boolean(__test.canCancelBookingData({ ...within48h, freeCancelUntil: timestamp('2026-06-22T10:00:00.000Z') }, now)), false);
  assert.equal(Boolean(__test.canCancelBookingData({ ...within48h, freeCancelUntil: timestamp('2026-06-21T10:00:00.000Z') }, now)), false);
  assert.equal(Boolean(__test.canCancelBookingData({ ...within48h, freeCancelUntil: 'nonsense' }, now)), false);
});

// ── T8 ───────────────────────────────────────────────────────
test('T8 elmaradt óra foglalását a vendég nem tudja lemondani, mert nincs mit', async () => {
  const firestore = createFirestoreMock({
    'users/user-1': { role: 'user' },
    'users/admin-1': { role: 'admin' },
    'classes/class-1': classDoc({ ...CANCELLED, currentBookings: 1 }),
    'bookings/b-1': bookingDoc('user-1', classDoc(), { classCancelled: true })
  });
  const functions = loadFunctions({ db: firestore.db });

  await assert.rejects(
    () => functions.cancelBooking(callableRequest({ data: { bookingId: 'b-1' } })),
    (error) => {
      assert.equal(error.code, 'failed-precondition');
      assert.equal(error.message, 'Ez az óra elmaradt, nincs teendőd.');
      return true;
    }
  );
  assert.equal(firestore.writes.length, 0);
  assert.equal(firestore.hasDocument('bookings/b-1'), true);

  // Az admin a régi módon eltávolíthatja (például takarításkor).
  await functions.cancelBooking(callableRequest({ uid: 'admin-1', data: { bookingId: 'b-1' } }));
  assert.equal(firestore.hasDocument('bookings/b-1'), false);
});

// ── T9 ───────────────────────────────────────────────────────
test('T9 elmaradt óra foglalásának törlésekor nem megy „Sikeresen lemondtad" levél', async () => {
  const functions = loadFunctions();
  const cancelled = bookingDoc('u-1', classDoc(), { classCancelled: true });
  const normal = bookingDoc('u-2', classDoc());

  const silent = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => cancelled } });
  });
  assert.equal(silent.calls.length, 0);

  const loud = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => normal } });
  });
  assert.equal(loud.singles.length, 2, 'a rendes lemondás levelei változatlanok');
});

// ── T10 ──────────────────────────────────────────────────────
test('T10 az admin sem foglalhat archivált órára', async () => {
  const firestore = createFirestoreMock({
    'users/admin-1': { role: 'admin' },
    'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
    'classes/class-1': classDoc({ archived: true, currentBookings: 0 })
  });
  const functions = loadFunctions({ db: firestore.db });

  await assert.rejects(
    () => functions.createAdminBooking(callableRequest({ uid: 'admin-1', data: { targetUserId: 'u-1', classId: 'class-1' } })),
    assertHttpsCode('failed-precondition')
  );
  assert.equal(firestore.writes.length, 0);
});

// ── T11 ──────────────────────────────────────────────────────
test('T11 az új levelek szövege: nincs hosszú gondolatjel, nincs tiltott szó, a tartalom szökik', () => {
  const { __test } = loadFunctions();
  const details = {
    userName: 'Kovács <Anna>',
    classTitle: 'Talaj <b>Pilates</b>',
    classDate: FUTURE_DATE,
    dateStr: '2999. június 30.',
    classStartTime: '18:00',
    classDuration: 55,
    classLocation: 'Stúdió',
    instructorName: 'Szonja'
  };
  const moved = { ...details, oldDate: '2999-06-29', oldStartTime: '17:00', oldLocation: 'Stúdió', freeCancelUntil: new Date('2999-06-01T10:30:00.000Z') };
  const html = {
    cancelled: __test.classCancelledHtml(details),
    moved: __test.classMovedHtml(moved),
    movedUntilStart: __test.classMovedHtml({ ...moved, freeCancelUntil: startOf(FUTURE_DATE, '18:00') }),
    movedPlace: __test.classMovedHtml({ ...moved, oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Régi <terem>' }),
    waitlist: __test.waitlistClassCancelledHtml(details),
    admin: __test.adminClassChangeHtml({
      kind: 'cancelled', details,
      notified: [{ userName: 'Kovács <Anna>', userEmail: 'anna@example.com' }],
      retry: [{ userName: 'Teszt Béla', userEmail: 'bela@example.com' }],
      waitlistRemoved: 3
    }),
    adminMoved: __test.adminClassChangeHtml({ kind: 'moved', details, notified: [], waitlistRemoved: 0 }),
    adminPlace: __test.adminClassChangeHtml({
      kind: 'moved', details, timeChanged: false,
      lost: [{ userName: 'Késő <Kata>', userEmail: 'kata@example.com' }],
      invalid: [{ userName: 'Cím Nélküli', userEmail: '' }]
    }),
    adminSyncFailed: __test.adminClassSyncFailedHtml({ kind: 'cancelled', details }),
    reminderOpen: __test.reminderHtml({ ...details, freeCancelUntil: new Date('2999-06-29T10:30:00.000Z') }),
    reminderUntilStart: __test.reminderHtml({ ...details, freeCancelUntil: startOf(FUTURE_DATE, '18:00') }),
    reminderPlain: __test.reminderHtml(details)
  };

  for (const [name, value] of Object.entries(html)) {
    assert.doesNotMatch(value, FORBIDDEN_TEXT, name);
    assert.doesNotMatch(value, /<b>Pilates<\/b>|<Anna>|<terem>/, `${name}: szökés`);
    assert.doesNotMatch(value, /undefined|NaN|\[object/, name);
  }
  assert.match(html.cancelled, /Kedves <strong>&lt;Anna&gt;<\/strong>/);
  assert.match(html.cancelled, /Az elmaradt óra miatt nem keletkezik fizetési kötelezettséged, és a bérletedből sem vonunk le alkalmat\./);
  assert.match(html.cancelled, /Ha az órát elmentetted a naptáradba, kérünk, töröld onnan\./);
  assert.match(html.cancelled, /https:\/\/balance-studio\.hu\/"/);
  assert.match(html.moved, /Megváltozott annak az órának az időpontja, amelyre foglalásod van\./);
  assert.match(html.moved, /Korábbi időpont: <strong>2999\. június 29\. 17:00<\/strong>/);
  assert.match(html.moved, /<strong>2999\. június 1\. 12:30-ig<\/strong> díjmentesen lemondhatod/, 'budapesti idő szerint');
  assert.match(html.moved, /Ezután a szokásos szabály érvényes: online az óra kezdete előtt 48 órával mondható le\./);
  assert.match(html.moved, /Ha a régi időpontot elmentetted a naptáradba, kérünk, javítsd át\./);
  assert.match(html.moved, /https:\/\/balance-studio\.hu\/bookings\.html/);
  assert.match(html.movedUntilStart, /<strong>az óra kezdetéig<\/strong> díjmentesen lemondhatod/);
  assert.doesNotMatch(html.movedUntilStart, /Ezután a szokásos szabály/);
  assert.match(html.movedPlace, /Megváltozott annak az órának a helyszíne, amelyre foglalásod van\./);
  assert.match(html.movedPlace, /Korábbi helyszín: <strong>Régi &lt;terem&gt;<\/strong>/);
  assert.match(html.admin, /Figyelem: 1 címzettnek nem sikerült elküldeni az e-mailt/);
  assert.match(html.admin, /Teszt Béla \(bela@example\.com\)/);
  assert.match(html.admin, /Várólistáról levéve: 3 fő\./);
  assert.match(html.admin, /<strong>Óra lemondva<\/strong>/);
  assert.match(html.adminMoved, /<strong>Óra áthelyezve<\/strong>/);
  // Csak a helyszín változott: a fejléc is ezt mondja.
  assert.match(html.adminPlace, /<strong>Óra helyszíne módosult<\/strong>/);
  assert.doesNotMatch(html.adminPlace, /Óra áthelyezve/);
  // Időben nem pótolható és cím nélküli: nincs ígéret újrapróbára.
  assert.match(html.adminPlace, /Ezeket a vendégeket a rendszer már nem tudja időben értesíteni, kérlek, szólj nekik\./);
  assert.match(html.adminPlace, /Késő &lt;Kata&gt; \(kata@example\.com\)/);
  assert.match(html.adminPlace, /Cím Nélküli \(nincs e-mail-cím\)/);
  assert.doesNotMatch(html.adminPlace, /újra megpróbálja/);
  assert.match(html.adminSyncFailed, /Nem sikerült értesíteni a foglalókat erről az óráról, kérlek, szólj nekik\./);
  // Emlékeztető: nyitott díjmentes ablaknál nem állítja, hogy a határidő lejárt.
  assert.match(html.reminderPlain, /a 48 órás online\s+lemondási határidő már lejárt/);
  assert.doesNotMatch(html.reminderOpen, /már lejárt/);
  assert.match(html.reminderOpen, /<strong>2999\. június 29\. 12:30-ig<\/strong> még díjmentesen lemondhatod a Foglalásaim oldalon/);
  assert.doesNotMatch(html.reminderUntilStart, /már lejárt/);
  assert.match(html.reminderUntilStart, /<strong>az óra kezdetéig<\/strong> még díjmentesen lemondhatod a Foglalásaim oldalon/);
  assert.match(__test.reminderHtml({ ...details, freeCancelUntil: new Date('2000-01-01T00:00:00.000Z') }), /már lejárt/, 'lejárt ablak: a régi szöveg');

  assert.equal(__test.formatBudapestDateTime(new Date('2026-07-01T16:05:00.000Z')), '2026. július 1. 18:05');
  assert.equal(__test.formatBudapestDateTime(new Date('2026-12-31T23:30:00.000Z')), '2027. január 1. 00:30');

  const subjectArgs = { kind: 'cancelled', details: { ...details, classTitle: 'Talaj Pilates' }, notifiedCount: 2 };
  assert.equal(__test.adminClassChangeSubject(subjectArgs), 'Óra lemondva: Talaj Pilates (2999. június 30. 18:00), 2 foglaló értesítve');
  assert.equal(__test.adminClassChangeSubject({ ...subjectArgs, failedCount: 1 }), 'Óra lemondva: Talaj Pilates (2999. június 30. 18:00), 2 foglaló értesítve, 1 értesítés sikertelen');
  assert.equal(__test.adminClassSyncFailedSubject({ kind: 'moved', details: subjectArgs.details }), 'Nem sikerült értesíteni a foglalókat: Talaj Pilates (2999. június 30. 18:00)');

  const subject = __test.classChangeSubject({ kind: 'cancelled', details: { ...details, classTitle: 'Talaj\r\nBcc: x@example.com' } });
  assert.doesNotMatch(subject, /[\r\n]/);
});

// ── T12 ──────────────────────────────────────────────────────
test('T12 ha a levélküldés hibázik, a jelölés megmarad, és a reggeli söprés pótolja', async (t) => {
  const before = classDoc();
  const after = classDoc({ ...CANCELLED });

  await t.test('egy hiba után a függvény egyszer újrapróbálja', async () => {
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-1': bookingDoc('u-1', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    }, { failBatch: (n) => n === 1 });
    assert.equal(mail.batches.length, 2);
    assert.equal(firestore.getData('bookings/b-1').noticePending, false);
    assert.ok(firestore.getData('bookings/b-1').noticeSentAt);
  });

  await t.test('tartós hiba: a foglalás jelölve marad, az admin tud róla, a trigger nem dob', async () => {
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-1': bookingDoc('u-1', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)));
    }, { failBatch: () => true });

    assert.equal(mail.batches.length, 2, 'egy próba és egy újrapróba');
    const booking = firestore.getData('bookings/b-1');
    assert.equal(booking.classCancelled, true);
    assert.equal(booking.noticePending, true);
    assert.equal(booking.noticeSentAt, undefined);
    assert.equal(mail.singles.length, 1);
    assert.equal(mail.singles[0].subject, 'Óra lemondva: Talaj Pilates (2999. június 30. 18:00), 0 foglaló értesítve, 1 értesítés sikertelen');
    assert.match(mail.singles[0].html, /Figyelem: 1 címzettnek nem sikerült elküldeni az e-mailt, a rendszer reggel 8 órakor újra megpróbálja:/);
    assert.match(mail.singles[0].html, /Teszt u-1 \(u-1@example\.com\)/);
  });

  await t.test('a reggeli söprés pótolja a 15 percnél régebbi függő értesítéseket', async () => {
    const minutesAgo = (m) => new TestTimestamp(Date.now() - m * 60 * 1000);
    const moved = classDoc({ date: MOVED_DATE, startTime: '19:00' });
    const started = classDoc({ ...slotIn(-2 * HOUR) });
    const firestore = createFirestoreMock({
      'bookings/b-cancelled': bookingDoc('u-1', before, {
        classCancelled: true, noticePending: true,
        notice: { id: 'n-1', kind: 'cancelled', createdAt: minutesAgo(20) }
      }),
      'bookings/b-moved': bookingDoc('u-2', moved, {
        noticePending: true, freeCancelUntil: new TestTimestamp(Date.now() + 40 * HOUR),
        notice: { id: 'n-2', kind: 'moved', createdAt: minutesAgo(600), oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Stúdió' }
      }),
      'bookings/b-fresh': bookingDoc('u-3', before, {
        classCancelled: true, noticePending: true,
        notice: { id: 'n-3', kind: 'cancelled', createdAt: minutesAgo(5) }
      }),
      'bookings/b-started': bookingDoc('u-4', started, {
        classCancelled: true, noticePending: true,
        notice: { id: 'n-4', kind: 'cancelled', createdAt: minutesAgo(600) }
      }),
      'bookings/b-done': bookingDoc('u-5', before, {
        classCancelled: true, noticePending: false,
        notice: { id: 'n-5', kind: 'cancelled', createdAt: minutesAgo(600) }
      })
    });
    const functions = loadFunctions({ db: firestore.db });

    const mail = await withMail(async () => { await functions.sendDailyReminders(); });

    assert.equal(mail.singles.length, 0, 'a pótlás egy csomagban megy');
    assert.equal(mail.batches.length, 1);
    const bySubject = Object.fromEntries(mail.batches[0].map((email) => [email.to, email.subject]));
    assert.deepEqual(bySubject, {
      'u-1@example.com': 'Elmarad az óra: Talaj Pilates (2999. június 30. 18:00)',
      'u-2@example.com': 'Új időpont: Talaj Pilates, 2999. július 1. 19:00'
    });
    assert.match(mail.batches[0].find((email) => email.to === 'u-2@example.com').html, /Korábbi időpont: <strong>2999\. június 30\. 18:00<\/strong>/);
    assert.equal(firestore.getData('bookings/b-cancelled').noticePending, false);
    assert.ok(firestore.getData('bookings/b-cancelled').noticeSentAt);
    assert.equal(firestore.getData('bookings/b-moved').noticePending, false);
    assert.equal(firestore.getData('bookings/b-fresh').noticePending, true, 'a friss jelölést a trigger még intézi');
    assert.equal(firestore.getData('bookings/b-started').noticePending, false, 'elkezdődött órára már nem megy levél');
    assert.equal(firestore.getData('bookings/b-started').noticeSentAt, undefined);
    assert.ok(firestore.getData('bookings/b-started').noticeFailedAt, 'az admin lássa, hogy nem ment ki');
  });

  await t.test('a söprés hibája után a jelölés megmarad, az emlékeztetőket nem érinti', async () => {
    const date = tomorrowString();
    const firestore = createFirestoreMock({
      'classes/class-2': classDoc({ date }),
      'bookings/b-reminder': bookingDoc('u-7', classDoc({ date }), { classId: 'class-2' }),
      'bookings/b-cancelled': bookingDoc('u-1', before, {
        classCancelled: true, noticePending: true,
        notice: { id: 'n-1', kind: 'cancelled', createdAt: new TestTimestamp(Date.now() - HOUR) }
      }),
      'bookings/b-soon': bookingDoc('u-2', classDoc({ ...slotIn(10 * 60 * 1000) }), {
        classCancelled: true, noticePending: true,
        notice: { id: 'n-2', kind: 'cancelled', createdAt: new TestTimestamp(Date.now() - HOUR) }
      })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await assert.doesNotReject(() => functions.sendDailyReminders());
    }, { failBatch: () => true });

    assert.deepEqual(mail.singles.map((email) => email.to), ['u-7@example.com']);
    assert.equal(mail.batches.length, 2, 'egy próba és egy újrapróba');
    assert.equal(firestore.getData('bookings/b-soon').noticePending, false, 'a következő söprés előtt kezdődik: nincs több próba');
    assert.ok(firestore.getData('bookings/b-soon').noticeFailedAt);
    assert.equal(firestore.getData('bookings/b-reminder').reminderSent, true);
    assert.equal(firestore.getData('bookings/b-cancelled').noticePending, true);
  });
});

test('T12b visszaállított, még el nem küldött áthelyezés: nincs levél, a díjmentes ablak törlődik', async () => {
  const original = classDoc();
  const moved = classDoc({ startTime: '19:00' });
  const firestore = createFirestoreMock({
    'classes/class-1': original,
    // Az első áthelyezés levele nem ment ki (noticePending), az admin közben visszaállította.
    'bookings/b-1': bookingDoc('u-1', moved, {
      noticePending: true,
      freeCancelUntil: new TestTimestamp(Date.now() + 40 * HOUR),
      notice: { id: 'n-1', kind: 'moved', createdAt: new TestTimestamp(Date.now() - HOUR), oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Stúdió' }
    })
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(moved, original));
  });

  assert.equal(mail.calls.length, 0);
  const booking = firestore.getData('bookings/b-1');
  assert.equal(booking.classStartTime, '18:00');
  assert.equal(booking.noticePending, false);
  assert.equal('notice' in booking, false);
  assert.equal('freeCancelUntil' in booking, false);
});

// ── T13 ──────────────────────────────────────────────────────
test('T13 bookingFieldsFromClass ugyanazt a másolatot adja, mint amit a createBooking ír', async () => {
  const cls = classDoc({ currentBookings: 1, duration: '75', description: undefined, location: undefined });
  const firestore = createFirestoreMock({
    'users/user-1': { name: 'Teszt Elek', email: 'user@example.com', role: 'user' },
    'classes/class-1': cls
  });
  const functions = loadFunctions({ db: firestore.db });

  const { bookingId } = await functions.createBooking(callableRequest({ data: { classId: 'class-1' } }));
  const written = firestore.getData(`bookings/${bookingId}`);
  const fields = functions.__test.bookingFieldsFromClass(cls);

  assert.deepEqual(Object.keys(fields).sort(), [
    'classDate', 'classDescription', 'classDuration', 'classLocation',
    'classStartTime', 'classStartTimestamp', 'classTitle', 'instructorName'
  ]);
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'classStartTimestamp') {
      assert.equal(value.toDate().getTime(), written[key].toDate().getTime());
    } else {
      assert.equal(value, written[key], key);
    }
  }
  assert.equal(fields.classDuration, 75);
  assert.equal(fields.classLocation, '');
  assert.equal(fields.classDescription, '');
});

// ═══════════════════════════════════════════════════════════
//  A független átnézés utáni javítások (R1-R12)
// ═══════════════════════════════════════════════════════════
const bookingWrites = (firestore) => firestore.writes.filter((write) => write.ref.path.startsWith('bookings/'));
const minutesAgo = (m) => new TestTimestamp(Date.now() - m * 60 * 1000);

// ── R1 ───────────────────────────────────────────────────────
test('R1 a lemondás szándéka a cancelledAt: enélkül a jövőbeli óra archiválása is csendes', async () => {
  const before = classDoc();
  // Régi admin fül, vagy a kliens szerint épp véget ért óra: csak archived, cancelledAt nélkül.
  const after = classDoc({ archived: true });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before),
    'waitlist/class-1_w-1': waitlistDoc('w-1')
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  assert.equal(mail.calls.length, 0, 'nem megy „Elmarad az óra" levél');
  assert.equal(firestore.getData('bookings/b-1').classCancelled, undefined);
  assert.equal(firestore.getData('bookings/b-1').noticePending, undefined);
  assert.equal(firestore.hasDocument('waitlist/class-1_w-1'), true);
  assert.equal(firestore.writes.length, 0);

  // Ha az esemény lemondás volt, de az óráról közben lekerült a cancelledAt, a szinkron sem jelöl.
  const lemondott = classDoc({ ...CANCELLED });
  const mail2 = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, lemondott));
  });
  assert.equal(mail2.calls.length, 0, 'a tranzakció az óra mostani állapotát nézi');
  assert.equal(firestore.getData('bookings/b-1').classCancelled, undefined);
});

// ── R2 ───────────────────────────────────────────────────────
test('R2 visszaállított lemondott óra: az „Elmaradt" foglalást az admin el tudja távolítani, utána újra lehet foglalni', async () => {
  const before = classDoc({ ...CANCELLED, currentBookings: 1 });
  const after = classDoc({ archived: false, currentBookings: 1 });
  const zombie = bookingDoc('u-1', classDoc(), {
    classCancelled: true, noticePending: false,
    notice: { id: 'n-1', kind: 'cancelled', createdAt: minutesAgo(600) }
  });
  const firestore = createFirestoreMock({
    'users/u-1': { name: 'Teszt Elek', email: 'u-1@example.com', role: 'user' },
    'users/admin-1': { role: 'admin' },
    'classes/class-1': after,
    'bookings/b-1': zombie
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });
  assert.equal(mail.calls.length, 0, 'a visszaállítás nem küld levelet');
  assert.equal(firestore.getData('bookings/b-1').classCancelled, true, 'a jelölés nem áll vissza magától');

  // A vendég nem tud vele mit kezdeni, és újra foglalni sem tud.
  const guest = (data) => callableRequest({ uid: 'u-1', email: 'u-1@example.com', data });
  await assert.rejects(() => functions.cancelBooking(guest({ bookingId: 'b-1' })), assertHttpsCode('failed-precondition'));
  await assert.rejects(() => functions.createBooking(guest({ classId: 'class-1' })), assertHttpsCode('already-exists'));

  // Menekülőút: az admin eltávolítja, levél nem megy róla, a hely felszabadul.
  await functions.cancelBooking(callableRequest({ uid: 'admin-1', data: { bookingId: 'b-1' } }));
  assert.equal(firestore.hasDocument('bookings/b-1'), false);
  assert.equal(firestore.getData('classes/class-1').currentBookings, 0);
  const silent = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => zombie } });
  });
  assert.equal(silent.calls.length, 0);

  const { bookingId } = await functions.createBooking(guest({ classId: 'class-1' }));
  assert.equal(firestore.getData(`bookings/${bookingId}`).classCancelled, undefined);
});

// ── R3 ───────────────────────────────────────────────────────
test('R3 ha a szinkron tranzakciója elbukik, az admin levelet kap, hogy szóljon a foglalóknak', async (t) => {
  const before = classDoc();
  const cases = [
    ['elmaradás', classDoc({ ...CANCELLED }), /Az órát lemondtad/],
    ['áthelyezés', classDoc({ date: MOVED_DATE, startTime: '19:00' }), /Az óra időpontja vagy helyszíne megváltozott/]
  ];
  for (const [name, after, what] of cases) {
    await t.test(name, async () => {
      const firestore = createFirestoreMock({
        'classes/class-1': after,
        'bookings/b-1': bookingDoc('u-1', before)
      });
      firestore.db.runTransaction = () => Promise.reject(new Error('10 ABORTED: too much contention'));
      const functions = loadFunctions({ db: firestore.db });

      const mail = await withMail(async () => {
        await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)));
      });

      assert.equal(mail.batches.length, 0);
      assert.equal(mail.singles.length, 1);
      const [email] = mail.singles;
      assert.equal(email.to, 'balance.szonja@gmail.com');
      assert.match(email.subject, /^Nem sikerült értesíteni a foglalókat: Talaj Pilates \(2999\. /);
      assert.match(email.html, /Nem sikerült értesíteni a foglalókat erről az óráról, kérlek, szólj nekik\./);
      assert.match(email.html, what);
      assert.match(email.html, /Talaj Pilates/);
      assert.doesNotMatch(email.html, FORBIDDEN_TEXT);
      assert.equal(firestore.writes.length, 0);
    });
  }

  await t.test('csendes szinkron hibája: csak napló, levél nincs', async () => {
    const after = classDoc({ title: 'Új cím' });
    const firestore = createFirestoreMock({ 'classes/class-1': after, 'bookings/b-1': bookingDoc('u-1', before) });
    firestore.db.runTransaction = () => Promise.reject(new Error('10 ABORTED'));
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)));
    });
    assert.equal(mail.calls.length, 0);
    assert.equal(mail.errors.length, 1);
  });

  await t.test('a második kör bukik el: akiket az első elért, levelet kapnak, az admin a hibáról is tud', async () => {
    const after = classDoc({ ...CANCELLED });
    const docs = { 'classes/class-1': after };
    for (let i = 0; i < 430; i += 1) docs[`bookings/b-${i}`] = bookingDoc(`u-${i}`, before);
    const firestore = createFirestoreMock(docs);
    const realRun = firestore.db.runTransaction.bind(firestore.db);
    let calls = 0;
    firestore.db.runTransaction = (callback) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('10 ABORTED')) : realRun(callback);
    };
    const functions = loadFunctions({ db: firestore.db });

    const mail = await withMail(async () => {
      await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)));
    });

    assert.equal(mail.batches.flat().length, 400);
    const subjects = mail.singles.map((email) => email.subject).sort();
    assert.equal(subjects.length, 2);
    assert.match(subjects[0], /^Nem sikerült értesíteni a foglalókat: /);
    assert.match(subjects[1], /^Óra lemondva: .*, 400 foglaló értesítve$/);
  });
});

// ── R4 ───────────────────────────────────────────────────────
test('R4 időben nem pótolható hiba: az admin nem kap ígéretet újrapróbára', async (t) => {
  await t.test('a következő hatásos reggeli söprés időpontja (budapesti 08:00, legalább 15 perc múlva)', () => {
    const { __test } = loadFunctions();
    const next = (iso) => __test.nextNoticeSweepAt(new Date(iso)).toISOString();
    assert.equal(next('2026-12-22T05:00:00.000Z'), '2026-12-22T07:00:00.000Z', 'télen 06:00-kor: ma 08:00');
    assert.equal(next('2026-12-22T06:50:00.000Z'), '2026-12-23T07:00:00.000Z', '07:50-kor a mai söprés még nem nyúl hozzá');
    assert.equal(next('2026-12-22T08:00:00.000Z'), '2026-12-23T07:00:00.000Z');
    assert.equal(next('2026-07-01T05:00:00.000Z'), '2026-07-01T06:00:00.000Z', 'nyáron 07:00-kor: ma 08:00');
    assert.equal(next('2026-07-01T22:30:00.000Z'), '2026-07-02T06:00:00.000Z', 'budapesti éjfél után');
    assert.equal(next('2026-03-28T20:00:00.000Z'), '2026-03-29T06:00:00.000Z', 'óraátállítás hajnalán');
  });

  await t.test('10 perc múlva kezdődő óra lemondása, a levél nem megy ki', async () => {
    const before = classDoc({ ...slotIn(10 * 60 * 1000) });
    const after = { ...before, ...CANCELLED };
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-1': bookingDoc('u-1', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    }, { failBatch: () => true });

    assert.equal(mail.singles.length, 1);
    const [adminMail] = mail.singles;
    assert.match(adminMail.subject, /, 0 foglaló értesítve, 1 értesítés sikertelen$/);
    assert.match(adminMail.html, /Ezeket a vendégeket a rendszer már nem tudja időben értesíteni, kérlek, szólj nekik\./);
    assert.match(adminMail.html, /Teszt u-1 \(u-1@example\.com\)/);
    assert.doesNotMatch(adminMail.html, /újra megpróbálja/);
    const booking = firestore.getData('bookings/b-1');
    assert.equal(booking.classCancelled, true);
    assert.equal(booking.noticePending, false, 'nem marad „függőben", mert nem lesz pótlás');
    assert.ok(booking.noticeFailedAt);
    assert.equal(booking.noticeSentAt, undefined);
  });
});

// ── R5 ───────────────────────────────────────────────────────
test('R5 gyors oda-vissza áthelyezés: a friss függő értesítést nem vonja össze, két levél megy', async (t) => {
  const d1 = classDoc();
  const d2 = classDoc({ startTime: '19:00' });

  await t.test('friss (2 percnél fiatalabb) függő értesítés mellé új értesítés készül a foglalás mostani értékeiből', async () => {
    const firestore = createFirestoreMock({
      'classes/class-1': d1,
      'bookings/b-1': bookingDoc('u-1', d2, {
        noticePending: true,
        freeCancelUntil: new TestTimestamp(Date.now() + 48 * HOUR),
        notice: { id: 'n-a', kind: 'moved', createdAt: minutesAgo(0.5), oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Stúdió' }
      })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(d2, d1));
    });

    assert.equal(mail.batches.length, 1);
    const [email] = mail.batches[0];
    assert.equal(email.subject, 'Új időpont: Talaj Pilates, 2999. június 30. 18:00');
    assert.match(email.html, /Korábbi időpont: <strong>2999\. június 30\. 19:00<\/strong>/);
    const booking = firestore.getData('bookings/b-1');
    assert.equal(booking.classStartTime, '18:00');
    assert.notEqual(booking.notice.id, 'n-a');
    assert.equal(booking.notice.oldStartTime, '19:00');
    assert.equal(booking.noticePending, false);
    assert.ok(booking.freeCancelUntil);
  });

  await t.test('az első levél még úton van, amikor az admin visszaállítja az időpontot', async () => {
    const firestore = createFirestoreMock({ 'classes/class-1': d2, 'bookings/b-1': bookingDoc('u-1', d1) });
    const functions = loadFunctions({ db: firestore.db });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let second;
    const mail = await withMail(async () => {
      const first = functions.notifyWaitlistOnSpotFreed(classUpdateEvent(d1, d2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await firestore.db.collection('classes').doc('class-1').update({ startTime: '18:00' });
      second = functions.notifyWaitlistOnSpotFreed(classUpdateEvent(d2, d1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await Promise.all([first, second]);
    }, { onBatch: async (body, n) => { if (n === 1) await gate; } });

    const subjects = mail.batches.flat().map((email) => email.subject).sort();
    assert.deepEqual(subjects, [
      'Új időpont: Talaj Pilates, 2999. június 30. 18:00',
      'Új időpont: Talaj Pilates, 2999. június 30. 19:00'
    ], 'a téves levél után jön a helyesbítő');
    const booking = firestore.getData('bookings/b-1');
    assert.equal(booking.classStartTime, '18:00');
    assert.equal(booking.noticePending, false);
    assert.equal(booking.notice.oldStartTime, '19:00');
  });
});

// ── R6 ───────────────────────────────────────────────────────
test('R6 múltbeli óra jövőbeli napra írása: a régi foglalások a saját napjukon maradnak, emlékeztetőt sem kapnak', async () => {
  const past = classDoc({ date: '2026-12-01' });
  const after = classDoc({ date: tomorrowString(), title: 'Talaj Pilates haladó' });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-old': bookingDoc('u-1', past, { reminderSent: true, attended: true }),
    'bookings/b-old-2': bookingDoc('u-3', past, { reminderSent: false }),
    // Aki az új időpontra már foglalt, az rendes foglaló.
    'bookings/b-new': bookingDoc('u-2', after)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(past, after));
  });
  assert.equal(mail.calls.length, 0);
  const old = firestore.getData('bookings/b-old');
  assert.equal(old.classDate, '2026-12-01');
  assert.equal(old.classStartTime, '18:00');
  assert.equal(old.classStartTimestamp.toDate().getTime(), startOf('2026-12-01', '18:00').getTime());
  assert.equal(old.reminderSent, true);
  assert.equal(old.attended, true);
  assert.equal(old.noticePending, undefined);

  const reminders = await withMail(async () => { await functions.sendDailyReminders(); });
  assert.deepEqual(reminders.singles.map((email) => email.to), ['u-2@example.com'], 'a régi résztvevő nem kap emlékeztetőt');
  assert.equal(firestore.getData('bookings/b-old').reminderSent, true);
  // A lezajlott alkalom foglalását a szinkron lezárja: az új napra sem kap emlékeztetőt.
  assert.equal(firestore.getData('bookings/b-old-2').reminderSent, true);
  assert.equal(firestore.getData('bookings/b-old-2').classDate, '2026-12-01');
});

// ── R7 ───────────────────────────────────────────────────────
test('R7 a reggeli pótlás csomagban küld, és a késve küldött áthelyezésnél újraszámolja a díjmentes határidőt', async () => {
  const moved = classDoc({ date: MOVED_DATE, startTime: '19:00' });
  const soon = classDoc({ ...slotIn(20 * HOUR) });
  const notice = (id) => ({ id, kind: 'moved', createdAt: minutesAgo(20 * 60), oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Stúdió' });
  const firestore = createFirestoreMock({
    // A díjmentes ablak a levél nélkül már 28 órája fogy.
    'bookings/b-far': bookingDoc('u-1', moved, {
      noticePending: true, freeCancelUntil: new TestTimestamp(Date.now() + 28 * HOUR), notice: notice('n-1')
    }),
    'bookings/b-soon': bookingDoc('u-2', soon, {
      noticePending: true, freeCancelUntil: new TestTimestamp(Date.now() + 5 * HOUR), notice: notice('n-2')
    })
  });
  const functions = loadFunctions({ db: firestore.db });
  const startedAt = Date.now();

  const mail = await withMail(async () => { await functions.sendDailyReminders(); });

  assert.equal(mail.singles.length, 0);
  assert.equal(mail.batches.length, 1);
  assert.equal(mail.batches[0].length, 2);

  const far = firestore.getData('bookings/b-far');
  const farUntil = far.freeCancelUntil.toDate().getTime();
  assert.ok(Math.abs(farUntil - (startedAt + 48 * HOUR)) < 60 * 1000, 'a levél kiküldésétől 48 óra');
  assert.equal(far.noticePending, false);
  assert.ok(far.noticeSentAt);
  const farMail = mail.batches[0].find((email) => email.to === 'u-1@example.com');
  assert.ok(farMail.html.includes(`<strong>${functions.__test.formatBudapestDateTime(new Date(farUntil))}-ig</strong> díjmentesen lemondhatod`));

  const near = firestore.getData('bookings/b-soon');
  assert.equal(near.freeCancelUntil.toDate().getTime(), startOf(soon.date, soon.startTime).getTime(), 'legfeljebb a kezdésig');
  const nearMail = mail.batches[0].find((email) => email.to === 'u-2@example.com');
  assert.match(nearMail.html, /<strong>az óra kezdetéig<\/strong> díjmentesen lemondhatod/);
});

// ── R8 ───────────────────────────────────────────────────────
test('R8 érvénytelen cím: a csomag 4xx hibája után címzettenként megy a levél, a hibás cím nem kerül az újrapróbálandók közé', async () => {
  const before = classDoc();
  const after = classDoc({ ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before),
    'bookings/b-bad': bookingDoc('u-2', before, { userEmail: 'rossz@cim@example', userName: 'Rossz Cím' }),
    'bookings/b-none': bookingDoc('u-3', before, { userEmail: '', userName: 'Cím Nélküli' }),
    'bookings/b-4': bookingDoc('u-4', before)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  }, {
    failBatch: () => 422,
    failSingle: (n, body) => (body.to === 'rossz@cim@example' ? 422 : false)
  });

  assert.equal(mail.batches.length, 1, '4xx után a csomagot nem próbálja újra');
  assert.equal(mail.batches[0].length, 3, 'cím nélkül nincs kinek küldeni');
  const guestMails = mail.singles.filter((email) => email.to !== 'balance.szonja@gmail.com');
  assert.deepEqual(guestMails.map((email) => email.to).sort(), ['rossz@cim@example', 'u-1@example.com', 'u-4@example.com']);

  for (const id of ['b-1', 'b-4']) {
    assert.equal(firestore.getData(`bookings/${id}`).noticePending, false);
    assert.ok(firestore.getData(`bookings/${id}`).noticeSentAt);
  }
  for (const id of ['b-bad', 'b-none']) {
    const booking = firestore.getData(`bookings/${id}`);
    assert.equal(booking.classCancelled, true);
    assert.equal(booking.noticePending, false, 'nincs mit újrapróbálni');
    assert.ok(booking.noticeFailedAt);
    assert.equal(booking.noticeSentAt, undefined);
  }

  const adminMail = mail.singles.find((email) => email.to === 'balance.szonja@gmail.com');
  assert.equal(adminMail.subject, 'Óra lemondva: Talaj Pilates (2999. június 30. 18:00), 2 foglaló értesítve, 2 értesítés sikertelen');
  assert.match(adminMail.html, /nincs érvényes e-mail-címük/);
  assert.match(adminMail.html, /Rossz Cím \(rossz@cim@example\)/);
  assert.match(adminMail.html, /Cím Nélküli \(nincs e-mail-cím\)/);
  assert.doesNotMatch(adminMail.html, /újra megpróbálja/);
  assert.doesNotMatch(JSON.stringify(mail.calls.map((call) => call.headers)), /Idempotency/i);
});

// ── R9 ───────────────────────────────────────────────────────
test('R9 függő áthelyezés mellé érkező lemondás: egy „Elmarad" levél megy, a díjmentes ablak megszűnik', async () => {
  const moved = classDoc({ startTime: '19:00' });
  const after = classDoc({ startTime: '19:00', ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', moved, {
      noticePending: true,
      freeCancelUntil: new TestTimestamp(Date.now() + 40 * HOUR),
      notice: { id: 'n-moved', kind: 'moved', createdAt: minutesAgo(30), oldDate: FUTURE_DATE, oldStartTime: '18:00', oldLocation: 'Stúdió' }
    })
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(moved, after));
    // A reggeli söprésnek már nincs dolga vele.
    await functions.sendDailyReminders();
  });

  assert.equal(mail.batches.length, 1);
  assert.deepEqual(mail.batches[0].map((email) => email.subject), ['Elmarad az óra: Talaj Pilates (2999. június 30. 19:00)']);
  const booking = firestore.getData('bookings/b-1');
  assert.equal(booking.classCancelled, true);
  assert.equal(booking.notice.kind, 'cancelled');
  assert.notEqual(booking.notice.id, 'n-moved');
  assert.equal(booking.noticePending, false);
  assert.equal('freeCancelUntil' in booking, false);
});

// ── R10 ──────────────────────────────────────────────────────
test('R10 száznál több címzett: százas csomagokban megy, mindenki egy levelet kap', async () => {
  const before = classDoc();
  const after = classDoc({ ...CANCELLED });
  const docs = { 'classes/class-1': after };
  for (let i = 0; i < 230; i += 1) docs[`bookings/b-${i}`] = bookingDoc(`u-${i}`, before);
  for (let i = 0; i < 25; i += 1) docs[`waitlist/class-1_w-${i}`] = waitlistDoc(`w-${i}`);
  const firestore = createFirestoreMock(docs);
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });

  assert.deepEqual(mail.batches.map((batch) => batch.length), [100, 100, 55]);
  const recipients = mail.batches.flat().map((email) => email.to);
  assert.equal(new Set(recipients).size, 255);
  assert.equal(mail.singles.length, 1);
  assert.match(mail.singles[0].subject, /, 230 foglaló értesítve$/);
  assert.match(mail.singles[0].html, /Várólistáról levéve: 25 fő\./);
  for (let i = 0; i < 230; i += 1) assert.equal(firestore.getData(`bookings/b-${i}`).noticePending, false);
});

// ── R11 ──────────────────────────────────────────────────────
test('R11 a levélküldés közben törölt foglalás: nincs hiba, a foglalás nem éled újra', async () => {
  const before = classDoc();
  const after = classDoc({ date: MOVED_DATE });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before),
    'bookings/b-2': bookingDoc('u-2', before)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after)));
  }, { onBatch: async () => { await firestore.db.collection('bookings').doc('b-1').delete(); } });

  assert.equal(mail.errors.length, 0);
  assert.equal(firestore.hasDocument('bookings/b-1'), false);
  assert.equal(firestore.getData('bookings/b-2').noticePending, false);
  assert.equal(mail.singles.length, 1);
  assert.match(mail.singles[0].subject, /, 2 foglaló értesítve$/);
});

// ── R12 ──────────────────────────────────────────────────────
test('R12 szövegek: helyszínváltozás fejléce, emlékeztető nyitott díjmentes ablakkal', async () => {
  const before = classDoc();
  const after = classDoc({ location: 'Nagyterem' });
  const firestore = createFirestoreMock({ 'classes/class-1': after, 'bookings/b-1': bookingDoc('u-1', before) });
  const functions = loadFunctions({ db: firestore.db });
  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  });
  assert.equal(mail.singles[0].subject, 'Óra helyszíne módosult: Talaj Pilates (2999. június 30. 18:00), 1 foglaló értesítve');
  assert.match(mail.singles[0].html, /<strong>Óra helyszíne módosult<\/strong>/);

  // Holnapra áthelyezett óra: az emlékeztető a nyitott díjmentes ablakot írja.
  const tomorrow = classDoc({ date: tomorrowString() });
  const reminderStore = createFirestoreMock({
    'classes/class-1': tomorrow,
    'bookings/b-open': bookingDoc('u-1', tomorrow, { freeCancelUntil: new TestTimestamp(Date.now() + 6 * HOUR) }),
    'bookings/b-plain': bookingDoc('u-2', tomorrow)
  });
  const reminders = await withMail(async () => { await loadFunctions({ db: reminderStore.db }).sendDailyReminders(); });
  const open = reminders.singles.find((email) => email.to === 'u-1@example.com');
  const plain = reminders.singles.find((email) => email.to === 'u-2@example.com');
  assert.doesNotMatch(open.html, /már lejárt/);
  assert.match(open.html, /még díjmentesen lemondhatod a Foglalásaim oldalon/);
  assert.match(plain.html, /már lejárt/);
});

// ── S1-S6: a második átnézés apró hibái ──────────────────────
const ADMIN_TO = 'balance.szonja@gmail.com';
const guestSingles = (mail) => mail.singles.filter((email) => email.to !== ADMIN_TO);

test('S1 lemondás: egy korábbi, lezajlott alkalom foglalása kimarad (nincs levél, nincs jelölés)', async () => {
  const future = classDoc();
  const after = classDoc({ ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-old': bookingDoc('u-old', classDoc({ date: '2026-12-01' }), { reminderSent: true, attended: true }),
    'bookings/b-new': bookingDoc('u-new', future)
  });
  const functions = loadFunctions({ db: firestore.db });

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(future, after));
  });

  assert.deepEqual(mail.batches.flat().map((email) => email.to), ['u-new@example.com']);
  const old = firestore.getData('bookings/b-old');
  assert.equal(old.classCancelled, undefined);
  assert.equal(old.classDate, '2026-12-01');
  assert.equal(old.noticePending, undefined);
  assert.equal(old.notice, undefined);
  assert.equal(old.attended, true);
  assert.equal(firestore.getData('bookings/b-new').classCancelled, true);
  const adminMail = mail.singles.find((email) => email.to === ADMIN_TO);
  assert.match(adminMail.subject, /, 1 foglaló értesítve$/);
  assert.doesNotMatch(adminMail.html, /u-old@example\.com/);
});

test('S2 élesítés előtt elcsúszott foglalás (elmúlt napot őriz, az óra jövőbeli)', async (t) => {
  const stale = classDoc({ date: '2026-12-01' });

  await t.test('csendes szinkronnál az órához igazodik, levél nélkül', async () => {
    const before = classDoc();
    const after = classDoc({ title: 'Talaj Pilates haladó' });
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-stale': bookingDoc('u-1', stale, { reminderSent: true })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    });
    assert.equal(mail.calls.length, 0);
    const booking = firestore.getData('bookings/b-stale');
    assert.equal(booking.classDate, FUTURE_DATE);
    assert.equal(booking.classStartTimestamp.toDate().getTime(), startOf(FUTURE_DATE, '18:00').getTime());
    assert.equal(booking.classTitle, 'Talaj Pilates haladó');
    assert.equal(booking.reminderSent, false, 'az új napra jár emlékeztető');
    assert.equal(booking.noticePending, undefined);
    assert.equal(booking.freeCancelUntil, undefined);
  });

  await t.test('szinkron nélkül is kap emlékeztetőt a holnapi órára', async () => {
    const tomorrow = classDoc({ date: tomorrowString() });
    const firestore = createFirestoreMock({
      'classes/class-1': tomorrow,
      'bookings/b-stale': bookingDoc('u-1', stale, { reminderSent: false })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => { await functions.sendDailyReminders(); });
    assert.deepEqual(mail.singles.map((email) => email.to), ['u-1@example.com']);
    assert.equal(firestore.getData('bookings/b-stale').reminderSent, true);
  });

  await t.test('ha az esemény maga helyezi át az órát, levelet kap, a korábbi időpont az esemény előtti', async () => {
    const before = classDoc();
    const after = classDoc({ date: MOVED_DATE, startTime: '19:00' });
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-stale': bookingDoc('u-1', stale),
      'bookings/b-fresh': bookingDoc('u-2', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    });
    assert.deepEqual(mail.batches.flat().map((email) => email.to).sort(), ['u-1@example.com', 'u-2@example.com']);
    const booking = firestore.getData('bookings/b-stale');
    assert.equal(booking.classDate, MOVED_DATE);
    assert.equal(booking.classStartTime, '19:00');
    assert.equal(booking.notice.oldDate, FUTURE_DATE);
    assert.equal(booking.notice.oldStartTime, '18:00');
    assert.equal(booking.noticePending, false);
    assert.ok(booking.noticeSentAt);
    assert.ok(booking.freeCancelUntil);
    const staleMail = mail.batches.flat().find((email) => email.to === 'u-1@example.com');
    assert.match(staleMail.html, /2999\. június 30\./);
    assert.doesNotMatch(staleMail.html, /2026\. december 1\./);
  });

  await t.test('lezajlott óra átírásánál a régi foglalás marad, és emlékeztetőt sem kap többé', async () => {
    const after = classDoc({ date: tomorrowString() });
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-old': bookingDoc('u-1', stale, { reminderSent: false })
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(stale, after));
      await functions.sendDailyReminders();
    });
    assert.equal(mail.calls.length, 0);
    assert.equal(firestore.getData('bookings/b-old').classDate, '2026-12-01');
    assert.equal(firestore.getData('bookings/b-old').reminderSent, true);
  });
});

test('S3 címzettenkénti tartalék: szünet a levelek között, 429-re egy újrapróba', async () => {
  const before = classDoc();
  const after = classDoc({ ...CANCELLED });
  const firestore = createFirestoreMock({
    'classes/class-1': after,
    'bookings/b-1': bookingDoc('u-1', before),
    'bookings/b-2': bookingDoc('u-2', before),
    'bookings/b-3': bookingDoc('u-3', before)
  });
  const functions = loadFunctions({ db: firestore.db });
  const attempts = {};

  const mail = await withMail(async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
  }, {
    failBatch: () => 422,
    failSingle: (n, body) => {
      attempts[body.to] = (attempts[body.to] || 0) + 1;
      if (body.to === 'u-2@example.com') return attempts[body.to] === 1 ? 429 : false; // másodikra átmegy
      if (body.to === 'u-3@example.com') return 429;                                    // másodikra sem
      return false;
    }
  });

  assert.deepEqual(attempts, { 'u-1@example.com': 1, 'u-2@example.com': 2, 'u-3@example.com': 2, [ADMIN_TO]: 1 });
  const singleCalls = mail.calls.filter((call) => call.url === SINGLE_URL);
  const gaps = singleCalls.slice(1).map((call, i) => call.at - singleCalls[i].at);
  // u-1, u-2 (429), u-2 újra, u-3 (429), u-3 újra, admin
  assert.equal(gaps.length, 5);
  assert.ok(gaps[0] >= 550, `szünet két címzett között: ${gaps[0]} ms`);
  assert.ok(gaps[1] >= 1400, `429 után várakozás: ${gaps[1]} ms`);
  assert.ok(gaps[2] >= 550, `szünet két címzett között: ${gaps[2]} ms`);
  assert.ok(gaps[3] >= 1400, `429 után várakozás: ${gaps[3]} ms`);
  assert.ok(gaps[4] >= 550, `az admin összesítő előtt is szünet: ${gaps[4]} ms`);

  for (const id of ['b-1', 'b-2']) {
    assert.equal(firestore.getData(`bookings/${id}`).noticePending, false);
    assert.ok(firestore.getData(`bookings/${id}`).noticeSentAt);
  }
  const third = firestore.getData('bookings/b-3');
  assert.equal(third.noticePending, true, 'a 429 nem érvénytelen cím: reggel pótolható');
  assert.equal(third.noticeFailedAt, undefined);
  const adminMail = mail.singles.find((email) => email.to === ADMIN_TO);
  assert.match(adminMail.subject, /, 2 foglaló értesítve, 1 értesítés sikertelen$/);
  assert.match(adminMail.html, /reggel 8 órakor újra megpróbálja/);
  assert.doesNotMatch(adminMail.html, /nincs érvényes e-mail-címük/);
});

test('S4 ha a csomag minden levele 4xx-et kap, az nem érvénytelen cím: függőben marad', async (t) => {
  const run = async (before) => {
    const after = { ...before, ...CANCELLED };
    const firestore = createFirestoreMock({
      'classes/class-1': after,
      'bookings/b-1': bookingDoc('u-1', before),
      'bookings/b-2': bookingDoc('u-2', before)
    });
    const functions = loadFunctions({ db: firestore.db });
    const mail = await withMail(async () => {
      await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
    }, { failBatch: () => 422, failSingle: (n, body) => (body.to === ADMIN_TO ? false : 422) });
    return { firestore, adminMail: mail.singles.find((email) => email.to === ADMIN_TO) };
  };

  await t.test('távoli óra: reggel pótlás', async () => {
    const { firestore, adminMail } = await run(classDoc());
    for (const id of ['b-1', 'b-2']) {
      assert.equal(firestore.getData(`bookings/${id}`).noticePending, true);
      assert.equal(firestore.getData(`bookings/${id}`).noticeFailedAt, undefined);
    }
    assert.match(adminMail.subject, /, 0 foglaló értesítve, 2 értesítés sikertelen$/);
    assert.match(adminMail.html, /reggel 8 órakor újra megpróbálja/);
    assert.doesNotMatch(adminMail.html, /nincs érvényes e-mail-címük/);
  });

  await t.test('közeli óra: „szólj nekik", a címet nem okolja', async () => {
    const { firestore, adminMail } = await run(classDoc({ ...slotIn(10 * 60 * 1000) }));
    for (const id of ['b-1', 'b-2']) {
      assert.equal(firestore.getData(`bookings/${id}`).noticePending, false);
      assert.ok(firestore.getData(`bookings/${id}`).noticeFailedAt);
    }
    assert.match(adminMail.html, /már nem tudja időben értesíteni, kérlek, szólj nekik\./);
    assert.doesNotMatch(adminMail.html, /nincs érvényes e-mail-címük/);
    assert.doesNotMatch(adminMail.html, /újra megpróbálja/);
  });
});

test('S5 a következő söprés naptári napot lép, nem 24 órát (óraátállítás éjszakája)', () => {
  const { __test } = loadFunctions();
  const next = (iso) => __test.nextNoticeSweepAt(new Date(iso)).toISOString();
  assert.equal(next('2026-03-28T22:30:00.000Z'), '2026-03-29T06:00:00.000Z', 'szombat 23:30: a vasárnapi 08:00');
  assert.equal(next('2026-03-28T23:30:00.000Z'), '2026-03-29T06:00:00.000Z');
  assert.equal(next('2026-03-29T05:50:00.000Z'), '2026-03-30T06:00:00.000Z', 'vasárnap 07:50: már a hétfői');
  assert.equal(next('2026-10-24T21:30:00.000Z'), '2026-10-25T07:00:00.000Z', 'őszi átállítás előestéje');
  assert.equal(next('2026-10-25T06:50:00.000Z'), '2026-10-26T07:00:00.000Z');
  assert.equal(next('2026-12-31T23:30:00.000Z'), '2027-01-01T07:00:00.000Z', 'évváltás');
});

test('S6 az emlékeztető „holnapja" budapesti nap, nem a szerver UTC napja', async () => {
  const firestore = createFirestoreMock({
    'classes/class-23': classDoc({ date: '2026-12-23' }),
    'classes/class-24': classDoc({ date: '2026-12-24' }),
    'bookings/b-23': bookingDoc('u-23', classDoc({ date: '2026-12-23' }), { classId: 'class-23' }),
    'bookings/b-24': bookingDoc('u-24', classDoc({ date: '2026-12-24' }), { classId: 'class-24' })
  });
  const { __test } = loadFunctions({ db: firestore.db });
  // 23:30 UTC = budapesti 00:30 másnap: a budapesti holnap december 24.
  const mail = await withMail(async () => { await __test.sendClassReminders(new Date('2026-12-22T23:30:00.000Z')); });
  assert.deepEqual(mail.singles.map((email) => email.to), ['u-24@example.com']);
  assert.equal(tomorrowString(Date.parse('2026-12-22T23:30:00.000Z')), '2026-12-24');
});
