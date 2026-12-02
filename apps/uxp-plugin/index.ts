import { BridgeClient, type BridgeClose } from "./src/bridge-client.js";
import { TaskHistory, TaskActivityView, type TaskActivity, type TaskEvent } from "./src/task-activity.js";
import { createRepairActionElement, type PanelRepairContext } from "./src/panel-repair.js";
import { clearChildren, formatSmpteTimecode, PANEL_SVGS, setSvgMarkup } from "./src/panel-icons.js";
import { normalizeLocalBridgeUrl } from "./src/bridge-url.js";
import { PANEL_ENTRYPOINT_ID, PANEL_VERSION } from "./src/plugin-contract.js";
import { destroyMaskPromptController, hideMaskPromptPanel, initializeMaskPromptController } from "./src/mask-prompt-controller.js";
import { loadPanelSettings, savePanelSettings } from "./src/panel-settings.js";
import { PremiereHost } from "./src/premiere-host.js";
import { ProjectCredentialStore, resolveSavedConnection } from "./src/project-credential.js";
import type { BridgeAuthResponse, BridgeClientAgent, BridgeRequest } from "./src/wire.js";
import { RuntimeBootstrap } from "./src/runtime-bootstrap.js";
import { workFollow } from "./src/work-follow.js";
import type { WorkTarget } from "./src/work-target.js";

declare const require: (name: string) => any;
import { deployment } from "./src/installation-config.js";

const uxp = require("uxp") as any;
const { entrypoints } = uxp as { entrypoints: { setup(config: unknown): void } };
const secureStorage = uxp.storage?.secureStorage ?? uxp.secureStorage;
if (!secureStorage) throw new Error("UXP secureStorage is unavailable");

const host: PremiereHost = new PremiereHost((id, target) => updateTask({ phase: "targeted", id, target }), updateTask,
  (id, panel, projectName, sequenceName) => bridge.requestNativeVisibility(id, panel, projectName, sequenceName), id => bridge.requestProgramFrameReady(id),
  (id, target) => bridge.requestProjectSelection(id, target), id => bridge.requestNativeVisual(id),
  (id, phase, work) => bridge.requestEffectDisclosure(id, phase, work),
  (id, phase, step, work) => bridge.requestMaskTracking(id, phase, step, work),
  (id, work) => bridge.requestNativeMaskArchive(id, work), event => bridge.publishJobProgress(event),
  (id, work) => bridge.requestEffectChainProof(id, work), (id, work) => bridge.requestEffectNativeSample(id, work));
const credentials = new ProjectCredentialStore(secureStorage);
const settings = loadPanelSettings(localStorage);
const bootstrap = new RuntimeBootstrap(uxp.shell, deployment.runtimeLauncher, log);
const retryDelaysMs = [1_000, 2_000, 5_000, 10_000];

let activeProjectId = "";
let activeSequenceId = "";
let currentPlayheadSeconds = 0;
const CONNECTION_ID_KEY = "premiere-uxp-mcp.connection-identity";
let connectionProjectId = localStorage.getItem(CONNECTION_ID_KEY) || "";
let manualDisconnect = false;
let destroying = false;
let initialWireTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let wired = false;
let connectionStarted = false;
let currentStatus: "disconnected" | "connecting" | "connected" = "disconnected";
let currentConnectionMode = "프로젝트 확인 중";
let identityRefresh: Promise<Record<string, any>> | undefined;
let connectInFlight = false;
let themeWired = false;
let groupedBySequence = true;
let selectedAgentFilter: BridgeClientAgent | null = null;
const activityHistory: string[] = [];
const taskHistory = new TaskHistory();
let taskView: TaskActivityView | undefined;
let lastConnectionError = "";
let syncConnectionRepair: (() => void) | undefined;

const APP_DISPLAY_LABELS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude",
  gemini: "Gemini",
};

function optionalElement<T extends HTMLElement>(id: string): T | undefined {
  return document.getElementById(id) as T | null ?? undefined;
}

function element<T extends HTMLElement>(id: string): T {
  const found = optionalElement<T>(id);
  if (!found) throw new Error(`Missing panel element: ${id}`);
  return found;
}

function canSendRepairViaBridge(): boolean {
  const state = bridge.getAgentBridgeState?.() ?? { connected: false, repairSupported: false, available: false, apps: [], preferredApp: null };
  return state.connected && state.repairSupported && state.available;
}

function preferredBridgeAppLabel(): string | null {
  const preferred = bridge.getAgentBridgeState?.()?.preferredApp ?? null;
  return preferred ? (APP_DISPLAY_LABELS[preferred] ?? preferred) : null;
}

function buildPanelRepairBase(): Omit<PanelRepairContext, "phase" | "status" | "errorMessage"> {
  return {
    projectName: optionalElement("projectName")?.textContent ?? undefined,
    sequenceName: optionalElement("sequenceName")?.textContent ?? undefined,
    panelVersion: PANEL_VERSION,
    premiereVersion: optionalElement("premiereVersion")?.textContent ?? undefined,
    uxpVersion: optionalElement("uxpVersion")?.textContent ?? undefined,
    logLines: [...activityHistory],
  };
}

function showConnectionRepair(errorMessage: string): void {
  if (destroying) return;
  lastConnectionError = errorMessage;
  const slot = optionalElement("connectionRepairSlot");
  if (!slot) return;
  slot.hidden = false;
  if (typeof document.createElement !== "function" || typeof slot.append !== "function") return;
  if (!syncConnectionRepair) {
    const built = createRepairActionElement({
      getContext: () => ({
        ...buildPanelRepairBase(),
        phase: "connection",
        status: currentStatus,
        errorMessage: lastConnectionError,
      }),
      canSendViaBridge: canSendRepairViaBridge,
      preferredAppLabel: preferredBridgeAppLabel,
      sendViaBridge: (ctx) => bridge.requestAgentRepair(ctx),
    });
    clearChildren(slot);
    slot.append(built.element);
    syncConnectionRepair = built.syncState;
  } else {
    syncConnectionRepair();
  }
}

function hideConnectionRepair(): void {
  lastConnectionError = "";
  const slot = optionalElement("connectionRepairSlot");
  if (slot) slot.hidden = true;
}

function syncPairingBanner(waitingForApproval: boolean): void {
  const banner = optionalElement("pairingBanner");
  if (banner) banner.hidden = !waitingForApproval;
}

function log(message: string): void {
  if (destroying) return;
  const text = `${new Date().toLocaleTimeString()} · ${message}`;
  activityHistory.unshift(text);
  if (activityHistory.length > 10) activityHistory.length = 10;
  renderActivityLog();
}

function renderActivityLog(): void {
  if (optionalElement("settingsDialog")?.hidden !== false) return;
  const list = optionalElement("activityLog");
  if (list) list.textContent = activityHistory.join("\n");
}

function renderMiniTimeline(): void {
  const rail = optionalElement("miniTimelineRail");
  const cti = optionalElement("miniTimelinePlayhead");
  if (!rail || !cti || typeof document.createElement !== "function" || typeof rail.append !== "function") return;
  clearChildren(rail);
  const seqItems = taskHistory.items.filter((item) => item.target && (!activeSequenceId || item.target.sequenceId === activeSequenceId));
  let maxSeconds = Math.max(30, currentPlayheadSeconds + 2);
  for (const item of seqItems) {
    if (item.target && item.target.playhead.seconds > maxSeconds) maxSeconds = item.target.playhead.seconds + 2;
  }
  for (const item of seqItems.slice(0, 24)) {
    const target = item.target!;
    const pin = document.createElement("button");
    pin.type = "button";
    const errClass = item.state === "failed" || item.state === "unverified" ? " mini-tl-pin--err" : "";
    const agentClass = item.agentClient && item.agentClient !== "other" ? ` mini-tl-pin--${item.agentClient}` : "";
    pin.className = `mini-tl-pin${agentClass}${errClass}`;
    const leftPct = Math.max(2, Math.min(98, (target.playhead.seconds / maxSeconds) * 100));
    if (pin.style) pin.style.left = `${leftPct}%`;
    const tc = formatSmpteTimecode(target.playhead.ticks, target.playhead.seconds, target.frameTicks);
    pin.setAttribute?.("aria-label", `${item.command} ${tc}로 이동`);
    pin.setAttribute?.("data-tip", `${item.command} (${tc})`);
    pin.addEventListener("click", () => void handleJumpTarget(target));
    rail.append(pin);
  }
  const ctiPct = Math.max(0, Math.min(100, (currentPlayheadSeconds / maxSeconds) * 100));
  if (cti.style) cti.style.left = `${ctiPct}%`;
}

async function handleJumpTarget(target: WorkTarget): Promise<void> {
  if (destroying || typeof host.navigateToWorkTarget !== "function") return;
  const jumped = await host.navigateToWorkTarget(target);
  if (destroying || jumped.status !== "pass") return;
  activeSequenceId = typeof jumped.sequenceId === "string" ? jumped.sequenceId : target.sequenceId;
  const seqName = typeof jumped.sequenceName === "string" ? jumped.sequenceName : target.sequenceName;
  const playhead = (jumped.playhead ?? target.playhead) as { ticks: string; seconds: number };
  const frameTicks = typeof jumped.frameTicks === "string" ? jumped.frameTicks : target.frameTicks;
  currentPlayheadSeconds = playhead.seconds;
  setText("sequenceName", seqName);
  const proj = optionalElement("projectName")?.textContent ?? "";
  setText("premiereContextText", proj && proj !== "—" ? `${proj} › ${seqName}` : seqName);
  setText("panelLiveTimecode", formatSmpteTimecode(playhead.ticks, playhead.seconds, frameTicks));
  taskView?.refreshSequenceContext?.();
  renderMiniTimeline();
}

function updateTask(event: TaskEvent): void {
  if (destroying) return;
  const item = taskHistory.apply(event);
  if (!item) return;
  if (event.phase === "targeted") {
    activeSequenceId = event.target.sequenceId;
    currentPlayheadSeconds = event.target.playhead.seconds;
    setText("sequenceName", event.target.sequenceName);
    const proj = optionalElement("projectName")?.textContent ?? "";
    setText("premiereContextText", proj && proj !== "—" ? `${proj} › ${event.target.sequenceName}` : event.target.sequenceName);
    setText("panelLiveTimecode", formatSmpteTimecode(event.target.playhead.ticks, event.target.playhead.seconds, event.target.frameTicks));
  }
  taskView?.update?.(item, taskHistory.items);
  renderMiniTimeline();
}

function setStatus(state: "disconnected" | "connecting" | "connected"): void {
  if (destroying) return;
  currentStatus = state;
  if (state === "connected") {
    hideConnectionRepair();
    syncPairingBanner(false);
  }
  taskView?.refreshRepairControls?.();
  syncConnectionRepair?.();
  const label = state === "connected" ? "연결됨" : state === "connecting" ? "연결 중" : "연결 끊김";
  setText("statusBadge", label);
  const button = optionalElement<HTMLButtonElement>("connectButton");
  if (button) {
    button.setAttribute?.("aria-checked", String(state === "connected"));
    button.setAttribute?.("data-tip", state === "connected" ? "Premiere 연결됨 (클릭하여 일시정지)" : state === "connecting" ? "로컬 브리지 연결 중…" : "연결 일시정지됨 (클릭하여 연결)");
    button.disabled = state === "connecting";
  }
  const dot = optionalElement<HTMLElement>("premiereStatusDot");
  if (!dot) return;
  const visualState = state === "connected" ? "online" : state === "connecting" ? "pending" : "offline";
  dot.className = `status-dot status-dot--${visualState}`;
}

function setConnectionMode(value: string): void {
  if (destroying) return;
  currentConnectionMode = value;
  const mode = optionalElement<HTMLElement>("connectionMode");
  if (mode) mode.textContent = value;
}

function setText(id: string, value: unknown): void {
  if (destroying) return;
  const target = optionalElement<HTMLElement>(id);
  if (target) target.textContent = value == null || value === "" ? "—" : String(value);
}

function cancelReconnect(): void {
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function applySnapshot(snapshot: Record<string, any>): void {
  setText("projectName", snapshot.projectName);
  if (snapshot.activeSequence?.name) setText("sequenceName", snapshot.activeSequence.name);
  if (typeof snapshot.activeSequence?.id === "string") activeSequenceId = snapshot.activeSequence.id;
  activeProjectId = typeof snapshot.projectId === "string" ? snapshot.projectId : activeProjectId;
  const project = typeof snapshot.projectName === "string" && snapshot.projectName ? snapshot.projectName : "열린 프로젝트 없음";
  const seqText = optionalElement("sequenceName")?.textContent;
  const sequence = snapshot.activeSequence?.name
    ? ` › ${String(snapshot.activeSequence.name)}`
    : (seqText && seqText !== "—" ? ` › ${seqText}` : "");
  const context = optionalElement<HTMLElement>("premiereContextText");
  if (context) context.textContent = snapshot.error ? `상태 확인 필요 · ${String(snapshot.error)}` : `${project}${sequence}`;
  if (snapshot.error) showConnectionRepair(`Premiere 상태 확인 실패: ${String(snapshot.error)}`);
}

async function pingHost(): Promise<void> {
  if (destroying) return;
  setText("panelVersion", PANEL_VERSION);
  const ping = await host.dispatch({
    version: 1,
    id: `panel-ping-${Date.now()}`,
    command: "premiere_ping",
    args: {},
    timeoutMs: 5_000,
  } satisfies BridgeRequest) as Record<string, unknown>;
  setText("premiereVersion", ping.premiereVersion);
  setText("uxpVersion", ping.uxpVersion);
}

// Identity reads are small and coalesced. Opening settings never scans the timeline.
async function refreshConnectionIdentity(): Promise<Record<string, any>> {
  if (destroying) return { error: "Plugin is being destroyed" };
  if (identityRefresh) return identityRefresh;
  identityRefresh = (async () => {
    const snapshot = await host.connectionSnapshot();
    if (destroying) return snapshot;
    applySnapshot(snapshot);
    await pingHost();
    return snapshot;
  })();
  try { return await identityRefresh; }
  finally { identityRefresh = undefined; }
}

async function savedCredential() {
  return resolveSavedConnection(credentials, connectionProjectId, activeProjectId);
}

async function connectForCurrentProject(preferEnteredToken: boolean): Promise<boolean> {
  if (destroying) return false;
  if (!activeProjectId) await refreshConnectionIdentity();
  if (destroying) return false;
  if (!activeProjectId && !connectionProjectId) {
    setConnectionMode("Premiere 프로젝트를 먼저 여세요");
    log("A project must be open before pairing can be saved.");
    return false;
  }

  const url = normalizeLocalBridgeUrl(settings.premiereBridgeUrl);
  const token = String(optionalElement<HTMLInputElement>("pairingToken")?.value ?? "").trim();
  const saved = await savedCredential();
  if (manualDisconnect) return false;
  connectionProjectId = (preferEnteredToken && token) ? (activeProjectId || connectionProjectId) : (saved?.projectId || activeProjectId || connectionProjectId);
  settings.premiereBridgeUrl = url;
  savePanelSettings(localStorage, settings);
  if (preferEnteredToken && token) {
    bridge.connect(url, { method: "pairing_token", projectId: connectionProjectId, token });
    setConnectionMode("로컬 연결 설정 중…");
    return true;
  }
  if (saved) {
    bridge.connect(url, { method: "project_credential", projectId: connectionProjectId, credential: saved.credential });
    setConnectionMode("저장된 연결 사용 중…");
    return true;
  }
  if (token) {
    bridge.connect(url, { method: "pairing_token", projectId: connectionProjectId, token });
    setConnectionMode("로컬 연결 설정 중…");
    return true;
  }

  bridge.connect(url, { method: "local_approval", projectId: connectionProjectId });
  setConnectionMode("일회용 명령 승인 대기 중…");
  syncPairingBanner(true);
  return true;
}

function scheduleReconnect(): void {
  if (manualDisconnect || reconnectTimer !== undefined) return;
  const delay = retryDelaysMs[Math.min(reconnectAttempt, retryDelaysMs.length - 1)] ?? 10_000;
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connectForCurrentProject(false)
      .then((started) => { if (!started) scheduleReconnect(); })
      .catch((error) => {
        log(`Reconnect failed: ${messageOf(error)}`);
        scheduleReconnect();
      });
  }, delay);
  setConnectionMode(`로컬 서버 대기 중 · ${Math.round(delay / 1000)}초 후 재시도`);
}

async function handleAuthenticated(response: BridgeAuthResponse): Promise<void> {
  if (destroying) return;
  if (response.projectId !== connectionProjectId) {
    manualDisconnect = true;
    bridge.disconnect("connection identity changed during authentication");
    throw new Error("The authenticated identity does not match the requested connection");
  }
  if (response.credential) await credentials.set(response.projectId, response.credential);
  if (destroying) return;
  localStorage.setItem(CONNECTION_ID_KEY, response.projectId);
  cancelReconnect();
  reconnectAttempt = 0;
  const tokenInput = optionalElement<HTMLInputElement>("pairingToken");
  if (tokenInput) tokenInput.value = "";
  const forgetButton = optionalElement<HTMLButtonElement>("forgetButton");
  if (forgetButton) forgetButton.disabled = false;
  syncPairingBanner(false);
  setConnectionMode(response.credentialIssued ? "로컬 연결 저장됨" : "자동 연결됨");
}

async function handleClosed(close: BridgeClose): Promise<void> {
  if (destroying) return;
  if (close.code === 1008 && close.reason === "invalid project credential" && connectionProjectId) {
    await credentials.remove(connectionProjectId);
    if (destroying) return;
    localStorage.removeItem(CONNECTION_ID_KEY);
    connectionProjectId = "";
    manualDisconnect = true;
    setConnectionMode("저장 연결 만료 · 일회 승인 필요");
    log("The saved project connection expired and was cleared.");
    syncPairingBanner(true);
    showConnectionRepair("저장 연결 만료 · 일회 승인 필요");
    return;
  }
  if (close.code === 1008 && close.reason === "local approval not active") {
    setConnectionMode("Setup 연결 또는 Connect 실행 대기 중");
    syncPairingBanner(true);
    showConnectionRepair("로컬 연결 승인(Setup / Connect) 대기 중");
  }
  if (!manualDisconnect) {
    if ([1000, 1005, 1006, 1011].includes(close.code)) void bootstrap.start();
    scheduleReconnect();
  }
}

const bridge = new BridgeClient(
  (request) => host.dispatch(request),
  setStatus,
  log,
  handleAuthenticated,
  handleClosed,
  updateTask,
);

async function initializeConnection(): Promise<void> {
  await refreshConnectionIdentity();
  if (destroying) return;
  const saved = await savedCredential();
  if (destroying) return;
  const forgetButton = optionalElement<HTMLButtonElement>("forgetButton");
  if (forgetButton) forgetButton.disabled = !saved;
  if (!await connectForCurrentProject(false)) scheduleReconnect();
}

function startConnection(): void {
  if (destroying || connectionStarted) return;
  connectionStarted = true;
  void initializeConnection().catch((error) => {
    if (destroying) return;
    setStatus("disconnected");
    setConnectionMode("Premiere 준비 대기 중");
    log(`Host initialization failed: ${messageOf(error)}`);
    showConnectionRepair(`Host initialization failed: ${messageOf(error)}`);
    scheduleReconnect();
  });
}

function requestConnect(): void {
  if (destroying || connectInFlight) return;
  if (currentStatus === "connected") {
    manualDisconnect = true;
    cancelReconnect();
    bridge.disconnect();
    setConnectionMode("일시정지됨 · 저장 연결 유지");
    return;
  }
  manualDisconnect = false;
  reconnectAttempt = 0;
  cancelReconnect();
  connectInFlight = true;
  void refreshConnectionIdentity().then(() => connectForCurrentProject(true)).catch((error) => {
    setStatus("disconnected");
    setConnectionMode("연결 설정 확인 필요");
    log(`Connection failed: ${messageOf(error)}`);
    showConnectionRepair(`Connection failed: ${messageOf(error)}`);
    scheduleReconnect();
  }).finally(() => { connectInFlight = false; });
}

function showSettings(): void {
  // A separate page avoids native-input/overlay repaint conflicts in UXP.
  // No host inspection, model networking, timers, or full-history render here.
  element("panel").hidden = true;
  element("settingsDialog").hidden = false;
  renderActivityLog();
  element<HTMLButtonElement>("closeSettingsButton").focus();
}

function closeSettings(): void {
  element("settingsDialog").hidden = true;
  element("panel").hidden = false;
  element<HTMLButtonElement>("settingsButton").focus();
}

function mountStaticIcons(): void {
  const iconMap: Array<[string, string]> = [
    ["filterAgentCodex", PANEL_SVGS.codex],
    ["filterAgentClaude", PANEL_SVGS.claude],
    ["filterAgentGemini", PANEL_SVGS.gemini],
    ["autoFollowButton", PANEL_SVGS.follow],
    ["groupTasksButton", PANEL_SVGS.tree],
    ["settingsButton", PANEL_SVGS.gear],
    ["refreshContextButton", PANEL_SVGS.refresh],
    ["clearTasksButton", PANEL_SVGS.sweep],
  ];
  for (const [id, svg] of iconMap) {
    const el = optionalElement(id);
    if (el) setSvgMarkup(el, svg);
  }
  const mediaChips: Array<[string, string, string]> = [
    ["filterVideo", PANEL_SVGS.video, "V"],
    ["filterAudio", PANEL_SVGS.audio, "A"],
    ["filterCaption", PANEL_SVGS.caption, "C"],
  ];
  for (const [id, svg, short] of mediaChips) {
    const el = optionalElement(id);
    if (el) setSvgMarkup(el, `${svg}<span>${short}</span>`);
  }
  const errBtn = optionalElement("filterErrors");
  if (errBtn) setSvgMarkup(errBtn, PANEL_SVGS.failed);
}

function wireTooltips(): void {
  const tip = optionalElement("panelTip");
  if (!tip) return;
  const show = (target: unknown): void => {
    const el = target && typeof (target as { closest?: unknown }).closest === "function"
      ? (target as HTMLElement).closest("[data-tip]") as HTMLElement | null
      : null;
    const text = el?.getAttribute("data-tip");
    if (!el || !text || typeof el.getBoundingClientRect !== "function") return;
    tip.textContent = text;
    tip.classList?.add?.("panel-tip--show");
    const rect = el.getBoundingClientRect();
    const viewW = typeof window !== "undefined" ? window.innerWidth : 340;
    const viewH = typeof window !== "undefined" ? window.innerHeight : 600;
    const tipW = tip.offsetWidth || 160;
    const tipH = tip.offsetHeight || 26;
    const left = Math.max(6, Math.min(rect.left + rect.width / 2 - tipW / 2, viewW - tipW - 6));
    const top = rect.bottom + 6 + tipH > viewH - 6 ? Math.max(6, rect.top - tipH - 6) : rect.bottom + 6;
    if (tip.style) { tip.style.left = `${left}px`; tip.style.top = `${top}px`; }
  };
  const hide = (): void => { tip.classList?.remove?.("panel-tip--show"); };
  document.addEventListener("mouseover", (e) => show(e.target));
  document.addEventListener("mouseout", () => hide());
  document.addEventListener("focusin", (e) => show(e.target));
  document.addEventListener("focusout", () => hide());
}

function hydratePanel(): void {
  initializeTheme();
  mountStaticIcons();
  setStatus(currentStatus);
  setConnectionMode(currentConnectionMode);
  element<HTMLInputElement>("serverPort").value = "127.0.0.1:8099";
  taskView = new TaskActivityView(
    element("taskList"),
    element("taskEmpty"),
    element("taskCount"),
    {
      getActiveSequenceId: () => activeSequenceId,
      onJumpTarget: (target) => void handleJumpTarget(target),
      renderRepair: (item: TaskActivity) => createRepairActionElement({
        getContext: () => ({
          ...buildPanelRepairBase(),
          phase: "mcp-tool",
          command: item.command,
          operationId: item.id,
          status: item.state,
          errorCode: item.errorCode,
          errorMessage: item.errorMessage ?? `${item.command} (${item.state})`,
        }),
        canSendViaBridge: canSendRepairViaBridge,
        preferredAppLabel: preferredBridgeAppLabel,
        sendViaBridge: (ctx) => bridge.requestAgentRepair(ctx),
      }),
    },
  );
  for (const item of [...taskHistory.items].reverse()) taskView.update?.(item, taskHistory.items);
  renderMiniTimeline();
}

function initializeTheme(): void {
  if (themeWired) return;
  themeWired = true;
  const theme = (document as unknown as {
    theme?: { getCurrent(): string; onUpdated?: { addListener(listener: (value: string) => void): void } };
  }).theme;
  const apply = (value: string): void => {
    if (destroying) return;
    document.body.classList.remove("theme-light", "theme-dark", "theme-darkest");
    const normalized = String(value || "dark").toLowerCase();
    document.body.classList.add(normalized.includes("light") ? "theme-light" : normalized.includes("darkest") ? "theme-darkest" : "theme-dark");
  };
  apply(theme?.getCurrent() ?? "dark");
  theme?.onUpdated?.addListener(apply);
}

function wireFilters(): void {
  const agentButtons: Array<[string, BridgeClientAgent]> = [
    ["filterAgentCodex", "codex"],
    ["filterAgentClaude", "claude"],
    ["filterAgentGemini", "gemini"],
  ];
  for (const [id, agent] of agentButtons) {
    optionalElement<HTMLButtonElement>(id)?.addEventListener("click", () => {
      selectedAgentFilter = selectedAgentFilter === agent ? null : agent;
      for (const [btnId, candidate] of agentButtons) {
        optionalElement(btnId)?.setAttribute?.("aria-pressed", String(selectedAgentFilter === candidate));
      }
      taskView?.setFilter?.({ agent: selectedAgentFilter });
    });
  }

  const mediaButtons: Array<[string, "all" | "video" | "audio" | "caption" | "err"]> = [
    ["filterAll", "all"],
    ["filterVideo", "video"],
    ["filterAudio", "audio"],
    ["filterCaption", "caption"],
    ["filterErrors", "err"],
  ];
  for (const [id, media] of mediaButtons) {
    optionalElement<HTMLButtonElement>(id)?.addEventListener("click", () => {
      for (const [btnId, candidate] of mediaButtons) {
        optionalElement(btnId)?.setAttribute?.("aria-pressed", String(candidate === media));
      }
      taskView?.setFilter?.({ media });
    });
  }

  optionalElement<HTMLButtonElement>("autoFollowButton")?.addEventListener("click", () => {
    workFollow.enabled = !workFollow.enabled;
    const btn = optionalElement("autoFollowButton");
    btn?.setAttribute?.("aria-pressed", String(workFollow.enabled));
    btn?.setAttribute?.("data-tip", `작업 위치 자동 따라가기 (${workFollow.enabled ? "켜짐" : "꺼짐"})`);
  });

  optionalElement<HTMLButtonElement>("groupTasksButton")?.addEventListener("click", () => {
    groupedBySequence = !groupedBySequence;
    optionalElement("groupTasksButton")?.setAttribute?.("aria-pressed", String(groupedBySequence));
    taskView?.setGroupedBySequence?.(groupedBySequence);
  });
}

function wirePanel(): void {
  if (destroying || wired) return;
  wired = true;
  element<HTMLButtonElement>("settingsButton").addEventListener("click", showSettings);
  element<HTMLButtonElement>("closeSettingsButton").addEventListener("click", closeSettings);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !element("settingsDialog").hidden) closeSettings();
  });
  element<HTMLButtonElement>("connectButton").addEventListener("click", requestConnect);
  optionalElement<HTMLButtonElement>("quickPairButton")?.addEventListener("click", requestConnect);
  element<HTMLInputElement>("pairingToken").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    requestConnect();
  });
  element<HTMLButtonElement>("forgetButton").addEventListener("click", () => {
    manualDisconnect = true;
    cancelReconnect();
    void credentials.remove(connectionProjectId).then(() => {
      if (destroying) return;
      localStorage.removeItem(CONNECTION_ID_KEY);
      connectionProjectId = "";
      bridge.disconnect("project connection forgotten");
      element<HTMLButtonElement>("forgetButton").disabled = true;
      setConnectionMode("페어링되지 않음");
      log("Saved local connection removed.");
    });
  });
  element<HTMLButtonElement>("refreshContextButton").addEventListener("click", () => {
    void refreshConnectionIdentity().catch((error) => log(messageOf(error)));
  });
  element<HTMLButtonElement>("clearTasksButton").addEventListener("click", () => {
    taskHistory.clearCompleted();
    taskView?.reconcile?.(taskHistory.items);
    renderMiniTimeline();
  });
  element<HTMLButtonElement>("pairButton").addEventListener("click", () => {
    if (currentStatus === "connected") { closeSettings(); return; }
    requestConnect();
  });
  wireFilters();
  wireTooltips();
  hydratePanel();
  initializeMaskPromptController(log);
  startConnection();
}

entrypoints.setup({
  plugin: {
    create(): void { startConnection(); },
    destroy(): void {
      if (destroying) return;
      destroying = true;
      try { console.info("[plugin-teardown]", JSON.stringify({ phase: "destroy-enter" })); }
      catch { /* Observation only. */ }
      manualDisconnect = true;
      cancelReconnect();
      if (initialWireTimer !== undefined) clearTimeout(initialWireTimer);
      const released = bridge.dispose();
      let maskPromptCleanup: "pass" | "unverified" = "pass";
      try { destroyMaskPromptController(); }
      catch { maskPromptCleanup = "unverified"; }
      // Unload must not introduce new callbacks into the context being removed.
      // This reports synchronous cleanup, never transport or host completion.
      try {
        const status = maskPromptCleanup === "pass" ? released.status : "unverified";
        const message = JSON.stringify({ ...released, phase: status === "pass" ? "destroy-callbacks-released" : "destroy-unverified", status, maskPromptCleanup });
        if (status === "pass") console.info("[plugin-teardown]", message);
        else console.warn("[plugin-teardown]", message);
      } catch { /* Observation only. */ }
    },
  },
  panels: {
    [PANEL_ENTRYPOINT_ID]: {
      show(): void {
        wirePanel();
      },
      hide(): void {
        hideMaskPromptPanel();
        /* Keep the agent MCP transport alive while the panel is hidden. */
      },
      destroy(): void { /* Plugin lifecycle owns connection cleanup. */ },
    },
  },
});

// UDT can reload a visible panel without replaying Premiere's panel show hook.
if (!destroying) initialWireTimer = setTimeout(wirePanel, 0);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
