import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const AGENT_APP_IDS = ['codex', 'claude', 'gemini'];

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const iconCache = new Map();
let detectionCache = { expiresAt: 0, key: '', value: null };

function defaultExecRunner(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

function pngDimensions(buf) {
  if (!isPngBuffer(buf)) return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function toPngDataUrl(buf) {
  if (!isPngBuffer(buf)) return null;
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function scoreIconWidth(width) {
  if (!width || width <= 0) return 0;
  // Prefer crisp 48px-256px icons for 22px-28px @2x/@3x rendering without huge payloads.
  if (width >= 48 && width <= 128) return 1000 - Math.abs(width - 64);
  if (width > 128 && width <= 256) return 850 - Math.abs(width - 128);
  if (width >= 32 && width < 48) return 600 + width;
  if (width > 256 && width <= 512) return 500;
  return 200 + Math.min(width, 200);
}

/**
 * Pure-Node `.ico` parser: extracts the best embedded PNG frame (if present).
 */
export function extractPngFromIcoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || (type !== 1 && type !== 2) || count < 1 || count > 128) return null;
  if (buf.length < 6 + count * 16) return null;

  let best = null;
  let bestScore = -1;
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const rawW = buf.readUInt8(entryOffset);
    const width = rawW === 0 ? 256 : rawW;
    const size = buf.readUInt32LE(entryOffset + 8);
    const offset = buf.readUInt32LE(entryOffset + 12);
    if (size < 24 || size > 1024 * 1024 || offset + size > buf.length) continue;
    const slice = buf.subarray(offset, offset + size);
    if (!isPngBuffer(slice)) continue;
    const dims = pngDimensions(slice);
    const score = scoreIconWidth(dims?.width ?? width);
    if (score > bestScore) {
      bestScore = score;
      best = Buffer.from(slice);
    }
  }
  return best;
}

export function extractPngFromIcoFile(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 22 || stat.size > 8 * 1024 * 1024) return null;
    return extractPngFromIcoBuffer(readFileSync(filePath));
  } catch {
    return null;
  }
}

/**
 * Pure-Node macOS `.icns` parser: extracts embedded PNG chunks (`ic11`, `ic12`, `ic07`, `ic08`, `ic09`).
 */
export function extractPngFromIcnsBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.toString('ascii', 0, 4) !== 'icns') return null;
  const totalLen = Math.min(buf.length, buf.readUInt32BE(4));
  let offset = 8;
  let best = null;
  let bestScore = -1;

  while (offset + 8 <= totalLen) {
    const chunkLen = buf.readUInt32BE(offset + 4);
    if (chunkLen < 8 || offset + chunkLen > totalLen) break;
    const payload = buf.subarray(offset + 8, offset + chunkLen);
    if (isPngBuffer(payload) && payload.length <= 1024 * 1024) {
      const dims = pngDimensions(payload);
      const score = scoreIconWidth(dims?.width ?? 128);
      if (score > bestScore) {
        bestScore = score;
        best = Buffer.from(payload);
      }
    }
    offset += chunkLen;
  }
  return best;
}

export function extractPngFromIcnsFile(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 16 || stat.size > 16 * 1024 * 1024) return null;
    return extractPngFromIcnsBuffer(readFileSync(filePath));
  } catch {
    return null;
  }
}

function readSlice(fd, fileSize, position, length) {
  if (position < 0 || length <= 0 || position + length > fileSize) return null;
  const out = Buffer.allocUnsafe(length);
  const bytesRead = readSync(fd, out, 0, length, position);
  return bytesRead === length ? out : null;
}

/**
 * Pure-Node Windows PE (`.exe` / `.dll`) resource reader: walks `RT_ICON` (type 3)
 * entries using `readSync` slices without loading large binaries into memory.
 */
export function extractPngFromPeFile(filePath) {
  let fd = null;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 128) return null;
    const fileSize = stat.size;
    fd = openSync(filePath, 'r');

    const dos = readSlice(fd, fileSize, 0, 64);
    if (!dos || dos.readUInt16LE(0) !== 0x5a4d) return null;
    const peOffset = dos.readUInt32LE(0x3c);

    const peHdr = readSlice(fd, fileSize, peOffset, 264);
    if (!peHdr || peHdr.readUInt32LE(0) !== 0x00004550) return null;
    const sectionCount = peHdr.readUInt16LE(6);
    const optHeaderSize = peHdr.readUInt16LE(20);
    if (sectionCount < 1 || sectionCount > 96 || optHeaderSize < 96) return null;

    const magic = peHdr.readUInt16LE(24);
    const dataDirOffset = magic === 0x20b ? 24 + 112 : magic === 0x10b ? 24 + 96 : -1;
    if (dataDirOffset < 0 || dataDirOffset + 24 > peHdr.length) return null;

    // DataDirectory[2] = Resource Table
    const rsrcRva = peHdr.readUInt32LE(dataDirOffset + 16);
    const rsrcSize = peHdr.readUInt32LE(dataDirOffset + 20);
    if (rsrcRva === 0 || rsrcSize < 16) return null;

    const secTablePos = peOffset + 24 + optHeaderSize;
    const secTable = readSlice(fd, fileSize, secTablePos, sectionCount * 40);
    if (!secTable) return null;

    const sections = [];
    for (let i = 0; i < sectionCount; i += 1) {
      const base = i * 40;
      sections.push({
        virtualSize: secTable.readUInt32LE(base + 8),
        virtualAddress: secTable.readUInt32LE(base + 12),
        rawSize: secTable.readUInt32LE(base + 16),
        rawPtr: secTable.readUInt32LE(base + 20),
      });
    }

    const rvaToOffset = rva => {
      for (const s of sections) {
        const span = Math.max(s.virtualSize, s.rawSize);
        if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
          return s.rawPtr + (rva - s.virtualAddress);
        }
      }
      return -1;
    };

    const rsrcBase = rvaToOffset(rsrcRva);
    if (rsrcBase < 0) return null;

    const readResDir = relOffset => {
      const hdr = readSlice(fd, fileSize, rsrcBase + relOffset, 16);
      if (!hdr) return [];
      const named = hdr.readUInt16LE(12);
      const idCount = hdr.readUInt16LE(14);
      const total = Math.min(128, named + idCount);
      const entriesBuf = readSlice(fd, fileSize, rsrcBase + relOffset + 16, total * 8);
      if (!entriesBuf) return [];
      const entries = [];
      for (let i = 0; i < total; i += 1) {
        const nameOrId = entriesBuf.readUInt32LE(i * 8);
        const offsetToData = entriesBuf.readUInt32LE(i * 8 + 4);
        entries.push({
          isNamed: (nameOrId & 0x80000000) !== 0,
          id: nameOrId & 0x7fffffff,
          isDir: (offsetToData & 0x80000000) !== 0,
          offset: offsetToData & 0x7fffffff,
        });
      }
      return entries;
    };

    // Type 3 === RT_ICON
    const rootEntries = readResDir(0);
    const rtIconDir = rootEntries.find(e => !e.isNamed && e.id === 3 && e.isDir);
    if (!rtIconDir) return null;

    let best = null;
    let bestScore = -1;
    const iconIdEntries = readResDir(rtIconDir.offset);
    for (const iconEntry of iconIdEntries) {
      if (!iconEntry.isDir) continue;
      const langEntries = readResDir(iconEntry.offset);
      const firstLang = langEntries.find(l => !l.isDir);
      if (!firstLang) continue;
      const dataEntry = readSlice(fd, fileSize, rsrcBase + firstLang.offset, 16);
      if (!dataEntry) continue;
      const dataRva = dataEntry.readUInt32LE(0);
      const dataSize = dataEntry.readUInt32LE(4);
      if (dataSize < 24 || dataSize > 1024 * 1024) continue;
      const rawOffset = rvaToOffset(dataRva);
      if (rawOffset < 0) continue;
      const head = readSlice(fd, fileSize, rawOffset, 24);
      if (!head || !isPngBuffer(head)) continue;
      const dims = pngDimensions(head);
      const score = scoreIconWidth(dims?.width ?? 256);
      if (score > bestScore) {
        const full = readSlice(fd, fileSize, rawOffset, dataSize);
        if (full && isPngBuffer(full)) {
          bestScore = score;
          best = full;
        }
      }
    }
    return best;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Resolves the cleanest PNG logo inside a Windows MSIX / Appx package folder
 * by reading `AppxManifest.xml` and checking MRT unplated/scaled variants.
 */
export function resolveAppxLogoPng(packageDir) {
  try {
    const manifestFile = path.join(packageDir, 'AppxManifest.xml');
    if (!existsSync(manifestFile)) return null;
    const xml = readFileSync(manifestFile, 'utf8');
    const relPaths = [];
    for (const attr of ['Square44x44Logo', 'Square150x150Logo']) {
      const match = new RegExp(`${attr}\\s*=\\s*["']([^"']+)["']`, 'i').exec(xml);
      if (match?.[1]) relPaths.push(match[1].replace(/\\/g, '/'));
    }
    const logoTag = /<Logo>\s*([^<\s]+)\s*<\/Logo>/i.exec(xml);
    if (logoTag?.[1]) relPaths.push(logoTag[1].replace(/\\/g, '/'));

    for (const rel of relPaths) {
      const full = path.join(packageDir, rel);
      const dir = path.dirname(full);
      const ext = path.extname(full);
      const stem = path.basename(full, ext);
      if (existsSync(dir)) {
        const files = readdirSync(dir);
        const preferredSuffixes = [
          '.targetsize-64_altform-unplated',
          '.targetsize-48_altform-unplated',
          '.targetsize-96_altform-unplated',
          '.targetsize-256_altform-unplated',
          '.targetsize-64_altform-lightunplated',
          '.scale-200',
          '.scale-150',
          '.scale-125',
          '',
        ];
        for (const suffix of preferredSuffixes) {
          const candidateName = `${stem}${suffix}${ext}`;
          const hit = files.find(f => f.toLowerCase() === candidateName.toLowerCase());
          if (hit) {
            const hitPath = path.join(dir, hit);
            if (statSync(hitPath).isFile()) return hitPath;
          }
        }
      }
      if (existsSync(full) && statSync(full).isFile()) return full;
    }

    const fallback = path.join(packageDir, 'assets', 'icon.png');
    return existsSync(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

function resolveMacAppBundleIcon(appBundlePath, execRunner) {
  try {
    const plistPath = path.join(appBundlePath, 'Contents', 'Info.plist');
    const resDir = path.join(appBundlePath, 'Contents', 'Resources');
    if (!existsSync(resDir)) return null;

    const candidates = [];
    if (existsSync(plistPath)) {
      const plist = readFileSync(plistPath, 'utf8');
      const iconMatch = /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/i.exec(plist)
        || /<key>CFBundleIconName<\/key>\s*<string>([^<]+)<\/string>/i.exec(plist);
      if (iconMatch?.[1]) {
        const raw = iconMatch[1].trim();
        candidates.push(raw.endsWith('.icns') || raw.endsWith('.png') ? raw : `${raw}.icns`);
      }
    }
    for (const file of readdirSync(resDir)) {
      if (/\.(?:icns|png)$/i.test(file) && !candidates.includes(file)) candidates.push(file);
    }

    for (const rel of candidates) {
      const full = path.join(resDir, rel);
      if (!existsSync(full)) continue;
      if (/\.png$/i.test(full)) {
        const buf = readFileSync(full);
        if (isPngBuffer(buf)) return toPngDataUrl(buf);
      }
      if (/\.icns$/i.test(full)) {
        const parsed = extractPngFromIcnsFile(full);
        if (parsed) return toPngDataUrl(parsed);
        if (process.platform === 'darwin') {
          const outFile = path.join(os.tmpdir(), `premiere-mcp-icns-${process.pid}-${Date.now()}.png`);
          const sips = execRunner('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '64', full, '--out', outFile]);
          if (sips.status === 0 && existsSync(outFile)) {
            const png = readFileSync(outFile);
            return toPngDataUrl(png);
          }
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function extractWindowsAssociatedIconPng(filePath, execRunner) {
  try {
    const psScript = [
      'Add-Type -AssemblyName System.Drawing',
      '$p = $env:PREMIERE_ICON_TARGET',
      'if (-not (Test-Path -LiteralPath $p)) { exit 1 }',
      '$ico = [System.Drawing.Icon]::ExtractAssociatedIcon($p)',
      'if (-not $ico) { exit 1 }',
      '$ms = New-Object System.IO.MemoryStream',
      '$bmp = $ico.ToBitmap()',
      '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
      '[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
    ].join('; ');
    const res = execRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, PREMIERE_ICON_TARGET: filePath },
      timeout: 5_000,
    });
    if (res.status !== 0 || !res.stdout?.trim()) return null;
    const buf = Buffer.from(res.stdout.trim(), 'base64');
    return toPngDataUrl(buf);
  } catch {
    return null;
  }
}

/**
 * Extracts a `data:image/png;base64,...` icon from `.png`, `.ico`, `.icns`, `.exe`,
 * macOS `.app` bundle, or Windows MSIX package directory. Cached by path + mtime.
 */
export function extractIconDataUrl(targetPath, { platform = process.platform, execRunner = defaultExecRunner } = {}) {
  if (!targetPath) return null;
  const cleaned = String(targetPath).replace(/^"+|"+$/g, '').replace(/,\s*-?\d+\s*$/, '').trim();
  if (!cleaned || !existsSync(cleaned)) return null;

  const resolved = path.resolve(cleaned);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    return null;
  }
  const cacheKey = `${resolved}|${stat.mtimeMs}`;
  if (iconCache.has(cacheKey)) return iconCache.get(cacheKey);

  let dataUrl = null;
  if (stat.isDirectory()) {
    if (/\.app$/i.test(resolved)) {
      dataUrl = resolveMacAppBundleIcon(resolved, execRunner);
    } else {
      const appxPng = resolveAppxLogoPng(resolved);
      if (appxPng) {
        try { dataUrl = toPngDataUrl(readFileSync(appxPng)); } catch { dataUrl = null; }
      }
    }
  } else if (stat.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.png') {
      try { dataUrl = toPngDataUrl(readFileSync(resolved)); } catch { dataUrl = null; }
    } else if (ext === '.ico') {
      dataUrl = toPngDataUrl(extractPngFromIcoFile(resolved));
      if (!dataUrl && platform === 'win32') dataUrl = extractWindowsAssociatedIconPng(resolved, execRunner);
    } else if (ext === '.icns') {
      dataUrl = toPngDataUrl(extractPngFromIcnsFile(resolved));
    } else if (ext === '.exe' || ext === '.dll') {
      // Check sibling app.ico first (common in Squirrel/Electron layouts), then PE RT_ICON, then OS Shell icon.
      const siblingIco = path.join(path.dirname(resolved), 'app.ico');
      if (existsSync(siblingIco)) dataUrl = toPngDataUrl(extractPngFromIcoFile(siblingIco));
      if (!dataUrl) dataUrl = toPngDataUrl(extractPngFromPeFile(resolved));
      if (!dataUrl && platform === 'win32') dataUrl = extractWindowsAssociatedIconPng(resolved, execRunner);
    }
  }

  iconCache.set(cacheKey, dataUrl);
  return dataUrl;
}

function findSquirrelExe(baseDir, exeNames) {
  if (!baseDir || !existsSync(baseDir)) return [];
  const hits = [];
  for (const exe of exeNames) {
    const direct = path.join(baseDir, exe);
    if (existsSync(direct)) hits.push(direct);
  }
  try {
    const appDirs = readdirSync(baseDir)
      .filter(name => /^app-\d/i.test(name))
      .sort()
      .reverse();
    for (const sub of appDirs) {
      for (const exe of exeNames) {
        const candidate = path.join(baseDir, sub, exe);
        if (existsSync(candidate)) hits.push(candidate);
      }
    }
  } catch {
    /* ignore */
  }
  return hits;
}

function probeWindowsSystemCatalog(execRunner) {
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$out = @{ appx = @(); shortcuts = @(); registry = @() }
try {
  [Windows.Management.Deployment.PackageManager,Windows.Management.Deployment,ContentType=WindowsRuntime] | Out-Null
  $pm = New-Object Windows.Management.Deployment.PackageManager
  $pkgs = $pm.FindPackagesForUser('') | Where-Object { $_.Id.Name -match 'OpenAI|Codex|ChatGPT|Claude|Anthropic|Antigravity|Gemini' }
  foreach ($p in $pkgs) {
    $loc = $p.InstalledLocation.Path
    if ($loc) { $out.appx += @{ name = [string]$p.Id.Name; path = [string]$loc } }
  }
} catch {}
try {
  $roots = @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs")
  $wsh = New-Object -ComObject WScript.Shell
  foreach ($r in $roots) {
    if (Test-Path -LiteralPath $r) {
      Get-ChildItem -LiteralPath $r -Recurse -Filter *.lnk | Where-Object { $_.BaseName -match 'Codex|ChatGPT|Claude|Antigravity|Gemini' } | Select-Object -First 20 | ForEach-Object {
        $s = $wsh.CreateShortcut($_.FullName)
        $out.shortcuts += @{ name = [string]$_.BaseName; target = [string]$s.TargetPath; icon = [string]$s.IconLocation }
      }
    }
  }
} catch {}
try {
  $regPaths = @(
    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  )
  Get-ItemProperty $regPaths | Where-Object { $_.DisplayName -match 'Codex|ChatGPT|Claude|Antigravity|Gemini' } | Select-Object -First 20 | ForEach-Object {
    $out.registry += @{ name = [string]$_.DisplayName; icon = [string]$_.DisplayIcon; location = [string]$_.InstallLocation }
  }
} catch {}
$out | ConvertTo-Json -Depth 4 -Compress
`;
  try {
    const res = execRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 6_000 });
    if (res.status !== 0 || !res.stdout?.trim()) return { appx: [], shortcuts: [], registry: [] };
    const parsed = JSON.parse(res.stdout.trim());
    return {
      appx: Array.isArray(parsed?.appx) ? parsed.appx : [],
      shortcuts: Array.isArray(parsed?.shortcuts) ? parsed.shortcuts : [],
      registry: Array.isArray(parsed?.registry) ? parsed.registry : [],
    };
  } catch {
    return { appx: [], shortcuts: [], registry: [] };
  }
}

const APP_SPECS = {
  codex: {
    envVars: ['CODEX_APP_PATH'],
    winRelDirs: [
      ['Programs/Codex', ['Codex.exe']],
      ['Codex', ['Codex.exe']],
      ['Programs/ChatGPT', ['ChatGPT.exe']],
      ['ChatGPT', ['ChatGPT.exe']],
      ['OpenAI/Codex', ['Codex.exe']],
      ['OpenAI/ChatGPT', ['ChatGPT.exe']],
    ],
    appxPrimary: /^(?:OpenAI\.Codex|OpenAI\.ChatGPT)(?!.*Runtime)/i,
    appxFallback: /OpenAI\.(?:Codex|ChatGPT)/i,
    nameRegex: /\b(?:Codex|ChatGPT)\b/i,
    macBundles: ['Codex.app', 'ChatGPT.app'],
    macBundleIds: ['com.openai.codex', 'com.openai.chat'],
    cliNames: ['codex'],
  },
  claude: {
    envVars: ['CLAUDE_APP_PATH'],
    winRelDirs: [
      ['AnthropicClaude', ['claude.exe', 'Claude.exe']],
      ['Programs/Claude', ['Claude.exe', 'claude.exe']],
      ['Programs/claude', ['claude.exe', 'Claude.exe']],
      ['Claude', ['Claude.exe', 'claude.exe']],
    ],
    appxPrimary: /^(?:Claude|Anthropic\.Claude)/i,
    appxFallback: /Claude/i,
    nameRegex: /\bClaude\b/i,
    macBundles: ['Claude.app'],
    macBundleIds: ['com.anthropic.claudefordesktop'],
    cliNames: ['claude'],
  },
  gemini: {
    envVars: ['ANTIGRAVITY_APP_PATH', 'GEMINI_APP_PATH'],
    winRelDirs: [
      ['Programs/antigravity', ['Antigravity.exe']],
      ['Programs/Antigravity', ['Antigravity.exe']],
      ['antigravity', ['Antigravity.exe']],
      ['Antigravity', ['Antigravity.exe']],
      ['Google/Antigravity', ['Antigravity.exe']],
    ],
    appxPrimary: /^(?:Google\.Antigravity|Antigravity)/i,
    appxFallback: /Antigravity/i,
    nameRegex: /\b(?:Antigravity|Google\s+Antigravity)\b/i,
    macBundles: ['Antigravity.app'],
    macBundleIds: ['com.google.antigravity'],
    cliNames: ['agy', 'antigravity', 'gemini'],
  },
};

function findCliCandidate(spec, { platform, home, env, execRunner }) {
  const dirs = [];
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'));
  if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');

  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const cli of spec.cliNames) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cli}${ext}`);
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  const whichCmd = platform === 'win32' ? 'where.exe' : '/usr/bin/which';
  if (env.PATH) {
    for (const cli of spec.cliNames) {
      const found = execRunner(whichCmd, [cli], { env, timeout: 2_500 });
      if (found.status === 0 && found.stdout?.trim()) {
        const first = found.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (first && existsSync(first)) return first;
      }
    }
  }
  return null;
}

function collectCandidatesForApp(app, { platform, home, env, winCatalog, execRunner }) {
  const spec = APP_SPECS[app];
  if (!spec) return [];
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (appPath, source, iconTarget = appPath) => {
    if (!appPath) return;
    const cleanPath = String(appPath).replace(/^"+|"+$/g, '').replace(/,\s*-?\d+\s*$/, '').trim();
    if (!cleanPath || !existsSync(cleanPath)) return;
    const norm = platform === 'win32' ? path.resolve(cleanPath).toLowerCase() : path.resolve(cleanPath);
    if (seen.has(norm)) return;
    seen.add(norm);
    candidates.push({ appPath: path.resolve(cleanPath), source, iconTarget: iconTarget || cleanPath });
  };

  // 1. Explicit env override
  for (const key of spec.envVars) {
    if (env[key]) pushCandidate(env[key], 'env');
  }

  if (platform === 'win32') {
    // 2. Standard Windows directories (%LOCALAPPDATA%, %ProgramFiles%, %ProgramFiles(x86)%)
    const winRoots = [
      env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
    ].filter(Boolean);
    for (const base of winRoots) {
      for (const [relDir, exes] of spec.winRelDirs) {
        for (const hit of findSquirrelExe(path.join(base, relDir), exes)) {
          pushCandidate(hit, 'win-dir');
        }
      }
    }

    // 3. Windows MSIX / Microsoft Store packages
    if (winCatalog) {
      const primaryPkgs = winCatalog.appx.filter(p => spec.appxPrimary.test(p.name));
      const fallbackPkgs = winCatalog.appx.filter(p => !spec.appxPrimary.test(p.name) && spec.appxFallback.test(p.name));
      for (const pkg of [...primaryPkgs, ...fallbackPkgs]) {
        pushCandidate(pkg.path, 'msix', pkg.path);
      }

      // 4. Start Menu .lnk shortcuts (catches custom D:/, E:/, Scoop, portable installs)
      for (const lnk of winCatalog.shortcuts) {
        if (!spec.nameRegex.test(lnk.name)) continue;
        const iconClean = String(lnk.icon || '').replace(/,\s*-?\d+\s*$/, '').trim();
        const target = lnk.target || iconClean;
        pushCandidate(target, 'start-menu', iconClean && existsSync(iconClean) ? iconClean : target);
      }

      // 5. Windows Registry Uninstall entries
      for (const reg of winCatalog.registry) {
        if (!spec.nameRegex.test(reg.name)) continue;
        const iconFile = String(reg.icon || '').replace(/^"+|"+$/g, '').replace(/,\s*-?\d+\s*$/, '').trim();
        if (iconFile && existsSync(iconFile)) {
          pushCandidate(iconFile, 'registry', iconFile);
        } else if (reg.location && existsSync(reg.location)) {
          pushCandidate(reg.location, 'registry', reg.location);
        }
      }
    }
  } else if (platform === 'darwin') {
    // 6. macOS /Applications, ~/Applications, and Spotlight mdfind
    const macRoots = ['/Applications', path.join(home, 'Applications')];
    for (const root of macRoots) {
      for (const bundle of spec.macBundles) {
        pushCandidate(path.join(root, bundle), 'mac-app');
      }
    }
    for (const bundleId of spec.macBundleIds) {
      const md = execRunner('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${bundleId}"`], { timeout: 3_000 });
      if (md.status === 0 && md.stdout?.trim()) {
        const hit = md.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (hit) pushCandidate(hit, 'spotlight');
      }
    }
  }

  // 7. CLI binary in PATH / ~/.local/bin / npm global
  const cliHit = findCliCandidate(spec, { platform, home, env, execRunner });
  if (cliHit) pushCandidate(cliHit, 'cli', cliHit);

  return candidates;
}

/**
 * Locates a single AI agent app (`codex` | `claude` | `gemini`) and extracts its OS icon.
 * If the app is not installed on the machine, returns `{ installed: false, appPath: null, source: null, iconDataUrl: null }`.
 */
export function locateAgentApp(app, options = {}) {
  const all = detectInstalledAgentApps({ ...options, apps: [app], bypassCache: true });
  return all[app] ?? { installed: false, appPath: null, source: null, iconDataUrl: null };
}

/**
 * Detects installed locations and icons for `codex`, `claude`, and `gemini` across
 * Windows (Programs, Squirrel, MSIX/Store, Start Menu `.lnk`, Registry, CLI) and macOS (`.app`, Spotlight, CLI).
 */
export function detectInstalledAgentApps({
  apps = AGENT_APP_IDS,
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  execRunner = defaultExecRunner,
  probeSystemCatalog = true,
  cacheTtlMs = 30_000,
  bypassCache = false,
} = {}) {
  const cacheKey = `${platform}|${home}|${apps.join(',')}`;
  const now = Date.now();
  if (!bypassCache && cacheTtlMs > 0 && detectionCache.value && detectionCache.key === cacheKey && now < detectionCache.expiresAt) {
    return detectionCache.value;
  }

  const winCatalog = platform === 'win32' && probeSystemCatalog
    ? probeWindowsSystemCatalog(execRunner)
    : null;

  const results = {};
  for (const app of apps) {
    const candidates = collectCandidatesForApp(app, { platform, home, env, winCatalog, execRunner });
    if (candidates.length === 0) {
      results[app] = { installed: false, appPath: null, source: null, iconDataUrl: null };
      continue;
    }

    // Prefer the first candidate that yields a valid icon; if none has an icon (e.g., bare CLI script), keep the first installed path with iconDataUrl: null.
    let chosen = null;
    for (const candidate of candidates) {
      const iconDataUrl = extractIconDataUrl(candidate.iconTarget, { platform, execRunner });
      if (iconDataUrl) {
        chosen = {
          installed: true,
          appPath: candidate.appPath,
          source: candidate.source,
          iconDataUrl,
        };
        break;
      }
      chosen ??= {
        installed: true,
        appPath: candidate.appPath,
        source: candidate.source,
        iconDataUrl: null,
      };
    }
    results[app] = chosen;
  }

  if (!bypassCache && cacheTtlMs > 0) {
    detectionCache = { expiresAt: now + cacheTtlMs, key: cacheKey, value: results };
  }
  return results;
}
