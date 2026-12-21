'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  SERVER_TIMESTAMP,
  TestTimestamp,
  createFirestoreMock,
  loadFunctions
} = require('./helpers/load-functions');

const FUTURE_DATE = '2999-06-30';

function fullClass(overrides = {}) {
  return {
    title: 'Reformer <b>Pilates</b>',
    date: FUTURE_DATE,
    startTime: '18:00',
    duration: 55,
    location: 'Esztergom',
    instructorName: 'Szonja',
    maxCapacity: 2,
    currentBookings: 2,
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

function waitlistEntry(userId, overrides = {}) {
  return {
    userId,
    userName: `Teszt ${userId}`,
    userEmail: `${userId}@example.com`,
    classId: 'class-1',
    classTitle: 'Reformer',
    classDate: FUTURE_DATE,
    addedAt: new TestTimestamp('2026-12-01T10:00:00.000Z'),
    ...overrides
  };
}

async function withMockedNetwork(handler, run) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const logs = { errors: [] };
  try {
    console.log = () => {};
    console.error = (...args) => logs.errors.push(args.join(' '));
    globalThis.fetch = handler;
    await run(logs);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
}

test('spotWasFreed only fires on a full → not full transition', () => {
  const { __test } = loadFunctions();
  const { spotWasFreed } = __test;

  assert.equal(spotWasFreed({ currentBookings: 2, maxCapacity: 2 }, { currentBookings: 1, maxCapacity: 2 }), true, 'cancellation');
  assert.equal(spotWasFreed({ currentBookings: 2, maxCapacity: 2 }, { currentBookings: 2, maxCapacity: 3 }), true, 'capacity raised');
  assert.equal(spotWasFreed({ currentBookings: 1, maxCapacity: 2 }, { currentBookings: 0, maxCapacity: 2 }), false, 'was not full');
  assert.equal(spotWasFreed({ currentBookings: 1, maxCapacity: 2 }, { currentBookings: 2, maxCapacity: 2 }), false, 'became full');
  assert.equal(spotWasFreed({ currentBookings: 3, maxCapacity: 2 }, { currentBookings: 2, maxCapacity: 2 }), false, 'still full after over-capacity cancel');
  assert.equal(spotWasFreed({ currentBookings: 2, maxCapacity: 2 }, { currentBookings: 2, maxCapacity: 2, title: 'x' }), false, 'unrelated edit');
  assert.equal(spotWasFreed(undefined, { currentBookings: 0, maxCapacity: 2 }), false, 'missing before');
  assert.equal(spotWasFreed({ currentBookings: 2, maxCapacity: 2 }, undefined), false, 'deleted class');
});

test('selectWaitlistRecipients skips booked, invalid, duplicate and recently notified entries in join order', () => {
  const { __test } = loadFunctions();
  const now = new Date('2026-12-21T12:00:00.000Z');
  const entry = (id, data) => ({ ref: { id }, data });

  const recipients = __test.selectWaitlistRecipients([
    entry('late', waitlistEntry('u-late', { addedAt: new TestTimestamp('2026-12-03T00:00:00.000Z') })),
    entry('early', waitlistEntry('u-early', { addedAt: new TestTimestamp('2026-12-01T00:00:00.000Z') })),
    entry('booked', waitlistEntry('u-booked')),
    entry('bad-email', waitlistEntry('u-bad', { userEmail: 'not-an-email' })),
    entry('no-user', waitlistEntry('', {})),
    entry('dup', waitlistEntry('u-early', { addedAt: new TestTimestamp('2026-12-05T00:00:00.000Z') })),
    entry('recent', waitlistEntry('u-recent', { lastNotifiedAt: new TestTimestamp('2026-12-21T11:45:00.000Z') })),
    entry('old-notice', waitlistEntry('u-old', {
      addedAt: new TestTimestamp('2026-12-02T00:00:00.000Z'),
      lastNotifiedAt: new TestTimestamp('2026-12-21T11:00:00.000Z')
    })),
    entry('legacy', waitlistEntry('u-legacy', { addedAt: undefined }))
  ], new Set(['u-booked']), now);

  assert.deepEqual(recipients.map((r) => r.ref.id), ['early', 'old-notice', 'late', 'legacy']);
});

test('sendEmailBatch posts one separate email per recipient to the Resend batch endpoint', async () => {
  const { __test } = loadFunctions();
  const calls = [];

  await withMockedNetwork(async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ data: [] }) };
  }, async () => {
    await __test.sendEmailBatch({
      apiKey: 'isolated-test-key',
      emails: [
        { to: 'a@example.com', subject: 'S', html: '<p>A</p>' },
        { to: 'b@example.com', subject: 'S', html: '<p>B</p>' }
      ]
    });
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails/batch');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer isolated-test-key');
  assert.deepEqual(calls[0].body.map((email) => email.to), ['a@example.com', 'b@example.com']);
  assert.ok(calls[0].body.every((email) => email.from.includes('noreply@balance-studio.hu')));

  await withMockedNetwork(async () => ({ ok: false, text: async () => 'rate limited' }), async () => {
    await assert.rejects(
      () => __test.sendEmailBatch({ apiKey: 'k', emails: [{ to: 'a@example.com', subject: 'S', html: 'x' }] }),
      /rate limited/
    );
  });
});

test('waitlist trigger emails every eligible waitlisted user and marks only them, never the class', async () => {
  const firestore = createFirestoreMock({
    'classes/class-1': fullClass({ currentBookings: 1 }),
    'bookings/b-1': { userId: 'u-booked', classId: 'class-1' },
    'waitlist/class-1_u-1': waitlistEntry('u-1', { userName: 'Kovács <Anna>' }),
    'waitlist/class-1_u-2': waitlistEntry('u-2'),
    'waitlist/class-1_u-booked': waitlistEntry('u-booked'),
    'waitlist/class-2_u-3': waitlistEntry('u-3', { classId: 'class-2' })
  });
  const functions = loadFunctions({ db: firestore.db, secretValue: 'isolated-test-key' });
  const calls = [];

  await withMockedNetwork(async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ data: [] }) };
  }, async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(fullClass(), fullClass({ currentBookings: 1 })));
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails/batch');
  const emails = calls[0].body;
  assert.deepEqual(emails.map((email) => email.to).sort(), ['u-1@example.com', 'u-2@example.com']);
  assert.match(emails[0].subject, /^Felszabadult egy hely – Reformer <b>Pilates<\/b> \(2999\. június 30\. 18:00\)$/);
  const annaEmail = emails.find((email) => email.to === 'u-1@example.com');
  assert.match(annaEmail.html, /Kedves <strong>&lt;Anna&gt;<\/strong>/);
  assert.match(annaEmail.html, /Reformer &lt;b&gt;Pilates&lt;\/b&gt;/);
  assert.match(annaEmail.html, /https:\/\/balance-studio\.hu\/bookings\.html/);

  const updates = firestore.writes.filter((write) => write.operation === 'update');
  assert.deepEqual(updates.map((write) => write.ref.path).sort(), ['waitlist/class-1_u-1', 'waitlist/class-1_u-2']);
  for (const write of updates) {
    assert.deepEqual(write.data, { lastNotifiedAt: SERVER_TIMESTAMP, notifyCount: { __increment: 1 } });
  }
  assert.ok(firestore.writes.every((write) => !write.ref.path.startsWith('classes/')), 'must never write the class document');
  assert.equal(firestore.writes.some((write) => write.operation !== 'update'), false);
});

test('waitlist trigger does nothing for non-transitions, archived, past or invalid classes', async (t) => {
  const cases = [
    ['unrelated edit of a full class', fullClass(), fullClass({ title: 'Új cím' })],
    ['class that was not full', fullClass({ currentBookings: 1 }), fullClass({ currentBookings: 0 })],
    ['class becoming full', fullClass({ currentBookings: 1 }), fullClass()],
    ['archived class', fullClass(), fullClass({ currentBookings: 1, archived: true })],
    ['class in the past', fullClass({ date: '2000-01-01' }), fullClass({ date: '2000-01-01', currentBookings: 1 })],
    ['class with invalid date', fullClass({ date: 'nonsense' }), fullClass({ date: 'nonsense', currentBookings: 1 })]
  ];

  for (const [name, before, after] of cases) {
    await t.test(name, async () => {
      const firestore = createFirestoreMock({ 'waitlist/class-1_u-1': waitlistEntry('u-1') });
      const functions = loadFunctions({ db: firestore.db });
      let fetchCount = 0;
      await withMockedNetwork(async () => { fetchCount += 1; return { ok: true, json: async () => ({}) }; }, async () => {
        await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(before, after));
      });
      assert.equal(fetchCount, 0);
      assert.equal(firestore.writes.length, 0);
    });
  }
});

test('waitlist trigger respects the cooldown and sends nothing when nobody is eligible', async () => {
  const firestore = createFirestoreMock({
    'waitlist/class-1_u-1': waitlistEntry('u-1', { lastNotifiedAt: new TestTimestamp(new Date(Date.now() - 5 * 60 * 1000)) })
  });
  const functions = loadFunctions({ db: firestore.db });
  let fetchCount = 0;

  await withMockedNetwork(async () => { fetchCount += 1; return { ok: true, json: async () => ({}) }; }, async () => {
    await functions.notifyWaitlistOnSpotFreed(classUpdateEvent(fullClass(), fullClass({ currentBookings: 1 })));
  });

  assert.equal(fetchCount, 0);
  assert.equal(firestore.writes.length, 0);
});

test('waitlist trigger does not mark anyone when the email provider fails', async () => {
  const firestore = createFirestoreMock({
    'waitlist/class-1_u-1': waitlistEntry('u-1'),
    'waitlist/class-1_u-2': waitlistEntry('u-2')
  });
  const functions = loadFunctions({ db: firestore.db });

  await withMockedNetwork(async () => ({ ok: false, text: async () => 'mocked outage' }), async (logs) => {
    await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(
      classUpdateEvent(fullClass(), fullClass({ currentBookings: 1 }))
    ));
    assert.equal(logs.errors.length, 1);
    assert.match(logs.errors[0], /mocked outage/);
  });

  assert.equal(firestore.writes.length, 0);
  assert.equal(firestore.getData('waitlist/class-1_u-1').lastNotifiedAt, undefined);
});

test('waitlist trigger tolerates an entry deleted while the email was being sent', async () => {
  const firestore = createFirestoreMock({
    'waitlist/class-1_u-1': waitlistEntry('u-1'),
    'waitlist/class-1_u-2': waitlistEntry('u-2')
  });
  const functions = loadFunctions({ db: firestore.db });

  await withMockedNetwork(async () => {
    // A felhasználó épp leiratkozik, mielőtt a jelölés megtörténne.
    await firestore.db.collection('waitlist').doc('class-1_u-1').delete();
    return { ok: true, json: async () => ({ data: [] }) };
  }, async () => {
    await assert.doesNotReject(() => functions.notifyWaitlistOnSpotFreed(
      classUpdateEvent(fullClass(), fullClass({ currentBookings: 1 }))
    ));
  });

  assert.equal(firestore.hasDocument('waitlist/class-1_u-1'), false, 'a deleted entry must not be recreated');
  assert.deepEqual(firestore.getData('waitlist/class-1_u-2').notifyCount, { __increment: 1 });
});

test('booking trigger removes only the booker\'s waitlist entry for that class', async () => {
  const firestore = createFirestoreMock({
    'waitlist/class-1_u-1': waitlistEntry('u-1'),
    'waitlist/class-2_u-1': waitlistEntry('u-1', { classId: 'class-2' }),
    'waitlist/class-1_u-2': waitlistEntry('u-2')
  });
  const functions = loadFunctions({ db: firestore.db });
  let fetchCount = 0;

  await withMockedNetwork(async () => { fetchCount += 1; return { ok: true, json: async () => ({ id: 'x' }) }; }, async () => {
    await functions.onBookingCreated({
      data: {
        data: () => ({
          userId: 'u-1',
          classId: 'class-1',
          userEmail: 'u-1@example.com',
          userName: 'Teszt Elek',
          classTitle: 'Reformer',
          classDate: FUTURE_DATE,
          classStartTime: '18:00'
        })
      }
    });
  });

  assert.equal(firestore.hasDocument('waitlist/class-1_u-1'), false);
  assert.equal(firestore.hasDocument('waitlist/class-2_u-1'), true);
  assert.equal(firestore.hasDocument('waitlist/class-1_u-2'), true);
  assert.equal(fetchCount, 2, 'confirmation + admin email still sent');
});

test('booking trigger still sends emails when the waitlist cleanup fails', async () => {
  const brokenDb = {
    collection(name) {
      if (name === 'waitlist') throw new Error('mocked firestore outage');
      throw new Error(`unexpected collection ${name}`);
    }
  };
  const functions = loadFunctions({ db: brokenDb });
  let fetchCount = 0;

  await withMockedNetwork(async () => { fetchCount += 1; return { ok: true, json: async () => ({ id: 'x' }) }; }, async (logs) => {
    await functions.onBookingCreated({
      data: {
        data: () => ({
          userId: 'u-1',
          classId: 'class-1',
          userEmail: 'u-1@example.com',
          classTitle: 'Reformer',
          classDate: FUTURE_DATE
        })
      }
    });
    assert.match(logs.errors.join('\n'), /Waitlist cleanup error: mocked firestore outage/);
  });

  assert.equal(fetchCount, 2);
});
