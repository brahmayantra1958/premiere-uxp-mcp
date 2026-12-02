import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertReportSafe,
  collectErrorReport,
  locateGitBinary,
  normalizeReportBranchName,
  parseGitHubRepoSlug,
  pushReportBranch,
  runErrorReport,
  sanitizeReportText,
  submitGitHubIssue,
} from '../../installer/error-report.mjs';

const repoRoot = path.resolve('.');
const gitBinary = locateGitBinary(repoRoot);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync(gitBinary, ['-C', cwd, '-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function seedMinimalInstallation(dir: string) {
  mkdirSync(path.join(dir, 'apps/mcp-server'), { recursive: true });
  mkdirSync(path.join(dir, 'apps/uxp-plugin'), { recursive: true });
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  mkdirSync(path.join(dir, 'installer'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'premiere-uxp-mcp', version: '0.3.19' }, null, 2));
  writeFileSync(path.join(dir, 'apps/mcp-server/package.json'), JSON.stringify({ name: '@premiere-uxp/mcp-server', version: '0.2.16' }, null, 2));
  writeFileSync(path.join(dir, 'apps/uxp-plugin/package.json'), JSON.stringify({ name: '@premiere-uxp/uxp-plugin', version: '0.16.10' }, null, 2));
  writeFileSync(path.join(dir, 'skills/bundle.json'), JSON.stringify({ schemaVersion: 1, version: '1.0.13', contractVersion: '1.0.0', skills: [], documents: [], resources: [] }, null, 2));
  writeFileSync(path.join(dir, 'installer/connect.mjs'), 'export const example = 1;\n');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('error report privacy redaction and safety checks', () => {
  it('redacts workstation paths, creative media paths, secrets, emails, and URL credentials', () => {
    const fakeRoot = 'C:\\Users\\alice\\Tools\\premiere-uxp-mcp';
    const fakeHome = 'C:\\Users\\alice';
    const fakeGhToken = `${'ghp_'}${'1234567890abcdefghijklmnopqrstuvwx'}`;
    const raw = [
      `Root file: ${fakeRoot}\\apps\\mcp-server\\dist\\index.js`,
      'Other user: C:\\Users\\bob\\Desktop\\notes.txt and /Users/charlie/Library/Logs/uxp.log',
      'Project: D:\\ClientCut\\Episode07_Final.prproj and \\\\media-box\\footage\\camA.mov',
      `Token: ${fakeGhToken} and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9`,
      'JSON secret: {"controlToken":"super-secret-value","ok":false}',
      `Origin: https://alice-login${'@'}github.com/brahmayantra1958/premiere-uxp-mcp.git`,
      'Contact: alice.editor@example.org vs noreply@github.com',
    ].join('\n');

    const sanitized = sanitizeReportText(raw, {
      root: fakeRoot,
      home: fakeHome,
      privatePatterns: { block: [/Episode07/gi], allow: [] },
    });

    expect(sanitized).toContain('<INSTALLATION_ROOT>\\apps\\mcp-server\\dist\\index.js');
    expect(sanitized).not.toContain('alice');
    expect(sanitized).not.toContain('bob');
    expect(sanitized).not.toContain('charlie');
    expect(sanitized).not.toContain('Episode07');
    expect(sanitized).not.toContain('media-box');
    expect(sanitized).not.toContain('ghp_');
    expect(sanitized).not.toContain('super-secret-value');
    expect(sanitized).toContain('https://github.com/brahmayantra1958/premiere-uxp-mcp.git');
    expect(sanitized).toContain('<EMAIL>');
    expect(sanitized).toContain('noreply@github.com');

    expect(() => assertReportSafe(sanitized)).not.toThrow();
    expect(() => assertReportSafe('Path C:\\Users\\alice\\file.txt')).toThrow('workstation-path');
    expect(() => assertReportSafe(`Token ${fakeGhToken}`)).toThrow('secret');
    expect(() => assertReportSafe(`https://alice${'@'}github.com/owner/repo.git`)).toThrow('url-credential');
  });

  it('parses GitHub slugs from shorthand, HTTPS with credentials, and SSH URLs', () => {
    expect(parseGitHubRepoSlug('brahmayantra1958/premiere-uxp-mcp')?.slug).toBe('brahmayantra1958/premiere-uxp-mcp');
    expect(parseGitHubRepoSlug(`https://token${'@'}github.com/example/repo.git`)?.httpsUrl).toBe('https://github.com/example/repo.git');
    expect(parseGitHubRepoSlug('git@github.com:example/repo.git')?.slug).toBe('example/repo');
    expect(parseGitHubRepoSlug('C:\\local\\bare.git')).toBeNull();
  });
});

describe('error report collection, GitHub issue submission, and isolated branch push', () => {
  it('collects sanitized receipts, audit failures, and portable source patches while excluding artifacts', () => {
    const work = makeTempDir('premiere-report-collect-');
    seedMinimalInstallation(work);
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.name', 'Test User');
    git(work, 'config', 'user.email', 'test@example.org');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'initial');

    // Simulate a local bug fix applied for the user plus private runtime artifacts.
    writeFileSync(path.join(work, 'installer/connect.mjs'), 'export const example = 2;\n');
    mkdirSync(path.join(work, 'artifacts/runtime'), { recursive: true });
    mkdirSync(path.join(work, 'artifacts/audit'), { recursive: true });
    writeFileSync(path.join(work, 'artifacts/runtime/runtime-daemon-state.json'), JSON.stringify({
      processId: 4321,
      controlToken: 'secret-runtime-token-9999',
      startedAt: '2026-11-27T07:00:00.000Z',
    }));
    writeFileSync(path.join(work, 'artifacts/audit/operations.jsonl'), `${JSON.stringify({
      kind: 'mutation',
      request: { id: 'op-123', command: 'place_clips' },
      receipt: { status: 'fail', error: 'Clip failed on C:\\Users\\editor\\Projects\\Show.prproj', completedAt: '2026-11-27T07:05:00.000Z' },
    })}\n`);

    const collected = collectErrorReport({
      root: work,
      rootCause: 'Connection timeout was too short',
      fixSummary: 'Updated installer/connect.mjs locally and verified connection',
      verification: 'PASS',
    });

    expect(collected.report.phase).toBe('mcp-tool');
    expect(collected.report.failure.tool).toBe('place_clips');
    expect(collected.report.failure.operationId).toBe('op-123');
    expect(collected.report.changedFiles).toEqual([{ path: 'installer/connect.mjs', status: 'M' }]);
    expect(collected.patchText).toContain('diff --git a/installer/connect.mjs b/installer/connect.mjs');
    expect(collected.markdown).not.toContain('secret-runtime-token-9999');
    expect(collected.markdown).not.toContain('Show.prproj');
    expect(existsSync(path.join(collected.reportDir, 'fix.patch'))).toBe(true);
  });

  it('submits GitHub Issues via API when gh CLI is unavailable and falls back to prefilled URL without token', async () => {
    const work = makeTempDir('premiere-report-issue-');
    seedMinimalInstallation(work);
    const collected = collectErrorReport({
      root: work,
      phase: 'connect',
      summary: 'Panel version mismatch after update',
      error: 'Loaded panel version/mode does not match this installation',
      includeWorkspaceDiff: false,
    });
    const target = { slug: 'brahmayantra1958/premiere-uxp-mcp', owner: 'brahmayantra1958', repo: 'premiere-uxp-mcp' };
    const noGhRunner = () => ({ status: 1, stdout: '', stderr: 'gh not logged in' }) as any;

    const apiCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const viaApi = await submitGitHubIssue({
      ...collected,
      target,
      env: { GH_TOKEN: 'test-token-value' },
      execRunner: noGhRunner,
      httpsRequest: async (url: string, req: any) => {
        apiCalls.push({ url, headers: req.headers });
        return { statusCode: 201, text: '{}', json: { html_url: 'https://github.com/brahmayantra1958/premiere-uxp-mcp/issues/42', number: 42 } };
      },
    });
    expect(viaApi).toMatchObject({ status: 'REPORTED_ISSUE', method: 'github-api', issueNumber: 42 });
    expect(apiCalls[0]?.url).toBe('https://api.github.com/repos/brahmayantra1958/premiere-uxp-mcp/issues');

    const fallback = await submitGitHubIssue({
      ...collected,
      target,
      env: {},
      execRunner: noGhRunner,
    });
    expect(fallback.status).toBe('MANUAL_ISSUE_URL_READY');
    expect(fallback.browserIssueUrl).toContain('https://github.com/brahmayantra1958/premiere-uxp-mcp/issues/new?');
  });

  it('pushes an isolated fix branch from both a Git clone and a Release ZIP folder without touching user main', async () => {
    const remoteBare = makeTempDir('premiere-bare-origin-');
    git(remoteBare, 'init', '--bare', '-q');

    // Create upstream main in bare remote.
    const seedClone = makeTempDir('premiere-seed-clone-');
    seedMinimalInstallation(seedClone);
    git(seedClone, 'init', '-q', '-b', 'main');
    git(seedClone, 'config', 'user.name', 'Maintainer');
    git(seedClone, 'config', 'user.email', 'noreply@github.com');
    git(seedClone, 'add', '-A');
    git(seedClone, 'commit', '-q', '-m', 'Release 0.3.19');
    git(seedClone, 'push', '-q', remoteBare, 'HEAD:refs/heads/main');

    // 1) User with a Git clone patches installer/connect.mjs locally (uncommitted on main).
    writeFileSync(path.join(seedClone, 'installer/connect.mjs'), 'export const example = 99;\n');
    const cloneOutcome = await runErrorReport({
      root: seedClone,
      options: {
        mode: 'branch',
        phase: 'connect',
        summary: 'Fix pairing timeout handling',
        error: 'Connection verification timed out',
        rootCause: 'Pairing timeout needed guard',
        fixSummary: 'Patched installer/connect.mjs',
        verification: 'PASS',
        remoteUrl: remoteBare,
      },
    });
    expect(cloneOutcome.status).toBe('PUSHED_BRANCH');
    expect(cloneOutcome.branch).toMatch(/^fix\/error-/);
    // User's checkout stayed on main with uncommitted edit intact and no reports/ folder polluting it.
    expect(git(seedClone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(existsSync(path.join(seedClone, 'reports'))).toBe(false);
    // Remote branch has both the code fix and the report, authored anonymously.
    expect(git(remoteBare, 'show', `${cloneOutcome.branch}:installer/connect.mjs`)).toBe('export const example = 99;');
    expect(git(remoteBare, 'log', '-1', '--format=%ae', cloneOutcome.branch)).toBe('noreply@github.com');

    // 2) User who extracted from a Release ZIP (no .git directory!) edits installer/connect.mjs.
    const zipInstall = makeTempDir('premiere-zip-install-');
    seedMinimalInstallation(zipInstall);
    expect(existsSync(path.join(zipInstall, '.git'))).toBe(false);
    writeFileSync(path.join(zipInstall, 'installer/connect.mjs'), 'export const example = 777;\n');

    const zipCollected = collectErrorReport({
      root: zipInstall,
      phase: 'setup',
      summary: 'ZIP user patched connect script',
      error: 'Connect script error',
      verification: 'PASS',
    });
    const zipPush = pushReportBranch({
      root: zipInstall,
      ...zipCollected,
      target: { slug: null, owner: null, repo: null, pushUrl: remoteBare, httpsUrl: null },
      branchName: 'fix/zip-user-patch',
    });
    expect(zipPush.status).toBe('PUSHED_BRANCH');
    expect(git(remoteBare, 'show', 'fix/zip-user-patch:installer/connect.mjs')).toBe('export const example = 777;');
    expect(git(remoteBare, 'show', `fix/zip-user-patch:reports/${zipCollected.reportId}/report.md`)).toContain('Proposed Source Patch');

    expect(() => normalizeReportBranchName('main', { report: zipCollected.report, hasCodeFix: true })).toThrow('protected branch');
  });
});
