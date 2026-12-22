'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createFirestoreMock, loadFunctions } = require('./helpers/load-functions');

async function withMockedNetwork(handler, run) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logs = { errors: [], warnings: [] };
  try {
    console.log = () => {};
    console.warn = (...args) => logs.warnings.push(args.join(' '));
    console.error = (...args) => logs.errors.push(args.join(' '));
    globalThis.fetch = handler;
    await run(logs);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

// A sendBirthdayEmails végén futó egyszeri órafotó-takarítás (lásd
// class-photo-cleanup.test.js) itt már kész: így ezek a tesztek csak a
// születésnapi írásokat látják.
const CLEANUP_DONE = { 'maintenance/classPhotoCleanup': { cleaned: 0, scanned: 0 } };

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

test('budapestDateParts uses Budapest time, not UTC', () => {
  const { __test } = loadFunctions();
  // 23:30 UTC on Dec 31 is already Jan 1 in Budapest (UTC+1).
  assert.deepEqual(__test.budapestDateParts(new Date('2026-12-31T23:30:00Z')), { year: 2027, month: '01', day: '01' });
  // Summer time (UTC+2): 22:30 UTC on Jun 30 is Jul 1 in Budapest.
  assert.deepEqual(__test.budapestDateParts(new Date('2026-06-30T22:30:00Z')), { year: 2026, month: '07', day: '01' });
});

test('Feb 29 birthdays are greeted on Feb 28 in non-leap years only', () => {
  const { __test } = loadFunctions();
  assert.deepEqual(__test.birthdayMonthDaysFor(new Date('2027-02-28T08:00:00Z')), ['02-28', '02-29']);
  assert.deepEqual(__test.birthdayMonthDaysFor(new Date('2028-02-28T08:00:00Z')), ['02-28']);
  assert.deepEqual(__test.birthdayMonthDaysFor(new Date('2028-02-29T08:00:00Z')), ['02-29']);
  assert.deepEqual(__test.birthdayMonthDaysFor(new Date('2026-12-21T08:00:00Z')), ['12-21']);
});

test('selectBirthdayRecipients skips opt-outs, repeats, bad emails and tampered fields', async () => {
  const { __test } = loadFunctions();
  const users = [
    { id: 'ok', data: birthdayUser('05-01') },
    { id: 'opted-out', data: birthdayUser('05-01', { birthdayEmailOptOut: true }) },
    { id: 'opted-back-in', data: birthdayUser('05-01', { birthdayEmailOptOut: false }) },
    { id: 'already-sent', data: birthdayUser('05-01', { lastBirthdayEmailYear: 2026 }) },
    { id: 'sent-last-year', data: birthdayUser('05-01', { lastBirthdayEmailYear: 2025 }) },
    { id: 'no-email', data: birthdayUser('05-01', { email: '' }) },
    { id: 'tampered', data: birthdayUser('05-01', { birthdayDate: '1990-11-11' }) },
    { id: 'no-date', data: birthdayUser('05-01', { birthdayDate: null }) }
  ];
  let selected;
  await withMockedNetwork(async () => { throw new Error('no network'); }, async (logs) => {
    selected = __test.selectBirthdayRecipients(users, 2026).map(u => u.id);
    assert.equal(logs.warnings.length, 2);
    assert.ok(logs.warnings.every(w => !w.includes('@')), 'warnings must not contain email addresses');
  });
  assert.deepEqual(selected, ['ok', 'opted-back-in', 'sent-last-year']);
});

test('sendBirthdayEmails emails today\'s birthdays once and marks the year', async () => {
  const probe = loadFunctions();
  const [today] = probe.__test.birthdayMonthDaysFor(new Date());
  const year = probe.__test.budapestDateParts(new Date()).year;
  const otherDay = today === '01-01' ? '01-02' : '01-01';

  const mock = createFirestoreMock({
    ...CLEANUP_DONE,
    'users/u1': birthdayUser(today, { email: 'u1@example.com' }),
    'users/u2': birthdayUser(today, { email: 'u2@example.com', birthdayEmailOptOut: true }),
    'users/u3': birthdayUser(today, { email: 'u3@example.com', lastBirthdayEmailYear: year }),
    'users/u4': birthdayUser(otherDay, { email: 'u4@example.com' })
  });
  const functions = loadFunctions({ db: mock.db });

  const sent = [];
  await withMockedNetwork(async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ id: 'x' }) };
  }, async (logs) => {
    await functions.sendBirthdayEmails();
    assert.deepEqual(logs.errors, []);
  });

  assert.deepEqual(sent.map(s => s.body.to), ['u1@example.com']);
  assert.equal(sent[0].url, 'https://api.resend.com/emails');
  assert.match(sent[0].body.html, /profile\.html#birthday-section/);
  assert.match(sent[0].body.html, /href="https:\/\/balance-studio\.hu\/"/);
  assert.equal(mock.getData('users/u1').lastBirthdayEmailYear, year);
  assert.equal(mock.getData('users/u2').lastBirthdayEmailYear, undefined);
  assert.equal(mock.getData('users/u4').lastBirthdayEmailYear, undefined);
  assert.deepEqual(mock.writes.map(w => w.ref.path), ['users/u1']);
});

test('a failed birthday email does not mark the user as greeted', async () => {
  const probe = loadFunctions();
  const [today] = probe.__test.birthdayMonthDaysFor(new Date());
  const mock = createFirestoreMock({ ...CLEANUP_DONE, 'users/u1': birthdayUser(today) });
  const functions = loadFunctions({ db: mock.db });

  await withMockedNetwork(async () => ({ ok: false, text: async () => 'rate limited' }), async (logs) => {
    await functions.sendBirthdayEmails();
    assert.equal(logs.errors.length, 1);
  });

  assert.equal(mock.getData('users/u1').lastBirthdayEmailYear, undefined);
  assert.equal(mock.writes.length, 0);
});
