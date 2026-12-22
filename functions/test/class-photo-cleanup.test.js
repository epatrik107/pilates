'use strict';

// Egyszeri takarítás: a régi órák instructorPhoto mezőjének törlése a
// sendBirthdayEmails végén. A mock a valódi Admin SDK szabályait követi
// (köteg: mindent vagy semmit, nem létező dokumentum update-je hibázik).
// Valódi hálózati hívás nincs, a fetch mindenhol csere.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DELETE_FIELD,
  SERVER_TIMESTAMP,
  TestTimestamp,
  createFirestoreMock,
  loadFunctions
} = require('./helpers/load-functions');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MARKER = 'maintenance/classPhotoCleanup';
// Egy valódi fotó kb. 35 KB adat-URL. A tartalma soha nem kerülhet a naplóba.
const PHOTO = `data:image/jpeg;base64,${'QUJD'.repeat(9000)}`;
const CLEANUP_LOG = /class photo cleanup/i;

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
    description: 'Leírás',
    maxCapacity: 8,
    currentBookings: 3,
    createdAt: new TestTimestamp(Date.now() - 100 * DAY),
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
    ...overrides
  };
}

function waitlistDoc(userId, classId, slot) {
  return {
    userId,
    userName: `Váró ${userId}`,
    userEmail: `${userId}@example.com`,
    classId,
    classTitle: 'Talaj Pilates',
    classDate: slot.date,
    addedAt: new TestTimestamp(Date.now() - DAY)
  };
}

function birthdayUser(monthDay, overrides = {}) {
  return {
    name: 'Teszt Elek',
    email: 'elek@example.com',
    role: 'user',
    createdAt: '2026-01-01T00:00:00.000Z',
    birthdayDate: `1990-${monthDay}`,
    birthdayMonthDay: monthDay,
    ...overrides
  };
}

function todayMonthDay() {
  const { __test } = loadFunctions();
  return __test.birthdayMonthDaysFor(new Date())[0];
}

// Minden Resend hívást és naplósort feljegyez. A fetch alapból sikeres.
async function capture(run, { fetchImpl } = {}) {
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  const seen = { sent: [], logs: [], warnings: [], errors: [] };
  const join = (args) => args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');
  try {
    console.log = (...args) => seen.logs.push(join(args));
    console.warn = (...args) => seen.warnings.push(join(args));
    console.error = (...args) => seen.errors.push(join(args));
    globalThis.fetch = async (url, options) => {
      seen.sent.push({ url, body: JSON.parse(options.body) });
      if (fetchImpl) return fetchImpl(url, options);
      return { ok: true, status: 200, json: async () => ({ id: 'mail-1' }) };
    };
    await run(seen);
  } finally {
    globalThis.fetch = original.fetch;
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
  seen.all = [...seen.logs, ...seen.warnings, ...seen.errors];
  seen.cleanupLines = seen.all.filter((line) => CLEANUP_LOG.test(line));
  return seen;
}

function assertNoPrivateData(seen) {
  for (const line of seen.cleanupLines) {
    assert.ok(!line.includes('data:image'), 'fotótartalom nem kerülhet a naplóba');
    assert.ok(!line.includes('QUJD'), 'fotótartalom nem kerülhet a naplóba');
    assert.ok(!line.includes('@'), 'email cím nem kerülhet a takarítás naplósorába');
    assert.ok(line.length < 400, 'a takarítás naplósora rövid összefoglaló');
  }
}

const hasPhotoField = (data) => Object.hasOwn(data || {}, 'instructorPhoto');

function classPaths(dump) {
  return Object.keys(dump).filter((key) => key.startsWith('classes/'));
}

function withoutPhoto(data) {
  const { instructorPhoto, ...rest } = data;
  return rest;
}

// Mély másolat a prototípus megtartásával (TestTimestamp). Élesben a trigger
// eseményének két oldala külön dekódolt példány: a tesztben se osszanak meg
// objektumot, különben egy azonosság szerinti összehasonlítás hibája rejtve maradna.
function deepCopy(value) {
  if (Array.isArray(value)) return value.map(deepCopy);
  if (value && typeof value === 'object') {
    const copy = Object.create(Object.getPrototypeOf(value));
    for (const [key, inner] of Object.entries(value)) copy[key] = deepCopy(inner);
    return copy;
  }
  return value;
}

// A takarítás utáni állapot: minden óra a fotó nélkül, minden más változatlan.
function assertOnlyPhotosRemoved(before, after, { marker = true } = {}) {
  const expected = {};
  for (const [key, value] of Object.entries(before)) {
    expected[key] = key.startsWith('classes/') ? withoutPhoto(value) : value;
  }
  const actual = { ...after };
  if (marker) {
    assert.ok(Object.hasOwn(actual, MARKER), 'a jelző elkészült');
    delete actual[MARKER];
  }
  assert.deepEqual(actual, expected);
}

// A köteg commitjának n-edik hívása hibázik (1-től számolva). Visszaadja a visszaállítót.
function failCommits(firestore, shouldFail) {
  const realBatch = firestore.db.batch;
  let commits = 0;
  firestore.db.batch = () => {
    const batch = realBatch.call(firestore.db);
    const realCommit = batch.commit.bind(batch);
    batch.commit = async () => {
      commits += 1;
      if (shouldFail(commits)) throw new Error('14 UNAVAILABLE: test commit failure');
      return realCommit();
    };
    return batch;
  };
  return () => { firestore.db.batch = realBatch; };
}

// Egy kollekció lekérdezéseinek get() hívása elé kampót tesz (a lánc minden elemén).
function interceptQueries(firestore, collectionName, beforeGet) {
  const realCollection = firestore.db.collection;
  const chain = ['where', 'limit', 'orderBy', 'startAfter', 'select'];
  let gets = 0;
  const wrap = (query) => new Proxy(query, {
    get(target, prop) {
      if (prop === 'get') {
        return async () => {
          gets += 1;
          await beforeGet(gets);
          return target.get();
        };
      }
      if (chain.includes(prop)) return (...args) => wrap(target[prop](...args));
      return target[prop];
    }
  });
  firestore.db.collection = (name) => {
    const ref = realCollection.call(firestore.db, name);
    return name === collectionName ? wrap(ref) : ref;
  };
  return () => { firestore.db.collection = realCollection; };
}

// A jelző dokumentum get() vagy set() hívását cseréli.
function interceptMarker(firestore, { get, set }) {
  const realCollection = firestore.db.collection;
  firestore.db.collection = (name) => {
    const collection = realCollection.call(firestore.db, name);
    if (name !== 'maintenance') return collection;
    const realDoc = collection.doc;
    collection.doc = (id) => {
      const ref = realDoc(id);
      if (get) ref.get = get;
      if (set) ref.set = set;
      return ref;
    };
    return collection;
  };
  return () => { firestore.db.collection = realCollection; };
}

// Vegyes órák: fotóval és anélkül, régi, jövőbeli, betelt, lemondott, archivált.
function mixedStore() {
  const future = slotIn(5 * DAY);
  const soon = slotIn(3 * HOUR);
  const past = slotIn(-30 * DAY);
  return {
    'classes/future-photo': classDoc(future, { instructorPhoto: PHOTO }),
    'classes/future-plain': classDoc(future),
    'classes/future-full-photo': classDoc(future, { instructorPhoto: PHOTO, maxCapacity: 2, currentBookings: 2 }),
    'classes/soon-full-photo': classDoc(soon, { instructorPhoto: PHOTO, maxCapacity: 1, currentBookings: 1 }),
    'classes/past-photo': classDoc(past, { instructorPhoto: PHOTO }),
    'classes/past-plain': classDoc(past),
    'classes/past-full-photo': classDoc(past, { instructorPhoto: PHOTO, maxCapacity: 3, currentBookings: 3 }),
    'classes/cancelled-future-photo': classDoc(future, {
      instructorPhoto: PHOTO, archived: true, cancelledAt: new TestTimestamp(Date.now() - DAY)
    }),
    'classes/cancelled-past-photo': classDoc(past, {
      instructorPhoto: PHOTO, archived: true, cancelledAt: new TestTimestamp(Date.now() - 40 * DAY)
    }),
    'classes/archived-past-photo': classDoc(past, { instructorPhoto: PHOTO, archived: true }),
    'classes/archived-future-plain': classDoc(future, { archived: true }),
    // A mező létezik, csak üres: ez is törlendő.
    'classes/empty-string-photo': classDoc(past, { instructorPhoto: '' }),
    'classes/null-photo': classDoc(future, { instructorPhoto: null }),
    // Hiányos, régi óra (nincs kezdés): a takarítás ezen sem akad el.
    'classes/no-start-photo': { title: 'Régi óra', date: past.date, instructorPhoto: PHOTO },
    'bookings/b-1': bookingDoc('u-1', 'future-full-photo', future),
    'bookings/b-2': bookingDoc('u-2', 'future-full-photo', future),
    'bookings/b-3': bookingDoc('u-3', 'soon-full-photo', soon),
    'bookings/b-4': bookingDoc('u-4', 'cancelled-future-photo', future, { classCancelled: true }),
    'bookings/b-5': bookingDoc('u-5', 'past-full-photo', past, { reminderSent: true }),
    'waitlist/future-full-photo_w-1': waitlistDoc('w-1', 'future-full-photo', future),
    'waitlist/future-full-photo_w-2': waitlistDoc('w-2', 'future-full-photo', future),
    'waitlist/soon-full-photo_w-3': waitlistDoc('w-3', 'soon-full-photo', soon),
    'users/u-1': { name: 'Teszt u-1', email: 'u-1@example.com', role: 'user', createdAt: '2026-01-01T00:00:00.000Z' },
    'settings/studio': { instructorPhoto: PHOTO, instructorName: 'Szonja' }
  };
}

const MIXED_WITH_PHOTO = [
  'classes/archived-past-photo',
  'classes/cancelled-future-photo',
  'classes/cancelled-past-photo',
  'classes/empty-string-photo',
  'classes/future-full-photo',
  'classes/future-photo',
  'classes/no-start-photo',
  'classes/null-photo',
  'classes/past-full-photo',
  'classes/past-photo',
  'classes/soon-full-photo'
];

// Az onUpdate trigger eseménye, ahogy a Firestore küldi.
function updateEvent(classId, before, after) {
  return { data: { before: { data: () => before }, after: { data: () => after } }, params: { classId } };
}

// ─────────────────────────────────────────────────────────────
//  A takarítás működése
// ─────────────────────────────────────────────────────────────

test('vegyes órák: csak az instructorPhoto mező tűnik el, más semmi nem változik', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); });

  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.ok(classPaths(after).every((key) => !hasPhotoField(after[key])), 'egy óra sem hordozza a mezőt');
  assert.equal(after['settings/studio'].instructorPhoto, PHOTO, 'a stúdió beállításában a fotó megmarad');

  // Pontosan a mezőt hordozó órák kaptak írást, és az írás csak a mező törlése.
  const classWrites = firestore.writes.filter((write) => write.ref.collectionName === 'classes');
  assert.deepEqual(classWrites.map((write) => write.ref.path).sort(), MIXED_WITH_PHOTO);
  for (const write of classWrites) {
    assert.equal(write.operation, 'update');
    assert.deepEqual(Object.keys(write.data), ['instructorPhoto']);
    assert.equal(write.data.instructorPhoto, DELETE_FIELD);
  }
  const otherWrites = firestore.writes.filter((write) => write.ref.collectionName !== 'classes');
  assert.deepEqual(otherWrites.map((write) => `${write.operation} ${write.ref.path}`), [`set ${MARKER}`]);
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: MIXED_WITH_PHOTO.length, scanned: 14 });

  assert.equal(seen.sent.length, 0, 'levél nem megy ki');
  assert.deepEqual(seen.errors, []);
  assert.equal(seen.cleanupLines.length, 1, 'egyetlen összefoglaló sor');
  assert.match(seen.cleanupLines[0], /11 of 14 class\(es\)/);
  assertNoPrivateData(seen);
});

test('ha egy órán sincs fotó, nincs írás az órákra, csak a jelző készül el', async () => {
  const future = slotIn(5 * DAY);
  const firestore = createFirestoreMock({
    'classes/a': classDoc(future),
    'classes/b': classDoc(slotIn(-5 * DAY)),
    'classes/c': classDoc(future, { archived: true })
  });
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); });

  assertOnlyPhotosRemoved(before, firestore.dump());
  assert.deepEqual(firestore.batches, [], 'üres köteg nem megy el');
  assert.deepEqual(firestore.writes.map((write) => `${write.operation} ${write.ref.path}`), [`set ${MARKER}`]);
  assert.deepEqual(firestore.getData(MARKER), { doneAt: SERVER_TIMESTAMP, cleaned: 0, scanned: 3 });
  assert.equal(seen.cleanupLines.length, 1);
  assert.deepEqual(seen.errors, []);
});

test('ha egyetlen óra sincs, a jelző akkor is elkészül', async () => {
  const firestore = createFirestoreMock();
  const functions = loadFunctions({ db: firestore.db });

  await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.deepEqual(firestore.batches, []);
  assert.deepEqual(firestore.getData(MARKER), { doneAt: SERVER_TIMESTAMP, cleaned: 0, scanned: 0 });
});

test('ha minden órán van fotó, mindegyikről lekerül', async () => {
  const documents = {};
  for (let i = 0; i < 30; i += 1) {
    documents[`classes/c-${i}`] = classDoc(slotIn((i - 15) * DAY), { instructorPhoto: PHOTO });
  }
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  await capture(async () => { await functions.sendBirthdayEmails(); });

  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.ok(classPaths(after).every((key) => !hasPhotoField(after[key])));
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: 30, scanned: 30 });
});

test('400-nál több óra: több köteg, kötegenként legfeljebb 400 írás, egy óra sem marad ki', async () => {
  const documents = {};
  let withPhoto = 0;
  // Az azonosítók nem a beszúrás sorrendjében rendezettek: a lapozásnak ettől függetlenül teljesnek kell lennie.
  for (let i = 0; i < 950; i += 1) {
    const id = `c-${(i * 7919) % 1000}`;
    const hasPhoto = i % 19 !== 0;
    if (hasPhoto) withPhoto += 1;
    documents[`classes/${id}`] = classDoc(slotIn((i % 60 - 30) * DAY), hasPhoto ? { instructorPhoto: PHOTO } : {});
  }
  assert.equal(Object.keys(documents).length, 950);
  assert.ok(withPhoto > 800);
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); });

  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.ok(classPaths(after).every((key) => !hasPhotoField(after[key])), 'egy óra sem maradt ki');
  assert.ok(firestore.batches.length >= 3, `több köteg ment (${firestore.batches.length})`);
  assert.ok(firestore.batches.every((size) => size >= 1 && size <= 400), 'kötegenként legfeljebb 400 írás');
  assert.equal(firestore.batches.reduce((sum, size) => sum + size, 0), withPhoto);
  // Minden fotós óra pontosan egy írást kapott.
  const written = firestore.writes.filter((write) => write.ref.collectionName === 'classes').map((write) => write.ref.path);
  assert.equal(written.length, withPhoto);
  assert.equal(new Set(written).size, withPhoto);
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: withPhoto, scanned: 950 });
  // Minden órát pontosan egyszer olvasott (plusz a jelző egy olvasása).
  const classReads = firestore.reads.filter((read) => read.collectionName === 'classes');
  assert.equal(classReads.reduce((sum, read) => sum + read.size, 0), 950);
  assert.equal(seen.cleanupLines.length, 1);
  assert.deepEqual(seen.errors, []);
});

test('a lekérdezés csak az instructorPhoto mezőt kéri le, az óra többi adatát nem', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });
  const projections = [];
  const realCollection = firestore.db.collection;
  firestore.db.collection = (name) => {
    const ref = realCollection.call(firestore.db, name);
    if (name !== 'classes') return ref;
    const realSelect = ref.select;
    for (const method of ['orderBy', 'limit', 'startAfter', 'where', 'get']) {
      ref[method] = () => { throw new Error(`a takarítás select() előtt nem hívhat mást: ${method}`); };
    }
    ref.select = (...fields) => { projections.push(fields); return realSelect.apply(ref, fields); };
    return ref;
  };

  await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.ok(projections.length >= 1);
  assert.ok(projections.every((fields) => fields.length === 1 && fields[0] === 'instructorPhoto'));
  assert.ok(firestore.hasDocument(MARKER));
});

// ─────────────────────────────────────────────────────────────
//  A jelző után
// ─────────────────────────────────────────────────────────────

test('a jelző megléte esetén a takarítás egyetlen dokumentumolvasás, nulla írással', async () => {
  const documents = mixedStore();
  documents[MARKER] = { doneAt: new TestTimestamp(Date.now() - DAY), cleaned: 400, scanned: 520 };
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.deepEqual(firestore.dump(), before, 'semmi nem változik (a megmaradt fotókhoz sem nyúl)');
  assert.deepEqual(firestore.writes, []);
  assert.deepEqual(firestore.batches, []);
  // A születésnapi rész a users kollekciót kérdezi le, a takarítás csak a jelzőt olvassa.
  const cleanupReads = firestore.reads.filter((read) => read.collectionName !== 'users');
  assert.deepEqual(cleanupReads, [{ type: 'doc', path: MARKER }]);
  assert.equal(seen.cleanupLines.length, 0, 'a kész takarítás naponta nem naplóz');
  assert.deepEqual(seen.errors, []);
});

test('a második nap már csak a jelzőt olvassa', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });

  await capture(async () => { await functions.sendBirthdayEmails(); });
  const afterFirst = firestore.dump();
  const readsAfterFirst = firestore.reads.length;
  const writesAfterFirst = firestore.writes.length;

  await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.deepEqual(firestore.dump(), afterFirst);
  assert.equal(firestore.writes.length, writesAfterFirst);
  const secondRunReads = firestore.reads.slice(readsAfterFirst).filter((read) => read.collectionName !== 'users');
  assert.deepEqual(secondRunReads, [{ type: 'doc', path: MARKER }]);
});

// ─────────────────────────────────────────────────────────────
//  Hibák és folytatás
// ─────────────────────────────────────────────────────────────

test('hiba egy köteg közben: nincs jelző, a következő futás folytatja és befejezi', async () => {
  const documents = {};
  for (let i = 0; i < 450; i += 1) {
    documents[`classes/c-${String(i).padStart(4, '0')}`] = classDoc(slotIn((i % 40 - 20) * DAY), { instructorPhoto: PHOTO });
  }
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();
  const restore = failCommits(firestore, (commit) => commit === 2);

  const first = await capture(async () => { await assert.doesNotReject(() => functions.sendBirthdayEmails()); });

  assert.equal(firestore.hasDocument(MARKER), false, 'hibás futás után nincs jelző');
  assert.equal(firestore.batches.length, 1, 'az első köteg megmaradt, a második nem');
  const cleanedFirst = firestore.batches[0];
  const stillWithPhoto = classPaths(firestore.dump()).filter((key) => hasPhotoField(firestore.getData(key)));
  assert.equal(stillWithPhoto.length, 450 - cleanedFirst);
  assert.ok(stillWithPhoto.length > 0);
  assert.equal(first.errors.length, 1);
  assert.match(first.errors[0], /Class photo cleanup failed/);
  assert.match(first.errors[0], /continues on the next run/);
  assert.equal(first.cleanupLines.length, 1);
  assertNoPrivateData(first);

  restore();
  const second = await capture(async () => { await functions.sendBirthdayEmails(); });

  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.ok(classPaths(after).every((key) => !hasPhotoField(after[key])), 'egy óra sem maradt ki');
  // A második futás csak a még fotós órákat írja, a már kitakarítottakat nem.
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: 450 - cleanedFirst, scanned: 450 });
  const written = firestore.writes.filter((write) => write.ref.collectionName === 'classes').map((write) => write.ref.path);
  assert.equal(written.length, 450);
  assert.equal(new Set(written).size, 450);
  assert.deepEqual(second.errors, []);
});

test('hiba az órák olvasása közben: nincs jelző, a következő futás folytatja', async () => {
  const documents = {};
  for (let i = 0; i < 320; i += 1) {
    documents[`classes/c-${String(i).padStart(4, '0')}`] = classDoc(slotIn((i % 40 - 20) * DAY), { instructorPhoto: PHOTO });
  }
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();
  const restore = interceptQueries(firestore, 'classes', (get) => {
    if (get === 2) throw new Error('14 UNAVAILABLE: test read failure');
  });

  const first = await capture(async () => { await assert.doesNotReject(() => functions.sendBirthdayEmails()); });

  assert.equal(firestore.hasDocument(MARKER), false);
  assert.equal(first.errors.length, 1);
  assert.match(first.errors[0], /Class photo cleanup failed/);
  const remaining = classPaths(firestore.dump()).filter((key) => hasPhotoField(firestore.getData(key))).length;
  assert.ok(remaining > 0 && remaining < 320, 'az első lap elkészült, a többi nem');

  restore();
  await capture(async () => { await functions.sendBirthdayEmails(); });

  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: remaining, scanned: 320 });
});

test('ha a jelző olvasása hibázik, a takarítás semmihez nem nyúl', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();
  interceptMarker(firestore, { get: async () => { throw new Error('14 UNAVAILABLE: test marker read'); } });

  const seen = await capture(async () => { await assert.doesNotReject(() => functions.sendBirthdayEmails()); });

  assert.deepEqual(firestore.dump(), before);
  assert.deepEqual(firestore.writes, []);
  assert.equal(firestore.reads.filter((read) => read.collectionName === 'classes').length, 0);
  assert.equal(seen.errors.length, 1);
  assert.match(seen.errors[0], /Class photo cleanup failed/);
});

test('ha a jelző írása hibázik, a következő futás pótolja (újabb óraírás nélkül)', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();
  const restore = interceptMarker(firestore, { set: async () => { throw new Error('14 UNAVAILABLE: test marker write'); } });

  const first = await capture(async () => { await assert.doesNotReject(() => functions.sendBirthdayEmails()); });

  assert.equal(firestore.hasDocument(MARKER), false);
  assertOnlyPhotosRemoved(before, firestore.dump(), { marker: false });
  assert.equal(first.errors.length, 1);
  const classWrites = firestore.writes.length;
  assert.equal(classWrites, MIXED_WITH_PHOTO.length);

  restore();
  await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.deepEqual(firestore.getData(MARKER), { doneAt: SERVER_TIMESTAMP, cleaned: 0, scanned: 14 });
  assert.equal(firestore.writes.length, classWrites + 1, 'csak a jelző íródott');
});

test('időközben törölt óra: az update nem hozza létre újra, a futás másnap folytatódik', async () => {
  const firestore = createFirestoreMock({
    'classes/a': classDoc(slotIn(DAY), { instructorPhoto: PHOTO }),
    'classes/b': classDoc(slotIn(2 * DAY), { instructorPhoto: PHOTO })
  });
  const functions = loadFunctions({ db: firestore.db });
  // Az admin az olvasás és a köteg közé eső pillanatban törli az órát.
  const restore = interceptQueries(firestore, 'classes', () => {});
  const realBatch = firestore.db.batch;
  let deletedOnce = false;
  firestore.db.batch = () => {
    const batch = realBatch.call(firestore.db);
    const realCommit = batch.commit.bind(batch);
    batch.commit = async () => {
      if (!deletedOnce) {
        deletedOnce = true;
        await firestore.db.collection('classes').doc('b').delete();
      }
      return realCommit();
    };
    return batch;
  };

  const first = await capture(async () => { await assert.doesNotReject(() => functions.sendBirthdayEmails()); });

  assert.equal(firestore.hasDocument('classes/b'), false, 'a törölt óra nem jön létre újra');
  assert.equal(firestore.hasDocument(MARKER), false);
  assert.equal(first.errors.length, 1);

  restore();
  firestore.db.batch = realBatch;
  await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.equal(firestore.hasDocument('classes/b'), false);
  assert.equal(hasPhotoField(firestore.getData('classes/a')), false);
  assert.deepEqual(firestore.getData(MARKER), { doneAt: SERVER_TIMESTAMP, cleaned: 1, scanned: 1 });
});

// ─────────────────────────────────────────────────────────────
//  Időkorlát
// ─────────────────────────────────────────────────────────────

test('időkorlát lapok között: megáll, nem ír jelzőt, a következő futás folytatja', async () => {
  const documents = {};
  for (let i = 0; i < 450; i += 1) {
    documents[`classes/c-${String(i).padStart(4, '0')}`] = classDoc(slotIn((i % 40 - 20) * DAY), { instructorPhoto: PHOTO });
  }
  const firestore = createFirestoreMock(documents);
  const { __test } = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  // A hamis óra az első lap után átlépi a határidőt.
  const start = Date.now();
  let clock = start;
  const restore = failCommits(firestore, () => { clock = start + 60_000; return false; });
  const progress = { scanned: 0, cleaned: 0 };
  const status = await __test.cleanupClassInstructorPhotos({ deadlineAt: start + 30_000, progress, now: () => clock });
  restore();

  assert.equal(status, 'paused');
  assert.equal(firestore.batches.length, 1, 'a megkezdett lap még elkészült, új lap nem indult');
  assert.equal(progress.cleaned, firestore.batches[0]);
  assert.equal(firestore.hasDocument(MARKER), false);

  const again = { scanned: 0, cleaned: 0 };
  assert.equal(await __test.cleanupClassInstructorPhotos({ deadlineAt: Date.now() + 30_000, progress: again }), 'done');
  const after = firestore.dump();
  assertOnlyPhotosRemoved(before, after);
  assert.deepEqual(after[MARKER], { doneAt: SERVER_TIMESTAMP, cleaned: 450 - progress.cleaned, scanned: 450 });
});

test('ha a határidő már az induláskor lejárt, a takarítás nem olvas és nem ír', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const { __test } = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const status = await __test.cleanupClassInstructorPhotos({ deadlineAt: Date.now() - 1 });

  assert.equal(status, 'paused');
  assert.deepEqual(firestore.reads, []);
  assert.deepEqual(firestore.writes, []);
  assert.deepEqual(firestore.dump(), before);
});

test('beragadt Firestore-hívás: a takarítás a saját határidejénél feladja, és nem ír jelzőt', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const { __test } = loadFunctions({ db: firestore.db });
  const realBatch = firestore.db.batch;
  firestore.db.batch = () => {
    const batch = realBatch.call(firestore.db);
    batch.commit = () => new Promise(() => {}); // soha nem válaszol
    return batch;
  };

  const startedAt = Date.now();
  const status = await __test.cleanupClassInstructorPhotos({ deadlineAt: startedAt + 80 });
  const elapsed = Date.now() - startedAt;

  assert.equal(status, 'paused');
  assert.ok(elapsed < 2000, `a határidőnél visszatért (${elapsed} ms)`);
  assert.equal(firestore.hasDocument(MARKER), false);
});

test('ha a levélküldés már elvitte a function idejének nagyját, a takarítás aznap kimarad', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const { __test } = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  // A levélküldés elvitte az időt (a function 50 másodperce fut): a takarítás ma kimarad.
  const seen = await capture(async () => {
    assert.equal(await __test.runClassPhotoCleanup(Date.now() - 50_000), 'paused');
  });

  assert.deepEqual(firestore.reads, []);
  assert.deepEqual(firestore.dump(), before);
  assert.equal(seen.cleanupLines.length, 1);
  assert.match(seen.cleanupLines[0], /paused/);
  assert.deepEqual(seen.errors, []);

  // Frissen indult functionnél lefut.
  await capture(async () => {
    assert.equal(await __test.runClassPhotoCleanup(Date.now()), 'done');
  });
  assert.ok(firestore.hasDocument(MARKER));
});

// ─────────────────────────────────────────────────────────────
//  A levélküldés és a takarítás függetlensége
// ─────────────────────────────────────────────────────────────

test('a születésnapi levél akkor is kimegy, ha a takarítás hibát dob', async () => {
  const today = todayMonthDay();
  const documents = mixedStore();
  documents['users/bday'] = birthdayUser(today, { email: 'bday@example.com' });
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const year = functions.__test.budapestDateParts(new Date()).year;

  // A takarítás minden lépése szinkron hibát dob.
  const realCollection = firestore.db.collection;
  let mailsSentWhenCleanupStarted = null;
  const seen = await capture(async (live) => {
    firestore.db.collection = (name) => {
      if (name === 'maintenance' || name === 'classes') {
        if (mailsSentWhenCleanupStarted === null) mailsSentWhenCleanupStarted = live.sent.length;
        throw new TypeError('test: cleanup exploded');
      }
      return realCollection.call(firestore.db, name);
    };
    firestore.db.batch = () => { throw new TypeError('test: batch exploded'); };
    await assert.doesNotReject(() => functions.sendBirthdayEmails());
  });

  assert.deepEqual(seen.sent.map((mail) => mail.body.to), ['bday@example.com']);
  assert.equal(firestore.getData('users/bday').lastBirthdayEmailYear, year);
  assert.equal(mailsSentWhenCleanupStarted, 1, 'a takarítás csak a levélküldés után indul');
  assert.equal(seen.errors.length, 1);
  assert.match(seen.errors[0], /Class photo cleanup failed/);
  assert.equal(firestore.hasDocument(MARKER), false);
});

test('a takarítás akkor is lefut, ha a születésnapi lekérdezés hibát dob, és a hiba nem vész el', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();
  const realCollection = firestore.db.collection;
  firestore.db.collection = (name) => {
    const ref = realCollection.call(firestore.db, name);
    if (name === 'users') ref.where = () => ({ get: async () => { throw new Error('14 UNAVAILABLE: test users query'); } });
    return ref;
  };

  const seen = await capture(async () => {
    // A születésnapi hiba ugyanúgy a function hibája marad, mint eddig.
    await assert.rejects(() => functions.sendBirthdayEmails(), /test users query/);
  });

  assertOnlyPhotosRemoved(before, firestore.dump());
  assert.deepEqual(firestore.getData(MARKER), { doneAt: SERVER_TIMESTAMP, cleaned: MIXED_WITH_PHOTO.length, scanned: 14 });
  assert.equal(seen.sent.length, 0);
  assert.equal(seen.cleanupLines.length, 1);
});

test('a takarítás akkor is lefut, ha a születésnapi levél küldése hibázik', async () => {
  const today = todayMonthDay();
  const documents = mixedStore();
  documents['users/bday'] = birthdayUser(today, { email: 'bday@example.com' });
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); }, {
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => 'rate limited' })
  });

  assert.equal(firestore.getData('users/bday').lastBirthdayEmailYear, undefined, 'a sikertelen levél nem jelöl');
  assert.ok(classPaths(firestore.dump()).every((key) => !hasPhotoField(firestore.getData(key))));
  assert.ok(firestore.hasDocument(MARKER));
  assert.equal(seen.errors.length, 1, 'csak a születésnapi hiba');
  assert.match(seen.errors[0], /birthday email\(s\) failed/);
});

test('a születésnapi levelek a takarítással együtt is változatlanul mennek', async () => {
  const today = todayMonthDay();
  const documents = mixedStore();
  documents['users/bday'] = birthdayUser(today, { email: 'bday@example.com' });
  documents['users/off'] = birthdayUser(today, { email: 'off@example.com', birthdayEmailOptOut: true });
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const year = functions.__test.budapestDateParts(new Date()).year;

  const seen = await capture(async () => { await functions.sendBirthdayEmails(); });

  assert.deepEqual(seen.sent.map((mail) => mail.body.to), ['bday@example.com'], 'a takarítás miatt nem megy több levél');
  assert.equal(firestore.getData('users/bday').lastBirthdayEmailYear, year);
  assert.ok(firestore.hasDocument(MARKER));
  assert.deepEqual(seen.errors, []);
});

// ─────────────────────────────────────────────────────────────
//  Mellékhatás: az órák onUpdate triggere (notifyWaitlistOnSpotFreed)
// ─────────────────────────────────────────────────────────────

test('a trigger egy csak a fotót törlő módosításra nem olvas, nem ír és nem küld levelet', async () => {
  const store = mixedStore();
  for (const path of MIXED_WITH_PHOTO) {
    const classId = path.slice('classes/'.length);
    const before = deepCopy(store[path]);
    const after = withoutPhoto(deepCopy(store[path]));
    // A tár már a módosítás utáni állapotot mutatja, ahogy élesben is.
    const firestore = createFirestoreMock({ ...store, [path]: after });
    const functions = loadFunctions({ db: firestore.db });
    const snapshotBefore = firestore.dump();

    assert.equal(functions.__test.classChangeKind(before, after), 'none', `${classId}: nincs óraváltozás`);
    assert.equal(functions.__test.spotWasFreed(before, after), false, `${classId}: nem szabadult fel hely`);

    const seen = await capture(async () => {
      await functions.notifyWaitlistOnSpotFreed(updateEvent(classId, before, after));
    });

    assert.deepEqual(firestore.reads, [], `${classId}: a trigger semmit nem olvas`);
    assert.deepEqual(firestore.writes, [], `${classId}: a trigger semmit nem ír`);
    assert.deepEqual(firestore.dump(), snapshotBefore, `${classId}: foglalás és várólista érintetlen`);
    assert.equal(seen.sent.length, 0, `${classId}: levél nem megy ki`);
    assert.deepEqual(seen.all, [], `${classId}: a trigger nem is naplóz`);
  }
});

test('a teljes takarítás minden órájának módosítására lefuttatva a trigger nem csinál semmit', async () => {
  const documents = mixedStore();
  // Sok betelt, jövőbeli óra várólistával: itt menne levél, ha a trigger helyfelszabadulást látna.
  const future = slotIn(4 * DAY);
  for (let i = 0; i < 150; i += 1) {
    const id = `bulk-${String(i).padStart(3, '0')}`;
    const full = i % 3 === 0;
    documents[`classes/${id}`] = classDoc(future, {
      instructorPhoto: PHOTO, maxCapacity: 4, currentBookings: full ? 4 : 2, archived: i % 10 === 9 ? true : undefined
    });
    if (documents[`classes/${id}`].archived === undefined) delete documents[`classes/${id}`].archived;
    documents[`bookings/bk-${id}`] = bookingDoc(`g-${i}`, id, future);
    documents[`waitlist/${id}_w-${i}`] = waitlistDoc(`w-${i}`, id, future);
  }
  const firestore = createFirestoreMock(documents);
  const functions = loadFunctions({ db: firestore.db });
  const before = firestore.dump();

  const cleanup = await capture(async () => { await functions.sendBirthdayEmails(); });
  assert.equal(cleanup.sent.length, 0);

  const after = firestore.dump();
  const changed = classPaths(before).filter((key) => hasPhotoField(before[key]));
  assert.equal(changed.length, MIXED_WITH_PHOTO.length + 150);
  const readsBefore = firestore.reads.length;
  const writesBefore = firestore.writes.length;

  // A Firestore minden módosított órára egyszer indítja a triggert.
  const seen = await capture(async () => {
    await Promise.all(changed.map((path) => functions.notifyWaitlistOnSpotFreed(
      updateEvent(path.slice('classes/'.length), deepCopy(before[path]), deepCopy(after[path]))
    )));
  });

  assert.equal(firestore.reads.length, readsBefore, 'a triggerek semmit nem olvasnak');
  assert.equal(firestore.writes.length, writesBefore, 'a triggerek semmit nem írnak');
  assert.deepEqual(firestore.dump(), after);
  assert.equal(seen.sent.length, 0, 'egyetlen levél sem megy ki');
  assert.deepEqual(seen.all, []);
});

test('a trigger akkor sem csinál semmit, ha az óra egy mezője objektum (külön példányok)', async () => {
  // Régi vagy kézzel írt séma: a helyszín, a dátum vagy a leírás nem szöveg. A
  // classChangeKind ezt két külön példány miatt változásnak látná, és levelet
  // küldene; a csak fotót törlő módosításnál a trigger előbb kilép.
  const future = slotIn(6 * DAY);
  const variants = {
    location: { name: 'Stúdió' },
    description: ['Első', 'Második'],
    date: new TestTimestamp(Date.now() + 6 * DAY)
  };
  for (const [field, value] of Object.entries(variants)) {
    const base = classDoc(future, { instructorPhoto: PHOTO, maxCapacity: 4, currentBookings: 4, [field]: value });
    const before = deepCopy(base);
    const after = withoutPhoto(deepCopy(base));
    const firestore = createFirestoreMock({
      'classes/obj-1': after,
      'bookings/bk-1': bookingDoc('g-1', 'obj-1', future),
      'waitlist/obj-1_w-1': waitlistDoc('w-1', 'obj-1', future)
    });
    const functions = loadFunctions({ db: firestore.db });
    const snapshotBefore = firestore.dump();

    assert.equal(functions.__test.onlyInstructorPhotoChanged(before, after), true, `${field}: csak a fotó változott`);
    const seen = await capture(async () => {
      await functions.notifyWaitlistOnSpotFreed(updateEvent('obj-1', before, after));
    });

    assert.deepEqual(firestore.reads, [], `${field}: a trigger semmit nem olvas`);
    assert.deepEqual(firestore.writes, [], `${field}: a trigger semmit nem ír`);
    assert.deepEqual(firestore.dump(), snapshotBefore, `${field}: foglalás és várólista érintetlen`);
    assert.equal(seen.sent.length, 0, `${field}: levél nem megy ki`);
  }
});

test('onlyInstructorPhotoChanged: minden más változás a trigger elé kerül', () => {
  const firestore = createFirestoreMock({});
  const { __test } = loadFunctions({ db: firestore.db });
  const base = classDoc(slotIn(3 * DAY), { instructorPhoto: PHOTO });
  const same = (changes) => __test.onlyInstructorPhotoChanged(deepCopy(base), { ...withoutPhoto(deepCopy(base)), ...changes });

  assert.equal(same({}), true);
  assert.equal(same({ currentBookings: 2 }), false, 'létszám');
  assert.equal(same({ startTime: '07:00' }), false, 'kezdés');
  assert.equal(same({ archived: true }), false, 'archiválás');
  assert.equal(same({ createdAt: new TestTimestamp(Date.now()) }), false, 'időbélyeg');
  assert.equal(__test.onlyInstructorPhotoChanged(undefined, base), false);
  assert.equal(__test.onlyInstructorPhotoChanged(base, undefined), false);
});

test('kontroll: ugyanez a tesztkörnyezet észreveszi, ha a trigger tényleg dolgozik', async () => {
  // Ha a fotó törlésével együtt egy hely is felszabadulna, a várólistások levelet kapnának.
  const future = slotIn(5 * DAY);
  const before = classDoc(future, { instructorPhoto: PHOTO, maxCapacity: 2, currentBookings: 2 });
  const after = { ...withoutPhoto(before), currentBookings: 1 };
  const firestore = createFirestoreMock({
    'classes/c-1': after,
    'waitlist/c-1_w-1': waitlistDoc('w-1', 'c-1', future)
  });
  const functions = loadFunctions({ db: firestore.db });

  const seen = await capture(async () => {
    await functions.notifyWaitlistOnSpotFreed(updateEvent('c-1', before, after));
  });

  assert.equal(seen.sent.length, 1);
  assert.ok(firestore.reads.length > 0);
  assert.ok(firestore.writes.length > 0);
});

test('a takarítás csak a classes és a maintenance kollekcióba ír', async () => {
  const firestore = createFirestoreMock(mixedStore());
  const functions = loadFunctions({ db: firestore.db });

  await capture(async () => { await functions.sendBirthdayEmails(); });

  const collections = new Set(firestore.writes.map((write) => write.ref.collectionName));
  assert.deepEqual([...collections].sort(), ['classes', 'maintenance']);
  assert.ok(firestore.writes.every((write) => write.operation !== 'delete'), 'dokumentumot nem töröl');
  assert.ok(firestore.writes.filter((write) => write.ref.collectionName === 'classes').every((write) => write.operation === 'update'),
    'órát csak update-tel ír, így nem létező óra nem jöhet létre');
});
