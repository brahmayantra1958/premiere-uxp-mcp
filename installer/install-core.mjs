import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { adobeInstaller, defaultSettings, mcpConfiguration, premiereIsRunning, readJson, writeJson, writeLocalDeployment, zipDirectory } from './lib.mjs';
import { installTrackLockHelper } from './track-lock-helper.mjs';
import { registerClients } from './client-registration.mjs';
import { captureAutomaticErrorReport } from './error-report.mjs';
import { saveRepairPrompt } from './agent-repair.mjs';

export const INSTALL_STEP_KEYS = ['s_download', 's_build', 's_helpers', 's_plugin', 's_register'];

function spawnStreaming(command, args, { cwd, env, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const forward = chunk => {
      for (const line of String(chunk ?? '').split(/\r?\n/)) {
        if (line.trim()) onLine?.(line);
      }
    };
    child.stdout?.on('data', forward);
    child.stderr?.on('data', forward);
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} ${args.join(' ')} failed (exit ${code ?? 'unknown'})`));
    });
  });
}

/**
 * Checks whether this folder's MCP runtime daemon is genuinely alive (PID + responsive control endpoint),
 * cleaning up stale `runtime-daemon-state.json` files left behind after a reboot or recycled PID.
 */
export async function checkInstallationRuntime(root) {
  const stateFile = path.join(root, 'artifacts/runtime/runtime-daemon-state.json');
  const tokenFile = path.join(root, 'artifacts/runtime/runtime-control.token');
  if (!existsSync(stateFile)) return { running: false };

  let state;
  try {
    state = readJson(stateFile);
  } catch {
    return { running: false };
  }
  const pid = state?.processId;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    try { rmSync(stateFile, { force: true }); } catch { /* ignore */ }
    return { running: false };
  }

  let pidExists = false;
  try {
    process.kill(pid, 0);
    pidExists = true;
  } catch (error) {
    if (error?.code !== 'ESRCH') pidExists = true;
  }
  if (!pidExists) {
    try { rmSync(stateFile, { force: true }); } catch { /* ignore */ }
    return { running: false };
  }

  const controlUrl = state.controlUrl || (Number.isInteger(state.controlPort) ? `http://127.0.0.1:${state.controlPort}` : null);
  if (controlUrl && existsSync(tokenFile) && typeof globalThis.fetch === 'function') {
    try {
      const token = String(readJsonSafeText(tokenFile)).trim();
      const response = await globalThis.fetch(`${controlUrl.replace(/\/$/, '')}/status`, {
        headers: { authorization: `Bearer ${token}` },
        signal: globalThis.AbortSignal?.timeout(1_500),
      });
      if (response.ok) {
        const status = await response.json();
        return { running: true, pid, status };
      }
    } catch {
      // Unresponsive control port on a recycled PID after OS reboot: treat as stale.
      try { rmSync(stateFile, { force: true }); } catch { /* ignore */ }
      return { running: false };
    }
  }
  return { running: true, pid, status: null };
}

function readJsonSafeText(filename) {
  try {
    return readFileSync(filename, 'utf8');
  } catch {
    return '';
  }
}

export async function stopRuntimeGracefully(root, nodeExecutable = process.execPath) {
  const mutationLock = path.join(root, 'artifacts/runtime/idempotency.json.mutation-lock');
  if (existsSync(mutationLock)) {
    throw new Error('An edit is currently in progress. Wait for it to finish before updating.');
  }
  const runtimeCli = path.join(root, 'apps/mcp-server/dist/runtime-cli.js');
  if (existsSync(runtimeCli)) {
    spawnSync(nodeExecutable, [runtimeCli, 'stop'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  }
  const stateFile = path.join(root, 'artifacts/runtime/runtime-daemon-state.json');
  const check = await checkInstallationRuntime(root);
  if (!check.running && existsSync(stateFile)) {
    try { rmSync(stateFile, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Executes the real installation pipeline step by step, emitting progress callbacks for the Setup Web GUI.
 */
export async function executeGuiInstall({
  root,
  nodeExecutable = process.execPath,
  picks = [],
  manual = false,
  replaceClient = true,
  replaceSkills = true,
  skipDependencies = false,
  isUpdate = false,
  startIndex = 0,
  onStepChange,
  onAdobePrompt,
  onLog,
}) {
  const resultDirectory = path.join(root, 'artifacts/install');
  mkdirSync(resultDirectory, { recursive: true });
  const lock = path.join(resultDirectory, 'setup.lock');
  let lockHandle;
  try {
    lockHandle = openSync(lock, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error('Setup is already running in this folder.');
    throw error;
  }

  const probe = process.platform === 'win32'
    ? spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Adobe Premiere Pro.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('/bin/ps', ['-ax', '-o', 'comm='], { encoding: 'utf8' });
  if (probe.status === 0 && premiereIsRunning(probe.stdout)) {
    closeSync(lockHandle);
    unlinkSync(lock);
    throw Object.assign(new Error('premiere-running'), { code: 'PREMIERE_RUNNING' });
  }
  if (!existsSync(adobeInstaller())) {
    closeSync(lockHandle);
    unlinkSync(lock);
    throw new Error('Adobe Creative Cloud installer is missing. Install Creative Cloud first.');
  }

  const environment = { ...process.env, PATH: path.dirname(nodeExecutable) + path.delimiter + (process.env.PATH ?? '') };
  const npm = process.platform === 'win32'
    ? path.join(path.dirname(nodeExecutable), 'node_modules/npm/bin/npm-cli.js')
    : path.resolve(path.dirname(nodeExecutable), '../lib/node_modules/npm/bin/npm-cli.js');

  const stepKeys = isUpdate ? ['s_stop', ...INSTALL_STEP_KEYS] : [...INSTALL_STEP_KEYS];
  const receipt = {
    status: 'RUNNING',
    platform: process.platform,
    arch: process.arch,
    root,
    steps: {},
    livePremiere: 'UNVERIFIED',
  };

  const handlers = {
    async s_stop() {
      onLog?.('Stopping existing local MCP runtime (idle check)…');
      await stopRuntimeGracefully(root, nodeExecutable);
      receipt.steps.StopRuntime = 'PASS';
    },
    async s_download() {
      if (skipDependencies) {
        onLog?.('Skipping dependency download (--skip-dependencies).');
        return;
      }
      onLog?.('Running npm ci --no-audit --no-fund…');
      await spawnStreaming(nodeExecutable, [npm, 'ci', '--no-audit', '--no-fund'], { cwd: root, env: environment, onLine: onLog });
      receipt.steps['Install locked dependencies'] = 'PASS';
    },
    async s_build() {
      onLog?.('Building workspaces (contracts, mcp-server, uxp-plugin)…');
      await spawnStreaming(nodeExecutable, [npm, 'run', 'build'], { cwd: root, env: environment, onLine: onLog });
      for (const folder of ['runtime', 'scratch', 'output', 'proxies']) {
        mkdirSync(path.join(root, 'artifacts', folder), { recursive: true });
      }
      const settingsFile = path.join(root, 'artifacts/settings.json');
      if (!existsSync(settingsFile)) writeJson(settingsFile, defaultSettings());
      const configUrl = pathToFileURL(path.join(root, 'apps/mcp-server/dist/config.js')).href;
      const settingsModUrl = pathToFileURL(path.join(root, 'apps/mcp-server/dist/installation-settings.js')).href;
      const configuration = await import(configUrl);
      if (configuration.installationSettings.premiereRoot === undefined) {
        const { discoverPremiereRoot } = await import(settingsModUrl);
        const premiereRoot = discoverPremiereRoot();
        if (premiereRoot) writeJson(settingsFile, { ...readJson(settingsFile), premiereRoot });
      }
      receipt.steps.Build = 'PASS';
      receipt.steps['Local settings'] = 'PASS';
    },
    async s_helpers() {
      if (process.platform === 'win32') {
        for (const [script, args] of [
          ['install-cep-caption-helper.ps1', []],
          ['install-cep-track-targeting.ps1', []],
          ['install-cep-project-selection.ps1', ['-Apply']],
          ['install-cep-effect-disclosure.ps1', ['-Apply']],
        ]) {
          onLog?.(`Installing CEP helper (${script})…`);
          await spawnStreaming('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'tests/live-premiere', script), ...args], { cwd: root, env: environment, onLine: onLog });
        }
        receipt.steps['Install bounded signed CEP helpers'] = 'PASS';
      }
      const helper = await installTrackLockHelper({ root, apply: true });
      receipt.steps['Install signed track lock helper'] = helper.status;
      writeJson(path.join(resultDirectory, 'track-lock-helper.json'), helper);

      writeLocalDeployment(root);
      const mcp = mcpConfiguration(root, nodeExecutable);
      writeJson(path.join(resultDirectory, 'mcp.json'), mcp);
      writeFileSync(path.join(resultDirectory, 'codex.toml'), `[mcp_servers.premiere]\ncommand = ${JSON.stringify(nodeExecutable)}\nargs = [${JSON.stringify(mcp.mcpServers.premiere.args[0])}]\n[mcp_servers.premiere.env]\nPREMIERE_MCP_PROFILE = "inspect,edit,delivery"\n`);
      zipDirectory(path.join(root, 'apps/uxp-plugin/dist'), path.join(resultDirectory, 'PremiereUXPMCP.ccx'), name => !name.endsWith('.map'));
      writeJson(path.join(resultDirectory, 'node.json'), { executable: nodeExecutable });
      receipt.steps['Create local plugin and MCP configuration'] = 'PASS';
    },
    async s_plugin() {
      onAdobePrompt?.(true);
      onLog?.('Launching Adobe UnifiedPluginInstallerAgent for PremiereUXPMCP.ccx…');
      try {
        await spawnStreaming(adobeInstaller(), [process.platform === 'win32' ? '/install' : '--install', path.join(resultDirectory, 'PremiereUXPMCP.ccx')], { cwd: root, env: environment, onLine: onLog });
      } finally {
        onAdobePrompt?.(false);
      }
      receipt.steps['Install UXP package through Adobe'] = 'PASS';
    },
    async s_register() {
      const selectedClient = manual || picks.length === 0 ? 'none' : picks;
      receipt.clients = registerClients({
        root,
        node: nodeExecutable,
        client: selectedClient,
        apply: true,
        replaceClient,
        replaceSkills,
      });
      if (receipt.clients.status === 'CONFLICT') {
        throw new Error('Client configuration or skills conflicted during registration.');
      }
      const settingsFile = path.join(root, 'artifacts/settings.json');
      writeFileSync(
        path.join(resultDirectory, 'connection-instructions.txt'),
        `Selected client: ${Array.isArray(selectedClient) ? selectedClient.join(', ') : selectedClient}\nCheck receipt.json and client-registration.json for actual registration/skill results.\nManual MCP configuration: ${path.join(resultDirectory, 'mcp.json')}\nManual Codex configuration: ${path.join(resultDirectory, 'codex.toml')}\nOpen Premiere, a saved local project, a sequence and the Premiere UXP MCP panel.\nThen press Connect in Setup or double-click Connect${process.platform === 'win32' ? '.cmd' : '.command'} in the installation folder.\nSettings: ${settingsFile}\nAI installation guide: ${path.join(root, 'AI_INSTALL.md')}\nAgent guidance: ${path.join(root, 'docs/agent-start-here.md')}\n`,
      );
      receipt.steps['Register selected MCP clients and five bundled skills'] = 'PASS';
    },
  };

  let currentIndex = startIndex;
  try {
    for (; currentIndex < stepKeys.length; currentIndex += 1) {
      const key = stepKeys[currentIndex];
      onStepChange?.(currentIndex, key, 'run');
      await handlers[key]();
      writeJson(path.join(resultDirectory, 'receipt.json'), receipt);
      onStepChange?.(currentIndex, key, 'ok');
    }
    receipt.status = 'INSTALLED';
    writeJson(path.join(resultDirectory, 'receipt.json'), receipt);
    return receipt;
  } catch (error) {
    receipt.status = 'FAILED';
    receipt.error = String(error?.message ?? error);
    const captured = captureAutomaticErrorReport({ root, phase: 'setup-gui', error: receipt.error });
    if (captured) receipt.errorReportId = captured.reportId;
    try {
      saveRepairPrompt(root, { phase: 'setup', status: 'failed', errorMessage: receipt.error });
    } catch { /* ignore */ }
    writeJson(path.join(resultDirectory, 'receipt.json'), receipt);
    onStepChange?.(currentIndex, stepKeys[currentIndex], 'err', receipt.error);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { failedIndex: currentIndex });
  } finally {
    try { closeSync(lockHandle); } catch { /* ignore */ }
    try { unlinkSync(lock); } catch { /* ignore */ }
  }
}
