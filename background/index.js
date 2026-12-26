// background/index.js - service worker entry
import { WATCH_ALARM, HISTORY_SYNC_ALARM, HISTORY_SYNC_WAKE } from './constants.js';
import { startHistorySync, runHistorySync, repairHistoryAlarms } from './historySync.js';
import { registerMessageHandlers } from './messages.js';
import { cleanupHistoryStorage, cleanupLegacyHistoryMetadata } from './db.js';
import { configureWatchAlarm, runWatchCheck } from './watch.js';
import { handleNativeFallbackDecision } from './handlers/downloadHandlers.js';
import { clearNotification } from './notifications.js';
import { registerBrowserIntegration } from './browserIntegration.js';
import {
  openPawchiveForVerification,
  PAWCHIVE_CLOUDFLARE_NOTIFICATION_ID,
} from './network.js';

// Register message router
registerMessageHandlers();
registerBrowserIntegration();
repairHistoryAlarms().catch(() => console.warn("[Background] Sync alarm check failed"));

// Init alarms on installed/startup
chrome.runtime.onInstalled.addListener(async () => {
  startHistorySync().catch(() => console.warn("[Background] Sync initialization failed"));
  try { await configureWatchAlarm(); } catch (e) { console.warn('[Background] configureWatchAlarm failed', e); }
  try { await cleanupHistoryStorage(); } catch (e) { console.warn('[Background] history cleanup failed', e); }
  try { await cleanupLegacyHistoryMetadata(); } catch (e) { console.warn('[Background] legacy metadata cleanup failed', e); }
});

chrome.runtime.onStartup.addListener(async () => {
  startHistorySync().catch(() => console.warn("[Background] Sync initialization failed"));
  try { await configureWatchAlarm(); } catch (e) { console.warn('[Background] configureWatchAlarm failed', e); }
  try { await cleanupHistoryStorage(); } catch (e) { console.warn('[Background] history cleanup failed', e); }
  try { await cleanupLegacyHistoryMetadata(); } catch (e) { console.warn('[Background] legacy metadata cleanup failed', e); }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    if (!alarm) return;
    if (alarm.name === HISTORY_SYNC_ALARM || alarm.name === HISTORY_SYNC_WAKE) {
      const status = await runHistorySync();
      if (!status.enabled) await chrome.alarms.clear(alarm.name);
      return;
    }
    if (alarm.name === WATCH_ALARM) {
      await runWatchCheck({ prepareCloudflareContext: true });
    }
  } catch (e) {
    console.error('[Background] onAlarm handler error', e);
  }
});

function openVerificationNotification() {
  openPawchiveForVerification().then(() => {
    return clearNotification(PAWCHIVE_CLOUDFLARE_NOTIFICATION_ID);
  }).catch((error) => {
    console.error('[Background] failed to open Pawchive verification page', error);
  });
}

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId === PAWCHIVE_CLOUDFLARE_NOTIFICATION_ID) openVerificationNotification();
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (notificationId === PAWCHIVE_CLOUDFLARE_NOTIFICATION_ID) {
    if (buttonIndex === 0) openVerificationNotification();
    return;
  }
  if (!String(notificationId || '').startsWith('native-fallback-')) return;
  if (buttonIndex !== 0 && buttonIndex !== 1) return;
  handleNativeFallbackDecision(notificationId, buttonIndex === 0).catch((error) => {
    console.error('[Background] native fallback decision failed', error);
  });
});

chrome.notifications.onClosed.addListener((notificationId) => {
  if (notificationId === PAWCHIVE_CLOUDFLARE_NOTIFICATION_ID) return;
  if (!String(notificationId || '').startsWith('native-fallback-')) return;
  handleNativeFallbackDecision(notificationId, false).catch((error) => {
    console.error('[Background] native fallback close failed', error);
  });
});
