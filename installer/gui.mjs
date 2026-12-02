import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearInterval, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { APPS, detectSetupEnvironment, planGuiOutcome } from './gui-detect.mjs';
import { checkInstallationRuntime, executeGuiInstall, INSTALL_STEP_KEYS } from './install-core.mjs';
import { registerClients, unregisterClient } from './client-registration.mjs';
import { connectInstallation } from './connect.mjs';
import { buildRepairPrompt, sendRepairViaAgentBridge } from './agent-repair.mjs';

const FETCH_FORBIDDEN_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 8095, 8096, 8097, 8098, 8099, 10080,
]);

const LINKS = {
  codex: 'https://openai.com/codex/',
  claude: 'https://code.claude.com/docs/en/quickstart',
  gemini: 'https://antigravity.google/download',
};

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function readJsonSafe(filename) {
  try {
    return existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : null;
  } catch {
    return null;
  }
}

function openDetached(command, args) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

/**
 * Starts the local Setup Web GUI server on an OS-assigned safe loopback port.
 * Exported so unit tests can exercise token/Host/Origin security and API routes with `--no-window`.
 */
export async function createSetupGuiServer({
  packageRoot = fileURLToPath(new URL('../', import.meta.url)),
  nodeExecutable = process.execPath,
  home = os.homedir(),
  env = process.env,
  installRunner = executeGuiInstall,
  connectRunner = connectInstallation,
} = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const page = readFileSync(path.join(here, 'gui/index.html'));
  const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  const token = randomBytes(32).toString('base64url');
  const tokenBytes = Buffer.from(token);

  const installReceipt = readJsonSafe(path.join(packageRoot, 'artifacts/install/receipt.json'));
  const isAlreadyInstalled = installReceipt?.status === 'INSTALLED' && existsSync(path.join(packageRoot, 'apps/mcp-server/dist/index.js'));

  const computePlans = () => Object.fromEntries(APPS.map(app => [app, planGuiOutcome(packageRoot, nodeExecutable, app, { home, env })]));
  const initialDetect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });

  const state = {
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    version: pkg.version,
    packageRoot,
    phase: isAlreadyInstalled ? 'manage' : 'select',
    detect: initialDetect,
    plans: computePlans(),
    run: null,
    log: [],
    picks: [],
    manual: false,
    outcomes: {},
    connect: null,
    connected: installReceipt?.livePremiere === 'PASS',
    manage: isAlreadyInstalled
      ? {
          installedAt: installReceipt?.at ?? null,
          apps: Object.fromEntries(APPS.map(app => [app, {
            on: initialDetect.apps[app]?.reg?.state === 'here',
            note: null,
            outcome: null,
          }])),
        }
      : null,
  };

  const appendLog = line => {
    state.log.push(String(line));
    if (state.log.length > 400) state.log.shift();
  };

  async function refreshConnectChecks() {
    const connect = state.connect;
    if (!connect || connect.ok) return;
    const running = state.detect.premiere.running === true;
    const project = state.detect.premiere.project;
    const runtimeInfo = await checkInstallationRuntime(packageRoot);
    const panelConnected = Boolean(runtimeInfo.status?.connected);
    if (panelConnected) state.connected = true;
    connect.checks = {
      premiere: { s: running ? 'ok' : 'run' },
      project: running ? (project || panelConnected ? { s: 'ok', value: project || '' } : { s: 'run' }) : { s: 'wait' },
      sequence: running ? (panelConnected ? { s: 'ok' } : { s: 'wait' }) : { s: 'wait' },
      panel: running ? (panelConnected ? { s: 'ok' } : { s: 'run' }) : { s: 'wait' },
    };
  }

  function startInstallFlow({ isUpdate = false, resume = false } = {}) {
    const stepKeys = isUpdate ? ['s_stop', ...INSTALL_STEP_KEYS] : [...INSTALL_STEP_KEYS];
    const startIndex = resume && state.run ? state.run.i : 0;
    if (!resume) {
      state.log = [];
      state.run = {
        steps: stepKeys.map(key => ({ key, status: 'wait' })),
        i: 0,
        pct: 0,
        adobe: false,
        failed: false,
        done: false,
        error: null,
        isUpdate,
      };
    } else {
      state.run.failed = false;
      state.run.error = null;
      state.run.steps[startIndex].status = 'wait';
    }
    state.phase = 'install';

    installRunner({
      root: packageRoot,
      nodeExecutable,
      picks: state.manual ? [] : state.picks,
      manual: state.manual,
      replaceClient: true,
      replaceSkills: true,
      isUpdate,
      startIndex,
      onLog: appendLog,
      onAdobePrompt: waiting => { if (state.run) state.run.adobe = waiting; },
      onStepChange: (idx, _key, st, errText) => {
        if (!state.run) return;
        state.run.i = idx;
        if (state.run.steps[idx]) state.run.steps[idx].status = st;
        if (st === 'run') state.run.pct = Math.round(((idx + 0.4) / stepKeys.length) * 100);
        else if (st === 'ok') state.run.pct = Math.round(((idx + 1) / stepKeys.length) * 100);
        else if (st === 'err') {
          state.run.failed = true;
          state.run.error = errText || 'Installation step failed';
        }
      },
    }).then(() => {
      if (!state.run) return;
      state.run.done = true;
      state.run.pct = 100;
      state.detect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });
      state.plans = computePlans();
      for (const app of state.picks) {
        state.outcomes[app] = { code: 'PASS' };
      }
      state.manage = {
        installedAt: new Date().toISOString(),
        apps: Object.fromEntries(APPS.map(app => [app, {
          on: state.detect.apps[app]?.reg?.state === 'here',
          note: null,
          outcome: null,
        }])),
      };
    }).catch(error => {
      appendLog(`error: ${error?.message ?? error}`);
    });
  }

  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

  const ACTIONS = {
    install(body) {
      if (state.phase !== 'select' || (state.run && !state.run.done && !state.run.failed)) fail(409, 'install is not available now');
      const apps = Array.isArray(body.apps) ? body.apps : fail(400, 'apps must be a list');
      if (!apps.every(app => APPS.includes(app)) || new Set(apps).size !== apps.length) fail(400, 'unknown app');
      const manual = body.manual === true;
      if (!manual && !apps.length) fail(400, 'choose at least one app');
      state.detect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });
      if (state.detect.premiere.running) fail(409, 'premiere-running');
      state.picks = manual ? [] : apps;
      state.manual = manual;
      state.outcomes = {};
      startInstallFlow({ isUpdate: false, resume: false });
      return { started: true };
    },
    reinstall() {
      if (state.phase !== 'manage') fail(409, 'reinstall is only available on the manage screen');
      state.detect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });
      if (state.detect.premiere.running) fail(409, 'premiere-running');
      state.picks = APPS.filter(app => state.manage?.apps?.[app]?.on);
      state.manual = state.picks.length === 0;
      startInstallFlow({ isUpdate: true, resume: false });
      return { started: true };
    },
    retry() {
      if (!state.run?.failed) fail(409, 'nothing to retry');
      startInstallFlow({ isUpdate: Boolean(state.run.isUpdate), resume: true });
      return { started: true };
    },
    async phase(body) {
      if (body.to === 'connect') {
        if (!(state.phase === 'install' && state.run?.done) && state.phase !== 'manage' && state.phase !== 'done') {
          fail(409, 'connect is not available now');
        }
        state.connect = { checks: {}, busy: false, ok: false, returnTo: state.phase === 'manage' ? 'manage' : 'done' };
        await refreshConnectChecks();
        state.phase = 'connect';
        return { phase: state.phase };
      }
      if (body.to === 'later') {
        if (state.phase !== 'connect') fail(409, 'not connecting');
        state.phase = state.connect.returnTo;
        state.connect = null;
        return { phase: state.phase };
      }
      return fail(400, 'unknown phase');
    },
    connect() {
      const connect = state.connect;
      if (state.phase !== 'connect' || !connect || connect.busy || connect.ok) fail(409, 'connect is not available now');
      if (connect.checks.premiere?.s !== 'ok') fail(409, 'premiere is not open');
      connect.busy = true;
      setTimeout(() => {
        try {
          connectRunner({ root: packageRoot });
          connect.busy = false;
          connect.ok = true;
          state.connected = true;
          setTimeout(() => {
            if (state.connect === connect) {
              state.phase = connect.returnTo;
              state.connect = null;
            }
          }, 800);
        } catch (error) {
          connect.busy = false;
          appendLog(`connect error: ${error?.message ?? error}`);
        }
      }, 50);
      return { busy: true };
    },
    register(body) {
      if (state.phase !== 'manage' || !state.manage) fail(409, 'register is only available on the manage screen');
      if (!APPS.includes(body.app) || typeof body.on !== 'boolean') fail(400, 'app and on are required');
      if (body.replace !== undefined && typeof body.replace !== 'boolean') fail(400, 'replace must be true or false');
      const app = body.app;
      const entry = state.manage.apps[app];
      if (body.on) {
        const plan = planGuiOutcome(packageRoot, nodeExecutable, app, { home, env });
        const conflicting = plan.code === 'elsewhere' || plan.code === 'skills';
        if (conflicting && body.replace !== true) fail(409, 'needs-confirmation');
        const res = registerClients({
          root: packageRoot,
          node: nodeExecutable,
          client: app,
          home,
          environment: env,
          apply: true,
          replaceClient: body.replace === true,
          replaceSkills: body.replace === true,
        });
        entry.on = res.status === 'PASS';
        entry.note = conflicting ? 'replaced' : 'added';
        entry.outcome = plan;
      } else {
        unregisterClient({ root: packageRoot, client: app, home, environment: env });
        entry.on = false;
        entry.note = 'removed';
        entry.outcome = null;
      }
      state.detect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });
      state.plans = computePlans();
      return entry;
    },
    repair(body) {
      const failedStep = state.run?.steps?.[state.run.i]?.key ?? null;
      const promptOptions = {
        phase: state.phase === 'connect' ? 'connect' : 'install',
        command: failedStep,
        status: 'failed',
        errorMessage: state.run?.error ?? (typeof body.error === 'string' && body.error ? body.error.slice(0, 240) : '설치 중 오류가 발생했습니다.'),
        projectName: state.detect?.premiere?.project ?? null,
        panelVersion: state.version,
        logLines: state.log.slice(-30),
      };
      if (body.mode === 'prompt') {
        return { status: 'PROMPT', promptText: buildRepairPrompt({ root: packageRoot, ...promptOptions }) };
      }
      const targetApp = APPS.includes(body.app) ? body.app : undefined;
      return sendRepairViaAgentBridge({ root: packageRoot, targetApp, promptOptions, home, env });
    },
    'open-folder'() {
      if (process.platform === 'win32') openDetached('explorer.exe', [packageRoot]);
      else openDetached('open', [packageRoot]);
      return { opened: true };
    },
    'open-link'(body) {
      const url = LINKS[body.app] ?? fail(400, 'unknown app');
      if (process.platform === 'win32') openDetached('explorer.exe', [url]);
      else openDetached('open', [url]);
      return { opened: true };
    },
    close() {
      setTimeout(() => closeServer(), 300);
      return { closing: true };
    },
  };

  let port = 0;
  let lastSeen = Date.now();
  const timers = [];

  function send(response, status, body, type = 'application/json; charset=utf-8') {
    response.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS });
    response.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
  }
  function authorized(request) {
    const header = request.headers['x-setup-token'];
    if (typeof header !== 'string') return false;
    const bytes = Buffer.from(header);
    return bytes.length === tokenBytes.length && timingSafeEqual(bytes, tokenBytes);
  }
  async function readBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 16 * 1024) throw Object.assign(new Error('body too large'), { status: 413 });
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
  }

  const server = http.createServer(async (request, response) => {
    try {
      const origin = `http://127.0.0.1:${port}`;
      if (request.headers.host !== `127.0.0.1:${port}`) return send(response, 421, { error: 'host' });
      const url = new URL(request.url ?? '/', origin);
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return send(response, 200, page, 'text/html; charset=utf-8');
      }
      if (!url.pathname.startsWith('/api/')) return send(response, 404, { error: 'not found' });
      if (!authorized(request)) return send(response, 403, { error: 'token' });
      if ((request.method === 'POST' || request.headers.origin) && request.headers.origin !== origin) return send(response, 403, { error: 'origin' });
      lastSeen = Date.now();
      if (url.pathname === '/api/state') {
        return request.method === 'GET' ? send(response, 200, state) : send(response, 405, { error: 'method' });
      }
      if (request.method !== 'POST') return send(response, 405, { error: 'method' });
      const action = ACTIONS[url.pathname.slice('/api/'.length)];
      if (!action) return send(response, 404, { error: 'not found' });
      return send(response, 200, await action(await readBody(request)));
    } catch (error) {
      return send(response, error?.status ?? 500, { error: String(error?.message ?? error) });
    }
  });

  for (let attempt = 0; attempt < 32; attempt += 1) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    port = server.address().port;
    if (!FETCH_FORBIDDEN_PORTS.has(port)) break;
    await new Promise(resolve => server.close(resolve));
    port = 0;
  }
  if (!port) throw new Error('no usable loopback port');

  let detecting = false;
  timers.push(setInterval(async () => {
    if (detecting) return;
    detecting = true;
    try {
      state.detect = detectSetupEnvironment(packageRoot, nodeExecutable, { home, env });
      await refreshConnectChecks();
    } finally {
      detecting = false;
    }
  }, 3_000));
  timers.push(setInterval(() => {
    if (state.phase === 'select' || state.phase === 'manage') state.plans = computePlans();
  }, 15_000));

  let tempProfileDir = null;
  function closeServer() {
    for (const timer of timers) clearInterval(timer);
    server.close();
    if (tempProfileDir) {
      try { rmSync(tempProfileDir, { recursive: true, force: true }); } catch { /* profile may still be closing */ }
    }
  }

  function openBrowserWindow(url) {
    if (process.platform === 'win32') {
      const browserCandidates = [
        ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map(base => path.join(base, 'Microsoft/Edge/Application/msedge.exe')),
        ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map(base => path.join(base, 'Google/Chrome/Application/chrome.exe')),
      ];
      const appBrowser = browserCandidates.find(existsSync);
      if (appBrowser) {
        tempProfileDir = path.join(os.tmpdir(), `premiere-uxp-mcp-setup-${randomUUID().slice(0, 8)}`);
        mkdirSync(tempProfileDir, { recursive: true });
        const pid = openDetached(appBrowser, [
          `--app=${url}`,
          `--user-data-dir=${tempProfileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-sync',
          '--disable-extensions',
          '--window-size=780,640',
        ]);
        return `app-window pid ${pid}`;
      }
      openDetached('explorer.exe', [url]);
      return 'default browser';
    }
    if (process.platform === 'darwin') {
      const macChrome = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].find(existsSync);
      if (macChrome) {
        tempProfileDir = path.join(os.tmpdir(), `premiere-uxp-mcp-setup-${randomUUID().slice(0, 8)}`);
        mkdirSync(tempProfileDir, { recursive: true });
        const pid = openDetached(macChrome, [`--app=${url}`, `--user-data-dir=${tempProfileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--window-size=780,640']);
        return `app-window pid ${pid}`;
      }
      openDetached('/usr/bin/open', [url]);
      return 'default browser';
    }
    return 'none';
  }

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/#t=${token}`,
    state,
    openBrowserWindow,
    close: closeServer,
    startIdleExitWatcher(idleMs = 90_000) {
      timers.push(setInterval(() => {
        const busy = state.run && !state.run.done && !state.run.failed;
        if (!busy && Date.now() - lastSeen > idleMs) {
          closeServer();
          process.exit(0);
        }
      }, 5_000));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const noWindow = process.argv.includes('--no-window');
  const gui = await createSetupGuiServer();
  console.log(`Premiere UXP MCP Setup GUI listening on http://127.0.0.1:${gui.port}/`);
  if (!noWindow) {
    console.log(`Opened Setup window (${gui.openBrowserWindow(gui.url)})`);
  }
  gui.startIdleExitWatcher();
}
