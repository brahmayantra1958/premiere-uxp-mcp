import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { loadPrivatePatterns, privateDataLine } from '../scripts/distribution/private-patterns.mjs';
import { releasePolicy } from '../scripts/distribution/release-policy.mjs';

export const DEFAULT_REPORT_REPO = 'brahmayantra1958/premiere-uxp-mcp';
export const ANONYMOUS_GIT_AUTHOR = {
  name: 'Premiere MCP Reporter',
  email: 'noreply@github.com',
};

const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g,
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g,
];

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const URL_CREDENTIALS = /\b(https?:\/\/)([^@/\s]+@)(github\.com\b)/gi;
const JSON_SECRET_FIELD = /("?(?:controlToken|bridgeToken|authToken|accessToken|refreshToken|apiKey|clientSecret|password|secret|authorization)"?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi;
const WINDOWS_USER_PATH = /\b[A-Za-z]:[\\/]+Users[\\/]+(?![<%${])[^\\/\s'"`)<>]+/g;
const MACOS_USER_PATH = /(?<![\w.])\/Users\/(?![<${])[^/\s'"`)<>]+/g;
const LINUX_USER_PATH = /(?<![\w.])\/home\/(?![<${])[^/\s'"`)<>]+/g;
const UNC_SHARE_PATH = /(?<![\\\w])\\\\[A-Za-z0-9._-]+\\[\w$.-]+/g;
const VOLUMES_SHARE_PATH = /(?<![\w.])\/Volumes\/(?![<${])[^/\s'"`)<>]+/g;
const SMB_URL = /\bsmb:\/\/[^\s'"`)<>]+/gi;
const MEDIA_OR_PROJECT_PATH = /(?:\b[A-Za-z]:[\\/]+|(?<![\w<])\/(?:Users|Volumes|mnt|media|private|tmp|var|opt)\/)[^\r\n'"`)<>]*?\.(prproj|mp4|mov|mxf|mkv|avi|wav|mp3|aac|flac|m4a|srt|vtt|mogrt|png|jpe?g|webp)\b/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const FILE_LIKE_EMAIL_SUFFIX = /\.(?:png|jpe?g|gif|svg|webp|ico|m?js|cjs|tsx?|json|md|css|html?)$/i;
const ALLOWED_REPORT_EMAILS = new Set([
  'noreply@github.com',
  '297323362+brahmayantra1958@users.noreply.github.com',
]);

const UNSAFE_CHECK_PATTERNS = [
  { kind: 'workstation-path', re: /\b[A-Za-z]:[\\/]+Users[\\/]+(?![<%${])[^\\/\s'"`)<>]+/ },
  { kind: 'workstation-path', re: /(?<![\w.])\/Users\/(?![<${])[^/\s'"`)<>]+\// },
  { kind: 'network-share', re: /(?<![\\\w])\\\\[A-Za-z][\w.-]*\\[\w$.-]+/ },
  { kind: 'url-credential', re: /\bhttps?:\/\/[^@/\s]+@github\.com\b/i },
  ...SECRET_PATTERNS.map(re => ({ kind: 'secret', re: new RegExp(re.source) })),
  { kind: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteralPath(input, targetPath, placeholder) {
  if (!targetPath || typeof targetPath !== 'string') return input;
  const resolved = path.resolve(targetPath).replace(/[\\/]+$/, '');
  if (resolved.length < 4) return input;
  const variants = new Set([
    resolved,
    resolved.replaceAll('\\', '/'),
    resolved.replaceAll('/', '\\'),
  ]);
  let result = input;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    result = result.replace(new RegExp(escapeRegExp(variant), flags), placeholder);
  }
  return result;
}

/** Scrub workstation paths, media/project names, tokens, and personal patterns. */
export function sanitizeReportText(value, { root, home = os.homedir(), privatePatterns } = {}) {
  let text = String(value ?? '');
  if (!text) return '';
  text = text.replace(PRIVATE_KEY_BLOCK, '<REDACTED_PRIVATE_KEY>');
  text = text.replace(URL_CREDENTIALS, '$1$3');
  text = text.replace(BEARER_HEADER, '$1 <REDACTED_SECRET>');
  text = text.replace(JSON_SECRET_FIELD, '$1"<REDACTED_SECRET>"');
  for (const secret of SECRET_PATTERNS) text = text.replace(secret, '<REDACTED_SECRET>');
  if (root) text = replaceLiteralPath(text, root, '<INSTALLATION_ROOT>');
  if (home) text = replaceLiteralPath(text, home, '<USER_HOME>');
  text = text.replace(MEDIA_OR_PROJECT_PATH, (_match, ext) => {
    const lower = String(ext).toLowerCase();
    return lower === 'prproj' ? '<LOCAL_PATH>/project.prproj' : `<LOCAL_PATH>/asset.${lower}`;
  });
  text = text.replace(WINDOWS_USER_PATH, '<USER_HOME>');
  text = text.replace(MACOS_USER_PATH, '<USER_HOME>');
  text = text.replace(LINUX_USER_PATH, '<USER_HOME>');
  text = text.replace(UNC_SHARE_PATH, '<NETWORK_SHARE>');
  text = text.replace(VOLUMES_SHARE_PATH, '<NETWORK_SHARE>');
  text = text.replace(SMB_URL, '<NETWORK_SHARE>');
  text = text.replace(EMAIL_PATTERN, match => {
    const lower = match.toLowerCase();
    if (FILE_LIKE_EMAIL_SUFFIX.test(lower) || ALLOWED_REPORT_EMAILS.has(lower) || lower.endsWith('@users.noreply.github.com')) return match;
    return '<EMAIL>';
  });
  if (privatePatterns?.block?.length) {
    for (const expression of privatePatterns.block) {
      const clone = new RegExp(expression.source, expression.flags.includes('g') ? expression.flags : `${expression.flags}g`);
      text = text.replace(clone, '<REDACTED_PRIVATE>');
    }
  }
  return text;
}

export function sanitizeReportValue(value, context = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeReportText(value, context);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => sanitizeReportValue(item, context));
  if (typeof value === 'object') {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/^(?:controlToken|bridgeToken|authToken|accessToken|refreshToken|apiKey|clientSecret|password|secret|authorization)$/i.test(key)) {
        output[key] = '<REDACTED_SECRET>';
      } else {
        output[key] = sanitizeReportValue(entry, context);
      }
    }
    return output;
  }
  return sanitizeReportText(String(value), context);
}

/** Fail closed if any workstation path, secret, or private pattern remains. */
export function assertReportSafe(text, { label = 'report', privatePatterns } = {}) {
  const content = String(text ?? '');
  for (const { kind, re } of UNSAFE_CHECK_PATTERNS) {
    if (re.test(content)) throw new Error(`Refusing ${label}: unsanitized ${kind} detected`);
  }
  const line = privateDataLine(content, privatePatterns);
  if (line) throw new Error(`Refusing ${label}: private pattern matched at line ${line}`);
}

export function parseGitHubRepoSlug(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return null;
  const direct = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(trimmed);
  if (direct) {
    const [, owner, repo] = direct;
    return { owner, repo, slug: `${owner}/${repo}`, httpsUrl: `https://github.com/${owner}/${repo}.git` };
  }
  const httpsMatch = /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) {
    const [, owner, repo] = httpsMatch;
    return { owner, repo, slug: `${owner}/${repo}`, httpsUrl: `https://github.com/${owner}/${repo}.git` };
  }
  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) {
    const [, owner, repo] = sshMatch;
    return { owner, repo, slug: `${owner}/${repo}`, httpsUrl: `https://github.com/${owner}/${repo}.git` };
  }
  return null;
}

export function locateGitBinary(root, env = process.env) {
  if (env.PREMIERE_MCP_GIT) return env.PREMIERE_MCP_GIT;
  const embedded = path.resolve(root, '..', '..', 'embedded_git', 'cmd', 'git.exe');
  if (existsSync(embedded)) return embedded;
  return 'git';
}

function defaultExecRunner(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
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

function tailLines(filename, maxLines = 60, maxBytes = 64 * 1024) {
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

function collectRecentAuditFailures(auditFile, context, limit = 10) {
  const lines = tailLines(auditFile, 400, 512 * 1024);
  const failures = [];
  for (let index = lines.length - 1; index >= 0 && failures.length < limit; index -= 1) {
    let parsed;
    try { parsed = JSON.parse(lines[index]); } catch { continue; }
    const status = parsed?.receipt?.status ?? (parsed?.response?.ok === false ? 'fail' : undefined);
    const isFailure = status && status !== 'pass' && status !== 'PASS';
    const hasError = Boolean(parsed?.error || parsed?.receipt?.error || parsed?.response?.error);
    if (!isFailure && !hasError) continue;
    failures.push(sanitizeReportValue({
      kind: parsed.kind ?? 'unknown',
      command: parsed.request?.command ?? parsed.command ?? null,
      operationId: parsed.request?.id ?? parsed.commandId ?? parsed.receipt?.commandId ?? null,
      status: status ?? 'error',
      contentDispatched: parsed.receipt?.hostResult?.contentDispatched ?? null,
      error: parsed.receipt?.error ?? parsed.response?.error ?? parsed.error ?? null,
      diagnostics: parsed.receipt?.hostResult?.diagnostics ?? parsed.response?.result?.diagnostics ?? null,
      completedAt: parsed.receipt?.completedAt ?? parsed.timestamp ?? null,
    }, context));
  }
  return failures.reverse();
}

export function slugifySummary(text, fallback = 'runtime-error') {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

export function formatReportId(now = new Date(), summary = '') {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const suffix = createHash('sha256').update(`${stamp}:${summary}:${randomUUID()}`).digest('hex').slice(0, 6);
  return `${stamp}-${slugifySummary(summary)}-${suffix}`;
}

export function resolveReportTarget({ root, repo, remoteUrl, env = process.env, execRunner = defaultExecRunner, gitBinary = locateGitBinary(root, env) }) {
  if (remoteUrl) {
    const parsed = parseGitHubRepoSlug(remoteUrl);
    return {
      slug: parsed?.slug ?? null,
      owner: parsed?.owner ?? null,
      repo: parsed?.repo ?? null,
      pushUrl: remoteUrl,
      httpsUrl: parsed?.httpsUrl ?? null,
      source: 'explicit-remote-url',
    };
  }
  const explicitSlug = repo || env.PREMIERE_MCP_REPORT_REPO || readJsonSafe(path.join(root, 'artifacts/settings.json'))?.errorReportRepo;
  if (explicitSlug) {
    const parsed = parseGitHubRepoSlug(explicitSlug);
    if (!parsed) throw new Error(`Expected GitHub <owner>/<repo> or URL, received: ${explicitSlug}`);
    return { ...parsed, pushUrl: parsed.httpsUrl, source: 'configured-repo' };
  }
  // Maintainer workstation keeps `.local-git/` for the private development remote;
  // default public report target remains DEFAULT_REPORT_REPO unless overridden.
  const isMaintainerDevCopy = existsSync(path.join(root, '.local-git', 'policy.json'));
  if (!isMaintainerDevCopy && existsSync(path.join(root, '.git'))) {
    for (const remoteName of ['upstream', 'origin']) {
      const probe = execRunner(gitBinary, ['-C', root, 'remote', 'get-url', remoteName]);
      if (probe.status === 0 && probe.stdout?.trim()) {
        const rawUrl = probe.stdout.trim();
        const parsed = parseGitHubRepoSlug(rawUrl);
        if (parsed) {
          return { ...parsed, pushUrl: rawUrl, remoteName, source: `git-${remoteName}` };
        }
        return { slug: null, owner: null, repo: null, pushUrl: rawUrl, httpsUrl: null, remoteName, source: `git-${remoteName}` };
      }
    }
  }
  const fallback = parseGitHubRepoSlug(DEFAULT_REPORT_REPO);
  return { ...fallback, pushUrl: fallback.httpsUrl, source: 'default-upstream' };
}

function isPortableReportableFile(root, allow, relativePosix) {
  if (!relativePosix || relativePosix.includes('..') || relativePosix.startsWith('.git/') || relativePosix.startsWith('reports/')) return false;
  if (['guidance-manifest.json', 'apps/uxp-plugin/public/deployment-config.js'].includes(relativePosix)) return false;
  if (relativePosix === 'AGENTS.md') {
    return !existsSync(path.join(root, '.local-git', 'policy.json'));
  }
  return allow(relativePosix);
}

/** Collect portable source changes (git diff or manifest drift) without private paths. */
export function collectPortableDiff({ root, context, privatePatterns, execRunner = defaultExecRunner, gitBinary = locateGitBinary(root), explicitFiles }) {
  const allow = releasePolicy(root);
  const changedFiles = [];
  const patchChunks = [];

  if (Array.isArray(explicitFiles) && explicitFiles.length > 0) {
    for (const entry of explicitFiles) {
      const normalized = entry.replaceAll('\\', '/').replace(/^\.\//, '');
      if (!isPortableReportableFile(root, allow, normalized)) continue;
      const full = path.join(root, normalized);
      changedFiles.push({ path: normalized, status: existsSync(full) ? 'M' : 'D' });
    }
  } else if (existsSync(path.join(root, '.git'))) {
    const status = execRunner(gitBinary, ['-C', root, '-c', 'core.quotepath=false', 'status', '--porcelain']);
    if (status.status === 0 && status.stdout) {
      const tracked = [];
      const untracked = [];
      for (const line of status.stdout.split(/\r?\n/).filter(Boolean)) {
        const code = line.slice(0, 2);
        const rawPath = line.slice(3).trim();
        const finalPath = (rawPath.includes(' -> ') ? rawPath.split(' -> ').pop() : rawPath).replaceAll('\\', '/');
        if (!isPortableReportableFile(root, allow, finalPath)) continue;
        if (code === '??') {
          changedFiles.push({ path: finalPath, status: 'A' });
          untracked.push(finalPath);
        } else {
          const kind = code.includes('D') ? 'D' : code.includes('A') ? 'A' : 'M';
          changedFiles.push({ path: finalPath, status: kind });
          tracked.push(finalPath);
        }
      }
      if (tracked.length > 0) {
        const diff = execRunner(gitBinary, ['-C', root, '-c', 'core.quotepath=false', 'diff', 'HEAD', '--', ...tracked]);
        if (diff.status === 0 && diff.stdout?.trim()) patchChunks.push(diff.stdout.trimEnd());
      }
      for (const added of untracked) {
        const full = path.join(root, added);
        if (!existsSync(full) || !lstatSync(full).isFile()) continue;
        const body = readFileSync(full);
        if (body.subarray(0, 8000).includes(0)) continue;
        const lines = body.toString('utf8').replace(/\r\n/g, '\n').split('\n');
        if (lines.at(-1) === '') lines.pop();
        const header = [
          `diff --git a/${added} b/${added}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${added}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map(row => `+${row}`),
        ].join('\n');
        patchChunks.push(header);
      }
    }
  } else {
    const manifest = readJsonSafe(path.join(root, 'guidance-manifest.json'));
    if (manifest?.files && typeof manifest.files === 'object') {
      for (const [file, expectedSha] of Object.entries(manifest.files)) {
        if (!isPortableReportableFile(root, allow, file)) continue;
        const full = path.join(root, file);
        if (!existsSync(full)) {
          changedFiles.push({ path: file, status: 'D' });
          continue;
        }
        const actualSha = createHash('sha256').update(readFileSync(full)).digest('hex');
        if (actualSha !== expectedSha) changedFiles.push({ path: file, status: 'M' });
      }
    }
  }

  const rawPatch = patchChunks.length ? `${patchChunks.join('\n')}\n` : '';
  const sanitizedPatch = rawPatch ? sanitizeReportText(rawPatch, { ...context, privatePatterns }) : '';
  if (sanitizedPatch) assertReportSafe(sanitizedPatch, { label: 'fix.patch', privatePatterns });
  return { changedFiles, patchText: sanitizedPatch };
}

function inferFailureDetails({ explicitPhase, explicitSummary, explicitError, explicitTool, explicitOpId, installReceipt, connectionReceipt, auditFailures }) {
  let phase = explicitPhase;
  let summary = explicitSummary;
  let errorText = explicitError;
  let tool = explicitTool ?? null;
  let operationId = explicitOpId ?? null;

  const latestAudit = auditFailures.at(-1);
  if (!phase) {
    if (installReceipt?.status === 'FAILED') phase = 'setup';
    else if (connectionReceipt?.status === 'FAILED' || installReceipt?.livePremiere === 'FAILED') phase = 'connect';
    else if (latestAudit) phase = 'mcp-tool';
    else phase = 'runtime';
  }
  if (!tool && latestAudit?.command) tool = latestAudit.command;
  if (!operationId && latestAudit?.operationId) operationId = latestAudit.operationId;
  if (!errorText) {
    if (installReceipt?.status === 'FAILED' && installReceipt.error) errorText = String(installReceipt.error);
    else if (connectionReceipt?.status === 'FAILED' && connectionReceipt.error) errorText = String(connectionReceipt.error);
    else if (latestAudit?.error) errorText = typeof latestAudit.error === 'string' ? latestAudit.error : JSON.stringify(latestAudit.error);
  }
  if (!summary) {
    const firstLine = String(errorText ?? '').split(/\r?\n/)[0]?.trim();
    summary = firstLine ? `${phase}: ${firstLine.slice(0, 90)}` : `${phase} failure`;
  }
  return { phase, summary, errorText: errorText ?? 'Unspecified error', tool, operationId };
}

export function renderReportMarkdown(report, patchText = '') {
  const lines = [
    `# [Error Report] ${report.summary}`,
    '',
    '## Environment & Versions',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Report ID | \`${report.reportId}\` |`,
    `| Created At | \`${report.createdAt}\` |`,
    `| Phase | \`${report.phase}\` |`,
    `| Platform | \`${report.environment.platform}/${report.environment.arch}\` (\`${report.environment.osRelease}\`) |`,
    `| Node | \`${report.environment.nodeVersion}\` |`,
    `| Package / Server / Panel | \`${report.versions.packageVersion}\` / \`${report.versions.serverVersion}\` / \`${report.versions.panelVersion}\` |`,
    `| Bundle / Contract | \`${report.versions.bundleVersion}\` / \`${report.versions.contractVersion}\` |`,
    `| Git Checkout | \`${report.environment.gitHead ?? 'release-zip'}\` |`,
    `| Failed Tool / Command | \`${report.failure.tool ?? 'n/a'}\` |`,
    `| Operation ID | \`${report.failure.operationId ?? 'n/a'}\` |`,
    `| Local Fix Verification | \`${report.resolution.verification}\` |`,
    '',
    '## Error Summary',
    '',
    '```text',
    report.failure.error || 'No error text recorded.',
    '```',
  ];

  if (report.resolution.rootCause || report.resolution.fixSummary) {
    lines.push(
      '',
      '## Diagnosis & Local Fix Applied for User',
      '',
      `- **Root cause:** ${report.resolution.rootCause || 'Not specified'}`,
      `- **Local fix / recovery:** ${report.resolution.fixSummary || 'Not specified'}`,
      `- **Verification:** \`${report.resolution.verification}\``,
    );
  }

  if (report.changedFiles.length > 0) {
    lines.push(
      '',
      '## Modified Portable Files',
      '',
      ...report.changedFiles.map(entry => `- \`${entry.status}\` \`${entry.path}\``),
    );
  }

  if (patchText.trim()) {
    lines.push(
      '',
      '## Proposed Source Patch',
      '',
      '```diff',
      patchText.trimEnd(),
      '```',
    );
  }

  if (report.diagnostics.installReceipt || report.diagnostics.connectionReceipt) {
    lines.push(
      '',
      '## Installation & Connection Receipts',
      '',
      '```json',
      JSON.stringify({
        install: report.diagnostics.installReceipt,
        connection: report.diagnostics.connectionReceipt,
      }, null, 2),
      '```',
    );
  }

  if (report.diagnostics.auditFailures.length > 0) {
    lines.push(
      '',
      '## Recent Failed / Unverified Operations',
      '',
      '```json',
      JSON.stringify(report.diagnostics.auditFailures, null, 2),
      '```',
    );
  }

  if (report.diagnostics.runtimeStderrTail.length > 0) {
    lines.push(
      '',
      '## Runtime Stderr Tail',
      '',
      '```text',
      ...report.diagnostics.runtimeStderrTail,
      '```',
    );
  }

  lines.push('');
  return lines.join('\n');
}

/** Collect sanitized diagnostics + optional portable source diff into artifacts/error-reports. */
export function collectErrorReport({
  root,
  phase,
  summary,
  error,
  tool,
  operationId,
  rootCause,
  fixSummary,
  verification = 'UNVERIFIED',
  changedFiles: explicitFiles,
  includeWorkspaceDiff = true,
  now = new Date(),
  home = os.homedir(),
  execRunner = defaultExecRunner,
  gitBinary = locateGitBinary(root),
} = {}) {
  const privatePatterns = loadPrivatePatterns(root);
  const context = { root, home, privatePatterns };

  const pkg = readJsonSafe(path.join(root, 'package.json')) ?? {};
  const serverPkg = readJsonSafe(path.join(root, 'apps/mcp-server/package.json')) ?? {};
  const panelPkg = readJsonSafe(path.join(root, 'apps/uxp-plugin/package.json')) ?? {};
  const bundle = readJsonSafe(path.join(root, 'skills/bundle.json')) ?? {};

  let gitHead = null;
  if (existsSync(path.join(root, '.git'))) {
    const rev = execRunner(gitBinary, ['-C', root, 'rev-parse', '--short', 'HEAD']);
    if (rev.status === 0 && rev.stdout?.trim()) gitHead = rev.stdout.trim();
  }

  const rawInstall = readJsonSafe(path.join(root, 'artifacts/install/receipt.json'));
  const rawConnection = readJsonSafe(path.join(root, 'artifacts/install/connection.json'));
  const rawDaemon = readJsonSafe(path.join(root, 'artifacts/runtime/runtime-daemon-state.json'));

  const installReceipt = rawInstall ? sanitizeReportValue({
    status: rawInstall.status,
    platform: rawInstall.platform,
    arch: rawInstall.arch,
    steps: rawInstall.steps,
    livePremiere: rawInstall.livePremiere,
    error: rawInstall.error ?? null,
  }, context) : null;

  const connectionReceipt = rawConnection ? sanitizeReportValue({
    status: rawConnection.status,
    panelVersion: rawConnection.panelVersion ?? null,
    editing: rawConnection.editing ?? null,
    error: rawConnection.error ?? null,
  }, context) : null;

  const runtimeState = rawDaemon ? sanitizeReportValue({
    hasProcessId: Number.isSafeInteger(rawDaemon.processId),
    startedAt: rawDaemon.startedAt ?? null,
  }, context) : null;

  const auditFailures = collectRecentAuditFailures(path.join(root, 'artifacts/audit/operations.jsonl'), context);
  const runtimeStderrTail = tailLines(path.join(root, 'artifacts/runtime/runtime-daemon.stderr.log'), 40)
    .map(line => sanitizeReportText(line, context));
  const runtimeStdoutTail = tailLines(path.join(root, 'artifacts/runtime/runtime-daemon.stdout.log'), 25)
    .map(line => sanitizeReportText(line, context));

  const inferred = inferFailureDetails({
    explicitPhase: phase,
    explicitSummary: summary,
    explicitError: error,
    explicitTool: tool,
    explicitOpId: operationId,
    installReceipt,
    connectionReceipt,
    auditFailures,
  });

  const sanitizedSummary = sanitizeReportText(inferred.summary, context).replace(/\r?\n/g, ' ').trim();
  const reportId = formatReportId(now, sanitizedSummary);
  const diffResult = includeWorkspaceDiff
    ? collectPortableDiff({ root, context, privatePatterns, execRunner, gitBinary, explicitFiles })
    : { changedFiles: [], patchText: '' };

  const report = {
    schemaVersion: 1,
    reportId,
    createdAt: now.toISOString(),
    phase: sanitizeReportText(inferred.phase, context),
    summary: sanitizedSummary,
    versions: {
      packageVersion: String(pkg.version ?? 'unknown'),
      serverVersion: String(serverPkg.version ?? 'unknown'),
      panelVersion: String(panelPkg.version ?? 'unknown'),
      bundleVersion: String(bundle.version ?? 'unknown'),
      contractVersion: String(bundle.contractVersion ?? 'unknown'),
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      nodeVersion: process.version,
      gitHead,
    },
    failure: {
      tool: inferred.tool ? sanitizeReportText(inferred.tool, context) : null,
      operationId: inferred.operationId ? sanitizeReportText(inferred.operationId, context) : null,
      error: sanitizeReportText(inferred.errorText, context),
    },
    resolution: {
      rootCause: rootCause ? sanitizeReportText(rootCause, context) : '',
      fixSummary: fixSummary ? sanitizeReportText(fixSummary, context) : '',
      verification: String(verification || 'UNVERIFIED').toUpperCase(),
    },
    changedFiles: diffResult.changedFiles,
    diagnostics: {
      installReceipt,
      connectionReceipt,
      runtimeState,
      auditFailures,
      runtimeStderrTail,
      runtimeStdoutTail,
    },
  };

  const reportJsonText = `${JSON.stringify(report, null, 2)}\n`;
  const markdown = renderReportMarkdown(report, diffResult.patchText);
  assertReportSafe(reportJsonText, { label: 'report.json', privatePatterns });
  assertReportSafe(markdown, { label: 'report.md', privatePatterns });

  const reportsRoot = path.join(root, 'artifacts/error-reports');
  const reportDir = path.join(reportsRoot, reportId);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(reportDir, 'report.json'), reportJsonText, { mode: 0o600 });
  writeFileSync(path.join(reportDir, 'report.md'), markdown, { mode: 0o600 });
  if (diffResult.patchText) {
    writeFileSync(path.join(reportDir, 'fix.patch'), diffResult.patchText, { mode: 0o600 });
  }
  writeFileSync(path.join(reportsRoot, 'latest.json'), `${JSON.stringify({
    reportId,
    createdAt: report.createdAt,
    reportDir,
    hasPatch: Boolean(diffResult.patchText),
    summary: report.summary,
  }, null, 2)}\n`, { mode: 0o600 });

  return { reportId, reportDir, report, markdown, patchText: diffResult.patchText };
}

/** Non-throwing helper used by Setup and Connect catch blocks to preserve evidence locally. */
export function captureAutomaticErrorReport(options) {
  try {
    return collectErrorReport({ ...options, includeWorkspaceDiff: false });
  } catch {
    return null;
  }
}

function defaultHttpsJsonRequest(urlString, { method = 'POST', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8');
    const request = https.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: {
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payload.length),
        'User-Agent': 'premiere-uxp-mcp-error-reporter',
        'X-GitHub-Api-Version': '2022-11-28',
        ...headers,
      },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ statusCode: response.statusCode ?? 0, text, json });
      });
    });
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

export function buildPrefilledIssueUrl(slug, title, markdown) {
  const maxBodyLength = 5500;
  const trimmedBody = markdown.length > maxBodyLength
    ? `${markdown.slice(0, maxBodyLength)}\n\n...(truncated for URL length; paste full report.md from artifacts/error-reports)...\n`
    : markdown;
  const url = new URL(`https://github.com/${slug}/issues/new`);
  url.searchParams.set('title', title);
  url.searchParams.set('body', trimmedBody);
  return url.toString();
}

/** Submit the sanitized report to GitHub Issues via gh CLI, token API, or prefilled URL fallback. */
export async function submitGitHubIssue({
  reportDir,
  report,
  markdown,
  target,
  env = process.env,
  execRunner = defaultExecRunner,
  httpsRequest = defaultHttpsJsonRequest,
}) {
  if (!target?.slug) {
    throw new Error('GitHub issue reporting requires a GitHub <owner>/<repo> target (pass --repo <owner>/<repo> or use branch mode).');
  }
  const title = `[Error Report] ${report.summary}`.slice(0, 240);
  const reportFile = path.join(reportDir, 'report.md');
  const attempts = [];

  const ghCreate = execRunner('gh', ['issue', 'create', '--repo', target.slug, '--title', title, '--body-file', reportFile], { env });
  if (!ghCreate.error && ghCreate.status === 0) {
    const issueUrl = (ghCreate.stdout ?? '').trim().split(/\r?\n/).find(line => line.startsWith('https://')) ?? (ghCreate.stdout ?? '').trim();
    const result = { status: 'REPORTED_ISSUE', method: 'gh-cli', repo: target.slug, issueUrl, reportId: report.reportId, reportDir };
    writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    return result;
  }
  attempts.push(`gh: ${(ghCreate.error?.message || ghCreate.stderr || ghCreate.stdout || `exit ${ghCreate.status}`).trim().slice(0, 240)}`);

  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (token) {
    try {
      const apiResponse = await httpsRequest(`https://api.github.com/repos/${target.slug}/issues`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: { title, body: markdown },
      });
      if (apiResponse.statusCode >= 200 && apiResponse.statusCode < 300 && apiResponse.json?.html_url) {
        const result = {
          status: 'REPORTED_ISSUE',
          method: 'github-api',
          repo: target.slug,
          issueUrl: apiResponse.json.html_url,
          issueNumber: apiResponse.json.number,
          reportId: report.reportId,
          reportDir,
        };
        writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
        return result;
      }
      attempts.push(`github-api: HTTP ${apiResponse.statusCode}`);
    } catch (apiError) {
      attempts.push(`github-api: ${apiError instanceof Error ? apiError.message : String(apiError)}`);
    }
  } else {
    attempts.push('github-api: GH_TOKEN/GITHUB_TOKEN not set');
  }

  const browserIssueUrl = buildPrefilledIssueUrl(target.slug, title, markdown);
  const fallback = {
    status: 'MANUAL_ISSUE_URL_READY',
    repo: target.slug,
    browserIssueUrl,
    attempts,
    reportId: report.reportId,
    reportDir,
  };
  writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(fallback, null, 2)}\n`, { mode: 0o600 });
  return fallback;
}

export function normalizeReportBranchName(branchName, { report, hasCodeFix }) {
  if (branchName) {
    const cleaned = String(branchName).trim().replace(/^refs\/heads\//, '');
    if (['main', 'master', 'HEAD'].includes(cleaned)) {
      throw new Error(`Refusing to push error report directly to protected branch: ${cleaned}`);
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(cleaned) || cleaned.includes('..') || cleaned.startsWith('/') || cleaned.endsWith('/')) {
      throw new Error(`Invalid branch name: ${cleaned}`);
    }
    return cleaned;
  }
  const prefix = hasCodeFix ? 'fix/error' : 'report/error';
  const compactStamp = report.createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').toLowerCase();
  return `${prefix}-${compactStamp}-${slugifySummary(report.summary)}`;
}

function collectAllowlistedWorkingFiles(root, allow, relative = '') {
  const results = [];
  for (const name of readdirSync(path.join(root, relative)).sort()) {
    const entry = relative ? `${relative}/${name}` : name;
    if (!isPortableReportableFile(root, allow, entry) && !allow(entry)) {
      const fullCheck = path.join(root, entry);
      if (existsSync(fullCheck) && lstatSync(fullCheck).isDirectory() && ['apps', 'packages', 'scripts', 'installer', 'tests', 'docs', 'skills'].includes(entry.split('/')[0])) {
        results.push(...collectAllowlistedWorkingFiles(root, allow, entry));
      }
      continue;
    }
    const full = path.join(root, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) results.push(...collectAllowlistedWorkingFiles(root, allow, entry));
    else if (stat.isFile() && isPortableReportableFile(root, allow, entry)) results.push(entry);
  }
  return results;
}

/**
 * Stage sanitized report + portable source edits in an isolated temporary Git
 * directory and push to a dedicated non-main branch without touching the user's
 * checkout or current branch. Supports both Git clones and Release ZIP installs.
 */
export function pushReportBranch({
  root,
  reportDir,
  report,
  markdown,
  patchText = '',
  target,
  branchName,
  createPr = false,
  forkOnDeny = true,
  keepGitAuthor = false,
  home = os.homedir(),
  env = process.env,
  execRunner = defaultExecRunner,
  gitBinary = locateGitBinary(root, env),
}) {
  if (!target?.pushUrl) throw new Error('Branch push requires a target remote URL or --repo <owner>/<repo>.');
  const privatePatterns = loadPrivatePatterns(root);
  const context = { root, home, privatePatterns };
  const allow = releasePolicy(root);
  const stageDir = path.join(reportDir, `git-stage-${randomUUID().slice(0, 8)}`);
  mkdirSync(stageDir, { recursive: true });

  const gitStage = (...args) => execRunner(gitBinary, ['-C', stageDir, '-c', 'core.quotepath=false', ...args], { env });
  try {
    const init = gitStage('init', '-q');
    if (init.error || init.status !== 0) {
      throw new Error(`Git is unavailable (${init.error?.message || init.stderr || init.status})`);
    }
    gitStage('config', 'core.autocrlf', 'false');

    let author = ANONYMOUS_GIT_AUTHOR;
    if (keepGitAuthor && existsSync(path.join(root, '.git'))) {
      const nameOut = execRunner(gitBinary, ['-C', root, 'config', '--get', 'user.name'], { env });
      const emailOut = execRunner(gitBinary, ['-C', root, 'config', '--get', 'user.email'], { env });
      if (nameOut.status === 0 && emailOut.status === 0 && nameOut.stdout.trim() && emailOut.stdout.trim()) {
        author = { name: nameOut.stdout.trim(), email: emailOut.stdout.trim() };
      }
    }
    gitStage('config', 'user.name', author.name);
    gitStage('config', 'user.email', author.email);

    let hasUpstreamBase = false;
    const fetchedRemote = gitStage('fetch', '-q', '--depth=1', target.pushUrl, 'main');
    if (fetchedRemote.status === 0) {
      hasUpstreamBase = gitStage('checkout', '-q', '-B', 'base-main', 'FETCH_HEAD').status === 0;
    } else if (existsSync(path.join(root, '.git'))) {
      const fetchedLocal = gitStage('fetch', '-q', '--depth=1', root, 'HEAD');
      if (fetchedLocal.status === 0) {
        hasUpstreamBase = gitStage('checkout', '-q', '-B', 'base-main', 'FETCH_HEAD').status === 0;
      }
    }

    // In a ZIP installation without .git, if we fetched upstream main, detect any
    // local source edits that were made to fix the user's issue.
    let filesToOverlay = report.changedFiles;
    if (!existsSync(path.join(root, '.git')) && hasUpstreamBase && filesToOverlay.length === 0) {
      const localPortable = collectAllowlistedWorkingFiles(root, allow);
      const discovered = [];
      for (const rel of localPortable) {
        if (rel === 'package.json') continue;
        const localBytes = readFileSync(path.join(root, rel));
        const stagedPath = path.join(stageDir, rel);
        if (!existsSync(stagedPath)) {
          discovered.push({ path: rel, status: 'A' });
        } else if (!localBytes.equals(readFileSync(stagedPath))) {
          discovered.push({ path: rel, status: 'M' });
        }
      }
      filesToOverlay = discovered;
    }

    const resolvedBranch = normalizeReportBranchName(branchName, {
      report,
      hasCodeFix: filesToOverlay.length > 0 || Boolean(patchText.trim()),
    });
    if (hasUpstreamBase) {
      const switched = gitStage('checkout', '-q', '-b', resolvedBranch);
      if (switched.status !== 0) throw new Error(`Failed to create branch ${resolvedBranch}: ${switched.stderr}`);
    } else {
      const orphan = gitStage('checkout', '-q', '--orphan', resolvedBranch);
      if (orphan.status !== 0) throw new Error(`Failed to create orphan branch ${resolvedBranch}: ${orphan.stderr}`);
    }

    for (const item of filesToOverlay) {
      if (!isPortableReportableFile(root, allow, item.path)) continue;
      const sourceFile = path.join(root, item.path);
      const destinationFile = path.join(stageDir, item.path);
      if (item.status === 'D' || !existsSync(sourceFile)) {
        rmSync(destinationFile, { force: true });
        continue;
      }
      const rawBytes = readFileSync(sourceFile);
      if (!rawBytes.subarray(0, 8000).includes(0)) {
        assertReportSafe(rawBytes.toString('utf8'), { label: item.path, privatePatterns });
      }
      mkdirSync(path.dirname(destinationFile), { recursive: true });
      copyFileSync(sourceFile, destinationFile);
    }

    // Refresh patchText when ZIP comparison discovered changed source files.
    let effectivePatch = patchText;
    if (!effectivePatch && hasUpstreamBase && filesToOverlay.length > 0) {
      gitStage('add', '-A');
      const zipDiff = gitStage('diff', '--cached');
      if (zipDiff.status === 0 && zipDiff.stdout?.trim()) {
        effectivePatch = sanitizeReportText(zipDiff.stdout, context);
        assertReportSafe(effectivePatch, { label: 'fix.patch', privatePatterns });
        writeFileSync(path.join(reportDir, 'fix.patch'), effectivePatch, { mode: 0o600 });
      }
    }

    const repoReportFolder = path.join(stageDir, 'reports', report.reportId);
    mkdirSync(repoReportFolder, { recursive: true });
    const finalMarkdown = effectivePatch && !markdown.includes('## Proposed Source Patch')
      ? renderReportMarkdown({ ...report, changedFiles: filesToOverlay }, effectivePatch)
      : markdown;
    assertReportSafe(finalMarkdown, { label: 'reports/report.md', privatePatterns });
    const finalReportJson = `${JSON.stringify({ ...report, changedFiles: filesToOverlay }, null, 2)}\n`;
    assertReportSafe(finalReportJson, { label: 'reports/report.json', privatePatterns });

    writeFileSync(path.join(repoReportFolder, 'report.md'), finalMarkdown, 'utf8');
    writeFileSync(path.join(repoReportFolder, 'report.json'), finalReportJson, 'utf8');
    if (effectivePatch) writeFileSync(path.join(repoReportFolder, 'fix.patch'), effectivePatch, 'utf8');

    gitStage('update-index', '--really-refresh');
    gitStage('add', '-A');
    const stagedDiff = gitStage('diff', '--cached');
    if (stagedDiff.status !== 0) throw new Error(`Could not inspect staged diff: ${stagedDiff.stderr}`);
    assertReportSafe(stagedDiff.stdout, { label: 'staged commit diff', privatePatterns });

    const commitSubject = filesToOverlay.length > 0
      ? `fix(report): ${report.summary}`.slice(0, 120)
      : `chore(report): ${report.summary}`.slice(0, 120);
    const commitMessageFile = path.join(reportDir, 'commit-message.txt');
    writeFileSync(commitMessageFile, `${commitSubject}\n\nReport-Id: ${report.reportId}\nPhase: ${report.phase}\nVerification: ${report.resolution.verification}\n`, 'utf8');
    const committed = gitStage('commit', '-q', '-F', commitMessageFile);
    rmSync(commitMessageFile, { force: true });
    if (committed.status !== 0) {
      throw new Error(`Commit failed: ${committed.stderr || committed.stdout}`);
    }
    const commitSha = gitStage('rev-parse', 'HEAD').stdout.trim();

    const directPush = gitStage('push', '-q', target.pushUrl, `HEAD:refs/heads/${resolvedBranch}`);
    if (directPush.status === 0) {
      let prUrl = null;
      if (createPr && target.slug) {
        const pr = execRunner('gh', ['pr', 'create', '--repo', target.slug, '--head', resolvedBranch, '--base', 'main', '--title', commitSubject, '--body-file', path.join(reportDir, 'report.md')], { env });
        if (pr.status === 0) prUrl = (pr.stdout ?? '').trim().split(/\r?\n/).find(line => line.startsWith('https://')) ?? null;
      }
      const compareUrl = target.slug ? `https://github.com/${target.slug}/compare/main...${encodeURIComponent(resolvedBranch)}?expand=1` : null;
      const result = {
        status: 'PUSHED_BRANCH',
        method: 'direct-push',
        repo: target.slug ?? sanitizeReportText(target.pushUrl, context),
        branch: resolvedBranch,
        commit: commitSha,
        changedFiles: filesToOverlay.length,
        compareUrl,
        prUrl,
        reportId: report.reportId,
        reportDir,
      };
      writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
      return result;
    }

    const pushError = (directPush.stderr || directPush.stdout || `exit ${directPush.status}`).trim();
    if (forkOnDeny && target.slug) {
      const viewer = execRunner('gh', ['api', 'user', '--jq', '.login'], { env });
      const fork = viewer.status === 0 ? execRunner('gh', ['repo', 'fork', target.slug, '--clone=false'], { env }) : { status: 1 };
      const login = (viewer.stdout ?? '').trim();
      if (viewer.status === 0 && fork.status === 0 && login) {
        const forkSlug = `${login}/${target.repo}`;
        const forkUrl = `https://github.com/${forkSlug}.git`;
        const forkPush = gitStage('push', '-q', forkUrl, `HEAD:refs/heads/${resolvedBranch}`);
        if (forkPush.status === 0) {
          const headSpec = `${login}:${resolvedBranch}`;
          let prUrl = null;
          if (createPr) {
            const pr = execRunner('gh', ['pr', 'create', '--repo', target.slug, '--head', headSpec, '--base', 'main', '--title', commitSubject, '--body-file', path.join(reportDir, 'report.md')], { env });
            if (pr.status === 0) prUrl = (pr.stdout ?? '').trim().split(/\r?\n/).find(line => line.startsWith('https://')) ?? null;
          }
          const result = {
            status: 'PUSHED_FORK_BRANCH',
            method: 'gh-fork-push',
            repo: target.slug,
            forkRepo: forkSlug,
            branch: resolvedBranch,
            commit: commitSha,
            changedFiles: filesToOverlay.length,
            compareUrl: `https://github.com/${target.slug}/compare/main...${encodeURIComponent(headSpec)}?expand=1`,
            prUrl,
            reportId: report.reportId,
            reportDir,
          };
          writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
          return result;
        }
      }
    }

    // Save portable git bundle locally so nothing is lost even without push permissions.
    const bundlePath = path.join(reportDir, 'report.bundle');
    gitStage('bundle', 'create', bundlePath, resolvedBranch);
    const failed = {
      status: 'PUSH_FAILED_BUNDLE_SAVED',
      repo: target.slug ?? sanitizeReportText(target.pushUrl, context),
      branch: resolvedBranch,
      commit: commitSha,
      bundlePath,
      error: sanitizeReportText(pushError, context).slice(0, 500),
      reportId: report.reportId,
      reportDir,
    };
    writeFileSync(path.join(reportDir, 'submission.json'), `${JSON.stringify(failed, null, 2)}\n`, { mode: 0o600 });
    return failed;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function loadExistingReport(root, reportId) {
  const reportsRoot = path.join(root, 'artifacts/error-reports');
  const resolvedId = reportId === 'latest'
    ? readJsonSafe(path.join(reportsRoot, 'latest.json'))?.reportId
    : reportId;
  if (!resolvedId || !/^[A-Za-z0-9._-]+$/.test(resolvedId)) {
    throw new Error(`Invalid or missing report ID: ${reportId}`);
  }
  const reportDir = path.join(reportsRoot, resolvedId);
  const report = readJsonSafe(path.join(reportDir, 'report.json'));
  if (!report) throw new Error(`Error report not found: ${reportDir}`);
  const markdown = readFileSync(path.join(reportDir, 'report.md'), 'utf8');
  const patchFile = path.join(reportDir, 'fix.patch');
  const patchText = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : '';
  return { reportId: resolvedId, reportDir, report, markdown, patchText };
}

export function parseCliArgs(argv) {
  const options = {
    mode: undefined,
    verification: 'UNVERIFIED',
    createPr: false,
    forkOnDeny: true,
    keepGitAuthor: false,
    dryRun: false,
    help: false,
  };
  const valueFlags = {
    '--mode': 'mode',
    '--phase': 'phase',
    '--summary': 'summary',
    '--error': 'error',
    '--tool': 'tool',
    '--operation-id': 'operationId',
    '--root-cause': 'rootCause',
    '--fix-summary': 'fixSummary',
    '--verification': 'verification',
    '--repo': 'repo',
    '--remote-url': 'remoteUrl',
    '--branch': 'branchName',
    '--report-id': 'reportId',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!options.mode && ['collect', 'issue', 'branch', 'auto'].includes(token)) {
      options.mode = token;
    } else if (valueFlags[token]) {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${token}`);
      options[valueFlags[token]] = next;
    } else if (token === '--create-pr') options.createPr = true;
    else if (token === '--no-fork') options.forkOnDeny = false;
    else if (token === '--keep-git-author') options.keepGitAuthor = true;
    else if (token === '--dry-run' || token === '--collect-only') options.dryRun = true;
    else if (token === '--help' || token === '-h') options.help = true;
    else throw new Error(`Unknown option: ${token}`);
  }
  options.mode ??= options.dryRun ? 'collect' : 'auto';
  if (!['collect', 'issue', 'branch', 'auto'].includes(options.mode)) {
    throw new Error(`--mode must be collect, issue, branch, or auto (got ${options.mode})`);
  }
  return options;
}

export async function runErrorReport({
  root,
  options,
  env = process.env,
  execRunner = defaultExecRunner,
  httpsRequest = defaultHttpsJsonRequest,
}) {
  const collected = options.reportId
    ? loadExistingReport(root, options.reportId)
    : collectErrorReport({
        root,
        phase: options.phase,
        summary: options.summary,
        error: options.error,
        tool: options.tool,
        operationId: options.operationId,
        rootCause: options.rootCause,
        fixSummary: options.fixSummary,
        verification: options.verification,
        execRunner,
      });

  if (options.dryRun || options.mode === 'collect') {
    return {
      status: 'COLLECTED',
      reportId: collected.reportId,
      reportDir: collected.reportDir,
      hasPatch: Boolean(collected.patchText),
      changedFiles: collected.report.changedFiles.length,
    };
  }

  const target = resolveReportTarget({
    root,
    repo: options.repo,
    remoteUrl: options.remoteUrl,
    env,
    execRunner,
  });

  if (options.mode === 'issue') {
    return submitGitHubIssue({ ...collected, target, env, execRunner, httpsRequest });
  }
  if (options.mode === 'branch') {
    return pushReportBranch({
      root,
      ...collected,
      target,
      branchName: options.branchName,
      createPr: options.createPr,
      forkOnDeny: options.forkOnDeny,
      keepGitAuthor: options.keepGitAuthor,
      env,
      execRunner,
    });
  }

  // auto mode: prefer branch push when local source fixes exist (or non-GitHub git remote),
  // otherwise prefer GitHub issue and fall back cleanly.
  const hasCodeFix = collected.report.changedFiles.length > 0 || Boolean(collected.patchText);
  if (hasCodeFix || !target.slug) {
    const branchResult = pushReportBranch({
      root,
      ...collected,
      target,
      branchName: options.branchName,
      createPr: options.createPr,
      forkOnDeny: options.forkOnDeny,
      keepGitAuthor: options.keepGitAuthor,
      env,
      execRunner,
    });
    if (branchResult.status === 'PUSHED_BRANCH' || branchResult.status === 'PUSHED_FORK_BRANCH' || !target.slug) {
      return branchResult;
    }
    const issueFallback = await submitGitHubIssue({ ...collected, target, env, execRunner, httpsRequest });
    return { ...issueFallback, branchAttempt: branchResult };
  }

  const issueResult = await submitGitHubIssue({ ...collected, target, env, execRunner, httpsRequest });
  if (issueResult.status === 'REPORTED_ISSUE') return issueResult;
  const branchFallback = pushReportBranch({
    root,
    ...collected,
    target,
    branchName: options.branchName,
    createPr: options.createPr,
    forkOnDeny: options.forkOnDeny,
    keepGitAuthor: options.keepGitAuthor,
    env,
    execRunner,
  });
  if (branchFallback.status === 'PUSHED_BRANCH' || branchFallback.status === 'PUSHED_FORK_BRANCH') {
    return branchFallback;
  }
  return { ...issueResult, branchAttempt: branchFallback };
}

const HELP_TEXT = [
  'Usage: node installer/error-report.mjs [collect|issue|branch|auto] [options]',
  '',
  'Modes:',
  '  collect   Save sanitized report.md, report.json, and fix.patch locally only',
  '  issue     Report sanitized diagnostics (+ patch) to GitHub Issues',
  '  branch    Commit sanitized report + portable code fixes to a new branch and push',
  '  auto      Push a fix branch if code changed (else open a GitHub Issue), with fallback',
  '',
  'Options:',
  '  --phase <setup|connect|runtime|mcp-tool|uxp-panel|helper|build|other>',
  '  --summary "<short title>"         --error "<error text or code>"',
  '  --tool "<mcp_tool>"               --operation-id "<uuid>"',
  '  --root-cause "<diagnosis>"        --fix-summary "<local fix applied>"',
  '  --verification <PASS|PARTIAL|FAIL|UNVERIFIED|UNSUPPORTED>',
  '  --repo <owner/repo>               --remote-url <git url>',
  '  --branch <fix/error-...>          --report-id <id|latest>',
  '  --create-pr   --no-fork   --keep-git-author   --dry-run',
].join('\n');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  Promise.resolve()
    .then(async () => {
      const parsed = parseCliArgs(process.argv.slice(2));
      if (parsed.help) {
        console.log(HELP_TEXT);
        return;
      }
      const output = await runErrorReport({ root, options: parsed });
      console.log(JSON.stringify(output, null, 2));
      if (output.status === 'PUSH_FAILED_BUNDLE_SAVED') process.exitCode = 1;
    })
    .catch(err => {
      console.error(`error-report: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
