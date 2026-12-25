const lanMode = document.getElementById("lan-mode");
const lanPeer = document.getElementById("lan-peer-id");
const lanAddress = document.getElementById("lan-address");
const lanSave = document.getElementById("lan-save");
const lanDiscover = document.getElementById("lan-discover");
const lanFeedback = document.getElementById("lan-feedback");
const lanJobs = document.getElementById("lan-jobs");
const lanMoveLocal = document.getElementById("lan-move-local");
const lanActivePorts = document.getElementById("lan-active-ports");
const lanPortsUnavailable = "无法启动接收服务，两组端口均不可用。请检查 TCP 15152 与 UDP 15153，或 TCP 18152 与 UDP 18153。";
let lanTimer, lanSnapshot, lanReading = false, lanWriting = false;
let lanJobSignature = "";
let lanMutation = 0;
let lanConfirmingMove = false;

function lanPageVisible() {
  return !document.hidden && currentPage === "settings" && currentSettingsPage === "general";
}

function scheduleLANRefresh(immediate = false) {
  clearTimeout(lanTimer);
  if (!lanPageVisible()) return;
  lanTimer = setTimeout(refreshLANState, immediate ? 0 : 4000);
}

async function refreshLANState() {
  if (!lanPageVisible()) return;
  if (lanReading || lanWriting) {
    scheduleLANRefresh();
    return;
  }
  lanReading = true;
  const mutation = lanMutation;
  try {
    const value = await requestJSON("/settings/lan-transfer");
    if (lanPageVisible() && mutation === lanMutation) applyLANState(value, !lanSnapshot);
  } catch {
    if (!lanSnapshot && mutation === lanMutation) lanFeedback.textContent = "局域网设置暂时无法读取。";
  } finally {
    lanReading = false;
    scheduleLANRefresh();
  }
}

function renderLANFields() {
  const sending = lanMode.value === "send";
  document.getElementById("lan-peer-field").hidden = lanMode.value === "local";
  document.getElementById("lan-address-field").hidden = !sending;
  document.getElementById("lan-send-hint").hidden = !sending;
  document.getElementById("lan-receive-hint").hidden = lanMode.value !== "receive";
  lanDiscover.hidden = !sending;
}

function applyLANState(value, resetForm) {
  const previous = lanSnapshot;
  lanSnapshot = value;
  if (!previous && (value.mode !== "local" || value.pending)) document.getElementById("lan-options").open = true;
  const untouched = previous && lanMode.value === previous.mode &&
    lanPeer.value === previous.peerId && lanAddress.value === previous.address;
  if (resetForm || untouched) {
    lanMode.value = value.mode;
    lanPeer.value = value.peerId;
    lanAddress.value = value.address;
    renderLANFields();
  }
  if (!previous) lanFeedback.textContent = "";
  if (!lanWriting) {
    lanMode.disabled = false;
    lanSave.disabled = false;
  }
  document.getElementById("lan-device-id").value = value.deviceId;
  const status = document.getElementById("lan-state");
  status.textContent = value.listenerError ? lanPortsUnavailable :
    value.receiving ? (value.peerId ? "接收服务已启动。" : "可被发现，等待填写发送设备配对码。") :
    value.mode === "send" ? "新 HTTP(S) 任务将进入转发队列。" : "";
  lanActivePorts.hidden = !value.receiving || !value.transferPort || !value.discoveryPort;
  lanActivePorts.textContent = lanActivePorts.hidden ? "" :
    TrueDownI18n.format("任务接收 TCP {0}，设备发现 UDP {1}。", value.transferPort, value.discoveryPort);
  const receipts = document.getElementById("lan-receipts");
  receipts.hidden = !value.jobs.length;
  lanMoveLocal.hidden = value.mode === "send" || !value.pending;
  const signature = JSON.stringify([value.mode, value.peerId, TrueDownI18n.language, value.jobs]);
  if (signature === lanJobSignature) return;
  lanJobSignature = signature;
  const states = { pending: "等待回执", received: "接收设备已入队", rejected: "接收设备拒绝任务", expired: "转发已过期", cancelled: "已取消重试", movingLocal: "等待加入本机队列" };
  const reasons = { offline: "未发现接收设备", connection: "连接失败或配对码不匹配", receipt: "未收到有效回执", receiver: "接收设备暂时无法入队", storage: "回执保存失败", localQueue: "本机暂时无法入队，将自动重试" };
  const focusedJob = document.activeElement?.dataset?.lanJob;
  lanJobs.replaceChildren(...value.jobs.map((job) => {
    const row = document.createElement("li");
    const text = document.createElement("span");
    text.dataset.i18nIgnore = "";
    const t = TrueDownI18n.t;
    const state = job.state === "pending" && (value.mode !== "send" || value.peerId !== job.peerId)
      ? "等待恢复原配对设备" : states[job.state];
    text.textContent = [
      new Date(job.created).toLocaleString(TrueDownI18n.language),
      job.id.slice(0, 8),
      TrueDownI18n.format("{0} 项", job.count),
      t(state),
      reasons[job.reason] ? t(reasons[job.reason]) : "",
    ].filter(Boolean).join(" · ");
    row.append(text);
    if (job.state === "pending") {
      const button = document.createElement("button");
      button.className = "kd-button";
      button.type = "button";
      button.dataset.lanJob = job.id;
      button.textContent = "取消重试";
      row.append(" ", button);
    }
    return row;
  }));
  if (focusedJob) lanJobs.querySelector(`[data-lan-job="${focusedJob}"]`)?.focus({ preventScroll: true });
}

async function writeLANState(path, body, button, errorMessage, successMessage, resetForm = false) {
  if (lanWriting) return;
  lanWriting = true;
  lanMutation++;
  const fields = [lanMode, lanPeer, lanAddress, lanDiscover];
  if (resetForm) fields.forEach((field) => { field.disabled = true; });
  KDComponents.setBusyState(button, true);
  try {
    const value = await requestJSON(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    applyLANState(value, resetForm);
    lanFeedback.textContent = typeof successMessage === "function" ? successMessage(value) : successMessage;
    return value;
  } catch (error) {
    if (resetForm && error.message === "LAN_RECEIVE_PORTS_UNAVAILABLE") {
      errorMessage = lanPortsUnavailable;
    } else if (resetForm && error.message === "enter a private IPv4 address") {
      errorMessage = "接收设备地址应为私有 IPv4，不带端口，例如 192.168.1.6。";
    } else if (error.message === "LAN_MOVE_UNAVAILABLE") {
      errorMessage = "请先关闭转发，再添加到本机任务列表。";
    }
    lanFeedback.textContent = errorMessage;
  } finally {
    if (resetForm) fields.forEach((field) => { field.disabled = false; });
    KDComponents.setBusyState(button, false);
    lanWriting = false;
    scheduleLANRefresh();
  }
}

async function confirmLANMove(value) {
  if (!value || value.mode === "send" || lanWriting || lanConfirmingMove) return;
  const jobs = value.jobs.filter((job) => job.state === "pending");
  if (!jobs.length) return;
  lanConfirmingMove = true;
  try {
    const count = jobs.reduce((total, job) => total + job.count, 0);
    const accepted = await confirmAction({
      title: "添加到本机任务列表",
      message: TrueDownI18n.format("将 {0} 项暂存下载添加到本机？本机已有任务优先处理。若接收设备已入队但回执丢失，两台设备都可能下载。", count),
      confirmLabel: "添加到本机任务列表",
      cancelLabel: "继续暂存",
    });
    if (accepted) await writeLANState("/settings/lan-transfer/move-local", { ids: jobs.map((job) => job.id) },
      lanMoveLocal, "暂时无法转入本机，请稍后重试。", ({ moved }) =>
        moved ? "已安排转入本机任务列表。" : "所选任务已处理，当前无需转入本机。");
  } finally {
    lanConfirmingMove = false;
  }
}

lanMode.addEventListener("change", renderLANFields);
lanMoveLocal.addEventListener("click", () => confirmLANMove(lanSnapshot));
lanSave.addEventListener("click", async () => {
  const peerId = lanPeer.value.trim().toLowerCase();
  if ((lanMode.value === "send" || peerId && lanMode.value === "receive") &&
      (!/^[a-f0-9]{64}$/.test(peerId) || peerId === lanSnapshot.deviceId)) {
    lanFeedback.textContent = "请填写对方设备的 64 位配对码。";
    lanPeer.focus();
    return;
  }
  const wasForwarding = lanSnapshot.mode === "send";
  const value = await writeLANState("/settings/lan-transfer", { mode: lanMode.value, peerId, address: lanAddress.value.trim() },
    lanSave, "无法保存局域网设置，请重试。", "局域网设置已保存。", true);
  if (wasForwarding) await confirmLANMove(value);
});
lanDiscover.addEventListener("click", async () => {
  const peerId = lanPeer.value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(peerId)) {
    lanFeedback.textContent = "请先填写接收设备的配对码。";
    lanPeer.focus();
    return;
  }
  KDComponents.setBusyState(lanDiscover, true);
  try {
    const peers = await requestJSON("/settings/lan-transfer/discover", { method: "POST" });
    if (lanMode.value !== "send" || lanPeer.value.trim().toLowerCase() !== peerId) return;
    const peer = peers.find((candidate) => candidate.id === peerId);
    lanFeedback.textContent = peer
      ? TrueDownI18n.format("发现接收设备 {0}（{1}:{2}）。", peer.name || "TrueDown", peer.address, peer.port)
      : "未发现配对设备，可手动填写接收设备的 IPv4 地址。";
  } catch {
    lanFeedback.textContent = "局域网发现暂时不可用。";
  } finally {
    KDComponents.setBusyState(lanDiscover, false);
  }
});
lanJobs.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-lan-job]");
  if (!button || lanWriting) return;
  if (!await confirmAction({ title: "取消重试", message: "如果接收设备此前已入队，取消重试后它仍会处理任务。", confirmLabel: "取消重试" })) return;
  writeLANState("/settings/lan-transfer/cancel", { id: button.dataset.lanJob }, button,
    "任务暂时无法取消，请刷新后重试。", "已取消后续重试。");
});
document.addEventListener("visibilitychange", () => scheduleLANRefresh(true));
window.addEventListener("pagehide", () => clearTimeout(lanTimer));
window.addEventListener("pageshow", () => scheduleLANRefresh(true));
