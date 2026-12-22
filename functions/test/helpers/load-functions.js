'use strict';

const fs = require('node:fs');
const path = require('node:path');

class TestHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'HttpsError';
    this.code = code;
    this.details = details;
  }
}

class TestTimestamp {
  constructor(date) {
    this.date = new Date(date);
  }

  toDate() {
    return new Date(this.date);
  }
}

const SERVER_TIMESTAMP = Object.freeze({ __serverTimestamp: true });
const DELETE_FIELD = Object.freeze({ __deleteField: true });

// A FieldValue.delete() jelölésű kulcsokat kiveszi, a többit felülírja.
function applyPatch(current, patch) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_FIELD) delete next[key];
    else next[key] = value;
  }
  return next;
}

function snapshot(ref, value) {
  return {
    id: ref.id,
    ref,
    exists: value !== undefined,
    data: () => value
  };
}

function createFirestoreMock(initialDocuments = {}) {
  const documents = new Map(Object.entries(initialDocuments));
  const writes = [];
  let autoId = 0;
  let transactionQueue = Promise.resolve();

  function documentRef(collectionName, id) {
    const resolvedId = id || `auto-${++autoId}`;
    const ref = {
      kind: 'document',
      collectionName,
      id: resolvedId,
      path: `${collectionName}/${resolvedId}`
    };
    ref.get = async () => snapshot(ref, documents.get(ref.path));
    ref.update = async (patch) => {
      if (!documents.has(ref.path)) throw new Error(`NOT_FOUND: ${ref.path}`);
      const current = documents.get(ref.path);
      documents.set(ref.path, applyPatch(current, patch));
      writes.push({ operation: 'update', ref, data: patch });
    };
    ref.delete = async () => {
      documents.delete(ref.path);
      writes.push({ operation: 'delete', ref });
    };
    // Alkollekció (például users/{uid}/passes): a teljes útvonal a kollekció neve.
    ref.collection = (name) => collectionRef(`${ref.path}/${name}`);
    return ref;
  }

  function querySnapshot(query) {
    let entries = [...documents.entries()]
      .filter(([key]) => key.startsWith(`${query.collectionName}/`)
        && !key.slice(query.collectionName.length + 1).includes('/'))
      .map(([key, value]) => {
        const id = key.slice(query.collectionName.length + 1);
        return snapshot(documentRef(query.collectionName, id), value);
      });

    for (const [field, operator, expected] of query.filters) {
      if (operator !== '==') throw new Error(`Unsupported test operator: ${operator}`);
      entries = entries.filter((entry) => entry.data()?.[field] === expected);
    }
    if (query.limitValue !== undefined) entries = entries.slice(0, query.limitValue);

    return {
      docs: entries,
      size: entries.length,
      empty: entries.length === 0
    };
  }

  function queryRef(collectionName, filters = [], limitValue) {
    return {
      kind: 'query',
      collectionName,
      filters,
      limitValue,
      where(field, operator, value) {
        return queryRef(collectionName, [...filters, [field, operator, value]], limitValue);
      },
      limit(value) {
        return queryRef(collectionName, filters, value);
      },
      async get() {
        return querySnapshot(this);
      }
    };
  }

  // A valódi Admin SDK szabályai, amelyeket a mock is kényszerít:
  //  - egy tranzakcióban minden olvasásnak meg kell előznie az írásokat,
  //  - a getAll() legalább egy hivatkozást vár,
  //  - az írások csak a tranzakció végén (commit) érvényesülnek, egyszerre,
  //  - nem létező dokumentum update-je NOT_FOUND hibával bukik, és ekkor a
  //    tranzakció egyetlen írása sem marad meg.
  function createTransaction() {
    const pending = [];
    const assertNoWrites = () => {
      if (pending.length) throw new Error('Firestore transactions require all reads to be executed before all writes.');
    };
    return {
      async get(ref) {
        assertNoWrites();
        if (ref.kind === 'query') return querySnapshot(ref);
        return snapshot(ref, documents.get(ref.path));
      },
      async getAll(...refs) {
        if (refs.length < 1) throw new Error('Function "Transaction.getAll()" requires at least 1 argument.');
        assertNoWrites();
        return refs.map((ref) => snapshot(ref, documents.get(ref.path)));
      },
      set(ref, data) {
        pending.push({ operation: 'set', ref, data });
      },
      update(ref, patch) {
        pending.push({ operation: 'update', ref, data: patch });
      },
      delete(ref) {
        pending.push({ operation: 'delete', ref });
      },
      commit() {
        const next = new Map(documents);
        for (const write of pending) {
          const { operation, ref, data } = write;
          if (operation === 'set') next.set(ref.path, data);
          else if (operation === 'delete') next.delete(ref.path);
          else {
            if (!next.has(ref.path)) {
              throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${ref.path}`), { code: 5 });
            }
            next.set(ref.path, applyPatch(next.get(ref.path), data));
          }
        }
        documents.clear();
        next.forEach((value, key) => documents.set(key, value));
        writes.push(...pending);
      }
    };
  }

  // A kollekció maga is lekérdezés (szűrő nélkül), ezért tranzakcióban is olvasható.
  function collectionRef(collectionName) {
    return Object.assign(queryRef(collectionName), {
      doc: (id) => documentRef(collectionName, id)
    });
  }

  const db = {
    collection(collectionName) {
      return collectionRef(collectionName);
    },
    // A valódi Firestore az ugyanazokat a dokumentumokat érintő tranzakciókat
    // sorba állítja. Itt minden tranzakció egymás után fut, így a párhuzamos
    // triggerfutások tesztje ugyanazt a sorrendiséget látja.
    runTransaction(callback) {
      const run = transactionQueue.then(async () => {
        const transaction = createTransaction();
        const result = await callback(transaction);
        transaction.commit();
        return result;
      });
      transactionQueue = run.catch(() => {});
      return run;
    }
  };

  return {
    db,
    writes,
    getData: (pathName) => documents.get(pathName),
    hasDocument: (pathName) => documents.has(pathName)
  };
}

// Az admin.auth() helyettesítője: a deleteUser hívásait jegyzi fel. A users
// tömbben nem szereplő fiók törlése a valódi SDK auth/user-not-found hibáját adja.
// providers: uid -> szolgáltatók listája a getUser válaszához (providerData).
function createAuthMock({ users, providers = {} } = {}) {
  const known = users ? new Set(users) : null;
  const deleted = [];
  const lookups = [];
  const notFound = () => Object.assign(new Error('There is no user record corresponding to the provided identifier.'), { code: 'auth/user-not-found' });
  return {
    deleted,
    lookups,
    async deleteUser(uid) {
      if (known && !known.has(uid)) throw notFound();
      if (known) known.delete(uid);
      deleted.push(uid);
    },
    async getUser(uid) {
      lookups.push(uid);
      if (!Object.hasOwn(providers, uid)) throw notFound();
      return { uid, providerData: providers[uid].map((providerId) => ({ providerId })) };
    }
  };
}

function loadFunctions({ db = createFirestoreMock().db, secretValue = 'test-resend-key', adminAuth = createAuthMock() } = {}) {
  const indexPath = path.resolve(__dirname, '../../index.js');
  const source = fs.readFileSync(indexPath, 'utf8');
  const exposeForTests = `
module.exports.__test = {
  htmlEscape,
  icsEscape,
  singleLineText,
  sanitizeDisplayName,
  requireAuth,
  requireString,
  getClassStartDate,
  canCancelBookingData,
  bookingFieldsFromClass,
  classChangeKind,
  formatHungarianDate,
  formatBudapestDateTime,
  sendEmail,
  buildICS,
  googleCalendarUrl,
  bookingConfirmationHtml,
  isClassFull,
  spotWasFreed,
  selectWaitlistRecipients,
  sendEmailBatch,
  sendEmailBatchWithRetry,
  waitlistSpotHtml,
  classCancelledHtml,
  classMovedHtml,
  waitlistClassCancelledHtml,
  classChangeSubject,
  adminClassChangeSubject,
  adminClassChangeHtml,
  handleClassScheduleChange,
  bookingStartDate,
  bookingClassHasStarted,
  nextNoticeSweepAt,
  sendClassReminders,
  reminderHtml,
  adminClassSyncFailedSubject,
  adminClassSyncFailedHtml,
  removeWaitlistEntriesForBooking,
  birthdayHtml,
  budapestDateParts,
  birthdayMonthDaysFor,
  selectBirthdayRecipients
};`;

  const passthrough = (...args) => args.at(-1);
  const firestore = Object.assign(() => db, {
    Timestamp: { fromDate: (date) => new TestTimestamp(date) },
    FieldValue: {
      serverTimestamp: () => SERVER_TIMESTAMP,
      increment: (amount) => ({ __increment: amount }),
      delete: () => DELETE_FIELD
    }
  });
  const firebaseAdmin = { initializeApp() {}, firestore, auth: () => adminAuth };
  const modules = {
    'firebase-functions/v2/firestore': {
      onDocumentCreated: passthrough,
      onDocumentDeleted: passthrough,
      onDocumentUpdated: passthrough
    },
    'firebase-functions/v2/scheduler': { onSchedule: passthrough },
    'firebase-functions/v2/https': {
      onCall: passthrough,
      HttpsError: TestHttpsError
    },
    'firebase-functions/params': {
      defineSecret: () => ({ value: () => secretValue })
    },
    'firebase-admin': firebaseAdmin,
    'firebase-admin/firestore': { FieldValue: firestore.FieldValue, Timestamp: firestore.Timestamp }
  };
  const testRequire = (moduleName) => {
    if (Object.hasOwn(modules, moduleName)) return modules[moduleName];
    throw new Error(`Unexpected module import in test harness: ${moduleName}`);
  };

  const testModule = { exports: {} };
  const compile = new Function('exports', 'require', 'module', '__filename', '__dirname', `${source}\n${exposeForTests}`);
  compile(testModule.exports, testRequire, testModule, indexPath, path.dirname(indexPath));
  return testModule.exports;
}

module.exports = {
  DELETE_FIELD,
  SERVER_TIMESTAMP,
  TestHttpsError,
  TestTimestamp,
  createAuthMock,
  createFirestoreMock,
  loadFunctions
};
