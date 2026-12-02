import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

export const BRIDGE_APPS = ['codex', 'claude', 'gemini'];

function defaultExecRunner(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function readJsonSafe(filename) {
  try {
    if (!existsSync(filename)) return null;
    return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function tailLines(filename, maxLines = 30, maxBytes = 32 * 1024) {
  try {
    if (!existsSync(filename)) return [];
    const size = statSync(filename).size;
    if (size === 0) return [];
    const raw = readFileSync(filename);
    const slice = size > maxBytes ? raw.subarray(size - maxBytes) : raw;
    return slice.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}

function parseBridgeSkillPaths(skillFile) {
  try {
    if (!existsSync(skillFile)) return null;
    const text = readFileSync(skillFile, 'utf8');
    const cliMatch = /\$bridgeCli\s*=\s*['"]([^'"]+)['"]/.exec(text) || /\bbridge_cli\s*=\s*['"]([^'"]+)['"]/.exec(text);
    const rootMatch = /\$bridgeRoot\s*=\s*['"]([^'"]+)['"]/.exec(text) || /\bbridge_root\s*=\s*['"]([^'"]+)['"]/.exec(text);
    const nodeMatch = /\$bridgeNode\s*=\s*['"]([^'"]+)['"]/.exec(text) || /\bbridge_node\s*=\s*['"]([^'"]+)['"]/.exec(text);
    const bridgeCli = cliMatch?.[1] ? path.resolve(cliMatch[1]) : (rootMatch?.[1] ? path.resolve(rootMatch[1], 'bin/agent-bridge.mjs') : null);
    if (!bridgeCli || !existsSync(bridgeCli)) return null;
    const bridgeRoot = rootMatch?.[1] ? path.resolve(rootMatch[1]) : path.resolve(path.dirname(bridgeCli), '..');
    const bridgeNode = nodeMatch?.[1] && existsSync(nodeMatch[1]) ? path.resolve(nodeMatch[1]) : null;
    return { bridgeCli, bridgeRoot, bridgeNode };
  } catch {
    return null;
  }
}

function resolveLocalNode(root, bridgeNode) {
  if (bridgeNode && existsSync(bridgeNode)) return bridgeNode;
  const installNode = readJsonSafe(path.join(root, 'artifacts/install/node.json'))?.executable;
  if (installNode && existsSync(installNode)) return installNode;
  return process.execPath;
}

/**
 * Discover whether `local-agent-bridge` (`agent-bridge`) is installed on this PC
 * and which AI apps (codex, claude, gemini) are connected to it.
 */
export function discoverAgentBridge({
  root,
  home = os.homedir(),
  env = process.env,
  probeSessions = false,
  execRunner = defaultExecRunner,
} = {}) {
  const candidates = [];

  if (env.AGENT_BRIDGE_CLI) {
    const cli = path.resolve(env.AGENT_BRIDGE_CLI);
    if (existsSync(cli)) {
      candidates.push({
        bridgeCli: cli,
        bridgeRoot: env.AGENT_BRIDGE_ROOT ? path.resolve(env.AGENT_BRIDGE_ROOT) : path.resolve(path.dirname(cli), '..'),
        bridgeNode: env.AGENT_BRIDGE_NODE && existsSync(env.AGENT_BRIDGE_NODE) ? path.resolve(env.AGENT_BRIDGE_NODE) : null,
        installedApps: [...BRIDGE_APPS],
      });
    }
  }

  const skillLocations = [
    ['codex', path.join(env.CODEX_HOME || path.join(home, '.codex'), 'skills/agent-bridge/SKILL.md')],
    ['codex', path.join(home, '.agents/skills/agent-bridge/SKILL.md')],
    ['claude', path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'skills/agent-bridge/SKILL.md')],
    ['gemini', path.join(home, '.gemini/config/skills/agent-bridge/SKILL.md')],
    ['gemini', path.join(home, '.gemini/skills/agent-bridge/SKILL.md')],
  ];

  const appsWithBridgeSkill = new Set();
  let skillParsed = null;
  for (const [app, skillPath] of skillLocations) {
    const parsed = parseBridgeSkillPaths(skillPath);
    if (parsed) {
      appsWithBridgeSkill.add(app);
      skillParsed ??= parsed;
    }
  }
  if (skillParsed) {
    candidates.push({ ...skillParsed, installedApps: [...appsWithBridgeSkill] });
  }

  if (root) {
    for (const sibling of ['agent-bridge', 'local-agent-bridge']) {
      const siblingRoot = path.resolve(root, '..', sibling);
      const siblingCli = path.join(siblingRoot, 'bin/agent-bridge.mjs');
      if (existsSync(siblingCli)) {
        candidates.push({
          bridgeCli: siblingCli,
          bridgeRoot: siblingRoot,
          bridgeNode: null,
          installedApps: appsWithBridgeSkill.size ? [...appsWithBridgeSkill] : [...BRIDGE_APPS],
        });
      }
    }
  }

  const chosen = candidates[0];
  if (!chosen) {
    return {
      available: false,
      apps: [],
      preferredApp: null,
      sessions: [],
    };
  }

  const stateRoot = root && existsSync(path.join(root, '.bridge/config.json')) ? root : chosen.bridgeRoot;
  const nodeExecutable = resolveLocalNode(root ?? chosen.bridgeRoot, chosen.bridgeNode);
  const clientReceipt = root ? readJsonSafe(path.join(root, 'artifacts/install/client-registration.json')) : null;
  const registeredPremiereClients = clientReceipt?.clients ? Object.keys(clientReceipt.clients) : [];
  const apps = chosen.installedApps.length ? chosen.installedApps : [...BRIDGE_APPS];
  const preferredApp = registeredPremiereClients.find(app => apps.includes(app)) ?? apps[0] ?? 'codex';

  let sessions = [];
  if (probeSessions) {
    const discovered = execRunner(nodeExecutable, [chosen.bridgeCli, 'discover', '--root', stateRoot, '--models', 'false'], { env, timeout: 5_000 });
    if (discovered.status === 0 && discovered.stdout?.trim()) {
      try {
        const parsed = JSON.parse(discovered.stdout);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.chats) ? parsed.chats : Array.isArray(parsed?.sessions) ? parsed.sessions : []);
        sessions = list
          .filter(item => item && typeof item.address === 'string')
          .slice(0, 12)
          .map(item => ({
            address: item.address,
            app: String(item.app ?? item.address.split(':')[0] ?? ''),
            title: String(item.title ?? item.address),
            registered: Boolean(item.registered),
          }));
      } catch {
        sessions = [];
      }
    }
  }

  return {
    available: true,
    bridgeCli: chosen.bridgeCli,
    bridgeRoot: chosen.bridgeRoot,
    stateRoot,
    nodeExecutable,
    apps,
    preferredApp,
    sessions,
  };
}

function collectOperationLogSnippet(root, operationId) {
  const lines = [];
  if (operationId) {
    const auditTail = tailLines(path.join(root, 'artifacts/audit/operations.jsonl'), 150, 256 * 1024);
    for (const raw of auditTail) {
      if (!raw.includes(operationId)) continue;
      try {
        const row = JSON.parse(raw);
        lines.push(JSON.stringify({
          kind: row.kind,
          command: row.request?.command ?? row.command,
          status: row.receipt?.status ?? (row.response?.ok === false ? 'fail' : 'info'),
          error: row.receipt?.error ?? row.response?.error ?? row.error ?? undefined,
          diagnostics: row.receipt?.hostResult?.diagnostics ?? undefined,
        }));
      } catch {
        continue;
      }
    }
  }
  const stderrTail = tailLines(path.join(root, 'artifacts/runtime/runtime-daemon.stderr.log'), 15, 16 * 1024);
  if (stderrTail.length) {
    lines.push('--- runtime-daemon.stderr.log (tail) ---', ...stderrTail);
  }
  return lines;
}

/**
 * Build a complete, ready-to-paste repair prompt (with error logs attached)
 * for either direct `agent-bridge` delivery or clipboard copy-paste.
 */
export function buildRepairPrompt({
  root,
  phase = 'runtime',
  command = null,
  operationId = null,
  status = 'failed',
  errorCode = null,
  errorMessage = '오류 상세 없음',
  projectName = null,
  sequenceName = null,
  panelVersion = null,
  premiereVersion = null,
  uxpVersion = null,
  logLines = [],
} = {}) {
  const autoLogs = root ? collectOperationLogSnippet(root, operationId) : [];
  const mergedLogs = [...logLines, ...autoLogs].filter(Boolean).slice(-35);
  const errorHeader = errorCode ? `[${errorCode}] ${errorMessage}` : String(errorMessage || '오류 상세 없음');
  const targetLine = [projectName, sequenceName].filter(Boolean).join(' · ') || '확인 안 됨';
  const versionLine = [
    panelVersion ? `패널 ${panelVersion}` : null,
    premiereVersion ? `Premiere ${premiereVersion}` : null,
    uxpVersion ? `UXP ${uxpVersion}` : null,
  ].filter(Boolean).join(' · ') || '확인 안 됨';

  const sections = [
    'Premiere UXP MCP 설치/실행 중 오류가 발생했습니다.',
    '아래 설치 경로와 에러 로그를 확인해 사용자를 위해 로컬 환경 또는 저장소 코드를 먼저 수리·검증해 주세요.',
    '로컬 수리가 끝난 뒤에는 동봉된 `USER-premiere-fix-errors-git` 스킬 절차에 따라 사용자에게 Git 리포트(GitHub 이슈 또는 별도 브랜치 푸시) 여부를 물어봐 주세요.',
    '',
    `- 설치 폴더: ${root || '(현재 설치 폴더)'}`,
    `- 오류 단계 / 상태: ${phase} (${status})`,
    ...(command ? [`- 실패 명령: ${command}${operationId ? ` (operationId: ${operationId})` : ''}`] : []),
    `- 실행 대상: ${targetLine}`,
    `- 버전 정보: ${versionLine}`,
    `- 오류 메시지: ${errorHeader}`,
  ];

  if (mergedLogs.length > 0) {
    sections.push('', '[에러 및 진단 로그]', '```text', ...mergedLogs, '```');
  }
  return `${sections.join('\n')}\n`;
}

export function saveRepairPrompt(root, promptOptions) {
  const promptText = buildRepairPrompt({ root, ...promptOptions });
  const dir = path.join(root, 'artifacts/error-reports');
  mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, 'latest-repair-prompt.txt');
  writeFileSync(promptFile, promptText, { mode: 0o600 });
  return { promptText, promptFile };
}

/**
 * Send the repair prompt directly to an AI agent session via `local-agent-bridge`.
 * Returns `{ status: 'SENT', ... }` on success, or `{ status: 'UNAVAILABLE' | 'FAILED', promptText }`
 * so callers can fall back to clipboard copy cleanly.
 */
export function sendRepairViaAgentBridge({
  root,
  targetApp,
  targetAddress,
  promptOptions = {},
  promptText: explicitPrompt,
  home = os.homedir(),
  env = process.env,
  execRunner = defaultExecRunner,
}) {
  const promptText = explicitPrompt || buildRepairPrompt({ root, ...promptOptions });
  const bridge = discoverAgentBridge({ root, home, env, probeSessions: !targetAddress, execRunner });
  if (!bridge.available) {
    return {
      status: 'UNAVAILABLE',
      reason: 'local-agent-bridge is not installed on this PC',
      promptText,
    };
  }

  const requestsDir = path.join(root, 'artifacts/error-reports/repair-requests');
  mkdirSync(requestsDir, { recursive: true });
  const bodyFile = path.join(requestsDir, `repair-${Date.now()}-${randomUUID().slice(0, 6)}.md`);
  writeFileSync(bodyFile, promptText, { mode: 0o600 });

  const chosenApp = targetApp && BRIDGE_APPS.includes(targetApp) ? targetApp : (bridge.preferredApp || 'codex');
  const matchingSession = bridge.sessions.find(item => item.app === chosenApp && item.registered)
    ?? bridge.sessions.find(item => item.app === chosenApp)
    ?? bridge.sessions[0];
  const recipient = targetAddress || matchingSession?.address || chosenApp;

  const sendAttempt = execRunner(bridge.nodeExecutable, [
    bridge.bridgeCli,
    'send',
    '--root',
    bridge.stateRoot,
    '--to',
    recipient,
    '--kind',
    'task',
    '--body-file',
    bodyFile,
  ], { env, timeout: 20_000 });

  if (!sendAttempt.error && sendAttempt.status === 0) {
    let parsed = null;
    try { parsed = JSON.parse(sendAttempt.stdout); } catch { parsed = null; }
    return {
      status: 'SENT',
      recipient: parsed?.resolution?.address ?? parsed?.to ?? recipient,
      targetApp: chosenApp,
      deliveryState: parsed?.state ?? 'accepted',
      messageId: parsed?.id ?? null,
      promptText,
    };
  }

  // Fallback: ask agent-bridge to open a new session in chosenApp if none existed.
  const newRecipient = `${chosenApp}:new:Premiere MCP 오류 수리`;
  const newAttempt = execRunner(bridge.nodeExecutable, [
    bridge.bridgeCli,
    'send',
    '--root',
    bridge.stateRoot,
    '--to',
    newRecipient,
    '--kind',
    'task',
    '--body-file',
    bodyFile,
  ], { env, timeout: 20_000 });

  if (!newAttempt.error && newAttempt.status === 0) {
    let parsed = null;
    try { parsed = JSON.parse(newAttempt.stdout); } catch { parsed = null; }
    return {
      status: 'SENT',
      recipient: parsed?.chat ?? newRecipient,
      targetApp: chosenApp,
      deliveryState: parsed?.state ?? 'created',
      messageId: parsed?.id ?? null,
      promptText,
    };
  }

  const detail = (sendAttempt.stderr || sendAttempt.stdout || newAttempt.stderr || newAttempt.stdout || 'agent-bridge send failed').trim().slice(0, 300);
  return {
    status: 'FAILED',
    reason: detail,
    promptText,
  };
}

export function copyTextToSystemClipboard(text, { platform = process.platform, execRunner = defaultExecRunner } = {}) {
  const content = String(text ?? '');
  if (platform === 'win32') {
    const clip = execRunner('clip.exe', [], { input: content });
    return clip.status === 0;
  }
  if (platform === 'darwin') {
    const pb = execRunner('/usr/bin/pbcopy', [], { input: content });
    return pb.status === 0;
  }
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const [subcommand = 'status', ...rest] = process.argv.slice(2);
  if (subcommand === 'status') {
    console.log(JSON.stringify(discoverAgentBridge({ root, probeSessions: rest.includes('--sessions') }), null, 2));
  } else if (subcommand === 'prompt') {
    console.log(buildRepairPrompt({ root }));
  } else if (subcommand === 'send') {
    const appIdx = rest.indexOf('--app');
    const targetApp = appIdx >= 0 ? rest[appIdx + 1] : undefined;
    const promptFile = path.join(root, 'artifacts/error-reports/latest-repair-prompt.txt');
    const promptText = existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : buildRepairPrompt({ root });
    const sent = sendRepairViaAgentBridge({ root, targetApp, promptText });
    console.log(JSON.stringify(sent, null, 2));
    if (sent.status !== 'SENT') process.exitCode = 1;
  } else {
    console.error('Usage: node installer/agent-repair.mjs [status|prompt|send] [--app codex|claude|gemini]');
    process.exitCode = 1;
  }
}
