import { deployment } from "./installation-config.js";
import { PANEL_SVGS, setSvgMarkup } from "./panel-icons.js";

export type PanelRepairContext = {
  phase: "connection" | "mcp-tool";
  command?: string | undefined;
  operationId?: string | undefined;
  status: string;
  errorCode?: string | undefined;
  errorMessage: string;
  projectName?: string | undefined;
  sequenceName?: string | undefined;
  panelVersion?: string | undefined;
  premiereVersion?: string | undefined;
  uxpVersion?: string | undefined;
  logLines?: string[] | undefined;
};

export function deriveInstallationRoot(scratchRoot = deployment.scratchRoot): string {
  const raw = String(scratchRoot ?? "").trim();
  if (!raw) return "(설치 폴더 확인 필요)";
  return raw.replace(/[\\/]+artifacts[\\/]+scratch[\\/]*$/i, "") || raw;
}

export function formatPanelRepairPrompt(context: PanelRepairContext): string {
  const root = deriveInstallationRoot();
  const errorHeader = context.errorCode
    ? `[${context.errorCode}] ${context.errorMessage}`
    : context.errorMessage;
  const target = [context.projectName, context.sequenceName].filter(Boolean).join(" · ") || "확인 안 됨";
  const versions = [
    context.panelVersion ? `패널 ${context.panelVersion}` : "",
    context.premiereVersion && context.premiereVersion !== "—" ? `Premiere ${context.premiereVersion}` : "",
    context.uxpVersion && context.uxpVersion !== "—" ? `UXP ${context.uxpVersion}` : "",
  ].filter(Boolean).join(" · ") || "확인 안 됨";

  const lines = [
    "Premiere UXP MCP 실행 중 오류가 발생했습니다.",
    "아래 설치 경로와 에러 로그를 확인해 사용자를 위해 로컬 환경 또는 저장소 코드를 먼저 수리·검증해 주세요.",
    "로컬 수리가 끝난 뒤에는 동봉된 `USER-premiere-fix-errors-git` 스킬 절차에 따라 사용자에게 Git 리포트(GitHub 이슈 또는 별도 브랜치 푸시) 여부를 물어봐 주세요.",
    "",
    `- 설치 폴더: ${root}`,
    `- 오류 단계 / 상태: ${context.phase} (${context.status})`,
    ...(context.command ? [`- 실패 명령: ${context.command}${context.operationId ? ` (operationId: ${context.operationId})` : ""}`] : []),
    `- 실행 대상: ${target}`,
    `- 버전 정보: ${versions}`,
    `- 오류 메시지: ${errorHeader}`,
  ];
  const logs = (context.logLines ?? []).filter(Boolean).slice(0, 15);
  if (logs.length > 0) {
    lines.push("", "[최근 연결·진단 로그]", "```text", ...logs, "```");
  }
  return `${lines.join("\n")}\n`;
}

export async function copyTextToPanelClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand for embedded UXP WebViews where navigator.clipboard is restricted.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export type RepairActionOptions = {
  getContext: () => PanelRepairContext;
  canSendViaBridge: () => boolean;
  preferredAppLabel?: () => string | null;
  sendViaBridge: (context: PanelRepairContext) => Promise<Record<string, unknown>>;
};

export function createRepairActionElement(options: RepairActionOptions): {
  element: HTMLElement;
  syncState: () => void;
} {
  const bar = document.createElement("div");
  bar.className = "repair-actions";

  const sendButton = document.createElement("button");
  sendButton.type = "button";
  sendButton.className = "button button--secondary repair-send-btn";
  const sendIcon = document.createElement("span");
  sendIcon.className = "btn-svg";
  setSvgMarkup(sendIcon, PANEL_SVGS.wrench);
  const sendLabel = document.createElement("span");
  sendButton.append(sendIcon, sendLabel);

  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "icon-copy-button";
  copyButton.setAttribute("aria-label", "에러 로그 포함 수리 프롬프트 복사");
  copyButton.setAttribute("data-tip", "에러 로그 포함 수리 프롬프트 복사");
  setSvgMarkup(copyButton, PANEL_SVGS.copy);

  const feedback = document.createElement("span");
  feedback.className = "repair-feedback";
  feedback.setAttribute("role", "status");

  let busy = false;
  let sent = false;

  const syncState = (): void => {
    const bridgeReady = options.canSendViaBridge();
    const appLabel = options.preferredAppLabel?.();
    sendButton.hidden = !bridgeReady;
    if (!busy && !sent) {
      const labelText = appLabel ? `${appLabel} 수리` : "AI 수리";
      sendLabel.textContent = labelText;
      sendButton.setAttribute("data-tip", `local-agent-bridge로 ${appLabel ?? "연결된 AI"}에 에러 로그와 함께 즉시 수리 요청 전송`);
      setSvgMarkup(sendIcon, PANEL_SVGS.wrench);
    }
    sendButton.disabled = busy || sent;
  };

  sendButton.addEventListener("click", () => {
    if (busy || sent) return;
    busy = true;
    feedback.textContent = "";
    sendLabel.textContent = "전송 중…";
    setSvgMarkup(sendIcon, PANEL_SVGS.running);
    syncState();
    const context = options.getContext();
    void options.sendViaBridge(context).then((result) => {
      busy = false;
      if (result.status === "SENT") {
        sent = true;
        const target = typeof result.targetApp === "string" && result.targetApp ? result.targetApp : "AI";
        setSvgMarkup(sendIcon, PANEL_SVGS.pass);
        sendLabel.textContent = `${target} 전달됨`;
      } else {
        setSvgMarkup(sendIcon, PANEL_SVGS.wrench);
        feedback.textContent = "복사 아이콘으로 붙여넣기";
      }
      syncState();
    }).catch(() => {
      busy = false;
      setSvgMarkup(sendIcon, PANEL_SVGS.wrench);
      feedback.textContent = "복사 아이콘으로 붙여넣기";
      syncState();
    });
  });

  copyButton.addEventListener("click", () => {
    const prompt = formatPanelRepairPrompt(options.getContext());
    void copyTextToPanelClipboard(prompt).then((copied) => {
      setSvgMarkup(copyButton, copied ? PANEL_SVGS.pass : PANEL_SVGS.copy);
      feedback.textContent = copied ? "복사됨" : "복사 실패";
      setTimeout(() => {
        setSvgMarkup(copyButton, PANEL_SVGS.copy);
        if (feedback.textContent === "복사됨") feedback.textContent = "";
      }, 2000);
    });
  });

  bar.append(sendButton, copyButton, feedback);
  syncState();
  return { element: bar, syncState };
}
