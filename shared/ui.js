// Shared extension-page interaction primitives.
(function () {
  "use strict";

  const TRANSIENT_ERROR = /Receiving end does not exist|message port closed|Could not establish connection/i;

  function sendMessage(message, timeout = 7000, opts = {}) {
    const retries = Math.max(0, Number.isFinite(opts.retries) ? opts.retries : 1);
    const retryDelay = Math.max(
      0,
      Number.isFinite(opts.retryDelay) ? opts.retryDelay : 300
    );

    const attempt = (remaining) => new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        callback(value);
      };

      try {
        chrome.runtime.sendMessage(message, (response) => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            const error = new Error(runtimeError.message || "Runtime error");
            if (remaining > 0 && TRANSIENT_ERROR.test(error.message)) {
              finish(() => setTimeout(() => attempt(remaining - 1).then(resolve, reject), retryDelay));
            } else {
              finish(reject, error);
            }
            return;
          }
          if (!response) {
            finish(reject, new Error("No response from extension"));
            return;
          }
          if (response.success === false) {
            finish(reject, new Error(response.error || "Request failed"));
            return;
          }
          finish(resolve, response);
        });
      } catch (error) {
        if (remaining > 0 && TRANSIENT_ERROR.test(error?.message || "")) {
          finish(() => setTimeout(() => attempt(remaining - 1).then(resolve, reject), retryDelay));
        } else {
          finish(reject, error);
        }
      }

      if (timeout > 0) {
        timer = setTimeout(() => {
          const error = new Error("Request timed out");
          // The service worker may still be processing a request whose reply
          // timed out. Retrying here could duplicate a state-changing action.
          finish(reject, error);
        }, timeout);
      }
    });

    return attempt(retries);
  }

  function createSyncProgress(root) {
    const track = root.querySelector(".kd-progress-track");
    const progress = KDComponents.createProgress({
      root, track, label: root.querySelector("[role=status]"), fill: root.querySelector(".kd-progress-fill"),
    });
    const stages = {
      export: ["syncExport", 1, 3], upload: ["syncUpload", 2, 3], save: ["syncSaving", 3, 3],
      download: ["syncDownload", 1, 2], merge: ["syncMerge", 2, 2],
    };
    const pending = text => {
      progress.show({ value: 33, text });
      track.removeAttribute("aria-valuenow");
    };
    return status => {
      const t = KDI18n.get;
      if (status.gistStage && Object.hasOwn(stages, status.gistStage)) {
        const [key, step, steps] = stages[status.gistStage];
        progress.show({ value: Math.round(100 * step / (steps + 1)), text: `Gist · ${step}/${steps} · ${t(key)}` });
      } else if (status.connecting) {
        pending(t("syncConnecting"));
      } else if (status.enabled && !status.error && (status.running || status.more || !status.seeded || status.pending)) {
        const { sent = 0, received = 0, pending: queued = 0, remaining = 0 } = status;
        const total = sent + queued + remaining;
        if (queued || remaining) {
          progress.show({ value: Math.floor(100 * sent / total), text: t("syncSending", [sent, total, received].map(String)) });
        } else {
          pending(t("syncPulling", [String(received)]));
        }
      } else progress.hide();
    };
  }

  if (!globalThis.KDComponents) {
    throw new Error("KDComponents must load before shared/ui.js");
  }

  KDComponents.prepareDecorativeIcons();
  if (globalThis.document?.body && globalThis.document?.defaultView) {
    KDComponents.installTooltips();
  }

  globalThis.KDUI = Object.freeze({
    sendMessage,
    createSyncProgress,
    createProgress: KDComponents.createProgress,
    withBusyButton: KDComponents.withBusyButton,
    confirmAction: KDComponents.confirmAction,
    createToast: KDComponents.createToast,
    setIconButton: KDComponents.setIconButton,
    setSegmentedValue: KDComponents.setSegmentedValue,
    setBusyState: KDComponents.setBusyState,
    installTooltips: KDComponents.installTooltips,
    prepareDecorativeIcons: KDComponents.prepareDecorativeIcons,
    prepareNotices: KDComponents.prepareNotices,
    setPageLoading: KDComponents.setPageLoading,
  });
})();
