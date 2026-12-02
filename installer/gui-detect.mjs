import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { TextDecoder } from 'node:util';
import { CLIENTS, clientLocations, mergeClaudeConfiguration, mergeCodexConfiguration, mergeGeminiConfiguration, planClientRegistration } from './client-registration.mjs';
import { adobeInstaller, mcpConfiguration } from './lib.mjs';
import { detectInstalledAgentApps } from './app-icons.mjs';
import { discoverAgentBridge } from './agent-repair.mjs';

export const APPS = CLIENTS;
const HELPERS = ['caption-helper', 'track-targeting', 'project-selection', 'effect-disclosure'];

const samePath = (a, b) => (process.platform === 'win32'
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  : path.resolve(a) === path.resolve(b));

function configFolderExists(app, home = os.homedir(), env = process.env) {
  if (app === 'codex') return existsSync(env.CODEX_HOME || path.join(home, '.codex'));
  if (app === 'claude') return existsSync(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')) || existsSync(path.join(home, '.claude.json'));
  return existsSync(path.join(home, '.gemini'));
}

export function inspectAppRegistration(packageRoot, nodeExecutable, app, { home = os.homedir(), env = process.env } = {}) {
  try {
    const location = clientLocations(app, { home, environment: env });
    if (!existsSync(location.config)) return { state: 'none', config: location.config };
    const stat = statSync(location.config);
    if (!stat.isFile() || stat.size > 1024 * 1024) {
      return { state: 'unknown', reason: 'config is not a regular file under 1 MiB', config: location.config };
    }
    const text = readFileSync(location.config, 'utf8');
    const server = mcpConfiguration(packageRoot, nodeExecutable).mcpServers.premiere;
    const merge = { codex: mergeCodexConfiguration, claude: mergeClaudeConfiguration, gemini: mergeGeminiConfiguration }[app];
    const previous = merge(text, server).previous;
    if (!previous) return { state: 'none', config: location.config };
    const script = Array.isArray(previous.args) ? String(previous.args[0] ?? '') : '';
    const folder = script ? path.resolve(script, '..', '..', '..', '..') : '';
    return { state: folder && samePath(folder, packageRoot) ? 'here' : 'elsewhere', folder, config: location.config };
  } catch (error) {
    return { state: 'unknown', reason: String(error?.message ?? error).slice(0, 160) };
  }
}

export function planGuiOutcome(packageRoot, nodeExecutable, app, { replace = false, home = os.homedir(), env = process.env } = {}) {
  try {
    const plan = planClientRegistration({
      root: packageRoot,
      node: nodeExecutable,
      client: app,
      home,
      environment: env,
      replaceClient: replace,
      replaceSkills: replace,
    });
    const conflicts = plan.skills?.conflicts?.length ?? 0;
    const code = plan.configConflict ? 'elsewhere' : conflicts ? 'skills' : plan.configChanged ? 'add' : 'same';
    return { code, conflicts, changes: plan.skills?.changes?.length ?? 0 };
  } catch (error) {
    return { code: 'error', reason: String(error?.message ?? error).slice(0, 200) };
  }
}

let cachedDecoder;
function consoleDecoder() {
  const result = spawnSync('cmd.exe', ['/d', '/c', 'chcp'], { encoding: 'latin1', windowsHide: true });
  const codePage = Number(String(result.stdout ?? '').match(/(\d+)\s*$/)?.[1]);
  const names = { 65001: 'utf-8', 949: 'euc-kr', 932: 'shift_jis', 936: 'gbk', 950: 'big5', 1252: 'windows-1252', 1251: 'windows-1251' };
  try { return new TextDecoder(names[codePage] ?? 'utf-8'); } catch { return new TextDecoder('utf-8'); }
}

export function detectPremiereProcess() {
  if (process.platform !== 'win32') {
    const result = spawnSync('/bin/ps', ['-ax', '-o', 'comm='], { encoding: 'utf8' });
    return { running: result.status === 0 ? /Adobe Premiere Pro/.test(result.stdout) : null, project: null };
  }
  cachedDecoder ??= consoleDecoder();
  const result = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Adobe Premiere Pro.exe', '/FO', 'CSV', '/NH', '/V'], { windowsHide: true });
  if (result.error || result.status !== 0) return { running: null, project: null };
  const row = cachedDecoder.decode(result.stdout).split(/\r?\n/).find(line => /^"Adobe Premiere Pro\.exe",/i.test(line.trim()));
  if (!row) return { running: false, project: null };
  const cells = (row.match(/"((?:[^"]|"")*)"/g) ?? []).map(cell => cell.slice(1, -1).replace(/""/g, '"'));
  const title = cells.at(-1) ?? '';
  return { running: true, project: title.match(/([^\\/]+\.prproj)/i)?.[1] ?? null };
}

function systemChecks(packageRoot) {
  const root = path.resolve(packageRoot).toLowerCase();
  const temp = root.startsWith(path.resolve(os.tmpdir()).toLowerCase());
  const downloads = /[\\/]downloads(?:[\\/]|$)/i.test(packageRoot);
  return {
    os: {
      ok: process.platform === 'win32' ? process.arch === 'x64' : process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch),
      label: `${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform} ${process.arch}`,
    },
    cc: { ok: existsSync(adobeInstaller()) },
    folder: { path: packageRoot, warn: temp ? 'temp' : downloads ? 'downloads' : null },
  };
}

function detectHelpers() {
  const base = process.env.APPDATA ? path.join(process.env.APPDATA, 'Adobe/CEP/extensions') : '';
  return HELPERS.map(name => ({ name, installed: Boolean(base) && existsSync(path.join(base, `ai.brahma.yantra.${name}`)) }));
}

export function detectSetupEnvironment(packageRoot, nodeExecutable = process.execPath, { home = os.homedir(), env = process.env } = {}) {
  const installedApps = detectInstalledAgentApps({ home, env });
  const bridge = discoverAgentBridge({ root: packageRoot, home, env, probeSessions: false });
  return {
    checks: systemChecks(packageRoot),
    premiere: detectPremiereProcess(),
    apps: Object.fromEntries(APPS.map(app => {
      const located = installedApps[app] ?? { installed: false, appPath: null, source: null, iconDataUrl: null };
      const reg = inspectAppRegistration(packageRoot, nodeExecutable, app, { home, env });
      return [app, {
        found: Boolean(located.installed || configFolderExists(app, home, env) || reg.state === 'here' || reg.state === 'elsewhere'),
        appPath: located.appPath,
        source: located.source,
        icon: located.iconDataUrl,
        reg,
      }];
    })),
    helpers: detectHelpers(),
    agentBridge: {
      available: Boolean(bridge.available),
      apps: bridge.apps ?? [],
      preferredApp: bridge.preferredApp ?? null,
    },
  };
}
