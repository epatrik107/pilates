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
    return ref;
  }

  function querySnapshot(query) {
    let entries = [...documents.entries()]
      .filter(([key]) => key.startsWith(`${query.collectionName}/`))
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

  const transaction = {
    async get(ref) {
      if (ref.kind === 'query') return querySnapshot(ref);
      return snapshot(ref, documents.get(ref.path));
    },
    set(ref, data) {
      documents.set(ref.path, data);
      writes.push({ operation: 'set', ref, data });
    },
    update(ref, patch) {
      const current = documents.get(ref.path) || {};
      documents.set(ref.path, applyPatch(current, patch));
      writes.push({ operation: 'update', ref, data: patch });
    },
    delete(ref) {
      documents.delete(ref.path);
      writes.push({ operation: 'delete', ref });
    }
  };

  const db = {
    collection(collectionName) {
      const query = queryRef(collectionName);
      return {
        doc: (id) => documentRef(collectionName, id),
        where: query.where.bind(query),
        get: query.get.bind(query)
      };
    },
    // A valódi Firestore az ugyanazokat a dokumentumokat érintő tranzakciókat
    // sorba állítja. Itt minden tranzakció egymás után fut, így a párhuzamos
    // triggerfutások tesztje ugyanazt a sorrendiséget látja.
    runTransaction(callback) {
      const run = transactionQueue.then(() => callback(transaction));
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

function loadFunctions({ db = createFirestoreMock().db, secretValue = 'test-resend-key' } = {}) {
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
  const firebaseAdmin = { initializeApp() {}, firestore };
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
  createFirestoreMock,
  loadFunctions
};
