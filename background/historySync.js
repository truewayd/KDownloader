import { HISTORY_SYNC_ALARM, HISTORY_SYNC_WAKE, HISTORY_SYNC_LIMIT } from "./constants.js";
import { loadGistConfig, withConfigMutation } from "./config.js";
import {
  readHistorySelection, readHistorySync, setHistorySync, nextHistoryBatch, commitHistoryBatch, failHistoryBatch,
  historyKeyPage, queueHistoryDiff, relayIndexState, relayJournalPage, readRelayBuckets, commitRelayIndex,
} from "./db.js";
import { requestHistorySync } from "./network.js";
import { historyKeys, openHistory, sealHistory, historyIdentity, bucketDigest } from "./historyCrypto.js";

let running;
let configRevision = 0;
let gistStage = "";

function notifySyncChange(providerChanged = false) {
  chrome.runtime?.sendMessage({ action: "historySyncChanged", providerChanged }).catch(() => {});
}

// The old Gist toggle was synced across profiles. A local choice always wins.
async function selection(withCount = false, gist) {
  const state = globalThis.indexedDB ? await readHistorySelection(withCount) : {};
  if (!state.provider) state.provider = (gist || await loadGistConfig()).enabled ? "gist" : "off";
  return state;
}

export async function selectedGistConfig() {
  const config = await loadGistConfig();
  return { ...config, enabled: (await selection(false, config)).provider === "gist" };
}

export async function runGistOperation(operation, stage) {
  if (gistStage) throw Error("busy");
  const update = value => {
    gistStage = value;
    notifySyncChange();
  };
  update(stage);
  try {
    if ((await selection()).provider !== "gist") throw Error("changed");
    return await operation(update);
  } finally {
    update("");
  }
}

function errorCode(error) {
  const codes = ["auth", "epoch", "invalid", "permission", "key", "integrity"];
  return codes.includes(error?.message) ? error.message : "network";
}

export async function historySyncStatus() {
  const { provider, sync } = await selection(true);
  if (!sync) return { provider, enabled: false, gistStage: provider === "gist" ? gistStage : "" };
  const { origin, seeded, pending, more, error, retryAt, lastSuccess, remaining = 0 } = sync;
  const active = more || !seeded;
  return { provider, enabled: true, origin, seeded, pending, more, error, retryAt, lastSuccess, remaining,
    sent: active ? sync.sent || 0 : 0, received: active ? sync.received || 0 : 0, running: !!running };
}

async function schedule() {
  if (await readHistorySync()) {
    await chrome.alarms.create(HISTORY_SYNC_ALARM, { delayInMinutes: 5, periodInMinutes: 5 });
  } else {
    await chrome.alarms.clear(HISTORY_SYNC_ALARM);
    await chrome.alarms.clear(HISTORY_SYNC_WAKE);
  }
}

export async function connectHistorySync(input) {
  const revision = ++configRevision;
  const origin = input?.origin;
  const token = input?.token;
  if (typeof origin !== "string" || typeof token !== "string") throw Error("invalid");
  const { provider, sync: previous } = await selection();
  if (provider !== "relay") throw Error("changed");
  const probe = await requestHistorySync({ origin, token }).catch(error => { throw Error(errorCode(error)); });
  const keys = await historyKeys(input.recovery, probe.epoch, probe.keyId);
  await withConfigMutation(async () => {
    if (revision !== configRevision || (await readHistorySelection()).provider !== "relay") throw Error("changed");
    await setHistorySync({ origin, token, epoch: probe.epoch, keys, tip: probe.tip, remoteEmpty: probe.tip === 0 }, previous?.id || null);
    await schedule();
    const state = await readHistorySync();
    if (!state?.seeded || state.more) await chrome.alarms.create(HISTORY_SYNC_WAKE, { delayInMinutes: 0.5 });
  });
  notifySyncChange(true);
  return historySyncStatus();
}

export function selectHistoryProvider(provider, disconnect = false) {
  if (!["off", "gist", "relay"].includes(provider)) throw Error("invalid");
  configRevision++;
  return withConfigMutation(async () => {
    if (gistStage) throw Error("busy");
    if (globalThis.indexedDB) await setHistorySync(null, disconnect ? undefined : null, provider);
    await chrome.alarms.clear(HISTORY_SYNC_ALARM);
    await chrome.alarms.clear(HISTORY_SYNC_WAKE);
    notifySyncChange(true);
    return { enabled: false, provider };
  });
}

export function disconnectHistorySync() {
  return selectHistoryProvider("off", true);
}

const validId = id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
const request = (sync, body) => requestHistorySync(sync, { epoch: sync.epoch, keyId: sync.keys.keyId, ...body });

async function* journal(sync, after, through) {
  while (after < through) {
    const page = await relayJournalPage(sync.id, after, through);
    if (!page.length) throw Error("integrity");
    for (const row of page) {
      if (row.service !== ++after) throw Error("integrity");
      yield row;
    }
  }
}

async function refreshIndex(sync, uploaded) {
  const state = await relayIndexState(sync.id);
  const { hashes, built, revision, indexed } = state;
  if (built && revision === indexed) return hashes;
  const additions = new Map();
  const recent = new Map();
  if (uploaded?.sync.seeded) {
    uploaded.records.forEach(({ source, service, userId, postId }, i) => {
      recent.set(JSON.stringify([source, service, userId, postId]), uploaded.sealed[i].id);
    });
  }
  async function collect(keys, known) {
    const ids = await Promise.all(keys.map((key, i) => known?.[i] ??
      (recent.size ? recent.get(JSON.stringify(key)) : undefined) ??
      historyIdentity(sync.keys, key[0] === "pawchive" ? ["default", ...key.slice(1)] : key)));
    ids.forEach((id, i) => {
      const bucket = id.slice(0, 2);
      if (!additions.has(bucket)) additions.set(bucket, new Map());
      additions.get(bucket).set(id, keys[i]);
    });
  }
  if (built) {
    for await (const row of journal(sync, indexed, revision)) await collect(row.keys, row.ids);
  } else {
    // First use with populated stores, or upgrade from a client without an index.
    let after = null;
    for (;;) {
      const keys = await historyKeyPage(sync.id, after);
      if (!keys.length) break;
      after = keys.at(-1);
      await collect(keys);
    }
  }
  const touched = new Map([...hashes].filter(([bucket]) => additions.has(bucket)));
  const previous = touched.size ? await readRelayBuckets(sync.id, touched) : new Map();
  const updates = new Map();
  await Promise.all([...additions].map(async ([bucket, added]) => {
    const rows = previous.get(bucket) || new Map();
    const size = rows.size;
    for (const [id, key] of added) rows.set(id, key);
    if (rows.size === size) return;
    const hash = await bucketDigest([...rows.keys()]);
    updates.set(bucket, { hash, entries: [...rows] });
  }));
  await commitRelayIndex(sync.id, state, updates);
  for (const [bucket, { hash }] of updates) hashes.set(bucket, hash);
  return hashes;
}

async function commitEncryptedPage(batch, response) {
  batch.incoming = response.changes.map(change => change.record?.id);
  response.changes = await openHistory(batch.sync, response.changes);
  return commitHistoryBatch(batch, response);
}

async function fetchMissing(sync, tip, ids, progress) {
  const pending = new Set(ids);
  while (pending.size) {
    const response = await request(sync, { op: "fetch", tip, ids: [...pending] });
    if (!response.changes.length) throw Error("invalid");
    for (const { seq, record } of response.changes) {
      if (seq > tip || !pending.delete(record?.id)) throw Error("invalid");
    }
    if (response.more !== !!pending.size) throw Error("invalid");
    if (!await commitEncryptedPage({ sync, records: [], tickets: [], fetchOnly: true }, response)) throw Error("changed");
    progress();
  }
}

// Only advance the cursor once every remote-only envelope is authenticated and
// local-only rows are durable. A restart can safely repeat an unfinished diff.
async function reconcile(sync, progress) {
  if (sync.replay) {
    for await (const row of journal(sync, sync.replay.after, sync.replay.through)) {
      // Entries with IDs were already exchanged before an interrupted sync.
      if (!row.ids) await queueHistoryDiff(sync.id, row.keys);
    }
    return finishReconcile(sync, sync.cursor);
  }
  const { tip, hashes } = await request(sync, { op: "summary" });
  if (!hashes || typeof hashes !== "object" || Array.isArray(hashes) || tip < sync.cursor ||
      Object.entries(hashes).some(([b, hash]) => !/^[a-f0-9]{2}$/.test(b) || !validId(hash)) ||
      !!tip !== !!Object.keys(hashes).length) throw Error("invalid");
  const summaries = await refreshIndex(sync);
  for (const [bucket, hash] of summaries) {
    if (hashes[bucket] === hash) {
      summaries.delete(bucket);
      delete hashes[bucket];
    }
  }
  const local = await readRelayBuckets(sync.id, summaries);
  const buckets = Object.keys(hashes);
  if (buckets.length) {
    let after = "", missing = [];
    const remote = new Map(buckets.map(bucket => [bucket, []]));
    for (;;) {
      const { ids, more } = await request(sync, { op: "ids", tip, buckets, after });
      if (!Array.isArray(ids) || !ids.length || ids.length > 4096 || typeof more !== "boolean") throw Error("invalid");
      for (const id of ids) {
        if (!validId(id) || id <= after || !remote.has(id.slice(0, 2))) throw Error("invalid");
        after = id;
        const bucket = id.slice(0, 2);
        remote.get(bucket).push(id);
        if (!local.get(bucket)?.delete(id)) missing.push(id);
        if (missing.length === HISTORY_SYNC_LIMIT) {
          await fetchMissing(sync, tip, missing, progress);
          missing = [];
        }
      }
      if (!more) break;
    }
    for (const [bucket, ids] of remote) {
      if (!ids.length || await bucketDigest(ids) !== hashes[bucket]) throw Error("integrity");
    }
    if (missing.length) await fetchMissing(sync, tip, missing, progress);
  }
  let keys = [];
  for (const rows of local.values()) {
    for (const key of rows.values()) {
      keys.push(key);
      if (keys.length === HISTORY_SYNC_LIMIT) {
        await queueHistoryDiff(sync.id, keys);
        keys = [];
      }
    }
  }
  if (keys.length) await queueHistoryDiff(sync.id, keys);
  return finishReconcile(sync, tip);
}

function finishReconcile(sync, tip) {
  return commitHistoryBatch({ sync, records: [], tickets: [], more: false },
    { version: 3, epoch: sync.epoch, changes: [], cursor: tip, more: false });
}

async function exchange(manual, startup) {
  const started = Date.now();
  let lastUpdate = started;
  const progress = () => {
    if (Date.now() - lastUpdate < 350) return;
    lastUpdate = Date.now();
    notifySyncChange();
  };
  while (Date.now() - started < 180000) {
    const batch = await nextHistoryBatch();
    if (!batch) return;
    const { sync, records } = batch;
    const reconnect = startup && sync.error === "network" && sync.failures === 1;
    if (!manual && !reconnect && sync.retryAt > Date.now()) {
      await chrome.alarms.create(HISTORY_SYNC_WAKE, { when: sync.retryAt });
      return;
    }
    try {
      if (!sync.keys) throw Error("key");
      let result;
      if (sync.replay || batch.compare || (!sync.seeded && !sync.after && !sync.remoteEmpty && records.length)) {
        result = await reconcile(sync, progress);
      } else {
        batch.sealed = await sealHistory(sync, records);
        const response = await request(sync, {
          op: "sync", sender: sync.id, cursor: sync.cursor, records: batch.sealed,
        });
        result = await commitEncryptedPage(batch, response);
      }
      if (result?.indexPending && !result.more) await refreshIndex(sync, batch);
      if (!result?.more) return;
      progress();
    } catch (error) {
      await failHistoryBatch(sync.id, errorCode(error));
      const current = await readHistorySync();
      if (current?.id === sync.id && current.retryAt) {
        await chrome.alarms.create(HISTORY_SYNC_WAKE, { when: current.retryAt });
      }
      return;
    }
  }
  await chrome.alarms.create(HISTORY_SYNC_WAKE, { delayInMinutes: 0.5 });
}

export async function runHistorySync(manual = false, startup = false) {
  if (!running) {
    running = exchange(manual, startup).finally(() => {
      running = null;
      notifySyncChange();
    });
    notifySyncChange();
  }
  if (manual) {
    let timer;
    try {
      await Promise.race([running, new Promise(resolve => { timer = setTimeout(resolve, 8000); })]);
    } finally { clearTimeout(timer); }
  } else await running;
  return historySyncStatus();
}

export async function startHistorySync() {
  await withConfigMutation(schedule);
  if (await readHistorySync()) await runHistorySync(false, true);
}

// Chrome can replace the worker during startup after the startup event
// was delivered to its predecessor. Repair independently on cold starts.
export async function repairHistoryAlarms() {
  const state = await readHistorySync(true);
  if (!state) return;
  if (!await chrome.alarms.get(HISTORY_SYNC_ALARM)) await withConfigMutation(schedule);
  if (state.pending || !state.seeded || state.more || state.error) {
    if (!await chrome.alarms.get(HISTORY_SYNC_WAKE)) {
      await chrome.alarms.create(HISTORY_SYNC_WAKE, { when: Math.max(Date.now() + 1000, state.retryAt || 0) });
    }
  }
}
