import { HISTORY_SYNC_ALARM, HISTORY_SYNC_WAKE } from "./constants.js";
import { withConfigMutation } from "./config.js";
import { readHistorySync, setHistorySync, nextHistoryBatch, commitHistoryBatch, failHistoryBatch } from "./db.js";
import { requestHistorySync } from "./network.js";
import { historyKeys, openHistory, sealHistory } from "./historyCrypto.js";

let running;
let configRevision = 0;

function errorCode(error) {
  const codes = ["auth", "epoch", "invalid", "permission", "key", "integrity"];
  return codes.includes(error?.message) ? error.message : "network";
}

export async function historySyncStatus() {
  const state = await readHistorySync(true);
  if (!state) return { enabled: false };
  const { origin, seeded, pending, more, error, retryAt, lastSuccess } = state;
  return { enabled: true, origin, seeded, pending, more, error, retryAt, lastSuccess, running: !!running };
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
  const previous = await readHistorySync();
  const probe = await requestHistorySync({ origin, token }).catch(error => { throw Error(errorCode(error)); });
  const keys = await historyKeys(input.recovery, probe.epoch, probe.keyId);
  await withConfigMutation(async () => {
    if (revision !== configRevision) throw Error("changed");
    await setHistorySync({ origin, token, epoch: probe.epoch, keys }, previous?.id || null);
    await schedule();
    await chrome.alarms.create(HISTORY_SYNC_WAKE, { delayInMinutes: 0.5 });
  });
  return historySyncStatus();
}

export function disconnectHistorySync() {
  configRevision++;
  return withConfigMutation(async () => {
    if (globalThis.indexedDB) await setHistorySync(null);
    await chrome.alarms.clear(HISTORY_SYNC_ALARM);
    await chrome.alarms.clear(HISTORY_SYNC_WAKE);
    return { enabled: false };
  });
}

async function exchange(manual, startup) {
  const started = Date.now();
  for (let i = 0; i < (manual ? 1 : 12) && Date.now() - started < 18000; i++) {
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
      const response = await requestHistorySync(sync, {
        cursor: sync.cursor, epoch: sync.epoch, keyId: sync.keys.keyId, records: await sealHistory(sync, records),
      });
      if (response.epoch !== sync.epoch || response.keyId !== sync.keys.keyId) throw Error("epoch");
      response.changes = await openHistory(sync, response.changes);
      const result = await commitHistoryBatch(batch, response);
      if (!result?.more) return;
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
  if (!running) running = exchange(manual, startup).finally(() => { running = null; });
  await running;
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
