// background/db.js - IndexedDB-backed download history and small storage helpers
import {
  STORAGE_VERSION_KEY,
  LEGACY_LAST_ACCESS_KEY,
  CREATOR_FLAG_KEY,
  HISTORY_SYNC_LIMIT,
  HISTORY_SYNC_BYTES,
  HISTORY_SYNC_WAKE,
} from "./constants.js";
import { hasUnpairedSurrogate } from "./util.js";

const HISTORY_DB_NAME = "kdownloaderHistory";
const HISTORY_DB_VERSION = 3;
const HISTORY_STORE = "records";
const IMPORT_STORE = "importRecords";
const IMPORT_META_STORE = "importSessions";
const ACTIVE_GENERATION_ID = "__active_generation__";
const BUCKETS_ID = "__relay_buckets__";
const DIRTY_ID = "__relay_dirty__";
const HISTORY_SCHEMA_VERSION = 2;
const HISTORY_STATUSES = new Set(["complete", "partial", "empty"]);
const HANDLED_STATUSES = new Set(["complete", "empty"]);
const RETIRED_GENERATION_TTL_MS = 60 * 60 * 1000;
const ABANDONED_IMPORT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMPORT_RECORDS = 1_000_000;
const MAX_IMPORT_CHUNKS = 4096;
const MAX_IMPORT_SESSIONS = 8;
const HISTORY_PAGE_SIZE = 512;
const MAX_IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_BYTES = 256 * 1024 * 1024;
const MAX_IMPORT_JSON_CODE_UNITS = 64 * 1024 * 1024;
const MAX_HISTORY_BATCH_ITEMS = 10_000;
const MAX_HISTORY_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_IDENTITY_LENGTH = 4096;
const MAX_CREATOR_FLAGS = 10_000;
const MAX_FLAG_IDENTITY_LENGTH = 512;
// Two JSON strings may double in length when quotes or backslashes are escaped.
const MAX_FLAG_KEY_LENGTH = 4 * MAX_FLAG_IDENTITY_LENGTH + 7;
const MAX_CREATOR_FLAGS_BYTES = 2 * 1024 * 1024;
const HISTORY_SOURCES = new Set(["default", "coomerfans"]);
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/i;
const UTF8_ENCODER = new TextEncoder();

let historyDbPromise = null;
let revisionCounter = 0;
let activeGenerationCache;
let legacyPawchiveCache = { generation: undefined, hasLegacy: true };

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionToPromise(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

function openHistoryDB() {
  if (historyDbPromise) return historyDbPromise;
  historyDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      let historyStore;
      if (!db.objectStoreNames.contains(HISTORY_STORE)) {
        historyStore = db.createObjectStore(HISTORY_STORE, {
          keyPath: ["source", "service", "userId", "postId"],
        });
      } else {
        historyStore = request.transaction.objectStore(HISTORY_STORE);
      }
      for (const indexName of ["creator", "status"]) {
        if (historyStore.indexNames.contains(indexName)) historyStore.deleteIndex(indexName);
      }

      let importStore;
      if (!db.objectStoreNames.contains(IMPORT_STORE)) {
        importStore = db.createObjectStore(IMPORT_STORE, {
          keyPath: ["sessionId", "source", "service", "userId", "postId"],
        });
      } else {
        importStore = request.transaction.objectStore(IMPORT_STORE);
      }
      if (importStore.indexNames.contains("sessionId")) importStore.deleteIndex("sessionId");
      if (!db.objectStoreNames.contains(IMPORT_META_STORE)) {
        db.createObjectStore(IMPORT_META_STORE, { keyPath: "sessionId" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        historyDbPromise = null;
        activeGenerationCache = undefined;
        legacyPawchiveCache = { generation: undefined, hasLegacy: true };
      };
      resolve(db);
    };
    request.onerror = () => {
      historyDbPromise = null;
      reject(request.error || new Error("Failed to open history database"));
    };
    request.onblocked = () => {
      console.warn("[Background] history database upgrade is blocked");
    };
  });
  return historyDbPromise;
}

function normalizedIdentity(value, field, strict) {
  if (strict && (typeof value !== "string" || !value.trim())) {
    throw new Error(`Invalid history record: ${field} must be a non-empty string`);
  }
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(`Invalid history record: missing ${field}`);
  if (normalized.length > MAX_IDENTITY_LENGTH
      || /[\x00-\x1f\x7f]/.test(normalized)
      || hasUnpairedSurrogate(normalized, MAX_IDENTITY_LENGTH)) {
    throw new Error(
      `Invalid history record: ${field} is too long or contains control characters or an unpaired UTF-16 surrogate`
    );
  }
  return normalized;
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function normalizedIsoTimestamp(value, label) {
  if (typeof value !== "string" || value.length > 64) {
    throw new Error(`${label} must be a timezone-qualified ISO 8601 timestamp`);
  }
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) {
    throw new Error(`${label} must be a timezone-qualified ISO 8601 timestamp`);
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    fraction, zone, , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
  const offsetMinute = offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);
  if (
    month < 1 || month > 12
    || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 59
    || offsetHour > 14 || offsetMinute > 59
    || (offsetHour === 14 && offsetMinute !== 0)
    || (fraction !== undefined && fraction.length > 9)
    || (!/^z$/i.test(zone) && offsetHourText === undefined)
  ) {
    throw new Error(`${label} must be a valid timezone-qualified ISO 8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${label} must be a valid timezone-qualified ISO 8601 timestamp`);
  }
  return new Date(parsed).toISOString();
}

function normalizedImportSessionId(value) {
  if (typeof value !== "string" || !value || [ACTIVE_GENERATION_ID, BUCKETS_ID, DIRTY_ID].includes(value)
      || value.length > 128 || /[\0-\x1f\x7f]/.test(value)) {
    throw new Error("Invalid import session id");
  }
  return value;
}

function normalizeSource(value, strict) {
  if (strict && (typeof value !== "string" || !value.trim())) {
    throw new Error("Invalid history record: source must be a non-empty string");
  }
  const normalized = String(value || "default").trim().toLowerCase() || "default";
  // Older Pawchive callers briefly emitted a site name as the source. Pawchive
  // shares the default history namespace; preserve those records on import.
  const source = normalized === "pawchive" ? "default" : normalized;
  if (!HISTORY_SOURCES.has(source)) {
    if (strict) throw new Error(`Invalid history record source: ${source}`);
    return "default";
  }
  return source;
}

function usesSharedHistorySource(value) {
  return normalizeSource(value, false) === "default";
}

function normalizeCount(value, field, strict, fallback = 0) {
  if (strict && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`Invalid history record: ${field} must be a non-negative safe integer`);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function estimateRecordBytes(record) {
  return 256 + (
    record.source.length +
    record.service.length +
    record.userId.length +
    record.postId.length +
    record.status.length +
    record.updatedAt.length
  ) * 2;
}

export function normalizeHistoryRecord(input, { strict = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid history record: expected object");
  }

  const status = input.status === undefined ? "complete" : input.status;
  if (!HISTORY_STATUSES.has(status)) {
    throw new Error(`Invalid history record status: ${String(status)}`);
  }

  if (strict) {
    for (const field of ["source", "service", "userId", "postId", "status", "totalCount", "successCount", "failedCount", "updatedAt"]) {
      if (!Object.prototype.hasOwnProperty.call(input, field)) {
        throw new Error(`Invalid history record: missing ${field}`);
      }
    }
  }

  const totalCount = normalizeCount(input.totalCount, "totalCount", strict, status === "empty" ? 0 : 1);
  const successCount = normalizeCount(input.successCount, "successCount", strict, status === "empty" ? 0 : totalCount);
  const failedCount = normalizeCount(input.failedCount, "failedCount", strict, Math.max(0, totalCount - successCount));
  const updatedAt = input.updatedAt === undefined
    ? new Date().toISOString()
    : normalizedIsoTimestamp(input.updatedAt, "Invalid history record: updatedAt");

  if (status === "empty" && (totalCount !== 0 || successCount !== 0 || failedCount !== 0)) {
    throw new Error("Invalid empty history record counts");
  }
  if (successCount + failedCount > totalCount) {
    throw new Error("Invalid history record counts");
  }

  const record = {
    source: normalizeSource(input.source, strict),
    service: normalizedIdentity(input.service, "service", strict),
    userId: normalizedIdentity(input.userId, "userId", strict),
    postId: normalizedIdentity(input.postId, "postId", strict),
    status,
    totalCount,
    successCount,
    failedCount,
    updatedAt,
  };
  const approximateBytes = estimateRecordBytes(record);
  if (approximateBytes > 256 * 1024) {
    throw new Error("History record exceeds the 256 KiB safety limit");
  }
  return record;
}

function historyKey(service, userId, postId, source) {
  return [
    normalizeSource(source, false),
    normalizedIdentity(service, "service", false),
    normalizedIdentity(userId, "userId", false),
    normalizedIdentity(postId, "postId", false),
  ];
}

function legacySharedHistoryKey(service, userId, postId) {
  return [
    "pawchive",
    normalizedIdentity(service, "service", false),
    normalizedIdentity(userId, "userId", false),
    normalizedIdentity(postId, "postId", false),
  ];
}

function generationKey(generation, service, userId, postId, source) {
  return [generation, ...historyKey(service, userId, postId, source)];
}

function legacySharedGenerationKey(generation, service, userId, postId) {
  return [generation, ...legacySharedHistoryKey(service, userId, postId)];
}

function preferredHistoryStatus(records) {
  let partial = null;
  for (const record of records) {
    if (!record || !HISTORY_STATUSES.has(record.status)) continue;
    if (HANDLED_STATUSES.has(record.status)) return record.status;
    if (record.status === "partial") partial = "partial";
  }
  return partial;
}

function generationRange(generation) {
  return IDBKeyRange.bound(
    [generation, ""],
    [generation, []]
  );
}

function recordKey(record) {
  return [record.source, record.service, record.userId, record.postId];
}

function duplicateHistoryIdentityError(record) {
  return new Error(
    `Duplicate history identity: ${record.source}/${record.service}/${record.userId}/${record.postId}`
  );
}

export function downloadedItemKey(service, userId, postId, source) {
  return JSON.stringify([
    normalizeSource(source, false),
    String(service || ""),
    String(userId || ""),
    String(postId || ""),
  ]);
}

async function getActiveGeneration() {
  if (activeGenerationCache !== undefined) return activeGenerationCache;
  const db = await openHistoryDB();
  const transaction = db.transaction(IMPORT_META_STORE, "readonly");
  const active = await requestToPromise(
    transaction.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID)
  );
  activeGenerationCache = active && active.generation ? active.generation : null;
  return activeGenerationCache;
}

function stripGeneration(staged) {
  const { sessionId: ignored, ...record } = staged;
  return record;
}

async function readAllHistoryRecords() {
  const db = await openHistoryDB();
  const generation = await getActiveGeneration();
  if (!generation) {
    const transaction = db.transaction(HISTORY_STORE, "readonly");
    return requestToPromise(transaction.objectStore(HISTORY_STORE).getAll());
  }
  const transaction = db.transaction(IMPORT_STORE, "readonly");
  const staged = await requestToPromise(
    transaction.objectStore(IMPORT_STORE).getAll(generationRange(generation))
  );
  return staged.map(stripGeneration);
}


function validateImportEnvelope(envelope, requireRecordCount = false) {
  if (!envelope || envelope.schemaVersion !== HISTORY_SCHEMA_VERSION) {
    throw new Error(`Invalid history JSON: expected schemaVersion ${HISTORY_SCHEMA_VERSION}`);
  }
  normalizedIsoTimestamp(envelope.exportedAt, "Invalid history JSON: exportedAt");
  if (requireRecordCount && (!Number.isInteger(envelope.expectedRecords) || envelope.expectedRecords < 0)) {
    throw new Error("Invalid history import: expectedRecords must be a non-negative integer");
  }
  if (Number.isInteger(envelope.expectedRecords) && envelope.expectedRecords > MAX_IMPORT_RECORDS) {
    throw new Error(`History import exceeds ${MAX_IMPORT_RECORDS} records`);
  }
}

function createSessionId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `import:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

function createHistoryRevision() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `history:${globalThis.crypto.randomUUID()}`;
  }
  revisionCounter++;
  return `history:${Date.now()}:${revisionCounter}:${Math.random().toString(36).slice(2)}`;
}

function revisedActivePointer(current, generation = current?.generation || null, now = Date.now()) {
  return {
    ...(current && typeof current === "object" ? current : {}),
    sessionId: ACTIVE_GENERATION_ID,
    generation,
    revision: createHistoryRevision(),
    updatedAtMs: now,
  };
}

export async function beginImportSession(envelope) {
  validateImportEnvelope(envelope, false);
  if (envelope.expectedRecords !== undefined &&
      (!Number.isInteger(envelope.expectedRecords) || envelope.expectedRecords < 0)) {
    throw new Error("Invalid history import: expectedRecords must be a non-negative integer");
  }
  if (Number.isInteger(envelope.expectedRecords) && envelope.expectedRecords > MAX_IMPORT_RECORDS) {
    throw new Error(`History import exceeds ${MAX_IMPORT_RECORDS} records`);
  }

  // Reclaim earlier abandoned staging data opportunistically even when the
  // browser itself has not restarted since an interrupted import.
  await cleanupHistoryStorage().catch((error) => {
    console.warn("[Background] pre-import history cleanup failed", error);
  });

  const sessionId = createSessionId();
  const db = await openHistoryDB();
  const transaction = db.transaction([IMPORT_META_STORE, HISTORY_STORE], "readwrite");
  const done = transactionToPromise(transaction);
  const metaStore = transaction.objectStore(IMPORT_META_STORE);
  let operationError = null;
  const legacyRequest = transaction.objectStore(HISTORY_STORE).getAllKeys(undefined, 1);
  const sessionsRequest = metaStore.getAll();
  sessionsRequest.onsuccess = () => {
    try {
      const sessions = sessionsRequest.result;
      const storedSessions = sessions.filter((entry) => entry.sessionId !== ACTIVE_GENERATION_ID && !entry.receipt);
      if (storedSessions.length >= MAX_IMPORT_SESSIONS) {
        throw new Error(`History import session limit (${MAX_IMPORT_SESSIONS}) reached`);
      }
      const receipts = sessions.filter((entry) => entry.receipt)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      for (const receipt of receipts.slice(MAX_IMPORT_SESSIONS - 1)) metaStore.delete(receipt.sessionId);
      const generation = sessions.find((entry) => entry.sessionId === ACTIVE_GENERATION_ID)?.generation;
      const populated = generation
        ? sessions.some((entry) => entry.sessionId === generation && entry.receivedRecords > 0)
        : legacyRequest.result.length > 0;
      metaStore.put({
        sessionId,
        paged: populated,
        schemaVersion: HISTORY_SCHEMA_VERSION,
        exportedAt: normalizedIsoTimestamp(envelope.exportedAt, "Invalid history JSON: exportedAt"),
        expectedRecords: envelope.expectedRecords ?? null,
        receivedRecords: 0,
        receivedBytes: 2,
        nextSequence: 0,
        chunks: {},
        state: "active",
        updatedAtMs: Date.now(),
      });
    } catch (error) {
      operationError = error;
      transaction.abort();
    }
  };
  try {
    await done;
  } catch (error) {
    throw operationError || error;
  }
  return sessionId;
}

async function calculateImportChunkDigest(records) {
  const bytes = UTF8_ENCODER.encode(JSON.stringify(records));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

// Only await IndexedDB requests inside the transaction so the browser keeps it active.
async function runImportTransaction(stores, operation) {
  const db = await openHistoryDB();
  const transaction = db.transaction(stores, "readwrite");
  const done = transactionToPromise(transaction);
  // A failed request also rejects done. Preserve the more specific request error.
  done.catch(() => {});
  try {
    const result = await operation(transaction);
    await done;
    return result;
  } catch (error) {
    try { transaction.abort(); } catch { /* already aborted */ }
    await done.catch(() => {});
    throw error;
  }
}

function addStagedRows(store, sessionId, records) {
  return new Promise((resolve, reject) => {
    let last;
    for (const record of records) {
      const request = store.add({ sessionId, ...record });
      request.onerror = () => reject(request.error?.name === "ConstraintError"
        ? duplicateHistoryIdentityError(record)
        : request.error);
      last = request;
    }
    // IndexedDB executes requests in order. Only the final success needs a callback.
    last.onsuccess = () => resolve();
  });
}

// The empty source is reserved for temporary pages, never live history.
async function readStagedPage(store, sessionId, index) {
  const page = await requestToPromise(store.get([sessionId, "", "", "", index]));
  if (!page?.records?.length) throw new Error("Missing history import page");
  return page.records;
}

async function stageImportRecords(store, meta, records) {
  const { sessionId } = meta;
  if (meta.paged) {
    // Exports are in primary-key order. Disjoint ranges need no per-row writes
    // or in-memory index to detect duplicates across chunks.
    records.sort((a, b) => compareCompoundKeys(recordKey(a), recordKey(b)));
    if (!meta.lastKey || compareCompoundKeys(meta.lastKey, recordKey(records[0])) < 0) {
      meta.pageCount ??= 0;
      for (let i = 0; i < records.length; i += HISTORY_PAGE_SIZE) {
        store.add({
          sessionId, source: "", service: "", userId: "", postId: meta.pageCount++,
          records: records.slice(i, i + HISTORY_PAGE_SIZE),
        });
      }
      meta.lastKey = recordKey(records.at(-1));
      return;
    }

    // For overlapping ranges fall back once to the unique compound key.
    for (let index = 0; index < meta.pageCount; index++) {
      const page = await readStagedPage(store, sessionId, index);
      await addStagedRows(store, sessionId, page);
      store.delete([sessionId, "", "", "", index]);
    }
    meta.paged = false;
  }
  await addStagedRows(store, sessionId, records);
}

export async function appendImportChunk(sessionId, records, options = {}) {
  sessionId = normalizedImportSessionId(sessionId);
  if (!Array.isArray(records)) throw new Error("Import chunk records must be an array");
  if (records.length === 0) throw new Error("Import chunk records must not be empty");
  if (records.length > 5000) throw new Error("Import chunk exceeds 5000 records");
  const normalized = [];
  const identities = new Set();
  let normalizedBytes = 0;
  for (const input of records) {
    const record = normalizeHistoryRecord(input, { strict: true });
    normalizedBytes += estimateRecordBytes(record);
    if (normalizedBytes > MAX_IMPORT_CHUNK_BYTES) {
      throw new Error("Import chunk exceeds the 8 MiB safety limit");
    }
    const identity = JSON.stringify(recordKey(record));
    if (identities.has(identity)) throw duplicateHistoryIdentityError(record);
    identities.add(identity);
    normalized.push(record);
  }
  const digest = await calculateImportChunkDigest(normalized);
  await runImportTransaction([IMPORT_STORE, IMPORT_META_STORE], async (transaction) => {
    const metaStore = transaction.objectStore(IMPORT_META_STORE);
    const meta = await requestToPromise(metaStore.get(sessionId));
    if (!meta || meta.state !== "active") throw new Error("Import session is not active");
    const sequence = options.sequence ?? meta.nextSequence;
    if (!Number.isInteger(sequence) || sequence < 0) throw new Error("Invalid import chunk sequence");
    if (sequence >= MAX_IMPORT_CHUNKS) throw new Error(`Import exceeds ${MAX_IMPORT_CHUNKS} chunks`);
    if (sequence < meta.nextSequence) {
      if (meta.chunks[String(sequence)] !== digest) throw new Error("Import chunk retry digest does not match");
      meta.updatedAtMs = Date.now();
      metaStore.put(meta);
      return;
    }
    if (sequence !== meta.nextSequence) throw new Error("Import chunks must be appended in order");
    if (meta.receivedRecords + normalized.length > MAX_IMPORT_RECORDS) {
      throw new Error(`History import exceeds ${MAX_IMPORT_RECORDS} records`);
    }
    if (meta.expectedRecords !== null && meta.receivedRecords + normalized.length > meta.expectedRecords) {
      throw new Error("Import chunk exceeds the declared record count");
    }
    if (meta.receivedBytes + normalizedBytes > MAX_IMPORT_BYTES) {
      throw new Error("History import exceeds the 256 MiB safety limit");
    }
    await stageImportRecords(transaction.objectStore(IMPORT_STORE), meta, normalized);
    meta.chunks[String(sequence)] = digest;
    meta.nextSequence++;
    meta.receivedRecords += normalized.length;
    meta.receivedBytes += normalizedBytes;
    meta.updatedAtMs = Date.now();
    metaStore.put(meta);
  });
  return { accepted: normalized.length };
}

async function missingHistoryKeys(store, keys) {
  if (!keys.length) return [];
  const range = IDBKeyRange.bound(keys[0], keys.at(-1));
  const existing = await requestToPromise(store.getAllKeys(range, keys.length + 1));
  if (!existing.length) return keys;
  if (existing.length > keys.length) {
    // Sparse imports can span millions of unrelated local records.
    const found = await Promise.all(keys.map((key) => requestToPromise(store.getKey(key))));
    return keys.filter((_, index) => found[index] === undefined);
  }
  let index = 0;
  return keys.filter((key) => {
    while (index < existing.length && compareCompoundKeys(existing[index], key) < 0) index++;
    return index === existing.length || compareCompoundKeys(existing[index], key) !== 0;
  });
}

async function missingRows(live, prefix, records, knownMissing = false) {
  if (!records.length) return [];
  const keys = records.map(record => [...prefix, ...recordKey(record)]);
  const missing = new Set(knownMissing ? keys : await missingHistoryKeys(live, keys));
  const shared = keys.filter(key => missing.has(key) && key[prefix.length] === "default");
  const legacy = shared.length ? await requestToPromise(live.getAllKeys(IDBKeyRange.bound(
    [...prefix, "pawchive", ""], [...prefix, "pawchive", []]
  ), 1)) : [];
  if (legacy.length) {
    const aliases = shared.map(key => [...prefix, "pawchive", ...key.slice(-3)]);
    const absent = new Set(await missingHistoryKeys(live, aliases));
    aliases.forEach((key, i) => { if (!absent.has(key)) missing.delete(shared[i]); });
  }
  return records.filter((_, i) => missing.has(keys[i]));
}

async function mergeStagedHistory(transaction, meta, pointer) {
  const { generation } = pointer;
  const staged = transaction.objectStore(IMPORT_STORE);
  const live = generation ? staged : transaction.objectStore(HISTORY_STORE);
  const prefix = generation ? [generation] : [];
  let added = 0;
  let bytes = 0;
  let processed = 0;
  let after = null;
  for (let index = 0; processed < meta.receivedRecords; index++) {
    let records;
    if (meta.paged) {
      records = await readStagedPage(staged, meta.sessionId, index);
    } else {
      const range = after
        ? IDBKeyRange.bound([meta.sessionId, ...after], [meta.sessionId, []], true)
        : generationRange(meta.sessionId);
      records = (await requestToPromise(staged.getAll(range, HISTORY_PAGE_SIZE))).map(stripGeneration);
      if (!records.length) throw new Error("Missing staged history records");
      after = recordKey(records.at(-1));
    }
    processed += records.length;
    const additions = await missingRows(live, prefix, records);
    journalIdentities(transaction, pointer, additions);
    queueHistoryRows(transaction, pointer, additions);
    additions.forEach(record => {
      live.add(generation ? { sessionId: generation, ...record } : record);
      added++;
      bytes += estimateRecordBytes(record);
    });
  }
  if (processed !== meta.receivedRecords) throw new Error("Invalid staged history count");
  staged.delete(generationRange(meta.sessionId));
  return { added, bytes };
}

async function finishImport(sessionId, clear) {
  const result = await runImportTransaction(
    [IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE],
    async (transaction) => {
      const store = transaction.objectStore(IMPORT_META_STORE);
      const meta = await requestToPromise(store.get(sessionId));
      if (!meta) throw new Error("Import session not found");
      if (meta.state === "committed") return { summary: meta.summary };
      if (meta.state !== "active") throw new Error("Import session is not active");
      if (meta.expectedRecords !== null && meta.receivedRecords !== meta.expectedRecords) {
        throw new Error(`Import record count mismatch: expected ${meta.expectedRecords}, received ${meta.receivedRecords}`);
      }
      const active = await requestToPromise(store.get(ACTIVE_GENERATION_ID));
      const generation = active?.generation || null;
      const current = generation ? await requestToPromise(store.get(generation)) : null;
      if (generation && !current) throw new Error("Missing active history metadata");
      const now = Date.now();
      const committed = {
        sessionId, state: "committed", updatedAtMs: now,
        receivedRecords: meta.receivedRecords, receivedBytes: meta.receivedBytes,
        expectedRecords: meta.expectedRecords,
      };

      // Promote the staged rows directly only for an empty destination or explicit clear.
      const canPromote = !meta.paged && meta.receivedRecords > 0 && !current?.receivedRecords;
      const live = transaction.objectStore(generation ? IMPORT_STORE : HISTORY_STORE);
      const range = generation ? generationRange(generation) : undefined;
      const empty = canPromote && !(await requestToPromise(live.getAllKeys(range, 1))).length;
      if (clear || empty) {
        if (current) store.put({ ...current, retiredAtMs: now });
        committed.summary = { added: meta.receivedRecords, skipped: 0 };
        store.put(committed);
        const pointer = revisedActivePointer(active, sessionId, now);
        resetSyncScan(transaction, pointer, clear);
        resetRelayIndex(transaction, pointer);
        if (!generation) pointer.legacyRetiredAtMs = now;
        store.put(pointer);
        return { generation: sessionId, retired: true, summary: committed.summary };
      }

      const pointer = revisedActivePointer(active, generation, now);
      const { added, bytes } = await mergeStagedHistory(transaction, meta, pointer);
      const summary = { added, skipped: meta.receivedRecords - added };
      store.put({ ...committed, summary, receipt: true, retiredAtMs: now });
      if (!added) return { summary };
      if (current) {
        current.receivedRecords += added;
        current.receivedBytes += bytes;
        current.updatedAtMs = now;
        store.put(current);
      }
      store.put(pointer);
      return { generation, retired: false, summary };
    }
  );
  if (result.generation === undefined) return result.summary;
  activeGenerationCache = result.generation;
  legacyPawchiveCache = { generation: undefined, hasLegacy: true };
  await safeIncrementStorageVersion();
  if (!clear) await wakeHistorySync();
  if (result.retired) {
    const timer = setTimeout(() => {
      cleanupHistoryStorage().catch((error) =>
        console.warn("[Background] history generation cleanup failed", error)
      );
    }, RETIRED_GENERATION_TTL_MS);
    timer.unref?.();
  }
  return result.summary;
}

export async function commitImportSession(sessionId) {
  return finishImport(normalizedImportSessionId(sessionId), false);
}

export async function cleanupHistoryStorage(now = Date.now()) {
  const db = await openHistoryDB();
  const transaction = db.transaction(
    [HISTORY_STORE, IMPORT_STORE, IMPORT_META_STORE],
    "readwrite"
  );
  const done = transactionToPromise(transaction);
  const historyStore = transaction.objectStore(HISTORY_STORE);
  const importStore = transaction.objectStore(IMPORT_STORE);
  const metaStore = transaction.objectStore(IMPORT_META_STORE);
  const metaRequest = metaStore.getAll();
  let removedSessions = 0;

  metaRequest.onsuccess = () => {
    const allMeta = Array.isArray(metaRequest.result) ? metaRequest.result : [];
    const activePointer = allMeta.find(
      (entry) => entry?.sessionId === ACTIVE_GENERATION_ID
    ) || null;
    const activeGeneration = activePointer?.generation || null;
    for (const entry of allMeta) {
      if (!entry || entry.sessionId === ACTIVE_GENERATION_ID || entry.sessionId === activeGeneration) continue;
      const updatedAt = Number(entry.updatedAtMs || 0);
      const retiredAt = Number(entry.retiredAtMs || 0);
      const stale = entry.state === "committed" && retiredAt > 0
        ? now - retiredAt >= RETIRED_GENERATION_TTL_MS
        : updatedAt > 0 && now - updatedAt >= ABANDONED_IMPORT_TTL_MS;
      if (!stale) continue;
      importStore.delete(generationRange(entry.sessionId));
      metaStore.delete(entry.sessionId);
      removedSessions++;
    }

    const legacyRetiredAt = Number(activePointer?.legacyRetiredAtMs || 0);
    if (legacyRetiredAt > 0 && now - legacyRetiredAt >= RETIRED_GENERATION_TTL_MS) {
      historyStore.clear();
      const { legacyRetiredAtMs: ignored, ...nextPointer } = activePointer;
      metaStore.put(nextPointer);
    }
  };

  await done;
  return { removedSessions };
}

export async function abortImportSession(sessionId) {
  if (!sessionId || typeof sessionId !== "string") return false;
  sessionId = normalizedImportSessionId(sessionId);
  const db = await openHistoryDB();
  const transaction = db.transaction([IMPORT_STORE, IMPORT_META_STORE], "readwrite");
  const done = transactionToPromise(transaction);
  const metaStore = transaction.objectStore(IMPORT_META_STORE);
  const request = metaStore.get(sessionId);
  request.onsuccess = () => {
    const meta = request.result;
    if (meta && meta.state === "committed") return;
    transaction.objectStore(IMPORT_STORE).delete(generationRange(sessionId));
    metaStore.delete(sessionId);
  };
  await done;
  return true;
}

export async function getImportSessionStatus(sessionId) {
  sessionId = normalizedImportSessionId(sessionId);
  const db = await openHistoryDB();
  const transaction = db.transaction(IMPORT_META_STORE, "readonly");
  const meta = await requestToPromise(
    transaction.objectStore(IMPORT_META_STORE).get(sessionId)
  );
  if (!meta) return { state: "missing", receivedRecords: 0, expectedRecords: null };
  return {
    state: meta.state,
    receivedRecords: meta.summary ? meta.summary.added + meta.summary.skipped : meta.receivedRecords,
    expectedRecords: meta.expectedRecords,
    ...(meta.summary && { summary: meta.summary }),
  };
}

async function hasLegacyPawchiveRecords(db, generation) {
  if (legacyPawchiveCache.generation === generation) {
    return legacyPawchiveCache.hasLegacy;
  }
  const storeName = generation ? IMPORT_STORE : HISTORY_STORE;
  const transaction = db.transaction(storeName, "readonly");
  const store = transaction.objectStore(storeName);
  if (typeof store.getKey !== "function") {
    legacyPawchiveCache = { generation, hasLegacy: true };
    return true;
  }
  const range = generation
    ? IDBKeyRange.bound([generation, "pawchive", ""], [generation, "pawchive", []])
    : IDBKeyRange.bound(["pawchive", ""], ["pawchive", []]);
  const foundKey = await requestToPromise(store.getKey(range));
  const hasLegacy = foundKey !== undefined;
  legacyPawchiveCache = { generation, hasLegacy };
  return hasLegacy;
}

export async function getDownloadedStatus(service, userId, postId, source) {
  const db = await openHistoryDB();
  const generation = await getActiveGeneration();
  const needLegacyShared = usesSharedHistorySource(source) && await hasLegacyPawchiveRecords(db, generation);
  const storeName = generation ? IMPORT_STORE : HISTORY_STORE;
  const transaction = db.transaction(storeName, "readonly");
  const store = transaction.objectStore(storeName);
  const primary = requestToPromise(store.get(
    generation
      ? generationKey(generation, service, userId, postId, source)
      : historyKey(service, userId, postId, source)
  ));
  const legacyShared = needLegacyShared
    ? requestToPromise(store.get(
        generation
          ? legacySharedGenerationKey(generation, service, userId, postId)
          : legacySharedHistoryKey(service, userId, postId)
      ))
    : Promise.resolve(undefined);
  return preferredHistoryStatus(await Promise.all([primary, legacyShared]));
}

export async function checkDownloaded(service, userId, postId, source) {
  return HANDLED_STATUSES.has(await getDownloadedStatus(service, userId, postId, source));
}

export async function getDownloadedStatusesMany(items = []) {
  const input = Array.isArray(items) ? items : [];
  if (input.length > MAX_HISTORY_BATCH_ITEMS) {
    throw new Error(`History status batch exceeds ${MAX_HISTORY_BATCH_ITEMS} items`);
  }
  const uniqueItems = new Map();
  let identityBytes = 2;
  let anySharedSource = false;
  for (const item of input) {
    if (!item || !item.service || !item.userId || !item.postId) continue;
    const key = historyKey(item.service, item.userId, item.postId, item.source);
    const serializedKey = JSON.stringify(key);
    identityBytes += UTF8_ENCODER.encode(serializedKey).byteLength + 1;
    if (identityBytes > MAX_HISTORY_BATCH_BYTES) {
      throw new Error("History status batch exceeds the 16 MiB safety limit");
    }
    const existing = uniqueItems.get(serializedKey);
    const isShared = key[0] === "default";
    if (isShared) anySharedSource = true;
    uniqueItems.set(serializedKey, {
      key,
      serializedKey,
      source: key[0],
      service: key[1],
      userId: key[2],
      postId: key[3],
      readLegacyShared: !!existing?.readLegacyShared || isShared,
    });
  }
  const validItems = Array.from(uniqueItems.values());
  if (validItems.length === 0) return {};

  const db = await openHistoryDB();
  const generation = await getActiveGeneration();
  const needLegacyShared = anySharedSource && await hasLegacyPawchiveRecords(db, generation);
  const storeName = generation ? IMPORT_STORE : HISTORY_STORE;
  const transaction = db.transaction(storeName, "readonly");
  const done = transactionToPromise(transaction);
  const primaryResults = new Array(validItems.length);
  const legacySharedResults = needLegacyShared ? new Array(validItems.length) : null;
  const store = transaction.objectStore(storeName);
  validItems.forEach((item, index) => {
    const request = store.get(generation ? [generation, ...item.key] : item.key);
    request.onsuccess = () => { primaryResults[index] = request.result; };
    if (needLegacyShared && item.readLegacyShared) {
      const legacyRequest = store.get(
        generation
          ? [generation, "pawchive", item.service, item.userId, item.postId]
          : ["pawchive", item.service, item.userId, item.postId]
      );
      legacyRequest.onsuccess = () => { legacySharedResults[index] = legacyRequest.result; };
    }
  });
  await done;
  const statuses = {};
  validItems.forEach((item, index) => {
    statuses[item.serializedKey] = legacySharedResults
      ? preferredHistoryStatus([primaryResults[index], legacySharedResults[index]])
      : preferredHistoryStatus([primaryResults[index]]);
  });
  return statuses;
}

export async function checkDownloadedMany(items = []) {
  const statuses = await getDownloadedStatusesMany(items);
  const downloaded = {};
  for (const [key, status] of Object.entries(statuses)) {
    downloaded[key] = HANDLED_STATUSES.has(status);
  }
  return downloaded;
}

async function safeIncrementStorageVersion() {
  revisionCounter++;
  const revision = `${Date.now()}:${revisionCounter}`;
  try {
    await chrome.storage.local.set({ [STORAGE_VERSION_KEY]: revision });
  } catch (error) {
    console.warn("[Background] history revision update failed", error);
  }
  return revision;
}

export async function markDownloaded(recordOrService, userId, postId, source) {
  const record = normalizeHistoryRecord(
    recordOrService && typeof recordOrService === "object"
      ? recordOrService
      : { service: recordOrService, userId, postId, source, status: "complete" }
  );
  await markMultipleDownloaded([record]);
  return record;
}

export async function markMultipleDownloaded(items = []) {
  if (Array.isArray(items) && items.length > MAX_HISTORY_BATCH_ITEMS) {
    throw new Error(`History write batch exceeds ${MAX_HISTORY_BATCH_ITEMS} items`);
  }
  const deduplicated = new Map();
  let batchBytes = 2;
  for (const item of Array.isArray(items) ? items : []) {
    const record = normalizeHistoryRecord(item);
    batchBytes += estimateRecordBytes(record);
    if (batchBytes > MAX_HISTORY_BATCH_BYTES) {
      throw new Error("History write batch exceeds the 16 MiB safety limit");
    }
    deduplicated.set(JSON.stringify([record.source, record.service, record.userId, record.postId]), record);
  }
  if (deduplicated.size === 0) return [];

  const records = Array.from(deduplicated.values());
  const db = await openHistoryDB();
  const transaction = db.transaction(
    [IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE],
    "readwrite"
  );
  const metaStore = transaction.objectStore(IMPORT_META_STORE);
  const metaRequest = metaStore.get(ACTIVE_GENERATION_ID);
  metaRequest.onsuccess = () => {
    const activePointer = metaRequest.result || null;
    const generation = activePointer?.generation || null;
    const pointer = revisedActivePointer(activePointer, generation);
    queueHistoryRows(transaction, pointer, records);
    metaStore.put(pointer);
    if (!generation) {
      const store = transaction.objectStore(HISTORY_STORE);
      if (pointer.relayIndex) {
        const additions = [];
        let remaining = records.length;
        for (const row of records) {
          const check = store.getKey(recordKey(row));
          check.onsuccess = () => {
            if (check.result === undefined) additions.push(row);
            if (!--remaining && additions.length) {
              journalIdentities(transaction, pointer, additions);
              metaStore.put(pointer);
            }
          };
        }
      }
      for (const record of records) store.put(record);
      return;
    }
    const store = transaction.objectStore(IMPORT_STORE);
    const existingRecords = new Array(records.length);
    const generationMetaRequest = metaStore.get(generation);
    let generationMeta;
    let pending = records.length + 1;
    const finalize = () => {
      pending--;
      if (pending > 0) return;
      let addedRecords = 0;
      let byteDelta = 0;
      if (pointer.relayIndex) {
        journalIdentities(transaction, pointer, records.filter((_, i) => !existingRecords[i]));
        metaStore.put(pointer);
      }
      records.forEach((record, index) => {
        const existing = existingRecords[index];
        if (!existing) addedRecords++;
        byteDelta += estimateRecordBytes(record) - (existing ? estimateRecordBytes(existing) : 0);
        store.put({ sessionId: generation, ...record });
      });
      if (!generationMeta) return;
      generationMeta.receivedRecords = Math.max(
        0,
        Number(generationMeta.receivedRecords || 0) + addedRecords
      );
      generationMeta.receivedBytes = Math.max(
        2,
        Number(generationMeta.receivedBytes || 2) + byteDelta
      );
      generationMeta.updatedAtMs = Date.now();
      metaStore.put(generationMeta);
    };
    generationMetaRequest.onsuccess = () => {
      generationMeta = generationMetaRequest.result;
      finalize();
    };
    records.forEach((record, index) => {
      const request = store.get(generationKey(
        generation,
        record.service,
        record.userId,
        record.postId,
        record.source
      ));
      request.onsuccess = () => {
        existingRecords[index] = request.result;
        finalize();
      };
    });
  };
  await transactionToPromise(transaction);
  await safeIncrementStorageVersion();
  if (metaRequest.result?.sync) await wakeHistorySync();
  return records;
}

// The reserved metadata ID cannot be addressed by import RPCs. Its rows form
// a local outbox, outside every live or staged history generation.
const syncRange = () => generationRange(ACTIVE_GENERATION_ID);

// Reserved sessions let the index, history and outbox commit together.
function relayScope(sync) {
  return JSON.stringify([sync.origin, sync.epoch, sync.keys.keyId]);
}

function resetRelayIndex(tx, pointer) {
  const store = tx.objectStore(IMPORT_STORE);
  store.delete(generationRange(BUCKETS_ID));
  store.delete(generationRange(DIRTY_ID));
  delete pointer.relayIndex;
  if (pointer.sync?.keys) {
    pointer.relayIndex = { scope: relayScope(pointer.sync), revision: 0, indexed: 0, built: false };
  }
}

function journalIdentities(tx, pointer, records, ids) {
  const index = pointer.relayIndex;
  if (!index || !records.length) return;
  const store = tx.objectStore(IMPORT_STORE);
  for (let i = 0; i < records.length; i += HISTORY_SYNC_LIMIT) {
    store.put({ sessionId: DIRTY_ID, source: "", service: ++index.revision, userId: "", postId: "",
      keys: records.slice(i, i + HISTORY_SYNC_LIMIT).map(recordKey), ids: ids?.slice(i, i + HISTORY_SYNC_LIMIT) });
  }
}

function queueHistoryRows(transaction, pointer, records) {
  if (!pointer.sync) return;
  const outbox = transaction.objectStore(IMPORT_STORE);
  for (const row of records) {
    outbox.put({ sessionId: ACTIVE_GENERATION_ID, ...row, ticket: pointer.revision });
  }
}

function resetSyncScan(transaction, pointer, clear) {
  if (!pointer.sync) return;
  transaction.objectStore(IMPORT_STORE).delete(syncRange());
  if (clear) {
    delete pointer.sync;
    pointer.syncProvider = "off";
  } else {
    delete pointer.sync.replay;
    delete pointer.sync.compare;
    Object.assign(pointer.sync, { id: createSessionId(), after: null, seeded: false, sent: 0, received: 0 });
  }
}

async function wakeHistorySync() {
  try {
    if (!globalThis.chrome?.alarms || await chrome.alarms.get(HISTORY_SYNC_WAKE)) return;
    if (await readHistorySync()) await chrome.alarms.create(HISTORY_SYNC_WAKE, { delayInMinutes: 0.5 });
  } catch { /* periodic alarm retries pending writes */ }
}

export async function readHistorySync(withCount = false) {
  return (await readHistorySelection(withCount)).sync;
}

export async function readHistorySelection(withCount = false) {
  const db = await openHistoryDB();
  const tx = db.transaction(withCount ? [IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE] : [IMPORT_META_STORE], "readonly");
  const pointer = await requestToPromise(tx.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID));
  const sync = pointer?.sync;
  if (sync && withCount) {
    sync.pending = await requestToPromise(tx.objectStore(IMPORT_STORE).count(syncRange()));
    if (!sync.seeded && !sync.compare && !sync.replay) {
      const store = tx.objectStore(pointer.generation ? IMPORT_STORE : HISTORY_STORE);
      sync.remaining = await requestToPromise(store.count(seedRange(pointer.generation, sync.after)));
    }
  }
  return { provider: sync ? "relay" : pointer?.syncProvider, sync: sync || null };
}

export async function setHistorySync(config, expectedId, provider = "off") {
  if (!["off", "gist", "relay"].includes(provider)) throw Error("invalid");
  return runImportTransaction([IMPORT_META_STORE, IMPORT_STORE], async tx => {
    const store = tx.objectStore(IMPORT_META_STORE);
    const pointer = await requestToPromise(store.get(ACTIVE_GENERATION_ID)) || { sessionId: ACTIVE_GENERATION_ID };
    if (expectedId !== undefined && (pointer.sync?.id || null) !== expectedId) throw Error("Sync settings changed");
    resetSyncScan(tx, pointer, true);
    pointer.syncProvider = config ? "relay" : provider;
    if (config) {
      const { tip, ...connection } = config;
      pointer.sync = { ...connection, id: createSessionId(), after: null, seeded: false, cursor: 0 };
      const index = pointer.relayIndex;
      if (!config.keys || !index?.built || index.scope !== relayScope(config)) {
        resetRelayIndex(tx, pointer);
      } else {
        const { checkpoint, indexed, revision } = index;
        const resumable = checkpoint && checkpoint.revision === indexed &&
          Number.isSafeInteger(tip) && tip >= checkpoint.tip;
        if (resumable) {
          // Always pull from the verified checkpoint, including when replaying offline additions.
          pointer.sync.cursor = checkpoint.tip;
          if (indexed < revision) {
            pointer.sync.replay = { after: indexed, through: revision };
          } else {
            const more = tip > checkpoint.tip;
            Object.assign(pointer.sync, { seeded: true, more, lastSuccess: more ? 0 : Date.now() });
          }
        } else if (tip > 0) {
          pointer.sync.compare = true;
        }
      }
    }
    store.put(pointer);
  });
}

function seedRange(generation, after) {
  const prefix = generation ? [generation] : [];
  return IDBKeyRange.bound(after ? [...prefix, ...after] : [...prefix, ""], [...prefix, []], !!after);
}

export async function nextHistoryBatch() {
  const db = await openHistoryDB();
  const tx = db.transaction([IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE], "readonly");
  const pointer = await requestToPromise(tx.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID));
  const sync = pointer?.sync;
  if (!sync) return null;
  const { generation } = pointer;
  const seed = !sync.seeded;
  if (seed && sync.replay) return { sync, records: [], tickets: [] };
  if (seed && sync.compare) return { sync, compare: true, records: [], tickets: [] };
  const range = seed ? seedRange(generation, sync.after) : syncRange();
  const store = tx.objectStore(seed && !generation ? HISTORY_STORE : IMPORT_STORE);
  const rows = await requestToPromise(store.getAll(range, HISTORY_SYNC_LIMIT + 1));
  const records = [], tickets = [];
  let bytes = 2, after = sync.after;
  for (const row of rows) {
    const record = normalizeHistoryRecord(row, { strict: true });
    const length = UTF8_ENCODER.encode(JSON.stringify(record)).byteLength;
    bytes += 4 * Math.ceil((length + 16) / 3) + 128;
    if (bytes > HISTORY_SYNC_BYTES || records.length === HISTORY_SYNC_LIMIT) break;
    records.push(record);
    if (seed) after = recordKey(row);
    else tickets.push(row.ticket);
  }
  return { sync, records, tickets, after, more: rows.length > records.length };
}

// A packed bucket stores [HMAC, history key] pairs. The digest in the
// primary key lets us compare all buckets without reading their contents.
export async function relayIndexState(id) {
  return runImportTransaction([IMPORT_META_STORE, IMPORT_STORE], async tx => {
    const meta = tx.objectStore(IMPORT_META_STORE);
    const pointer = await requestToPromise(meta.get(ACTIVE_GENERATION_ID));
    if (pointer?.sync?.id !== id) throw Error("changed");
    if (!pointer.relayIndex) {
      resetRelayIndex(tx, pointer);
      meta.put(pointer);
    }
    const keys = await requestToPromise(tx.objectStore(IMPORT_STORE).getAllKeys(generationRange(BUCKETS_ID)));
    return { ...pointer.relayIndex, hashes: new Map(keys.map(key => [key[2], key[3]])) };
  });
}

async function readIndexRows(id, operation) {
  const db = await openHistoryDB();
  const tx = db.transaction([IMPORT_META_STORE, IMPORT_STORE], "readonly");
  const pointer = await requestToPromise(tx.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID));
  if (pointer?.sync?.id !== id) throw Error("changed");
  return operation(tx.objectStore(IMPORT_STORE));
}

const dirtyRange = (after, through) => IDBKeyRange.bound([DIRTY_ID, "", after + 1], [DIRTY_ID, "", through, []]);

export function relayJournalPage(id, after, through) {
  return readIndexRows(id, store => requestToPromise(store.getAll(dirtyRange(after, through), 8)));
}

export function readRelayBuckets(id, hashes) {
  return readIndexRows(id, async store => {
    const rows = await Promise.all([...hashes].map(([bucket, hash]) =>
      requestToPromise(store.get([BUCKETS_ID, "", bucket, hash, ""]))));
    return new Map(rows.map(row => [row.service, new Map(row.entries)]));
  });
}

export function commitRelayIndex(id, state, updates) {
  return runImportTransaction([IMPORT_META_STORE, IMPORT_STORE], async tx => {
    const meta = tx.objectStore(IMPORT_META_STORE);
    const pointer = await requestToPromise(meta.get(ACTIVE_GENERATION_ID));
    const index = pointer?.relayIndex;
    if (pointer?.sync?.id !== id || index?.indexed !== state.indexed || index.built !== state.built) throw Error("changed");
    const store = tx.objectStore(IMPORT_STORE);
    for (const [bucket, { hash, entries }] of updates) {
      const previous = state.hashes.get(bucket);
      if (previous) store.delete([BUCKETS_ID, "", bucket, previous, ""]);
      store.put({ sessionId: BUCKETS_ID, source: "", service: bucket, userId: hash, postId: "", entries });
    }
    // Writes during WebCrypto work have higher revisions and stay journaled.
    if (state.revision > state.indexed) store.delete(dirtyRange(state.indexed, state.revision));
    index.indexed = state.revision;
    index.built = true;
    meta.put(pointer);
  });
}

// Read keys only. Concurrent local additions also enter the transactional outbox.
export async function historyKeyPage(id, after) {
  const db = await openHistoryDB();
  const tx = db.transaction([IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE], "readonly");
  const pointer = await requestToPromise(tx.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID));
  if (pointer?.sync?.id !== id) throw Error("changed");
  const { generation } = pointer;
  const store = tx.objectStore(generation ? IMPORT_STORE : HISTORY_STORE);
  const keys = await requestToPromise(store.getAllKeys(seedRange(generation, after), HISTORY_PAGE_SIZE));
  return generation ? keys.map(key => key.slice(1)) : keys;
}

export async function queueHistoryDiff(id, keys) {
  return runImportTransaction([IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE], async tx => {
    const pointer = await requestToPromise(tx.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID));
    if (pointer?.sync?.id !== id || pointer.sync.seeded) throw Error("changed");
    const { generation } = pointer;
    const live = tx.objectStore(generation ? IMPORT_STORE : HISTORY_STORE);
    const rows = await Promise.all(keys.map(key => requestToPromise(live.get(generation ? [generation, ...key] : key))));
    queueHistoryRows(tx, pointer, rows.map(row => normalizeHistoryRecord(row, { strict: true })));
  });
}

export async function failHistoryBatch(id, error) {
  return runImportTransaction([IMPORT_META_STORE], async tx => {
    const store = tx.objectStore(IMPORT_META_STORE);
    const pointer = await requestToPromise(store.get(ACTIVE_GENERATION_ID));
    if (pointer?.sync?.id !== id) return;
    const sync = pointer.sync;
    sync.failures = Math.min(7, (sync.failures || 0) + 1);
    sync.retryAt = Date.now() + Math.min(3600000, 30000 * 2 ** (sync.failures - 1));
    sync.error = error;
    store.put(pointer);
  });
}

export async function commitHistoryBatch(batch, response) {
  const { sync: snapshot, records, tickets } = batch;
  if (response?.version !== 3 || response.epoch !== snapshot.epoch ||
      typeof response.more !== "boolean" || !Array.isArray(response.changes) ||
      response.changes.length > HISTORY_SYNC_LIMIT || (response.more && !response.changes.length)) {
    throw Error("Invalid sync response");
  }
  let cursor = batch.fetchOnly ? 0 : snapshot.cursor;
  const changes = new Map();
  const identities = new Map();
  for (const [i, change] of response.changes.entries()) {
    if (!Number.isSafeInteger(change.seq) || change.seq <= cursor) throw Error("Invalid sync cursor");
    cursor = change.seq;
    const row = normalizeHistoryRecord(change.record, { strict: true });
    const key = JSON.stringify(recordKey(row));
    if (changes.has(key)) throw Error("Duplicate sync identity");
    changes.set(key, row);
    if (batch.incoming && key === JSON.stringify(recordKey(change.record))) identities.set(row, batch.incoming[i]);
  }
  if (!batch.fetchOnly) {
    if (!Number.isSafeInteger(response.cursor) || response.cursor < cursor ||
        (response.more && response.cursor !== cursor)) throw Error("Invalid sync cursor");
    cursor = response.cursor;
  }
  const result = await runImportTransaction([IMPORT_META_STORE, IMPORT_STORE, HISTORY_STORE], async tx => {
    const meta = tx.objectStore(IMPORT_META_STORE);
    const pointer = await requestToPromise(meta.get(ACTIVE_GENERATION_ID));
    const sync = pointer?.sync;
    if (sync?.id !== snapshot.id || sync.cursor !== snapshot.cursor ||
        sync.seeded !== snapshot.seeded || JSON.stringify(sync.after) !== JSON.stringify(snapshot.after)) return null;
    const outbox = tx.objectStore(IMPORT_STORE);
    const generation = pointer.generation;
    const live = generation ? outbox : tx.objectStore(HISTORY_STORE);
    const prefix = generation ? [generation] : [];
    const rows = [...changes.values()].sort((a, b) => compareCompoundKeys(recordKey(a), recordKey(b)));
    const additions = await missingRows(live, prefix, rows, batch.fetchOnly);
    if (!pointer.relayIndex && sync.keys) resetRelayIndex(tx, pointer);
    const index = pointer.relayIndex;
    if (index && !sync.seeded && !batch.fetchOnly && !index.built && batch.sealed) {
      // Reuse authenticated IDs during a fresh seed, including an empty-device pull.
      if (!sync.after) index.seeding = true;
      if (index.seeding) {
        journalIdentities(tx, pointer, records, batch.sealed.map(row => row.id));
        if (!batch.more) {
          index.built = true;
          delete index.seeding;
        }
      }
    }
    if (index && additions.length) {
      journalIdentities(tx, pointer, additions, additions.map(row => identities.get(row)));
    }
    let added = 0, bytes = 0;
    await Promise.all(additions.map(async row => {
      const write = live.add(generation ? { sessionId: generation, ...row } : row);
      // A local write may race the snapshot. Only the unique key conflict is benign.
      if (batch.fetchOnly) {
        const inserted = await new Promise((resolve, reject) => {
          write.onsuccess = () => resolve(true);
          write.onerror = event => {
            if (write.error?.name !== "ConstraintError") return reject(write.error);
            event.preventDefault();
            event.stopPropagation();
            resolve(false);
          };
        });
        if (!inserted) return;
      } else await requestToPromise(write);
      added++;
      bytes += estimateRecordBytes(row);
    }));
    if (added && generation) {
      const stats = await requestToPromise(meta.get(generation));
      stats.receivedRecords += added;
      stats.receivedBytes += bytes;
      stats.updatedAtMs = Date.now();
      meta.put(stats);
    }
    // A download may have replaced the same queued identity during the fetch.
    if (tickets.length) {
      const key = row => [ACTIVE_GENERATION_ID, ...recordKey(row)];
      const range = IDBKeyRange.bound(key(records[0]), key(records.at(-1)));
      const queued = await requestToPromise(outbox.getAll(range, tickets.length + 1));
      const unchanged = queued.length === tickets.length && queued.every((row, i) =>
        row.ticket === tickets[i] && !compareCompoundKeys(recordKey(row), recordKey(records[i])));
      if (unchanged) outbox.delete(range);
      else await Promise.all(tickets.map(async (ticket, i) => {
        const id = key(records[i]);
        if ((await requestToPromise(outbox.get(id)))?.ticket === ticket) outbox.delete(id);
      }));
    }
    if (!sync.seeded && !batch.fetchOnly) {
      delete sync.compare;
      delete sync.replay;
      sync.after = batch.more ? batch.after : null;
      sync.seeded = !batch.more;
    }
    const pending = await requestToPromise(outbox.getAllKeys(syncRange(), 1));
    // Rebuilding the outbox alone cannot acknowledge changes since the last checkpoint.
    const more = !!snapshot.replay || !!batch.fetchOnly || batch.more || response.more || pending.length > 0;
    const continuing = sync.more || !snapshot.seeded;
    sync.sent = (continuing ? sync.sent || 0 : 0) + records.length;
    sync.received = (continuing ? sync.received || 0 : 0) + rows.length;
    Object.assign(sync, { cursor: batch.fetchOnly ? sync.cursor : cursor, error: "", failures: 0, retryAt: 0, more });
    if (!more) {
      sync.lastSuccess = Date.now();
      if (index) index.checkpoint = { tip: cursor, revision: index.revision };
    }
    meta.put(added ? revisedActivePointer(pointer) : pointer);
    return index && (!index.built || index.indexed !== index.revision) ? { added, more, indexPending: true } : { added, more };
  });
  if (result?.added) await safeIncrementStorageVersion();
  return result;
}

export async function exportDB(maxBytes = Infinity) {
  if (Number.isFinite(maxBytes)) {
    const byteLimit = Math.max(64 * 1024, Math.floor(maxBytes));
    const exportSession = await beginHistoryExport();
    const prefix = `{"schemaVersion":${HISTORY_SCHEMA_VERSION},"exportedAt":${JSON.stringify(exportSession.exportedAt)},"records":[`;
    const suffix = ']}';
    let bytes = UTF8_ENCODER.encode(prefix).byteLength + UTF8_ENCODER.encode(suffix).byteLength;
    const chunks = [prefix];
    let afterKey = null;
    let hasRecords = false;
    while (true) {
      const page = await getHistoryExportPage(
        afterKey,
        Math.min(4 * 1024 * 1024, byteLimit),
        exportSession.generation,
        exportSession.revision
      );
      const pageParts = [];
      for (const record of page.records) {
        const serialized = JSON.stringify(record);
        const fragment = `${hasRecords || pageParts.length > 0 ? ',' : ''}${serialized}`;
        pageParts.push(fragment);
      }
      if (pageParts.length > 0) {
        const pageText = pageParts.join('');
        const pageBytes = UTF8_ENCODER.encode(pageText).byteLength;
        if (bytes + pageBytes > byteLimit) {
          throw new Error(`History export exceeds the ${byteLimit} byte safety limit`);
        }
        chunks.push(pageText);
        bytes += pageBytes;
      }
      hasRecords = hasRecords || pageParts.length > 0;
      if (page.done) break;
      if (!page.nextKey || JSON.stringify(page.nextKey) === JSON.stringify(afterKey)) {
        throw new Error("History export pagination did not advance");
      }
      afterKey = page.nextKey;
    }
    chunks.push(suffix);
    return chunks.join('');
  }

  const out = {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    records: await readAllHistoryRecords(),
  };
  return JSON.stringify(out, null, 2);
}

export async function beginHistoryExport() {
  const db = await openHistoryDB();
  const transaction = db.transaction(IMPORT_META_STORE, "readonly");
  const done = transactionToPromise(transaction);
  const active = await requestToPromise(
    transaction.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID)
  );
  await done;
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    generation: active?.generation || null,
    revision: active?.revision || null,
  };
}

function compareCompoundKeys(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    if (left[index] === right[index]) continue;
    return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function normalizeExportKey(afterKey) {
  if (afterKey === null || afterKey === undefined) return null;
  if (!Array.isArray(afterKey) || afterKey.length !== 4) {
    throw new Error("Invalid history export cursor");
  }
  return [
    afterKey[0] === "pawchive" ? "pawchive" : normalizeSource(afterKey[0], true),
    normalizedIdentity(afterKey[1], "service", true),
    normalizedIdentity(afterKey[2], "userId", true),
    normalizedIdentity(afterKey[3], "postId", true),
  ];
}

export async function getHistoryExportPage(
  afterKey = null,
  maxBytes = 4 * 1024 * 1024,
  generationToken = undefined,
  revisionToken = undefined
) {
  const byteLimit = Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(maxBytes) || 4 * 1024 * 1024));
  const normalizedAfterKey = normalizeExportKey(afterKey);
  if (
    generationToken !== undefined
    && generationToken !== null
    && (typeof generationToken !== "string" || !generationToken || generationToken.length > 128
      || /[\0-\x1f\x7f]/.test(generationToken))
  ) {
    throw new Error("Invalid history export generation");
  }
  if (
    revisionToken !== undefined
    &&
    revisionToken !== null
    && (typeof revisionToken !== "string" || !revisionToken || revisionToken.length > 128
      || /[\0-\x1f\x7f]/.test(revisionToken))
  ) {
    throw new Error("Invalid history export revision");
  }
  if (generationToken === undefined || revisionToken === undefined) {
    if (normalizedAfterKey !== null) {
      throw new Error("History export session is required for continuation pages");
    }
    const exportSession = await beginHistoryExport();
    return getHistoryExportPage(
      null,
      byteLimit,
      exportSession.generation,
      exportSession.revision
    );
  }
  const db = await openHistoryDB();
  const generation = generationToken || null;
  const storeName = generation ? IMPORT_STORE : HISTORY_STORE;
  const transaction = db.transaction([IMPORT_META_STORE, storeName], "readonly");
  const active = await requestToPromise(
    transaction.objectStore(IMPORT_META_STORE).get(ACTIVE_GENERATION_ID)
  );
  if ((active?.generation || null) !== generation || (active?.revision || null) !== revisionToken) {
    throw new Error("History changed during export; retry the export");
  }

  const store = transaction.objectStore(storeName);
  const records = [];
  let bytes = 2;
  let nextKey = normalizedAfterKey;
  while (true) {
    const range = generation
      ? IDBKeyRange.bound(nextKey ? [generation, ...nextKey] : [generation, ""], [generation, []], !!nextKey)
      : (nextKey ? IDBKeyRange.lowerBound(nextKey, true) : undefined);
    const count = Math.min(HISTORY_PAGE_SIZE, 1 + Math.floor((byteLimit - bytes) / 256));
    const page = await requestToPromise(store.getAll(range, count));
    for (const row of page) {
      const record = generation ? stripGeneration(row) : row;
      const recordBytes = estimateRecordBytes(record);
      if (records.length && bytes + recordBytes > byteLimit) {
        return { records, nextKey, done: false, generation, revision: revisionToken };
      }
      records.push(record);
      nextKey = recordKey(record);
      bytes += recordBytes;
    }
    if (page.length < count) {
      return { records, nextKey, done: true, generation, revision: revisionToken };
    }
  }
}

export async function importDB(jsonString) {
  if (!jsonString || typeof jsonString !== "string") {
    throw new Error("Invalid input: expected non-empty JSON string");
  }
  if (jsonString.length > MAX_IMPORT_JSON_CODE_UNITS) {
    throw new Error("History JSON exceeds the 64 MiB safety limit");
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonString);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error.message || String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid history JSON: expected object at root");
  }
  if (parsed.schemaVersion !== HISTORY_SCHEMA_VERSION || !Array.isArray(parsed.records)) {
    throw new Error(`Invalid history JSON: expected schemaVersion ${HISTORY_SCHEMA_VERSION} and records array`);
  }
  validateImportEnvelope(parsed, false);

  const sessionId = await beginImportSession({
    schemaVersion: parsed.schemaVersion,
    exportedAt: parsed.exportedAt,
    expectedRecords: parsed.records.length,
  });
  try {
    for (let offset = 0, sequence = 0; offset < parsed.records.length; offset += 5000, sequence++) {
      await appendImportChunk(sessionId, parsed.records.slice(offset, offset + 5000), { sequence });
    }
    return await commitImportSession(sessionId);
  } catch (error) {
    await abortImportSession(sessionId).catch(() => {});
    throw error;
  }
}

export async function clearDB() {
  const sessionId = await beginImportSession({
    schemaVersion: HISTORY_SCHEMA_VERSION, exportedAt: new Date().toISOString(), expectedRecords: 0,
  });
  try {
    await finishImport(sessionId, true);
  } catch (error) {
    await abortImportSession(sessionId).catch(() => {});
    throw error;
  }
}

export async function cleanupLegacyHistoryMetadata() {
  await chrome.storage.sync.remove(LEGACY_LAST_ACCESS_KEY);
}

export async function getHistoryStats() {
  const db = await openHistoryDB();
  const generation = await getActiveGeneration();
  if (generation) {
    const transaction = db.transaction(IMPORT_META_STORE, "readonly");
    const meta = await requestToPromise(
      transaction.objectStore(IMPORT_META_STORE).get(generation)
    );
    return {
      bytes: Math.max(2, Number(meta?.receivedBytes || 2)),
      records: Math.max(0, Number(meta?.receivedRecords || 0)),
    };
  }
  const transaction = db.transaction(HISTORY_STORE, "readonly");
  const store = transaction.objectStore(HISTORY_STORE);
  const records = await requestToPromise(store.count());
  return { bytes: 0, records };
}

async function loadCreatorFlags() {
  const r = await chrome.storage.local.get(CREATOR_FLAG_KEY);
  const raw = r[CREATOR_FLAG_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { flags: {}, raw: {}, overflow: false };
  }
  const flags = {};
  let count = 0;
  let bytes = 2;
  let overflow = false;
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (key.length > MAX_FLAG_KEY_LENGTH || value !== true) continue;
    const entryBytes = UTF8_ENCODER.encode(JSON.stringify(key)).byteLength + 6;
    if (count >= MAX_CREATOR_FLAGS || bytes + entryBytes > MAX_CREATOR_FLAGS_BYTES) {
      overflow = true;
      continue;
    }
    Object.defineProperty(flags, key, {
      value: true,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    count++;
    bytes += entryBytes;
  }
  return { flags, raw, overflow };
}

async function saveCreatorFlags(flags) {
  if (UTF8_ENCODER.encode(JSON.stringify(flags)).byteLength > MAX_CREATOR_FLAGS_BYTES) {
    throw new Error("Creator flags exceed the 2 MiB storage safety limit");
  }
  await chrome.storage.local.set({ [CREATOR_FLAG_KEY]: flags });
}

function normalizeFlagIdentity(value, field) {
  const normalized = normalizedIdentity(value, field, false);
  if (normalized.length > MAX_FLAG_IDENTITY_LENGTH) {
    throw new Error(`Invalid creator flag ${field}`);
  }
  return normalized;
}

export async function getCreatorFlagsMany(items = []) {
  if (Array.isArray(items) && items.length > MAX_HISTORY_BATCH_ITEMS) {
    throw new Error(`Creator flag batch exceeds ${MAX_HISTORY_BATCH_ITEMS} items`);
  }
  const r = await chrome.storage.local.get(CREATOR_FLAG_KEY);
  const raw = r[CREATOR_FLAG_KEY];
  const flags = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const result = {};
  let identityBytes = 2;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.service || !item.userId) continue;
    const service = normalizeFlagIdentity(item.service, "service");
    const userId = normalizeFlagIdentity(item.userId, "userId");
    const key = JSON.stringify([service, userId]);
    identityBytes += UTF8_ENCODER.encode(key).byteLength + 6;
    if (identityBytes > MAX_CREATOR_FLAGS_BYTES) {
      throw new Error("Creator flag request exceeds the 2 MiB safety limit");
    }
    const legacyKey = service.includes(":") || userId.includes(":")
      ? null
      : `${service}:${userId}`;
    result[key] = (Object.hasOwn(flags, key) && flags[key] === true)
      || (legacyKey !== null && Object.hasOwn(flags, legacyKey) && flags[legacyKey] === true)
      ? true
      : null;
  }
  return result;
}

let creatorFlagMutationQueue = Promise.resolve();

export async function setCreatorFlag(service, userId, value) {
  const normalizedService = normalizeFlagIdentity(service, "service");
  const normalizedUserId = normalizeFlagIdentity(userId, "userId");
  const key = JSON.stringify([normalizedService, normalizedUserId]);
  const legacyKey = normalizedService.includes(":") || normalizedUserId.includes(":")
    ? null
    : `${normalizedService}:${normalizedUserId}`;
  const nextValue = value === true;
  const run = creatorFlagMutationQueue.then(async () => {
    const { flags, overflow } = await loadCreatorFlags();
    if (overflow) {
      throw new Error("Stored creator flags exceed safety limits; refusing a lossy update");
    }
    if (legacyKey !== null) delete flags[legacyKey];
    if (nextValue) {
      if (!Object.hasOwn(flags, key) && Object.keys(flags).length >= MAX_CREATOR_FLAGS) {
        throw new Error(`Creator flags exceed ${MAX_CREATOR_FLAGS} records`);
      }
      flags[key] = true;
    } else {
      delete flags[key];
    }
    await saveCreatorFlags(flags);
    return nextValue;
  });
  creatorFlagMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export const HISTORY_DB_INFO = Object.freeze({
  name: HISTORY_DB_NAME,
  version: HISTORY_DB_VERSION,
  store: HISTORY_STORE,
  schemaVersion: HISTORY_SCHEMA_VERSION,
});
