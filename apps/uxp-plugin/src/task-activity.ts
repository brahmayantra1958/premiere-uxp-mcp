import type { BridgeClientAgent, BridgeResponse } from "./wire.js";
import type { WorkTarget, WorkTrack } from "./work-target.js";
import { clearChildren, formatSmpteTimecode, operationIconKey, PANEL_SVGS, setSvgMarkup } from "./panel-icons.js";

export type TaskEvent =
  | { phase: "started"; id: string; command: string; startedAt: number; agentClient?: BridgeClientAgent | undefined }
  | { phase: "targeted"; id: string; target: WorkTarget }
  | { phase: "finished"; id: string; response: BridgeResponse };

export type TaskState = "running" | "completed" | "pass" | "partial" | "unverified" | "unsupported" | "failed" | "cancelled";
export type TaskActivity = {
  id: string;
  command: string;
  startedAt: number;
  state: TaskState;
  durationMs?: number | undefined;
  target?: WorkTarget | undefined;
  agentClient?: BridgeClientAgent | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
};

export type TaskFilter = {
  agent?: BridgeClientAgent | null;
  media?: "all" | "video" | "audio" | "caption" | "err";
};

function extractTaskError(response: BridgeResponse, state: TaskState): { code?: string; message?: string } {
  if (!response.ok && response.error) {
    return {
      code: response.error.code,
      message: String(response.error.message ?? "").slice(0, 360),
    };
  }
  if ((state === "failed" || state === "unverified") && response.result && typeof response.result === "object") {
    const res = response.result as { errors?: unknown; reason?: unknown; error?: unknown };
    const firstError = Array.isArray(res.errors) && res.errors.length > 0 ? String(res.errors[0]) : undefined;
    const message = firstError ?? (typeof res.reason === "string" ? res.reason : typeof res.error === "string" ? res.error : undefined);
    if (message) return { message: message.slice(0, 360) };
  }
  return {};
}

/** Transport success alone is not proof of a successful Premiere operation. */
export function taskResultState(response: BridgeResponse): TaskState {
  if (!response.ok) return "failed";
  const status = response.result && typeof response.result === "object"
    ? String((response.result as { status?: unknown }).status ?? "").toLowerCase()
    : "";
  if (status === "fail" || status === "failed") return "failed";
  if (["pass", "partial", "unverified", "unsupported", "cancelled"].includes(status)) return status as TaskState;
  return "completed";
}

/** Bounded, newest-start-first history. Completion never reorders older work. */
export class TaskHistory {
  readonly items: TaskActivity[] = [];
  constructor(private readonly limit = 100) {}

  apply(event: TaskEvent): TaskActivity | undefined {
    if (event.phase === "started") {
      if (this.items.some((item) => item.id === event.id)) return undefined;
      const item: TaskActivity = {
        id: event.id,
        command: event.command,
        startedAt: event.startedAt,
        state: "running",
        ...(event.agentClient ? { agentClient: event.agentClient } : {}),
      };
      this.items.unshift(item);
      this.items.splice(this.limit);
      return item;
    }
    const item = this.items.find((candidate) => candidate.id === event.id);
    if (!item) return undefined;
    if (event.phase === "targeted") { item.target = event.target; return item; }
    item.state = taskResultState(event.response);
    item.durationMs = event.response.durationMs;
    const extracted = extractTaskError(event.response, item.state);
    item.errorCode = extracted.code;
    item.errorMessage = extracted.message;
    return item;
  }

  clearCompleted(): void {
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      if (this.items[index]?.state !== "running") this.items.splice(index, 1);
    }
  }
}

const STATE_LABELS: Record<TaskState, string> = {
  running: "실행 중", completed: "응답 완료", pass: "검증 완료", partial: "일부 완료",
  unverified: "미검증", unsupported: "지원 안 됨", failed: "실패", cancelled: "취소됨",
};

const AGENT_NAMES: Record<BridgeClientAgent, string> = {
  codex: "Codex (ChatGPT)",
  claude: "Claude Code",
  gemini: "Gemini (Antigravity)",
  other: "MCP 에이전트",
};

export type TaskActivityViewOptions = {
  renderRepair?: ((item: TaskActivity) => { element: HTMLElement; syncState: () => void }) | undefined;
  onJumpTarget?: ((target: WorkTarget, item: TaskActivity) => void) | undefined;
  getActiveSequenceId?: (() => string) | undefined;
};

/** Only the affected row changes; large command arguments/results never enter the DOM. */
export class TaskActivityView {
  private filter: Required<TaskFilter> = { agent: null, media: "all" };
  private groupedBySequence = true;
  private lastHistory: readonly TaskActivity[] = [];
  private readonly rows = new Map<string, {
    row: HTMLElement;
    seqHeader: HTMLElement;
    seqHeaderLabel: HTMLElement;
    agentBadge: HTMLElement;
    status: HTMLElement;
    location: HTMLElement;
    error: HTMLElement;
    repairSlot: HTMLElement;
    renderedTargetKey?: string | undefined;
    syncRepair?: (() => void) | undefined;
  }>();

  private readonly options: TaskActivityViewOptions;

  constructor(
    private readonly list: HTMLElement,
    private readonly empty: HTMLElement,
    private readonly count: HTMLElement,
    optionsOrRepair?: TaskActivityViewOptions | ((item: TaskActivity) => { element: HTMLElement; syncState: () => void }),
  ) {
    this.options = typeof optionsOrRepair === "function"
      ? { renderRepair: optionsOrRepair }
      : (optionsOrRepair ?? {});
  }

  setFilter(next: TaskFilter): void {
    if (next.agent !== undefined) this.filter.agent = next.agent;
    if (next.media !== undefined) this.filter.media = next.media;
    this.applyVisibilityAndGrouping(this.lastHistory);
  }

  setGroupedBySequence(grouped: boolean): void {
    this.groupedBySequence = grouped;
    this.applyVisibilityAndGrouping(this.lastHistory);
  }

  refreshRepairControls(): void {
    for (const entry of this.rows.values()) entry.syncRepair?.();
  }

  refreshSequenceContext(): void {
    for (const item of this.lastHistory) {
      const entry = this.rows.get(item.id);
      if (entry && item.target) this.renderTargetChips(entry, item);
    }
    this.applyVisibilityAndGrouping(this.lastHistory);
  }

  private renderTargetChips(
    elements: { location: HTMLElement; renderedTargetKey?: string | undefined },
    item: TaskActivity,
  ): void {
    const target = item.target;
    if (!target) {
      elements.location.hidden = true;
      return;
    }
    const activeSeqId = this.options.getActiveSequenceId?.() ?? "";
    const crossSeq = Boolean(activeSeqId && target.sequenceId && activeSeqId !== target.sequenceId);
    const tc = formatSmpteTimecode(target.playhead.ticks, target.playhead.seconds, target.frameTicks);
    const key = `${target.sequenceId}|${tc}|${crossSeq}|${this.groupedBySequence}|${target.tracks.map((t) => `${t.mediaType}${t.trackIndex}`).join(",")}`;
    if (elements.renderedTargetKey === key) {
      elements.location.hidden = false;
      return;
    }
    elements.renderedTargetKey = key;
    elements.location.hidden = false;
    elements.location.setAttribute("data-sequence-id", target.sequenceId);
    clearChildren(elements.location);

    const makeTrackChip = (track: WorkTrack): HTMLElement => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `trk-chip trk-chip--${track.mediaType}`;
      const prefix = track.mediaType === "video" ? "V" : track.mediaType === "audio" ? "A" : "C";
      const label = `${prefix}${track.trackIndex + 1}`;
      const kindKo = track.mediaType === "video" ? "비디오" : track.mediaType === "audio" ? "오디오" : "캡션";
      chip.setAttribute("aria-label", `${kindKo} 트랙 ${label} ${tc}로 이동`);
      chip.setAttribute("data-tip", `${kindKo} 트랙 ${label} · 클릭하여 ${tc}로 이동`);
      const iconSpan = document.createElement("span");
      iconSpan.className = "trk-svg";
      setSvgMarkup(iconSpan, PANEL_SVGS[track.mediaType]);
      const textSpan = document.createElement("span");
      textSpan.textContent = label;
      chip.append(iconSpan, textSpan);
      chip.addEventListener("click", () => this.options.onJumpTarget?.(target, item));
      return chip;
    };

    for (const track of target.tracks) {
      elements.location.append(makeTrackChip(track));
    }

    const tcButton = document.createElement("button");
    tcButton.type = "button";
    tcButton.className = "tc-jump-btn";
    const jumpHint = crossSeq
      ? `시퀀스 '${target.sequenceName}'로 전환 후 ${tc}로 이동`
      : `${target.sequenceName} · ${tc}로 플레이헤드 이동`;
    tcButton.setAttribute("aria-label", jumpHint);
    tcButton.setAttribute("data-tip", jumpHint);

    const playIcon = document.createElement("span");
    playIcon.className = "tc-svg";
    setSvgMarkup(playIcon, crossSeq ? PANEL_SVGS.jumpSeq : PANEL_SVGS.play);
    tcButton.append(playIcon);

    if (crossSeq || !this.groupedBySequence) {
      const seqSpan = document.createElement("span");
      seqSpan.className = "tc-seq-name";
      seqSpan.textContent = target.sequenceName.slice(0, 28);
      tcButton.append(seqSpan);
    }

    const tcText = document.createElement("span");
    tcText.textContent = tc;
    tcButton.append(tcText);
    tcButton.addEventListener("click", () => this.options.onJumpTarget?.(target, item));
    elements.location.append(tcButton);
  }

  update(item: TaskActivity, history: readonly TaskActivity[]): void {
    this.lastHistory = history;
    let elements = this.rows.get(item.id);
    if (!elements) {
      const row = document.createElement("div");
      row.className = "task-row";
      row.setAttribute("role", "listitem");
      row.setAttribute("data-task-id", item.id);

      const seqHeader = document.createElement("div");
      seqHeader.className = "task-seq-header";
      seqHeader.hidden = true;
      const seqDot = document.createElement("span");
      seqDot.className = "task-seq-dot";
      const seqHeaderLabel = document.createElement("span");
      seqHeaderLabel.className = "task-seq-name";
      seqHeader.append(seqDot, seqHeaderLabel);

      const mainWrap = document.createElement("div");
      mainWrap.className = "task-main";

      const agentBadge = document.createElement("span");
      agentBadge.className = "agent-badge";

      const bodyCol = document.createElement("div");
      bodyCol.className = "task-body";

      const heading = document.createElement("div");
      heading.className = "task-heading";

      const opIcon = document.createElement("span");
      opIcon.className = "task-op-icon";
      opIcon.setAttribute("data-tip", `MCP 도구: ${item.command}`);
      setSvgMarkup(opIcon, PANEL_SVGS[operationIconKey(item.command)]);

      const command = document.createElement("strong");
      command.className = "task-command";
      command.textContent = item.command;

      const status = document.createElement("span");
      heading.append(opIcon, command, status);

      const location = document.createElement("div");
      location.className = "task-location";
      location.hidden = true;

      const error = document.createElement("div");
      error.className = "task-error";
      error.hidden = true;

      const repairSlot = document.createElement("div");
      repairSlot.className = "task-repair-slot";
      repairSlot.hidden = true;

      bodyCol.append(heading, location, error, repairSlot);
      mainWrap.append(agentBadge, bodyCol);
      row.append(seqHeader, mainWrap);
      this.list.insertBefore(row, this.list.firstChild);
      elements = { row, seqHeader, seqHeaderLabel, agentBadge, status, location, error, repairSlot };
      this.rows.set(item.id, elements);
    }

    const agentKey: BridgeClientAgent = item.agentClient ?? "other";
    elements.row.setAttribute("data-agent", agentKey);
    elements.agentBadge.className = `agent-badge agent-badge--${agentKey}`;
    elements.agentBadge.setAttribute("data-tip", `${AGENT_NAMES[agentKey]} 실행`);
    setSvgMarkup(elements.agentBadge, PANEL_SVGS[agentKey]);

    elements.status.className = `task-status task-status--${item.state}`;
    const durationTip = item.durationMs === undefined ? "" : ` · ${Math.round(item.durationMs)} ms`;
    const timeTip = new Date(item.startedAt).toLocaleTimeString();
    elements.status.setAttribute("data-tip", `${STATE_LABELS[item.state]} (${timeTip}${durationTip})`);
    elements.status.setAttribute("aria-label", STATE_LABELS[item.state]);
    setSvgMarkup(elements.status, PANEL_SVGS[item.state]);
    elements.row.setAttribute("data-state", item.state);

    this.renderTargetChips(elements, item);

    const needsRepair = item.state === "failed" || item.state === "unverified";
    const errorLabel = item.errorCode ? `${item.errorCode}: ${item.errorMessage ?? ""}` : (item.errorMessage ?? "");
    elements.error.hidden = !needsRepair || !errorLabel;
    elements.error.textContent = errorLabel;
    const renderRepair = this.options.renderRepair;
    elements.repairSlot.hidden = !needsRepair || !renderRepair;
    if (needsRepair && renderRepair && !elements.syncRepair) {
      const built = renderRepair({ ...item });
      clearChildren(elements.repairSlot);
      elements.repairSlot.append(built.element);
      elements.syncRepair = built.syncState;
    } else if (elements.syncRepair) {
      elements.syncRepair();
    }

    this.reconcile(history);
  }

  private matchesFilter(item: TaskActivity): boolean {
    if (this.filter.agent && (item.agentClient ?? "other") !== this.filter.agent) return false;
    if (this.filter.media === "err") return item.state === "failed" || item.state === "unverified";
    if (this.filter.media !== "all") {
      return Boolean(item.target?.tracks.some((track) => track.mediaType === this.filter.media));
    }
    return true;
  }

  private applyVisibilityAndGrouping(history: readonly TaskActivity[]): void {
    let visibleCount = 0;
    let prevSeq = "";
    const activeSeqId = this.options.getActiveSequenceId?.() ?? "";
    for (const item of history) {
      const entry = this.rows.get(item.id);
      if (!entry) continue;
      const visible = this.matchesFilter(item);
      entry.row.hidden = !visible;
      if (!visible) continue;
      visibleCount += 1;
      const seqName = item.target?.sequenceName ?? "";
      if (this.groupedBySequence && seqName && seqName !== prevSeq) {
        entry.seqHeader.hidden = false;
        entry.seqHeader.className = `task-seq-header${activeSeqId && item.target?.sequenceId === activeSeqId ? " task-seq-header--active" : ""}`;
        entry.seqHeaderLabel.textContent = seqName;
      } else {
        entry.seqHeader.hidden = true;
      }
      prevSeq = seqName;
    }
    this.empty.hidden = visibleCount > 0;
    this.count.textContent = String(visibleCount);
  }

  reconcile(history: readonly TaskActivity[]): void {
    this.lastHistory = history;
    const retained = new Set(history.map((item) => item.id));
    for (const [id, elements] of this.rows) {
      if (!retained.has(id)) { elements.row.remove(); this.rows.delete(id); }
    }
    this.applyVisibilityAndGrouping(history);
  }
}
