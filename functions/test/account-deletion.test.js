'use strict';

// Fiók törlése (H1). A mock tranzakciója a valódi Admin SDK szabályát követi:
// írás után nincs olvasás. Valódi hálózati hívás nincs, a fetch mindenhol csere.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  TestTimestamp,
  createAuthMock,
  createFirestoreMock,
  loadFunctions
} = require('./helpers/load-functions');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// Egy óra a mostanihoz képest megadott távolságban (budapesti nap és kezdés).
function slotIn(offsetMs) {
  const at = new Date(Date.now() + offsetMs);
  at.setSeconds(0, 0);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(at);
  const get = (type) => parts.find((part) => part.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, startTime: `${get('hour')}:${get('minute')}`, at };
}

function classDoc(slot, overrides = {}) {
  return {
    title: 'Talaj Pilates',
    date: slot.date,
    startTime: slot.startTime,
    duration: 55,
    location: 'Stúdió',
    instructorName: 'Szonja',
    maxCapacity: 8,
    currentBookings: 3,
    ...overrides
  };
}

function bookingDoc(userId, classId, slot, overrides = {}) {
  return {
    userId,
    userName: `Teszt ${userId}`,
    userEmail: `${userId}@example.com`,
    classId,
    classTitle: 'Talaj Pilates',
    classDate: slot.date,
    classStartTime: slot.startTime,
    classDuration: 55,
    classLocation: 'Stúdió',
    instructorName: 'Szonja',
    classStartTimestamp: new TestTimestamp(slot.at),
    reminderSent: false,
    bookedAt: new TestTimestamp(Date.now() - 10 * DAY),
    ...overrides
  };
}

function userDoc(uid) {
  return { name: `Teszt ${uid}`, email: `${uid}@example.com`, role: 'user', createdAt: '2026-01-01T00:00:00.000Z' };
}

// A hívás tokenje: az auth_time (másodperc) alapból mostani, vagyis a vendég
// az imént erősítette meg magát. authAgeMs: ennyivel régebbi megerősítés.
function request(uid = 'u-1', { authAgeMs = 0, data = {}, token = {} } = {}) {
  const authTime = Math.floor((Date.now() - authAgeMs) / 1000);
  return { auth: { uid, token: { email_verified: true, email: `${uid}@example.com`, auth_time: authTime, ...token } }, data };
}

const MINUTE = 60 * 1000;

// Minden Resend hívást feljegyez, a naplót elnyeli.
async function withMail(run) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const calls = [];
  try {
    console.log = () => {};
    globalThis.fetch = async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ id: 'mail-1' }) };
    };
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
  return calls;
}

test('H1 a fióktörlés két foglalással is lefut, és mindkét óra létszámát csökkenti', async () => {
  const first = slotIn(5 * DAY);
  const second = slotIn(6 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'classes/c-1': classDoc(first, { currentBookings: 3 }),
    'classes/c-2': classDoc(second, { currentBookings: 1 }),
    'bookings/b-1': bookingDoc('u-1', 'c-1', first),
    'bookings/b-2': bookingDoc('u-1', 'c-2', second)
  });
  const functions = loadFunctions({ db: firestore.db });

  const result = await functions.deleteOwnAccountData(request('u-1'));

  assert.deepEqual(result, { deletedBookings: 2, deletedWaitlistEntries: 0, authDeleted: false });
  assert.equal(firestore.hasDocument('bookings/b-1'), false);
  assert.equal(firestore.hasDocument('bookings/b-2'), false);
  assert.equal(firestore.hasDocument('users/u-1'), false);
  assert.equal(firestore.getData('classes/c-1').currentBookings, 2);
  assert.equal(firestore.getData('classes/c-2').currentBookings, 0);
});

test('H1 a fióktörlés a vendég minden adatát törli, a többiekéhez nem nyúl', async () => {
  const future = slotIn(5 * DAY);
  const past = slotIn(-3 * DAY);
  const cancelledSlot = slotIn(4 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'users/u-1/passes/p-1': { totalSessions: 10, remainingSessions: 7, status: 'active' },
    'users/u-2': userDoc('u-2'),
    'users/u-2/passes/p-1': { totalSessions: 10, remainingSessions: 4, status: 'active' },
    'classes/c-future': classDoc(future, { currentBookings: 3, maxCapacity: 3 }),
    'classes/c-past': classDoc(past, { currentBookings: 2 }),
    'classes/c-cancelled': classDoc(cancelledSlot, { currentBookings: 1, archived: true, cancelledAt: new TestTimestamp(Date.now() - DAY) }),
    'classes/c-full': classDoc(slotIn(6 * DAY), { currentBookings: 1, maxCapacity: 1 }),
    'bookings/b-future': bookingDoc('u-1', 'c-future', future),
    'bookings/b-past': bookingDoc('u-1', 'c-past', past, { reminderSent: true }),
    'bookings/b-cancelled': bookingDoc('u-1', 'c-cancelled', cancelledSlot, { classCancelled: true }),
    'bookings/b-other-future': bookingDoc('u-2', 'c-future', future),
    'bookings/b-other-past': bookingDoc('u-2', 'c-past', past),
    'waitlist/c-full_u-1': { userId: 'u-1', classId: 'c-full', userEmail: 'u-1@example.com' },
    'waitlist/c-full_u-2': { userId: 'u-2', classId: 'c-full', userEmail: 'u-2@example.com' }
  });
  const functions = loadFunctions({ db: firestore.db });

  const result = await functions.deleteOwnAccountData(request('u-1'));

  assert.deepEqual(result, { deletedBookings: 3, deletedWaitlistEntries: 1, authDeleted: false });
  for (const path of ['users/u-1', 'users/u-1/passes/p-1', 'bookings/b-future', 'bookings/b-past', 'bookings/b-cancelled', 'waitlist/c-full_u-1']) {
    assert.equal(firestore.hasDocument(path), false, `törlődnie kell: ${path}`);
  }
  for (const path of ['users/u-2', 'users/u-2/passes/p-1', 'bookings/b-other-future', 'bookings/b-other-past', 'waitlist/c-full_u-2']) {
    assert.equal(firestore.hasDocument(path), true, `meg kell maradnia: ${path}`);
  }
  assert.equal(firestore.getData('classes/c-future').currentBookings, 2, 'jövőbeli óra: a hely felszabadul');
  assert.equal(firestore.getData('classes/c-past').currentBookings, 2, 'lezajlott óra létszáma nem változik');
  assert.equal(firestore.getData('classes/c-cancelled').currentBookings, 1, 'elmaradt óra létszáma nem változik');
  assert.equal(firestore.getData('classes/c-full').currentBookings, 1, 'a várólista törlése nem érinti a létszámot');
  const classUpdates = firestore.writes.filter((write) => write.operation === 'update').map((write) => write.ref.path);
  assert.deepEqual(classUpdates, ['classes/c-future'], 'csak a jövőbeli, élő foglalás órája kap írást');
});

test('H1 a fióktörlés foglalás nélkül is törli a profilt és a várólistát', async () => {
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'waitlist/c-1_u-1': { userId: 'u-1', classId: 'c-1' },
    'classes/c-1': classDoc(slotIn(5 * DAY), { currentBookings: 8 })
  });
  const functions = loadFunctions({ db: firestore.db });

  const result = await functions.deleteOwnAccountData(request('u-1'));

  assert.deepEqual(result, { deletedBookings: 0, deletedWaitlistEntries: 1, authDeleted: false });
  assert.equal(firestore.hasDocument('users/u-1'), false);
  assert.equal(firestore.hasDocument('waitlist/c-1_u-1'), false);
  assert.equal(firestore.getData('classes/c-1').currentBookings, 8);
});

test('H1 ugyanarra az órára eső több foglalás, hiányzó óra és nullás létszám sem akasztja meg', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'classes/c-1': classDoc(future, { currentBookings: 1 }),
    'bookings/b-1': bookingDoc('u-1', 'c-1', future),
    'bookings/b-2': bookingDoc('u-1', 'c-1', future),
    'bookings/b-orphan': bookingDoc('u-1', 'c-deleted', future),
    'bookings/b-no-class': bookingDoc('u-1', undefined, future)
  });
  const functions = loadFunctions({ db: firestore.db });

  const result = await functions.deleteOwnAccountData(request('u-1'));

  assert.equal(result.deletedBookings, 4);
  assert.equal(firestore.getData('classes/c-1').currentBookings, 0, 'a létszám nem megy nulla alá');
  assert.equal(firestore.hasDocument('classes/c-deleted'), false, 'törölt órát nem hoz létre újra');
  for (const id of ['b-1', 'b-2', 'b-orphan', 'b-no-class']) assert.equal(firestore.hasDocument(`bookings/${id}`), false);
  assert.equal(firestore.hasDocument('users/u-1'), false);
});

test('H1 az elmúlt napot őrző foglalás nem csökkenti az azóta jövőbe írt óra létszámát', async () => {
  const past = slotIn(-10 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    // Az admin a lezajlott órát új napra írta át: a régi résztvevő foglalása a saját napján maradt.
    'classes/c-reused': classDoc(slotIn(3 * DAY), { currentBookings: 4 }),
    'bookings/b-old': bookingDoc('u-1', 'c-reused', past, { reminderSent: true })
  });
  const functions = loadFunctions({ db: firestore.db });

  await functions.deleteOwnAccountData(request('u-1'));

  assert.equal(firestore.hasDocument('bookings/b-old'), false);
  assert.equal(firestore.getData('classes/c-reused').currentBookings, 4);
});

test('H1 nagyon sok foglalásnál több körben töröl, és a profil az utolsó körben megy', async () => {
  const past = slotIn(-30 * DAY);
  const future = slotIn(5 * DAY);
  const documents = {
    'users/u-1': userDoc('u-1'),
    'classes/c-past': classDoc(past, { currentBookings: 5 }),
    'classes/c-future': classDoc(future, { currentBookings: 2 }),
    'bookings/b-future': bookingDoc('u-1', 'c-future', future)
  };
  for (let i = 0; i < 950; i += 1) documents[`bookings/old-${i}`] = bookingDoc('u-1', 'c-past', past, { reminderSent: true });
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const realRun = firestore.db.runTransaction.bind(firestore.db);
  const perTransaction = [];
  firestore.db.runTransaction = async (callback) => {
    const before = firestore.writes.length;
    const profileBefore = firestore.hasDocument('users/u-1');
    const result = await realRun(callback);
    perTransaction.push({ writes: firestore.writes.length - before, profileBefore, profileAfter: firestore.hasDocument('users/u-1') });
    return result;
  };

  const result = await functions.deleteOwnAccountData(request('u-1'));

  assert.equal(result.deletedBookings, 951);
  assert.ok(perTransaction.length >= 3, 'több tranzakció kell');
  for (const round of perTransaction) assert.ok(round.writes <= 400, `egy körben legfeljebb 400 írás lehet, ez ${round.writes}`);
  assert.deepEqual(perTransaction.map((round) => round.profileAfter), [...perTransaction.slice(1).map(() => true), false], 'a profil csak az utolsó körben törlődik');
  assert.equal(firestore.getData('classes/c-future').currentBookings, 1);
  assert.equal(firestore.getData('classes/c-past').currentBookings, 5);
  assert.equal(firestore.hasDocument('users/u-1'), false);
});

test('H1 bejelentkezés nélkül a fióktörlés nem ír semmit', async () => {
  const firestore = createFirestoreMock({ 'users/u-1': userDoc('u-1') });
  const functions = loadFunctions({ db: firestore.db });

  await assert.rejects(() => functions.deleteOwnAccountData({ data: {} }), (error) => error.code === 'unauthenticated');
  assert.equal(firestore.writes.length, 0);
});

test('H1 lezajlott óra foglalásának törlésekor nem megy „lemondtad" levél, jövőbelinél változatlanul megy', async () => {
  const functions = loadFunctions();
  const past = slotIn(-3 * DAY);
  const future = slotIn(5 * DAY);

  const silent = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => bookingDoc('u-1', 'c-past', past) } });
  });
  assert.equal(silent.length, 0, 'lezajlott óráról sem a vendég, sem az admin nem kap levelet');

  const loud = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => bookingDoc('u-1', 'c-future', future) } });
  });
  assert.deepEqual(loud.map((call) => call.body.subject.split(':')[0]), ['Foglalás lemondva', 'Lemondás']);

  // Régi foglalás kezdési időpont nélkül: mint eddig, megy a levél.
  const legacy = await withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => ({ userEmail: 'u-1@example.com', userName: 'Teszt', classTitle: 'Pilates', classDate: '2999-06-30' }) } });
  });
  assert.equal(legacy.length, 2);
});

// ── Átnézés (1): régi foglalás kezdési időpont nélkül ─────────

// A mai nap budapesti idő szerint (ÉÉÉÉ-HH-NN).
function budapestDay(offsetMs = 0) {
  return slotIn(offsetMs).date;
}

test('régi, kezdési időpont nélküli foglalás törlésekor csak akkor megy levél, ha a napja még nem múlt el', async () => {
  const functions = loadFunctions();
  const legacy = (classDate) => ({ userEmail: 'u-1@example.com', userName: 'Teszt', classTitle: 'Pilates', classDate });
  const mails = (classDate) => withMail(async () => {
    await functions.onBookingDeleted({ data: { data: () => legacy(classDate) } });
  });

  assert.equal((await mails('2020-01-15')).length, 0, 'évekkel ezelőtti napról nem megy levél');
  assert.equal((await mails(budapestDay(-2 * DAY))).length, 0, 'tegnapelőtti napról nem megy levél');
  // Holnapi és későbbi napról megy a levél. A mai napot (ahol éjfél előtt egy
  // perccel már más a válasz) a következő teszt rögzített időponttal nézi.
  assert.equal((await mails(budapestDay(DAY))).length, 2);
  assert.equal((await mails(budapestDay(3 * DAY))).length, 2);
  // Értelmezhetetlen dátumnál marad a régi viselkedés.
  assert.equal((await mails('valamikor')).length, 2);
});

test('régi, kezdés nélküli foglalás a napja végéig (budapesti 23:59) nem számít lezajlottnak', () => {
  const { bookingClassHasStarted } = loadFunctions().__test;
  const started = (classDate, nowIso) => bookingClassHasStarted({ classDate }, new Date(nowIso));

  // Nyári időszámítás (UTC+2): a nap vége 21:59 UTC.
  assert.equal(started('2026-06-15', '2026-06-15T08:00:00Z'), false);
  assert.equal(started('2026-06-15', '2026-06-15T21:58:59Z'), false);
  assert.equal(started('2026-06-15', '2026-06-15T21:59:00Z'), true);
  assert.equal(started('2026-06-15', '2026-06-16T03:00:00Z'), true);
  // Téli időszámítás (UTC+1): a nap vége 22:59 UTC.
  assert.equal(started('2026-12-15', '2026-12-15T22:58:59Z'), false);
  assert.equal(started('2026-12-15', '2026-12-15T22:59:00Z'), true);
  // Holnapi nap, értelmezhetetlen nap, hiányzó nap.
  assert.equal(started('2026-06-16', '2026-06-15T21:59:00Z'), false);
  assert.equal(started('valamikor', '2026-06-15T21:59:00Z'), false);
  assert.equal(started(undefined, '2026-06-15T21:59:00Z'), false);
  // Ha van kezdési időpont, az dönt, nem a nap vége.
  assert.equal(bookingClassHasStarted({ classDate: '2026-06-15', classStartTime: '10:00' }, new Date('2026-06-15T08:00:01Z')), true);
  assert.equal(bookingClassHasStarted({ classDate: '2026-06-15', classStartTime: '10:00' }, new Date('2026-06-15T07:59:00Z')), false);
});

test('fióktörléskor a régi, elmúlt napot őrző, kezdés nélküli foglalás nem csökkenti az óra létszámát', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'classes/c-1': classDoc(future, { currentBookings: 3 }),
    'bookings/b-legacy': { userId: 'u-1', userEmail: 'u-1@example.com', classId: 'c-1', classTitle: 'Pilates', classDate: '2020-01-15' }
  });
  const functions = loadFunctions({ db: firestore.db });

  await functions.deleteOwnAccountData(request('u-1'));

  assert.equal(firestore.hasDocument('bookings/b-legacy'), false);
  assert.equal(firestore.getData('classes/c-1').currentBookings, 3);
});

// ── Átnézés (3): friss megerősítés és az Auth-fiók törlése ───

test('fióktörlés régi megerősítéssel (auth_time) nem indul el, és semmit nem töröl', async () => {
  const future = slotIn(5 * DAY);
  const seed = () => createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'classes/c-1': classDoc(future),
    'bookings/b-1': bookingDoc('u-1', 'c-1', future)
  });

  for (const [label, req] of [
    ['11 perces megerősítés', request('u-1', { authAgeMs: 11 * MINUTE, data: { deleteAuth: true } })],
    ['egynapos megerősítés', request('u-1', { authAgeMs: DAY })],
    ['hiányzó auth_time', request('u-1', { token: { auth_time: undefined } })],
    ['nem szám auth_time', request('u-1', { token: { auth_time: 'most' } })],
    ['jövőbeli auth_time', request('u-1', { authAgeMs: -30 * MINUTE })]
  ]) {
    const firestore = seed();
    const adminAuth = createAuthMock();
    const functions = loadFunctions({ db: firestore.db, adminAuth });
    await assert.rejects(
      () => functions.deleteOwnAccountData(req),
      (error) => error.code === 'failed-precondition' && /erősítsd meg/.test(error.message),
      label
    );
    assert.equal(firestore.writes.length, 0, label);
    assert.equal(firestore.hasDocument('users/u-1'), true, label);
    assert.deepEqual(adminAuth.deleted, [], label);
  }

  // A határon belül (9 perc) lefut.
  const firestore = seed();
  const functions = loadFunctions({ db: firestore.db });
  await functions.deleteOwnAccountData(request('u-1', { authAgeMs: 9 * MINUTE }));
  assert.equal(firestore.hasDocument('users/u-1'), false);
});

test('fióktörlés deleteAuth kéréssel az adatok után az Auth-fiókot is törli', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({
    'users/u-1': userDoc('u-1'),
    'users/u-2': userDoc('u-2'),
    'classes/c-1': classDoc(future),
    'bookings/b-1': bookingDoc('u-1', 'c-1', future)
  });
  const order = [];
  const adminAuth = createAuthMock({ users: ['u-1', 'u-2'] });
  const realDelete = adminAuth.deleteUser;
  adminAuth.deleteUser = async (uid) => {
    order.push(`auth:${uid}:profil-${firestore.hasDocument(`users/${uid}`) ? 'megvan' : 'törölve'}`);
    return realDelete(uid);
  };
  const functions = loadFunctions({ db: firestore.db, adminAuth });

  const result = await functions.deleteOwnAccountData(request('u-1', { data: { deleteAuth: true } }));

  assert.deepEqual(result, { deletedBookings: 1, deletedWaitlistEntries: 0, authDeleted: true });
  assert.deepEqual(order, ['auth:u-1:profil-törölve'], 'az Auth-fiók csak a profil törlése után megy');
  assert.deepEqual(adminAuth.deleted, ['u-1']);
  assert.equal(firestore.hasDocument('users/u-2'), true);
});

test('fióktörlés deleteAuth nélkül (régi oldal) az Auth-fiókhoz nem nyúl', async () => {
  const firestore = createFirestoreMock({ 'users/u-1': userDoc('u-1') });
  const adminAuth = createAuthMock({ users: ['u-1'] });
  const functions = loadFunctions({ db: firestore.db, adminAuth });

  for (const data of [{}, undefined, null, { deleteAuth: 'true' }, { deleteAuth: 1 }]) {
    const result = await functions.deleteOwnAccountData(request('u-1', { data }));
    assert.deepEqual(result, { deletedBookings: 0, deletedWaitlistEntries: 0, authDeleted: false });
  }
  assert.deepEqual(adminAuth.deleted, []);
  assert.equal(firestore.hasDocument('users/u-1'), false);
});

test('fióktörlés: már nem létező Auth-fiók nem hiba, más Auth-hiba után az adatok törölve maradnak', async () => {
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    // Ismételt hívás: az Auth-fiók már nincs meg (auth/user-not-found).
    const gone = createFirestoreMock({ 'users/u-1': userDoc('u-1') });
    const goneFunctions = loadFunctions({ db: gone.db, adminAuth: createAuthMock({ users: [] }) });
    const first = await goneFunctions.deleteOwnAccountData(request('u-1', { data: { deleteAuth: true } }));
    assert.equal(first.authDeleted, true);
    assert.equal(errors.length, 0);

    // Az Auth szolgáltatás hibázik: a válasz jelzi, a kliens maga törölheti a fiókot.
    const failing = createFirestoreMock({ 'users/u-1': userDoc('u-1') });
    const failingAuth = { deleteUser: async () => { throw Object.assign(new Error('auth backend down'), { code: 'auth/internal-error' }); } };
    const failingFunctions = loadFunctions({ db: failing.db, adminAuth: failingAuth });
    const second = await failingFunctions.deleteOwnAccountData(request('u-1', { data: { deleteAuth: true } }));
    assert.equal(second.authDeleted, false);
    assert.equal(failing.hasDocument('users/u-1'), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /deleteOwnAccountData/);
  } finally {
    console.error = originalError;
  }
});

// ── Átnézés (5): a mock a valódi SDK-hoz hasonlóan szigorú ───

test('a Firestore mock úgy hibázik, mint a valódi Admin SDK', async () => {
  const firestore = createFirestoreMock({ 'classes/c-1': { currentBookings: 1 } });
  const { db } = firestore;

  await assert.rejects(
    () => db.runTransaction((transaction) => transaction.getAll()),
    /Function "Transaction\.getAll\(\)" requires at least 1 argument\./
  );

  // Nem létező dokumentum update-je: NOT_FOUND, és a tranzakció többi írása sem marad meg.
  await assert.rejects(
    () => db.runTransaction(async (transaction) => {
      transaction.update(db.collection('classes').doc('c-1'), { currentBookings: 0 });
      transaction.update(db.collection('classes').doc('nincs'), { currentBookings: 0 });
    }),
    (error) => error.code === 5 && /NOT_FOUND/.test(error.message)
  );
  assert.equal(firestore.getData('classes/c-1').currentBookings, 1);
  assert.equal(firestore.writes.length, 0);
  await assert.rejects(() => db.collection('classes').doc('nincs').update({ a: 1 }), /NOT_FOUND/);

  // Ugyanabban a tranzakcióban létrehozott dokumentum módosítható, törölt nem.
  await db.runTransaction(async (transaction) => {
    transaction.set(db.collection('classes').doc('c-2'), { currentBookings: 0 });
    transaction.update(db.collection('classes').doc('c-2'), { currentBookings: 1 });
  });
  assert.equal(firestore.getData('classes/c-2').currentBookings, 1);
  await assert.rejects(
    () => db.runTransaction(async (transaction) => {
      transaction.delete(db.collection('classes').doc('c-2'));
      transaction.update(db.collection('classes').doc('c-2'), { currentBookings: 5 });
    }),
    /NOT_FOUND/
  );
  assert.equal(firestore.getData('classes/c-2').currentBookings, 1);

  // Írás után olvasni tranzakcióban nem lehet.
  await assert.rejects(
    () => db.runTransaction(async (transaction) => {
      transaction.delete(db.collection('classes').doc('c-1'));
      await transaction.get(db.collection('classes').doc('c-2'));
    }),
    /all reads to be executed before all writes/
  );
  assert.equal(firestore.hasDocument('classes/c-1'), true);
});

// ── 3. kör: a createBooking nem hoz létre profilt elfogadás nélkül ──

function bookingRequest(uid, { identities, name = 'Google Vendég' } = {}) {
  return {
    auth: { uid, token: { email_verified: true, email: `${uid}@example.com`, name, firebase: identities ? { identities, sign_in_provider: Object.keys(identities)[0] } : undefined } },
    data: { classId: 'c-1' }
  };
}

test('createBooking: csak Google-fiókos vendég profil nélkül nem kap profilt és nem foglalhat', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({ 'classes/c-1': classDoc(future, { currentBookings: 3 }) });
  const adminAuth = createAuthMock({ providers: { 'g-1': ['google.com'] } });
  const functions = loadFunctions({ db: firestore.db, adminAuth });

  await assert.rejects(
    () => functions.createBooking(bookingRequest('g-1', { identities: { 'google.com': ['123'], email: ['g-1@example.com'] } })),
    (error) => error.code === 'failed-precondition'
      && error.details?.reason === 'terms-required'
      && /Házirendet és az Adatvédelmi tájékoztatót/.test(error.message)
  );
  assert.equal(firestore.writes.length, 0, 'sem profil, sem foglalás nem jön létre');
  assert.equal(firestore.hasDocument('users/g-1'), false);
  assert.equal(firestore.getData('classes/c-1').currentBookings, 3);
  assert.deepEqual(adminAuth.lookups, ['g-1']);
});

test('createBooking: jelszavas vendégnél és jelszót is beállított Google-vendégnél marad a profil pótlása', async () => {
  const future = slotIn(5 * DAY);
  const cases = [
    // Jelszavas fiók: a tokenben nincs google.com, az Auth-fiókot nem is kérdezi le.
    { uid: 'p-1', identities: { email: ['p-1@example.com'] }, providers: {}, lookups: [] },
    // Régi token firebase mező nélkül: marad a pótlás.
    { uid: 'p-2', identities: undefined, providers: {}, lookups: [] },
    // Google-fiók, amelyhez jelszó is tartozik (a regisztrációnál elfogadta).
    { uid: 'gp-1', identities: { 'google.com': ['456'], email: ['gp-1@example.com'] }, providers: { 'gp-1': ['google.com', 'password'] }, lookups: ['gp-1'] }
  ];
  for (const { uid, identities, providers, lookups } of cases) {
    const firestore = createFirestoreMock({ 'classes/c-1': classDoc(future, { currentBookings: 3 }) });
    const adminAuth = createAuthMock({ providers });
    const functions = loadFunctions({ db: firestore.db, adminAuth });

    const result = await functions.createBooking(bookingRequest(uid, { identities }));

    assert.equal(typeof result.bookingId, 'string', uid);
    assert.equal(firestore.getData(`users/${uid}`).role, 'user', uid);
    assert.equal(firestore.getData('classes/c-1').currentBookings, 4, uid);
    assert.deepEqual(adminAuth.lookups, lookups, uid);
  }
});

test('createBooking: meglévő profillal a Google-vendég foglalása változatlan, Auth-lekérdezés nélkül', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({
    'users/g-1': userDoc('g-1'),
    'classes/c-1': classDoc(future, { currentBookings: 3 })
  });
  const adminAuth = createAuthMock({ providers: { 'g-1': ['google.com'] } });
  const functions = loadFunctions({ db: firestore.db, adminAuth });

  const result = await functions.createBooking(bookingRequest('g-1', { identities: { 'google.com': ['123'], email: ['g-1@example.com'] } }));

  assert.equal(firestore.getData(`bookings/${result.bookingId}`).userName, 'Teszt g-1');
  assert.equal(firestore.getData('classes/c-1').currentBookings, 4);
  assert.deepEqual(adminAuth.lookups, []);
});

test('createBooking: ha a szolgáltatók nem kérdezhetők le, nem jön létre profil és foglalás', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({ 'classes/c-1': classDoc(future, { currentBookings: 3 }) });
  const adminAuth = { getUser: async () => { throw Object.assign(new Error('auth backend down'), { code: 'auth/internal-error' }); } };
  const functions = loadFunctions({ db: firestore.db, adminAuth });
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await assert.rejects(
      () => functions.createBooking(bookingRequest('g-1', { identities: { 'google.com': ['123'] } })),
      (error) => error.code === 'unavailable' && error.details?.reason !== 'terms-required'
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(firestore.writes.length, 0);
  assert.equal(errors.length, 1);
});
