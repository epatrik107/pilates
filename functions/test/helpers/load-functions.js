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
// A FieldPath.documentId() helyettesítője (rendezés a dokumentum azonosítója szerint).
const DOCUMENT_ID = Object.freeze({ __documentId: true });
// A valódi Firestore egy kötegben (WriteBatch) legfeljebb ennyi írást fogad el.
const MAX_BATCH_WRITES = 500;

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
  // Minden olvasás (tranzakción kívül és belül is): { type: 'doc', path } vagy
  // { type: 'query', collectionName, size }. A költséget ellenőrző tesztekhez.
  const reads = [];
  // Minden sikeresen véglegesített köteg (db.batch()) írásainak száma.
  const batches = [];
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
    ref.get = async () => {
      reads.push({ type: 'doc', path: ref.path });
      return snapshot(ref, documents.get(ref.path));
    };
    // Mint az Admin SDK set()-je merge nélkül: a teljes dokumentumot felülírja.
    ref.set = async (data) => {
      documents.set(ref.path, { ...data });
      writes.push({ operation: 'set', ref, data });
    };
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
    // Rendezés nélkül a beszúrás sorrendje marad (a meglévő tesztek erre építenek).
    if (query.orderField !== undefined) {
      if (query.orderField !== DOCUMENT_ID) throw new Error('Unsupported test orderBy: only FieldPath.documentId()');
      entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    if (query.cursor !== undefined) {
      if (query.orderField !== DOCUMENT_ID) throw new Error('Test startAfter() needs orderBy(FieldPath.documentId())');
      const afterId = typeof query.cursor === 'string' ? query.cursor : query.cursor.id;
      entries = entries.filter((entry) => entry.id > afterId);
    }
    if (query.limitValue !== undefined) entries = entries.slice(0, query.limitValue);
    // select(): a találat csak a kért mezőket hordozza, és csak ha léteznek.
    if (query.fields !== undefined) {
      entries = entries.map((entry) => {
        const full = entry.data();
        const projected = {};
        for (const field of query.fields) {
          if (Object.hasOwn(full, field)) projected[field] = full[field];
        }
        return snapshot(entry.ref, projected);
      });
    }
    reads.push({ type: 'query', collectionName: query.collectionName, size: entries.length });

    return {
      docs: entries,
      size: entries.length,
      empty: entries.length === 0
    };
  }

  function queryRef(collectionName, filters = [], limitValue, extras = {}) {
    return {
      kind: 'query',
      collectionName,
      filters,
      limitValue,
      ...extras,
      where(field, operator, value) {
        return queryRef(collectionName, [...filters, [field, operator, value]], limitValue, extras);
      },
      limit(value) {
        return queryRef(collectionName, filters, value, extras);
      },
      orderBy(field) {
        return queryRef(collectionName, filters, limitValue, { ...extras, orderField: field });
      },
      startAfter(cursor) {
        return queryRef(collectionName, filters, limitValue, { ...extras, cursor });
      },
      select(...fields) {
        return queryRef(collectionName, filters, limitValue, { ...extras, fields });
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
        reads.push({ type: 'doc', path: ref.path });
        return snapshot(ref, documents.get(ref.path));
      },
      async getAll(...refs) {
        if (refs.length < 1) throw new Error('Function "Transaction.getAll()" requires at least 1 argument.');
        assertNoWrites();
        refs.forEach((ref) => reads.push({ type: 'doc', path: ref.path }));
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

  // Kötegelt írás (WriteBatch), a valódi Admin SDK szabályaival: a commit
  // egyszerre érvényesít mindent vagy semmit, nem létező dokumentum update-je
  // NOT_FOUND hibával az egész köteget elbuktatja, egy köteg legfeljebb
  // MAX_BATCH_WRITES írást visz, és commit után a köteg nem használható újra.
  function createBatch() {
    const pending = [];
    let committed = false;
    const assertOpen = () => {
      if (committed) throw new Error('Cannot modify a WriteBatch that has been committed.');
    };
    const batch = {
      set(ref, data) { assertOpen(); pending.push({ operation: 'set', ref, data }); return batch; },
      update(ref, patch) { assertOpen(); pending.push({ operation: 'update', ref, data: patch }); return batch; },
      delete(ref) { assertOpen(); pending.push({ operation: 'delete', ref }); return batch; },
      async commit() {
        assertOpen();
        committed = true;
        if (pending.length > MAX_BATCH_WRITES) {
          throw Object.assign(new Error(`3 INVALID_ARGUMENT: maximum ${MAX_BATCH_WRITES} writes allowed per request`), { code: 3 });
        }
        const next = new Map(documents);
        for (const { operation, ref, data } of pending) {
          if (operation === 'set') next.set(ref.path, { ...data });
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
        batches.push(pending.length);
      }
    };
    return batch;
  }

  const db = {
    collection(collectionName) {
      return collectionRef(collectionName);
    },
    batch() {
      return createBatch();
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
    reads,
    batches,
    // A teljes tár másolata (útvonal -> adat), összehasonlításhoz.
    dump: () => Object.fromEntries([...documents.entries()].map(([key, value]) => [key, { ...value }])),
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
  onlyInstructorPhotoChanged,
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
  selectBirthdayRecipients,
  cleanupClassInstructorPhotos,
  runClassPhotoCleanup
};`;

  const passthrough = (...args) => args.at(-1);
  const firestore = Object.assign(() => db, {
    Timestamp: { fromDate: (date) => new TestTimestamp(date) },
    FieldValue: {
      serverTimestamp: () => SERVER_TIMESTAMP,
      increment: (amount) => ({ __increment: amount }),
      delete: () => DELETE_FIELD
    },
    FieldPath: { documentId: () => DOCUMENT_ID }
  });
  const firebaseAdmin = { initializeApp() {}, firestore, auth: () => adminAuth };
  const modules = {
    'node:util': require('node:util'),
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
    'firebase-admin/firestore': { FieldValue: firestore.FieldValue, Timestamp: firestore.Timestamp, FieldPath: firestore.FieldPath }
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
  DOCUMENT_ID,
  SERVER_TIMESTAMP,
  TestHttpsError,
  TestTimestamp,
  createAuthMock,
  createFirestoreMock,
  loadFunctions
};
