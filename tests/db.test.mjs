import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function keyToken(key) {
  return JSON.stringify(key);
}

function keyFromPath(value, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map((part) => value[part]);
  return keyPath ? value[keyPath] : undefined;
}

class FakeDOMStringList {
  constructor(values) {
    this.values = values;
  }

  contains(value) {
    return this.values.has(value);
  }

  [Symbol.iterator]() {
    return this.values[Symbol.iterator]();
  }
}

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this.onupgradeneeded = null;
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  dispatch(type, extra = {}) {
    const event = { target: this, ...extra };
    this[`on${type}`]?.(event);
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

class FakeKeyRange {
  static lowerBound(value, open = false) {
    return new FakeKeyRange(value, undefined, open, false);
  }

  static only(value) {
    return new FakeKeyRange(value, value, false, false);
  }

  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }

  constructor(lower, upper, lowerOpen, upperOpen) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }

  includes(value) {
    const lower = compareKeys(value, this.lower);
    const upper = this.upper === undefined ? -1 : compareKeys(value, this.upper);
    return (this.lowerOpen ? lower > 0 : lower >= 0)
      && (this.upperOpen ? upper < 0 : upper <= 0);
  }
}

function compareKeys(a, b) {
  if (Array.isArray(a) !== Array.isArray(b)) return Array.isArray(a) ? 1 : -1;
  if (!Array.isArray(a)) return a === b ? 0 : a < b ? -1 : 1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareKeys(a[i], b[i]);
    if (order) return order;
  }
  return a.length - b.length;
}

function matchesQuery(value, query) {
  if (query === undefined || query === null) return true;
  if (query instanceof FakeKeyRange) return query.includes(value);
  return keyToken(value) === keyToken(query);
}

class FakeTransaction {
  constructor(database, storeNames, mode = "readonly") {
    this.database = database;
    this.storeNames = new Set(Array.isArray(storeNames) ? storeNames : [storeNames]);
    this.mode = mode;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
    this.pending = 0;
    this.completionTimer = null;
    this.aborted = false;
  }

  objectStore(name) {
    if (!this.storeNames.has(name) || !this.database.stores.has(name)) {
      throw new Error(`Object store not found: ${name}`);
    }
    return new FakeObjectStore(this.database.stores.get(name), this);
  }

  request(operation) {
    const request = new FakeRequest();
    this.pending += 1;
    clearTimeout(this.completionTimer);
    queueMicrotask(() => {
      if (this.aborted) return;
      try {
        request.result = operation();
        request.dispatch("success");
      } catch (error) {
        request.error = error;
        this.error = error;
        request.dispatch("error");
        this.onerror?.({ target: this });
      } finally {
        this.pending -= 1;
        this.scheduleCompletion();
      }
    });
    return request;
  }

  scheduleCompletion() {
    if (this.pending !== 0 || this.aborted) return;
    clearTimeout(this.completionTimer);
    this.completionTimer = setTimeout(() => this.oncomplete?.({ target: this }), 0);
  }

  abort() {
    this.aborted = true;
    this.onabort?.({ target: this });
  }
}

class FakeIndex {
  constructor(store, definition, transaction) {
    this.store = store;
    this.definition = definition;
    this.transaction = transaction;
  }

  getAll(query) {
    return this.transaction.request(() => Array.from(this.store.records.values())
      .filter((record) => matchesQuery(keyFromPath(record, this.definition.keyPath), query))
      .map(clone));
  }

  count(query) {
    return this.transaction.request(() => Array.from(this.store.records.values())
      .filter((record) => matchesQuery(keyFromPath(record, this.definition.keyPath), query)).length);
  }
}

class FakeObjectStore {
  constructor(store, transaction) {
    this.store = store;
    this.transaction = transaction;
    this.keyPath = store.keyPath;
    this.indexNames = new FakeDOMStringList(store.indexes);
  }

  createIndex(name, keyPath, options = {}) {
    this.store.indexes.add(name);
    this.store.indexDefinitions.set(name, { keyPath, ...options });
    return new FakeIndex(this.store, this.store.indexDefinitions.get(name), this.transaction);
  }

  deleteIndex(name) {
    if (!this.store.indexes.has(name)) throw new Error(`Index not found: ${name}`);
    this.store.indexes.delete(name);
    this.store.indexDefinitions.delete(name);
  }

  index(name) {
    const definition = this.store.indexDefinitions.get(name);
    if (!definition) throw new Error(`Index not found: ${name}`);
    return new FakeIndex(this.store, definition, this.transaction);
  }

  put(value, explicitKey) {
    return this.transaction.request(() => {
      const key = explicitKey ?? keyFromPath(value, this.store.keyPath);
      this.store.records.set(keyToken(key), clone(value));
      return clone(key);
    });
  }

  add(value, explicitKey) {
    return this.transaction.request(() => {
      const key = explicitKey ?? keyFromPath(value, this.store.keyPath);
      const token = keyToken(key);
      if (this.store.records.has(token)) throw new DOMException("Duplicate key", "ConstraintError");
      this.store.records.set(token, clone(value));
      return clone(key);
    });
  }

  get(key) {
    return this.transaction.request(() => clone(this.store.records.get(keyToken(key))));
  }

  keys(query, count) {
    return Array.from(this.store.records.keys(), (token) => JSON.parse(token))
      .filter((key) => matchesQuery(key, query)).sort(compareKeys).slice(0, count);
  }

  getKey(query) {
    return this.transaction.request(() => this.keys(query, 1)[0]);
  }

  getAllKeys(query, count) {
    return this.transaction.request(() => this.keys(query, count));
  }

  getAll(query, count) {
    return this.transaction.request(() => this.keys(query, count)
      .map((key) => clone(this.store.records.get(keyToken(key)))));
  }

  count(query) {
    return this.transaction.request(() => Array.from(this.store.records.keys())
      .filter((token) => matchesQuery(JSON.parse(token), query)).length);
  }

  delete(key) {
    return this.transaction.request(() => {
      if (!(key instanceof FakeKeyRange)) return this.store.records.delete(keyToken(key));
      let deleted = false;
      for (const token of [...this.store.records.keys()]) {
        if (!key.includes(JSON.parse(token))) continue;
        this.store.records.delete(token);
        deleted = true;
      }
      return deleted;
    });
  }

  clear() {
    return this.transaction.request(() => this.store.records.clear());
  }
}

class FakeDatabase {
  constructor(name, version) {
    this.name = name;
    this.version = version;
    this.stores = new Map();
    this.objectStoreNames = new FakeDOMStringList(new Set());
  }

  createObjectStore(name, { keyPath } = {}) {
    const store = {
      keyPath,
      records: new Map(),
      indexes: new Set(),
      indexDefinitions: new Map(),
    };
    this.stores.set(name, store);
    this.objectStoreNames.values.add(name);
    return new FakeObjectStore(store, new FakeTransaction(this, name, "versionchange"));
  }

  transaction(storeNames, mode) {
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {}
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
  }

  open(name, requestedVersion) {
    const request = new FakeRequest();
    queueMicrotask(() => {
      const existing = this.databases.get(name);
      const oldVersion = existing?.version || 0;
      const version = requestedVersion || existing?.version || 1;
      const database = existing || new FakeDatabase(name, version);
      if (version < oldVersion) {
        request.error = new Error("VersionError");
        request.dispatch("error");
        return;
      }
      database.version = version;
      this.databases.set(name, database);
      request.result = database;
      if (!existing || version > oldVersion) {
        request.transaction = new FakeTransaction(database, [], "versionchange");
        request.dispatch("upgradeneeded", { oldVersion, newVersion: version });
      }
      request.dispatch("success");
    });
    return request;
  }

  deleteDatabase(name) {
    const request = new FakeRequest();
    queueMicrotask(() => {
      this.databases.delete(name);
      request.dispatch("success");
    });
    return request;
  }
}

function createChromeMock() {
  const areas = { local: {}, sync: {} };
  const area = (name) => ({
    async get(keys) {
      if (keys === null || keys === undefined) return clone(areas[name]);
      const requested = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(requested
        .filter((key) => Object.hasOwn(areas[name], key))
        .map((key) => [key, clone(areas[name][key])]));
    },
    async set(values) {
      Object.assign(areas[name], clone(values));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete areas[name][key];
    },
  });
  return {
    alarms: { create() {} },
    storage: { local: area("local"), sync: area("sync") },
  };
}

test('external link ledger shares post and DM identities, preserves failure state and excludes keyless MEGA', async () => {
  globalThis.indexedDB = new FakeIndexedDB();
  const ledger = await import('../background/linkHistory.js');
  const complete = 'https://mega.nz/file/example#' + 'a'.repeat(43);
  const incomplete = 'https://mega.nz/file/example';
  const cloud = 'https://drive.google.com/file/d/example/view';
  assert.equal(ledger.completeLinkKey(incomplete), '');
  assert.equal(ledger.completeLinkKey(complete), complete);
  assert.equal(ledger.completeLinkKey('https://user:secret@example.com/file'), '');
  assert.deepEqual(await ledger.writeLinkRecords([complete, incomplete, cloud], 'failed'), { count: 2 });
  await ledger.writeLinkRecords([cloud], 'extracted');
  const records = await ledger.readLinkRecords([complete, incomplete, cloud]);
  assert.equal(records[cloud].status, 'failed');
  assert.equal(records[complete].status, 'failed');
  assert.equal(records[incomplete], undefined);
  await ledger.writeLinkRecords([cloud], 'remove');
  assert.equal((await ledger.readLinkRecords([cloud]))[cloud], undefined);
});

async function loadDBModule() {
  globalThis.indexedDB = new FakeIndexedDB();
  globalThis.IDBKeyRange = FakeKeyRange;
  globalThis.chrome = createChromeMock();

  const constantsSource = await readFile(path.join(root, "background", "constants.js"), "utf8");
  const constantsUrl = `data:text/javascript;base64,${Buffer.from(constantsSource).toString("base64")}`;
  const utilSource = (await readFile(path.join(root, "background", "util.js"), "utf8"))
    .replace(/from\s+["']\.\/constants\.js["']/, `from "${constantsUrl}"`);
  const utilUrl = `data:text/javascript;base64,${Buffer.from(utilSource).toString("base64")}`;
  const dbSource = (await readFile(path.join(root, "background", "db.js"), "utf8"))
    .replace(/from\s+["']\.\/constants\.js["']/, `from "${constantsUrl}"`)
    .replace(/from\s+["']\.\/util\.js["']/, `from "${utilUrl}"`);
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(`${dbSource}\n// ${crypto.randomUUID()}`).toString("base64")}`;
  return import(moduleUrl);
}

function record(overrides = {}) {
  return {
    source: "default",
    service: "patreon",
    userId: "creator-1",
    postId: "post-1",
    status: "complete",
    totalCount: 3,
    successCount: 3,
    failedCount: 0,
    updatedAt: "2026-07-11T00:00:00.000Z",
    ...overrides,
  };
}

function importPayload(records) {
  return JSON.stringify({
    schemaVersion: 2,
    exportedAt: "2026-07-11T00:00:01.000Z",
    records,
  });
}

function importEnvelope(overrides = {}) {
  return {
    schemaVersion: 2,
    exportedAt: "2026-07-11T00:00:01.000Z",
    ...overrides,
  };
}

function sortedRecords(records) {
  return [...records].sort((left, right) =>
    [left.source, left.service, left.userId, left.postId].join("\0")
      .localeCompare([right.source, right.service, right.userId, right.postId].join("\0")));
}

const cloud = { origin: "https://sync.example", token: "a".repeat(64), epoch: "main.v1" };
const page = (changes = [], cursor = changes.at(-1)?.seq ?? 0) => ({ version: 3, epoch: cloud.epoch, changes, more: false, cursor });

test("local choice survives imports and blocks Gist when Relay is selected or connected", async () => {
  globalThis.indexedDB = new FakeIndexedDB();
  globalThis.IDBKeyRange = FakeKeyRange;
  globalThis.chrome = createChromeMock();
  chrome.alarms.clear = async () => {};
  await chrome.storage.sync.set({ gistConfig: { enabled: true, gistId: "legacy" } });
  const sync = await import("../background/historySync.js");
  const db = await import("../background/db.js");
  assert.equal((await sync.historySyncStatus()).provider, "gist");
  await assert.rejects(sync.connectHistorySync(cloud), /changed/);
  await sync.selectHistoryProvider("off");
  assert.equal((await sync.selectedGistConfig()).enabled, false);
  await assert.rejects(sync.runGistOperation(assert.fail, "download"), /changed/);
  await sync.selectHistoryProvider("gist");
  await sync.runGistOperation(async update => {
    update("merge");
    assert.equal((await sync.historySyncStatus()).gistStage, "merge");
    await assert.rejects(sync.selectHistoryProvider("relay"), /busy/);
  }, "download");
  await sync.selectHistoryProvider("relay");
  await db.importDB(importPayload([record()]));
  assert.equal((await sync.historySyncStatus()).provider, "relay");
  await db.setHistorySync(cloud);
  await assert.rejects(sync.selectHistoryProvider("gist"), /changed/);
  await assert.rejects(sync.runGistOperation(assert.fail, "upload"), /changed/);
  assert.equal((await sync.selectedGistConfig()).enabled, false);
  await sync.disconnectHistorySync();
  assert.equal((await sync.historySyncStatus()).provider, "off");
  assert.equal((await db.getHistoryStats()).records, 1);
});

test("Relay checkpoint handles offline additions, peer changes, failed uploads and a fresh vault", async t => {
  globalThis.indexedDB = new FakeIndexedDB();
  globalThis.IDBKeyRange = FakeKeyRange;
  globalThis.chrome = createChromeMock();
  chrome.alarms.clear = async () => {};
  chrome.permissions = { contains: async () => true };
  const sync = await import("../background/historySync.js");
  const db = await import("../background/db.js");
  const { sealHistory } = await import("../background/historyCrypto.js");
  const { default: worker } = await import("../sync-worker/worker.js");
  const { createHash } = await import("node:crypto");
  const { DatabaseSync } = await import("node:sqlite");
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(await readFile(path.join(root, "sync-worker/schema.sql"), "utf8"));
  const hash = value => createHash("sha256").update(value).digest("hex");
  const recovery = "kd2-" + "1".repeat(64);
  const keyId = hash("KDownloader/v2/key/" + recovery);
  const env = {
    DEVICE_KEYS: JSON.stringify({ [hash(cloud.token)]: { vault: "test", keyId } }),
    DB: {
      prepare: query => ({ bind: (...params) => () => ({ results: sql.prepare(query).all(...params) }) }),
      batch: statements => statements.map(f => f()),
    },
  };
  const calls = [];
  const transfers = [];
  let fail = false;
  let dropReply = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push(body?.op || "probe");
    if (body?.op === "sync") transfers.push([body.cursor, body.records.length]);
    if (fail && body?.records?.length) return new Response(null, { status: 503 });
    const response = await worker.fetch(new Request(url, options), env);
    if (dropReply && body?.op === "sync") throw Error("lost response");
    return response;
  });
  const reconnect = async () => {
    await sync.selectHistoryProvider("relay");
    calls.length = 0;
    transfers.length = 0;
    const status = await sync.connectHistorySync({ ...cloud, recovery });
    if (!status.seeded || status.more || status.pending) return sync.runHistorySync(true);
    return status;
  };
  const verifyHashes = async () => {
    const { id } = await db.readHistorySync();
    const index = await db.relayIndexState(id);
    assert.equal(index.indexed, index.revision);
    assert.equal(index.checkpoint.revision, index.revision);
    const ids = sql.prepare("SELECT identity FROM history ORDER BY identity").all().map(r => r.identity);
    const buckets = new Set(ids.map(id => id.slice(0, 2)));
    assert.equal(index.hashes.size, buckets.size);
    for (const b of buckets) assert.equal(index.hashes.get(b), hash(ids.filter(id => id.startsWith(b)).join("")));
  };
  await db.clearDB();
  const posts = Array.from({ length: 20 }, (_, i) => record({ postId: String(i) }));
  await db.importDB(importPayload(posts));
  assert.ok((await reconnect()).lastSuccess);
  assert.deepEqual(calls, ["probe", "sync"]);
  await verifyHashes();
  const peer = await db.readHistorySync();
  const addPeer = async postId => {
    const [row] = await sealHistory(peer, [record({ postId })]);
    sql.prepare("INSERT INTO history(vault,identity,record) VALUES('test',?,?)").run(row.id, JSON.stringify(row));
  };
  await sync.disconnectHistorySync();
  assert.equal(await db.readHistorySync(), null);
  await db.markDownloaded({ ...posts[0], status: "partial" });
  assert.ok((await reconnect()).seeded);
  assert.deepEqual(calls, ["probe"]);
  await sync.disconnectHistorySync();
  await db.markMultipleDownloaded([posts[2], record({ postId: "local" })]);
  fail = true;
  assert.equal((await reconnect()).error, "network");
  await sync.disconnectHistorySync();
  fail = false;
  assert.ok((await reconnect()).lastSuccess);
  assert.deepEqual(calls, ["probe", "sync"]);
  await verifyHashes();
  await sync.disconnectHistorySync();
  await addPeer("peer");
  await reconnect();
  assert.deepEqual(calls, ["probe", "sync"]);
  await verifyHashes();
  const checkpoint = (await db.readHistorySync()).cursor;
  await sync.disconnectHistorySync();
  await addPeer("peer2");
  await db.importDB(importPayload([posts[4], record({ postId: "import" })]));
  await reconnect();
  assert.deepEqual(calls, ["probe", "sync"]);
  assert.deepEqual(transfers, [[checkpoint, 1]]);
  await verifyHashes();
  assert.equal((await db.getHistoryStats()).records, 24);
  assert.equal(await db.getDownloadedStatus("patreon", "creator-1", "0", "default"), "partial");
  assert.ok(!(await db.exportDB()).includes(keyId));
  const beforeRetry = (await db.readHistorySync()).cursor;
  await sync.disconnectHistorySync();
  await addPeer("overlap");
  await db.markDownloaded(record({ postId: "overlap", status: "partial" }));
  await db.markDownloaded(record({ postId: "offline" }));
  dropReply = true;
  assert.equal((await reconnect()).error, "network");
  assert.equal((await db.readHistorySync()).cursor, beforeRetry);
  await sync.disconnectHistorySync();
  dropReply = false;
  await addPeer("after-loss");
  await reconnect();
  assert.deepEqual(calls, ["probe", "sync"]);
  assert.deepEqual(transfers, [[beforeRetry, 2]]);
  assert.equal((await db.getHistoryStats()).records, 27);
  assert.equal(await db.getDownloadedStatus("patreon", "creator-1", "overlap", "default"), "partial");
  await verifyHashes();

  // Interrupt a pull after its first page. The journal only contains a remote row.
  const beforePull = (await db.readHistorySync()).cursor;
  await addPeer("first-page");
  await addPeer("second-page");
  const partial = await db.nextHistoryBatch();
  const first = sql.prepare("SELECT seq, identity FROM history WHERE seq>? ORDER BY seq LIMIT 1").get(beforePull);
  partial.incoming = [first.identity];
  await db.commitHistoryBatch(partial, {
    ...page([{ seq: first.seq, record: record({ postId: "first-page" }) }]), epoch: peer.epoch, more: true,
  });
  await sync.disconnectHistorySync();
  await reconnect();
  assert.deepEqual(transfers, [[beforePull, 0]]);
  assert.equal((await db.getHistoryStats()).records, 29);
  await verifyHashes();

  // With no trusted checkpoint the group comparison is still required.
  await sync.disconnectHistorySync();
  await db.setHistorySync({ ...cloud, epoch: "other", keys: { keyId } });
  await sync.disconnectHistorySync();
  await addPeer("unseen");
  await db.markDownloaded(record({ postId: "missing" }));
  await reconnect();
  assert.deepEqual(calls, ["probe", "summary", "ids", "fetch", "sync"]);
  await verifyHashes();
  await sync.disconnectHistorySync();
  await db.clearDB();
  await reconnect();
  assert.deepEqual(calls, ["probe", "sync"]);
  assert.equal((await db.getHistoryStats()).records, 31);
  await verifyHashes();
  await sync.disconnectHistorySync();
  sql.exec("UPDATE epoch SET value='another'; DELETE FROM history");
  await reconnect();
  assert.deepEqual(calls, ["probe", "sync"]);
  await verifyHashes();
  await db.clearDB();
});

test("Relay journal preserves writes during indexing and binds checkpoints to origin, key and epoch", async () => {
  const db = await loadDBModule();
  const config = { ...cloud, keys: { keyId: "key1" }, tip: 0 };
  await db.setHistorySync(config);
  await db.markDownloaded(record());
  const { id } = await db.readHistorySync();
  const snapshot = await db.relayIndexState(id);
  assert.equal(snapshot.revision, 1);
  await db.markDownloaded(record({ postId: "later" }));
  await db.commitRelayIndex(id, snapshot, new Map());
  const next = await db.relayIndexState(id);
  assert.equal(next.indexed, 1);
  assert.equal(next.revision, 2);
  assert.equal((await db.relayJournalPage(id, 1, 2))[0].keys[0][3], "later");
  await db.setHistorySync(null);
  await assert.rejects(db.commitRelayIndex(id, next, new Map()), /changed/);
  for (const changed of [{ origin: "https://another.example" }, { epoch: "other" }, { keys: { keyId: "key2" } }]) {
    await db.setHistorySync(config);
    const batch = await db.nextHistoryBatch();
    await db.commitHistoryBatch(batch, page([], 2));
    const state = await db.relayIndexState(batch.sync.id);
    await db.commitRelayIndex(batch.sync.id, state, new Map());
    await db.setHistorySync(null);
    await db.setHistorySync({ ...config, tip: 2, ...changed });
    assert.equal((await db.readHistorySync()).seeded, false);
    assert.equal((await db.relayIndexState((await db.readHistorySync()).id)).built, false);
  }
  for (const reserved of ["__relay_buckets__", "__relay_dirty__"]) {
    await assert.rejects(db.abortImportSession(reserved), /Invalid import session/);
  }
});

test("Relay progress survives imports and queues just the new identities", async () => {
  const db = await loadDBModule();
  await db.importDB(importPayload(Array.from({ length: 770 }, (_, i) => record({ postId: String(i) }))));
  await db.setHistorySync(cloud);
  assert.equal((await db.readHistorySync(true)).remaining, 770);
  const batch = await db.nextHistoryBatch();
  await db.commitHistoryBatch(batch, page([{ seq: 1, record: batch.records[0] }]));
  const state = await db.readHistorySync(true);
  assert.deepEqual([state.sent, state.received, state.remaining], [768, 1, 2]);
  await db.failHistoryBatch(state.id, "network");
  assert.equal((await db.readHistorySync(true)).sent, 768);
  await db.importDB(importPayload([record({ postId: "extra" })]));
  const reset = await db.readHistorySync(true);
  assert.deepEqual([reset.sent, reset.received, reset.remaining, reset.pending], [768, 1, 3, 1]);
  await db.clearDB();
  assert.equal((await db.readHistorySelection()).provider, "off");
});

test("history sync seeds, merges missing rows and never acknowledges newer writes", async () => {
  const db = await loadDBModule();
  await db.markDownloaded(record());
  await db.setHistorySync(cloud);
  const initial = await db.nextHistoryBatch();
  assert.deepEqual(initial.records, [record()]);
  const other = record({ source: "coomerfans" });
  await db.markDownloaded(record({ postId: "new" }));
  assert.deepEqual(await db.commitHistoryBatch(initial, page([
    { seq: 1, record: record({ status: "partial" }) }, { seq: 3, record: other },
  ])), { added: 1, more: true });
  assert.equal(await db.getDownloadedStatus("patreon", "creator-1", "post-1", "default"), "complete");
  const batch = await db.nextHistoryBatch();
  assert.equal(batch.sync.cursor, 3);
  assert.equal(batch.records.length, 1);
  assert.equal(batch.records[0].postId, "new");
  await db.markMultipleDownloaded([record({ postId: "new", totalCount: 4 })]);
  await db.commitHistoryBatch(batch, page([], 3));
  const retry = await db.nextHistoryBatch();
  assert.equal(retry.records[0].totalCount, 4);
  await assert.rejects(db.commitHistoryBatch(retry, page([{ seq: 3, record: other }])), /cursor/);
  await assert.rejects(db.commitHistoryBatch(retry, page([{ seq: 4, record: { source: "other" } }])));
  assert.equal((await db.readHistorySync(true)).pending, 1);
  await db.commitHistoryBatch(retry, page([], 3));
  assert.equal((await db.readHistorySync(true)).pending, 0);
  assert.equal((await db.getHistoryStats()).records, 3);
  assert.ok(!(await db.exportDB()).includes(cloud.token));
});

test("imports invalidate pending sync scans and clear prevents stale resurrection", async () => {
  const db = await loadDBModule();
  await db.setHistorySync(cloud);
  const stale = await db.nextHistoryBatch();
  await db.importDB(importPayload([record()]));
  assert.equal(await db.commitHistoryBatch(stale, page()), null);
  const first = await db.nextHistoryBatch();
  assert.deepEqual(first.records, [record()]);
  await db.commitHistoryBatch(first, page([{ seq: 1, record: record({ postId: "remote" }) }]));
  assert.equal((await db.getHistoryStats()).records, 2);
  await db.importDB(importPayload([record({ postId: "import" })]));
  const next = await db.nextHistoryBatch();
  assert.deepEqual(next.records.map(r => r.postId), ["import"]);
  await db.failHistoryBatch(next.sync.id, "network");
  assert.ok((await db.readHistorySync()).retryAt > Date.now());
  await db.clearDB();
  assert.equal(await db.commitHistoryBatch(next, page([{ seq: 2, record: record() }])), null);
  assert.equal(await db.nextHistoryBatch(), null);
  assert.equal((await db.getHistoryStats()).records, 0);
});

test("history database version 3 has no unused secondary indexes", async () => {
  const db = await loadDBModule();
  await db.getHistoryStats();

  assert.equal(db.HISTORY_DB_INFO.version, 3);
  const database = globalThis.indexedDB.databases.get(db.HISTORY_DB_INFO.name);
  assert.ok(database);
  assert.deepEqual([...database.stores.get("records").indexes], []);
  assert.deepEqual([...database.stores.get("importRecords").indexes], []);
});

test("downloaded status distinguishes partial from terminal records", async () => {
  const db = await loadDBModule();
  await db.importDB(importPayload([
    record({ postId: "partial", status: "partial", successCount: 1, failedCount: 2 }),
    record({ postId: "complete" }),
    record({ postId: "empty", status: "empty", totalCount: 0, successCount: 0 }),
  ]));

  assert.equal(await db.checkDownloaded("patreon", "creator-1", "partial", "default"), false);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "complete", "default"), true);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "empty", "default"), true);

  assert.deepEqual(await db.getDownloadedStatusesMany([
    { source: "default", service: "patreon", userId: "creator-1", postId: "partial" },
    { source: "default", service: "patreon", userId: "creator-1", postId: "complete" },
    { source: "default", service: "patreon", userId: "creator-1", postId: "missing" },
  ]), {
    '["default","patreon","creator-1","partial"]': "partial",
    '["default","patreon","creator-1","complete"]': "complete",
    '["default","patreon","creator-1","missing"]': null,
  });

  const many = await db.checkDownloadedMany([
    { source: "default", service: "patreon", userId: "creator-1", postId: "partial" },
    { source: "default", service: "patreon", userId: "creator-1", postId: "complete" },
    { source: "default", service: "patreon", userId: "creator-1", postId: "missing" },
  ]);
  assert.deepEqual(many, {
    '["default","patreon","creator-1","partial"]': false,
    '["default","patreon","creator-1","complete"]': true,
    '["default","patreon","creator-1","missing"]': false,
  });
});

test("shared history reads retain complete records stored under the legacy Pawchive label", async () => {
  const db = await loadDBModule();
  await db.clearDB();

  const database = globalThis.indexedDB.databases.get("kdownloaderHistory");
  const metaRecords = database.stores.get("importSessions").records;
  const activePointer = [...metaRecords.values()].find(
    (entry) => entry.sessionId === "__active_generation__"
  );
  assert.ok(activePointer?.generation);

  const legacyRecord = record({
    source: "pawchive",
    postId: "legacy-paw-complete",
  });
  const staged = { sessionId: activePointer.generation, ...legacyRecord };
  database.stores.get("importRecords").records.set(
    keyToken([
      activePointer.generation,
      "pawchive",
      legacyRecord.service,
      legacyRecord.userId,
      legacyRecord.postId,
    ]),
    clone(staged)
  );

  assert.equal(
    await db.getDownloadedStatus(
      legacyRecord.service,
      legacyRecord.userId,
      legacyRecord.postId,
      "default"
    ),
    "complete"
  );
  assert.equal(
    await db.checkDownloaded(
      legacyRecord.service,
      legacyRecord.userId,
      legacyRecord.postId,
      "default"
    ),
    true
  );
  assert.deepEqual(await db.getDownloadedStatusesMany([{
    source: "default",
    service: legacyRecord.service,
    userId: legacyRecord.userId,
    postId: legacyRecord.postId,
  }]), {
    '["default","patreon","creator-1","legacy-paw-complete"]': "complete",
  });
  const summary = await db.importDB(importPayload([{ ...legacyRecord, source: "default" }]));
  assert.deepEqual(summary, { added: 0, skipped: 1 });
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [legacyRecord]);
});

test("markDownloaded upserts one compound key and preserves record fields", async () => {
  const db = await loadDBModule();
  await db.markDownloaded(record({ status: "partial", successCount: 1, failedCount: 2 }));
  await db.markDownloaded(record({ status: "complete", successCount: 3, failedCount: 0 }));

  const exported = JSON.parse(await db.exportDB());
  assert.equal(exported.schemaVersion, 2);
  assert.equal(exported.records.length, 1);
  assert.deepEqual(exported.records[0], record());
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "post-1", "default"), true);
});

test("legacy markDownloaded arguments remain a complete terminal record", async () => {
  const db = await loadDBModule();
  await db.markDownloaded("fanbox", "creator-legacy", "post-legacy", "default");

  assert.equal(await db.checkDownloaded("fanbox", "creator-legacy", "post-legacy", "default"), true);
  const exported = JSON.parse(await db.exportDB());
  assert.equal(exported.records.length, 1);
  assert.equal(exported.records[0].status, "complete");
});

test("concurrent batch writes do not lose records", async () => {
  const db = await loadDBModule();
  const batches = Array.from({ length: 8 }, (_, batch) => Array.from({ length: 20 }, (_, index) =>
    record({ postId: `post-${batch}-${index}` })));

  await Promise.all(batches.map((items) => db.markMultipleDownloaded(items)));

  const exported = JSON.parse(await db.exportDB());
  assert.equal(exported.records.length, 160);
  assert.equal(new Set(exported.records.map((item) => item.postId)).size, 160);
});

test("export and import round-trip every JSON record field", async () => {
  const db = await loadDBModule();
  const records = [
    record(),
    record({
      source: "coomerfans",
      service: "onlyfans",
      userId: "creator-2",
      postId: "post-2",
      status: "partial",
      totalCount: 5,
      successCount: 4,
      failedCount: 1,
      updatedAt: "2026-07-11T01:02:03.000Z",
    }),
  ];
  await db.importDB(importPayload(records));
  const firstExport = JSON.parse(await db.exportDB());

  assert.equal(firstExport.schemaVersion, 2);
  assert.equal(typeof firstExport.exportedAt, "string");
  assert.deepEqual(sortedRecords(firstExport.records), sortedRecords(records));

  const freshDb = await loadDBModule();
  await freshDb.importDB(JSON.stringify(firstExport));
  const secondExport = JSON.parse(await freshDb.exportDB());
  assert.deepEqual(sortedRecords(secondExport.records), sortedRecords(records));
});

test("chunked import merges with legacy history including downloads during staging", async () => {
  const db = await loadDBModule();
  const existing = record({ postId: "existing" });
  const incoming = [
    record({ postId: "incoming-1" }),
    record({
      source: "coomerfans",
      service: "onlyfans",
      userId: "creator-2",
      postId: "incoming-2",
      status: "partial",
      totalCount: 4,
      successCount: 3,
      failedCount: 1,
    }),
  ];
  await db.markDownloaded(existing);

  const sessionId = await db.beginImportSession(importEnvelope());
  assert.equal(typeof sessionId, "string");
  assert.ok(sessionId.length > 0);
  await db.appendImportChunk(sessionId, incoming.slice(0, 1));

  let exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, [existing]);

  await db.appendImportChunk(sessionId, incoming.slice(1));
  const concurrent = record({ postId: "during-import" });
  await db.markDownloaded(concurrent);
  await db.commitImportSession(sessionId);
  assert.equal((await db.getImportSessionStatus(sessionId)).state, "committed");

  exported = JSON.parse(await db.exportDB());
  assert.deepEqual(sortedRecords(exported.records), sortedRecords([existing, concurrent, ...incoming]));
  assert.equal((await db.getHistoryStats()).records, 4);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "existing", "default"), true);
  assert.equal(await db.checkDownloaded("onlyfans", "creator-2", "incoming-2", "coomerfans"), false);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "incoming-1", "default"), true);
});

test("empty and repeated imports preserve local records, stats and export revision", async () => {
  const db = await loadDBModule();
  const local = record();
  assert.deepEqual(await db.importDB(importPayload([local])), { added: 1, skipped: 0 });
  const stats = await db.getHistoryStats();
  const snapshot = await db.beginHistoryExport();
  const incoming = record({
    source: "pawchive", status: "partial", successCount: 1, failedCount: 2,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(await db.importDB(importPayload([incoming])), { added: 0, skipped: 1 });
  }
  assert.deepEqual(await db.importDB(importPayload([])), { added: 0, skipped: 0 });
  assert.deepEqual(await db.getHistoryStats(), stats);
  const page = await db.getHistoryExportPage(null, 65536, snapshot.generation, snapshot.revision);
  assert.deepEqual(page.records, [local]);
});

test("an out-of-order import retains intervening writes and returns stable counts on retry", async () => {
  const db = await loadDBModule();
  const local = record();
  await db.importDB(importPayload([local]));
  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 3 }));
  const incoming = record({ postId: "z" });
  const other = record({ source: "coomerfans" });
  await db.appendImportChunk(sessionId, [incoming]);
  await db.appendImportChunk(sessionId, [other, local]);
  const concurrent = { ...incoming, totalCount: 4, successCount: 4 };
  await db.markDownloaded(concurrent);
  const result = { added: 1, skipped: 2 };
  assert.deepEqual(await db.commitImportSession(sessionId), result);
  assert.deepEqual(await db.commitImportSession(sessionId), result);
  assert.deepEqual((await db.getImportSessionStatus(sessionId)).summary, result);
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [other, local, concurrent]);
  assert.equal((await db.getHistoryStats()).records, 3);
});

test("sparse and multi-page imports count only new identities and reclaim staging", async () => {
  const db = await loadDBModule();
  const rows = Array.from({ length: 1100 }, (_, i) => record({ postId: String(i).padStart(5, "0") }));
  const initial = rows.slice(0, 600);
  await db.importDB(importPayload(initial));
  const first = await db.beginHistoryExport();
  const before = await db.getHistoryStats();
  assert.deepEqual(await db.importDB(importPayload([rows[0], rows[1099]])), { added: 1, skipped: 1 });
  const session = await db.beginImportSession(importEnvelope({ expectedRecords: rows.length }));
  await db.appendImportChunk(session, rows.slice(0, 800));
  await db.appendImportChunk(session, rows.slice(800));
  assert.deepEqual(await db.commitImportSession(session), { added: 499, skipped: 601 });
  assert.deepEqual(await db.getHistoryStats(), {
    records: 1100, bytes: 2 + (before.bytes - 2) / 600 * 1100,
  });
  assert.equal((await db.getImportSessionStatus(first.generation)).receivedRecords, 600);
  const database = globalThis.indexedDB.databases.get(db.HISTORY_DB_INFO.name);
  assert.equal(database.stores.get("importRecords").records.size, 1100);
  assert.deepEqual(JSON.parse(await db.exportDB(1024 * 1024)).records, rows);
});

test("an import staged against an empty database merges after another import commits", async () => {
  const db = await loadDBModule();
  const session = await db.beginImportSession(importEnvelope({ expectedRecords: 2 }));
  const other = record({ postId: "second" });
  await db.appendImportChunk(session, [record(), other]);
  await db.importDB(importPayload([record()]));
  assert.deepEqual(await db.commitImportSession(session), { added: 1, skipped: 1 });
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [record(), other]);
  await db.clearDB();
  await db.commitImportSession(session);
  assert.deepEqual(JSON.parse(await db.exportDB()).records, []);
});

test("history import sessions are globally bounded until cleanup reclaims them", async () => {
  const db = await loadDBModule();
  const sessions = [];
  for (let index = 0; index < 8; index++) {
    sessions.push(await db.beginImportSession(importEnvelope()));
  }
  await assert.rejects(
    db.beginImportSession(importEnvelope()),
    /session limit \(8\) reached/
  );
  await db.abortImportSession(sessions[0]);
  assert.equal(typeof await db.beginImportSession(importEnvelope()), "string");
});

test("aborting a chunked import discards staging records without changing history", async () => {
  const db = await loadDBModule();
  const existing = record({ postId: "existing" });
  await db.markDownloaded(existing);

  const sessionId = await db.beginImportSession(importEnvelope());
  await db.appendImportChunk(sessionId, [record({ postId: "staged" })]);
  await db.abortImportSession(sessionId);
  assert.equal((await db.getImportSessionStatus(sessionId)).state, "missing");

  const exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, [existing]);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "existing", "default"), true);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "staged", "default"), false);
  await assert.rejects(db.appendImportChunk(sessionId, [record({ postId: "late" })]));
  await assert.rejects(db.commitImportSession(sessionId));
});

test("chunk validation errors leave current history intact and can be aborted", async () => {
  const db = await loadDBModule();
  const existing = record({ postId: "existing" });
  await db.markDownloaded(existing);

  const sessionId = await db.beginImportSession(importEnvelope());
  await db.appendImportChunk(sessionId, [record({ postId: "valid-staged" })]);
  await assert.rejects(
    db.appendImportChunk(sessionId, [record({ postId: "invalid-staged", status: "unknown" })])
  );

  let exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, [existing]);

  await db.abortImportSession(sessionId);
  exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, [existing]);
});

test("chunked import rejects duplicate identities within one chunk and preserves live history", async () => {
  const db = await loadDBModule();
  const existing = record({ postId: "existing" });
  const duplicate = record({ postId: "duplicate" });
  await db.markDownloaded(existing);

  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 2 }));
  await assert.rejects(
    db.appendImportChunk(sessionId, [duplicate, { ...duplicate, updatedAt: "2026-07-11T02:00:00.000Z" }]),
    /Duplicate history identity/
  );

  assert.deepEqual(JSON.parse(await db.exportDB()).records, [existing]);
  await db.abortImportSession(sessionId);
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [existing]);
});

test("chunked import rejects duplicate identities across chunks and preserves live history", async () => {
  const db = await loadDBModule();
  const existing = record({ postId: "existing" });
  const duplicate = record({ postId: "duplicate" });
  await db.markDownloaded(existing);

  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 2 }));
  await db.appendImportChunk(sessionId, [duplicate], { sequence: 0, digest: "first" });
  await assert.rejects(
    db.appendImportChunk(
      sessionId,
      [{ ...duplicate, status: "empty", totalCount: 0, successCount: 0, failedCount: 0 }],
      { sequence: 1, digest: "second" }
    ),
    /Duplicate history identity/
  );

  assert.deepEqual(JSON.parse(await db.exportDB()).records, [existing]);
  await db.abortImportSession(sessionId);
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [existing]);
});

test("the same post id remains valid under a different creator identity", async () => {
  const db = await loadDBModule();
  const records = [
    record({ userId: "creator-a", postId: "shared-post-id" }),
    record({ userId: "creator-b", postId: "shared-post-id" }),
  ];
  await db.importDB(importPayload(records));
  assert.deepEqual(sortedRecords(JSON.parse(await db.exportDB()).records), sortedRecords(records));
});

test("chunk retries with the same sequence and digest are idempotent", async () => {
  const db = await loadDBModule();
  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  const incoming = record({ postId: "retried" });
  await db.appendImportChunk(sessionId, [incoming], { sequence: 0, digest: "same" });
  await db.appendImportChunk(sessionId, [incoming], { sequence: 0, digest: "same" });
  await assert.rejects(db.appendImportChunk(
    sessionId,
    [{ ...incoming, postId: "different" }],
    { sequence: 0, digest: "same" }
  ), /digest does not match/);
  await db.commitImportSession(sessionId);
  const exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, [incoming]);
});

test("import rejects malformed or incompatible payloads", async () => {
  const db = await loadDBModule();
  await assert.rejects(db.importDB("{"));
  await assert.rejects(db.importDB(JSON.stringify({ schemaVersion: 1, records: [] })));
  await assert.rejects(
    db.importDB(JSON.stringify({ schemaVersion: 2, exportedAt: "not-a-date", records: [] }))
  );
  await assert.rejects(db.importDB(JSON.stringify({ schemaVersion: 2, records: [{}] })));
  await assert.rejects(db.importDB(importPayload([record({ status: "unknown" })])));
  for (const field of ["totalCount", "successCount", "failedCount"]) {
    await assert.rejects(
      db.importDB(importPayload([record({
        [field]: Number.MAX_SAFE_INTEGER + 1,
        ...(field === "totalCount" ? { successCount: 0, failedCount: 0 } : {}),
      })])),
      new RegExp(`${field} must be a non-negative safe integer`)
    );
  }
});

test("clearDB removes regular and CoomerFans records", async () => {
  const db = await loadDBModule();
  await db.markMultipleDownloaded([
    record(),
    record({ source: "coomerfans", service: "onlyfans", userId: "creator-2", postId: "post-2" }),
  ]);
  await db.clearDB();

  const exported = JSON.parse(await db.exportDB());
  assert.deepEqual(exported.records, []);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "post-1", "default"), false);
  assert.equal(await db.checkDownloaded("onlyfans", "creator-2", "post-2", "coomerfans"), false);
});

test("history stats report record count and serialized bytes", async () => {
  const db = await loadDBModule();
  const initialRecords = [record(), record({ postId: "post-2" })];
  await db.importDB(importPayload(initialRecords));

  const initialStats = await db.getHistoryStats();
  assert.equal(initialStats.records, 2);
  assert.ok(Number.isInteger(initialStats.bytes) && initialStats.bytes > 0);

  await db.markDownloaded(initialRecords[0]);
  const overwriteStats = await db.getHistoryStats();
  assert.deepEqual(overwriteStats, initialStats);

  await db.markDownloaded(record({ postId: "post-3" }));
  const addedStats = await db.getHistoryStats();
  assert.equal(addedStats.records, 3);
  assert.ok(addedStats.bytes > initialStats.bytes);

  await db.markMultipleDownloaded([
    record({ postId: "post-2", status: "empty", totalCount: 0, successCount: 0, failedCount: 0 }),
    record({ postId: "post-4" }),
  ]);
  const mixedStats = await db.getHistoryStats();
  assert.equal(mixedStats.records, 4);
});

test("paginated export returns every record without one oversized response", async () => {
  const db = await loadDBModule();
  const records = Array.from({ length: 600 }, (_, index) => record({
    postId: `post-${String(index).padStart(4, "0")}-${"x".repeat(120)}`,
  }));
  await db.markMultipleDownloaded(records);

  const exportSession = await db.beginHistoryExport();
  const exported = [];
  let afterKey = null;
  let pages = 0;
  while (true) {
    const page = await db.getHistoryExportPage(
      afterKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    );
    exported.push(...page.records);
    pages++;
    if (page.done) break;
    assert.ok(page.nextKey);
    afterKey = page.nextKey;
  }

  assert.ok(pages > 1);
  assert.equal(exported.length, records.length);
  assert.deepEqual(sortedRecords(exported), sortedRecords(records));
});

test("export pages abort when an import adds new records in the same generation", async () => {
  const db = await loadDBModule();
  const firstGeneration = Array.from({ length: 500 }, (_, index) => record({
    postId: `first-${String(index).padStart(4, "0")}-${"x".repeat(120)}`,
  }));
  await db.importDB(importPayload(firstGeneration));
  const exportSession = await db.beginHistoryExport();
  const firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  assert.equal(firstPage.done, false);

  const incoming = [record({ postId: "new" })];
  await db.importDB(importPayload(incoming));
  assert.equal((await db.beginHistoryExport()).generation, exportSession.generation);

  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [...firstGeneration, ...incoming]);
});

test("export revision detects legacy and active-generation history writes", async () => {
  const db = await loadDBModule();
  const records = Array.from({ length: 500 }, (_, index) => record({
    postId: `revision-${String(index).padStart(4, "0")}-${"x".repeat(120)}`,
  }));
  await db.markMultipleDownloaded(records);

  let exportSession = await db.beginHistoryExport();
  let firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  assert.equal(exportSession.generation, null);
  assert.equal(firstPage.done, false);
  await db.markDownloaded(record({ postId: "legacy-single-write" }));
  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );

  exportSession = await db.beginHistoryExport();
  firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  await db.markMultipleDownloaded([record({ postId: "legacy-batch-write" })]);
  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );

  await db.clearDB();
  await db.importDB(importPayload(records));
  exportSession = await db.beginHistoryExport();
  firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  assert.equal(typeof exportSession.generation, "string");
  await db.markDownloaded(record({ postId: "active-single-write" }));
  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );

  exportSession = await db.beginHistoryExport();
  firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  await db.markMultipleDownloaded([record({ postId: "active-batch-write" })]);
  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );

  exportSession = await db.beginHistoryExport();
  firstPage = await db.getHistoryExportPage(
    null,
    64 * 1024,
    exportSession.generation,
    exportSession.revision
  );
  await db.clearDB();
  await assert.rejects(
    db.getHistoryExportPage(
      firstPage.nextKey,
      64 * 1024,
      exportSession.generation,
      exportSession.revision
    ),
    /History changed during export/
  );
});

test("marks after generation commit remain visible in the active generation", async () => {
  const db = await loadDBModule();
  await db.importDB(importPayload([record({ postId: "imported" })]));
  await db.markDownloaded(record({ postId: "after-import" }));
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "after-import", "default"), true);
  const exported = JSON.parse(await db.exportDB());
  assert.equal(exported.records.some((item) => item.postId === "after-import"), true);
});

test("history cleanup reclaims retired generations and the legacy store", async () => {
  const db = await loadDBModule();
  await db.markDownloaded(record({ postId: "legacy" }));
  await db.clearDB();

  const first = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await db.appendImportChunk(first, [record({ postId: "first" })]);
  await db.commitImportSession(first);

  const second = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await db.appendImportChunk(second, [record({ postId: "second" })]);
  await db.commitImportSession(second);

  const result = await db.cleanupHistoryStorage(Date.now() + 61 * 60 * 1000);
  assert.deepEqual(result, { removedSessions: 2 });
  assert.equal((await db.getImportSessionStatus(second)).state, "missing");
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [record({ postId: "first" }), record({ postId: "second" })]);

  const database = globalThis.indexedDB.databases.get(db.HISTORY_DB_INFO.name);
  assert.equal(database.stores.get("records").records.size, 0);
  assert.equal(
    [...database.stores.get("importRecords").records.values()].every((item) => item.sessionId === first),
    true
  );
});

test("retrying a retired commit cannot switch the active generation cache", async () => {
  const db = await loadDBModule();
  const first = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await db.appendImportChunk(first, [record({ postId: "first" })]);
  await db.commitImportSession(first);
  await db.clearDB();

  const second = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await db.appendImportChunk(second, [record({ postId: "second" })]);
  await db.commitImportSession(second);
  await db.commitImportSession(first);

  assert.deepEqual(JSON.parse(await db.exportDB()).records, [record({ postId: "second" })]);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "second", "default"), true);
  assert.equal(await db.checkDownloaded("patreon", "creator-1", "first", "default"), false);
});

test("import sessions reject empty chunks and declared-count overflow", async () => {
  const db = await loadDBModule();
  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await assert.rejects(db.appendImportChunk(sessionId, []), /must not be empty/);
  await assert.rejects(
    db.appendImportChunk(sessionId, [record(), record({ postId: "extra" })]),
    /declared record count/
  );
  assert.deepEqual(await db.getImportSessionStatus(sessionId), {
    state: "active",
    receivedRecords: 0,
    expectedRecords: 1,
  });
});

test("downloaded status keys cannot collide on delimiter-like identities", async () => {
  const db = await loadDBModule();
  await db.markDownloaded(record({ service: "a:b", userId: "c", postId: "d" }));
  const result = await db.checkDownloadedMany([
    { service: "a:b", userId: "c", postId: "d" },
    { service: "a", userId: "b:c", postId: "d" },
  ]);
  assert.deepEqual(result, {
    '["default","a:b","c","d"]': true,
    '["default","a","b:c","d"]': false,
  });
});

test("creator flags migrate legacy keys, delete false values, and bound identities", async () => {
  const db = await loadDBModule();
  await chrome.storage.local.set({ creatorFlags: { "patreon:creator-1": true } });
  assert.deepEqual(await db.getCreatorFlagsMany([{ service: "patreon", userId: "creator-1" }]), {
    '["patreon","creator-1"]': true,
  });

  assert.equal(await db.setCreatorFlag("patreon", "creator-1", false), false);
  assert.deepEqual((await chrome.storage.local.get("creatorFlags")).creatorFlags, {});
  await assert.rejects(db.setCreatorFlag("x".repeat(513), "creator-1", true), /creator flag service/);
  await assert.rejects(
    db.getCreatorFlagsMany(Array.from({ length: 5000 }, (_, index) => ({
      service: "patreon",
      userId: `${index}-${"u".repeat(500)}`,
    }))),
    /2 MiB safety limit/
  );
});

test("creator flag reads preserve overflow entries and mutations refuse lossy rewrites", async () => {
  const db = await loadDBModule();
  const oversized = Object.fromEntries(Array.from(
    { length: 10_001 },
    (_, index) => [JSON.stringify(["patreon", `creator-${index}`]), true]
  ));
  await chrome.storage.local.set({ creatorFlags: oversized });

  assert.deepEqual(await db.getCreatorFlagsMany([
    { service: "patreon", userId: "creator-10000" },
  ]), { '["patreon","creator-10000"]': true });
  await assert.rejects(
    db.setCreatorFlag("patreon", "creator-0", false),
    /refusing a lossy update/
  );
  assert.deepEqual((await chrome.storage.local.get("creatorFlags")).creatorFlags, oversized);
});

test("creator flag rewrites preserve valid identities whose tuple keys require JSON escaping", async () => {
  const db = await loadDBModule();
  const service = "\\".repeat(512);
  const userId = '"'.repeat(512);
  await db.setCreatorFlag(service, userId, true);
  await db.setCreatorFlag("patreon", "other-creator", true);
  const flags = await db.getCreatorFlagsMany([{ service, userId }]);
  assert.equal(flags[JSON.stringify([service, userId])], true);
});

test("legacy lastAccess sync metadata is removed idempotently", async () => {
  const db = await loadDBModule();
  await chrome.storage.sync.set({ lastAccess: { patreon: { creator: "2026-01-01" } } });
  await db.cleanupLegacyHistoryMetadata();
  await db.cleanupLegacyHistoryMetadata();
  assert.deepEqual(await chrome.storage.sync.get("lastAccess"), {});
});

test("history imports require valid timezone-qualified ISO timestamps", async () => {
  const db = await loadDBModule();
  await assert.rejects(
    db.beginImportSession({
      schemaVersion: 2,
      exportedAt: "2026-07-11T00:00:00",
      expectedRecords: 0,
    }),
    /timezone-qualified ISO 8601/
  );
  const sessionId = await db.beginImportSession(importEnvelope({ expectedRecords: 1 }));
  await assert.rejects(
    db.appendImportChunk(sessionId, [record({ updatedAt: "2026-02-30T00:00:00Z" })]),
    /valid timezone-qualified ISO 8601/
  );
  await assert.rejects(
    db.getImportSessionStatus("x".repeat(129)),
    /Invalid import session id/
  );
});

test("import session RPCs cannot address the active history metadata pointer", async () => {
  const db = await loadDBModule();
  await db.importDB(importPayload([record()]));
  const before = await db.beginHistoryExport();
  for (const operation of [
    () => db.abortImportSession("__active_generation__"),
    () => db.commitImportSession("__active_generation__"),
    () => db.appendImportChunk("__active_generation__", [record()]),
    () => db.getImportSessionStatus("__active_generation__"),
  ]) {
    await assert.rejects(operation(), /Invalid import session id/);
  }
  const after = await db.beginHistoryExport();
  assert.equal(after.generation, before.generation);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [record()]);
});

test("history identities reject lone UTF-16 surrogates and preserve valid pairs", async () => {
  const db = await loadDBModule();
  for (const postId of ["\ud800", "\udc00", "left\ud800right", "left\udc00right"]) {
    await assert.rejects(
      db.importDB(importPayload([record({ postId })])),
      /unpaired UTF-16 surrogate/
    );
  }

  const paired = record({ postId: "emoji-😀" });
  await db.importDB(importPayload([paired]));
  assert.deepEqual(JSON.parse(await db.exportDB()).records, [paired]);
});

test("bounded history export pages incrementally and rejects before exceeding its byte limit", async () => {
  const db = await loadDBModule();
  const records = Array.from({ length: 500 }, (_, index) => record({
    postId: `bounded-${index}-${"x".repeat(120)}`,
  }));
  await db.importDB(importPayload(records));
  await assert.rejects(db.exportDB(64 * 1024), /History export exceeds/);
  const exported = JSON.parse(await db.exportDB(1024 * 1024));
  assert.deepEqual(sortedRecords(exported.records), sortedRecords(records));
});
