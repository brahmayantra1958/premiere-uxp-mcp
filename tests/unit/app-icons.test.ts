import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  detectInstalledAgentApps,
  extractIconDataUrl,
  extractPngFromIcnsBuffer,
  extractPngFromIcoBuffer,
  extractPngFromPeFile,
  resolveAppxLogoPng,
} from "../../installer/app-icons.mjs";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Minimal valid PNG header + IHDR chunk for synthetic binary tests. */
function makeSyntheticPng(width = 64, height = 64): Buffer {
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png.writeUInt8(8, 24);
  png.writeUInt8(6, 25);
  return png;
}

/** Build a minimal `.ico` containing an embedded PNG frame. */
function makeSyntheticIco(png: Buffer, width = 64, height = 64): Buffer {
  const header = Buffer.alloc(6 + 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header.writeUInt8(width >= 256 ? 0 : width, 6);
  header.writeUInt8(height >= 256 ? 0 : height, 7);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

/** Build a minimal macOS `.icns` containing an `ic11` (64px PNG) chunk. */
function makeSyntheticIcns(png: Buffer): Buffer {
  const totalLen = 8 + 8 + png.length;
  const header = Buffer.alloc(16);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(totalLen, 4);
  header.write("ic11", 8, "ascii");
  header.writeUInt32BE(8 + png.length, 12);
  return Buffer.concat([header, png]);
}

/** Build a minimal PE32+ binary with one `.rsrc` section containing a PNG `RT_ICON` (type 3). */
function makeSyntheticPeWithPngIcon(png: Buffer): Buffer {
  const rsrcRva = 0x1000;
  const rsrcRawPtr = 0x200;
  // 3-level resource directory (3 * 24 bytes = 72) + 1 data entry (16 bytes) = 88 bytes
  const rsrcHeaderLen = 88;
  const rsrc = Buffer.alloc(rsrcHeaderLen + png.length);
  // Root dir: 1 ID entry -> Type 3 (RT_ICON) at offset 24
  rsrc.writeUInt16LE(1, 14);
  rsrc.writeUInt32LE(3, 16);
  rsrc.writeUInt32LE((0x80000000 | 24) >>> 0, 20);
  // Icon ID dir at 24: 1 ID entry -> ID 1 at offset 48
  rsrc.writeUInt16LE(1, 24 + 14);
  rsrc.writeUInt32LE(1, 24 + 16);
  rsrc.writeUInt32LE((0x80000000 | 48) >>> 0, 24 + 20);
  // Language dir at 48: 1 leaf entry -> DataEntry at offset 72
  rsrc.writeUInt16LE(1, 48 + 14);
  rsrc.writeUInt32LE(1033, 48 + 16);
  rsrc.writeUInt32LE(72, 48 + 20);
  // IMAGE_RESOURCE_DATA_ENTRY at 72
  rsrc.writeUInt32LE(rsrcRva + rsrcHeaderLen, 72);
  rsrc.writeUInt32LE(png.length, 76);
  png.copy(rsrc, rsrcHeaderLen);

  const fileBuf = Buffer.alloc(rsrcRawPtr + rsrc.length);
  // DOS header
  fileBuf.writeUInt16LE(0x5a4d, 0);
  fileBuf.writeUInt32LE(0x40, 0x3c);
  // PE32+ header at 0x40
  const pe = 0x40;
  fileBuf.writeUInt32LE(0x00004550, pe);
  fileBuf.writeUInt16LE(1, pe + 6); // 1 section
  const optSize = 240;
  fileBuf.writeUInt16LE(optSize, pe + 20);
  const opt = pe + 24;
  fileBuf.writeUInt16LE(0x20b, opt); // PE32+
  // DataDirectory[2] at opt + 112 + 16
  fileBuf.writeUInt32LE(rsrcRva, opt + 112 + 16);
  fileBuf.writeUInt32LE(rsrc.length, opt + 112 + 20);
  // Section header at opt + optSize
  const sec = opt + optSize;
  fileBuf.write(".rsrc", sec, "ascii");
  fileBuf.writeUInt32LE(rsrc.length, sec + 8); // VirtualSize
  fileBuf.writeUInt32LE(rsrcRva, sec + 12); // VirtualAddress
  fileBuf.writeUInt32LE(rsrc.length, sec + 16); // SizeOfRawData
  fileBuf.writeUInt32LE(rsrcRawPtr, sec + 20); // PointerToRawData
  rsrc.copy(fileBuf, rsrcRawPtr);
  return fileBuf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-case AI agent app location and OS icon extraction", () => {
  it("extracts embedded PNG icons from ICO, ICNS, PE (.exe), and MSIX AppxManifest folders", () => {
    const png = makeSyntheticPng(64, 64);
    expect(extractPngFromIcoBuffer(makeSyntheticIco(png))?.equals(png)).toBe(true);
    expect(extractPngFromIcnsBuffer(makeSyntheticIcns(png))?.equals(png)).toBe(true);

    const dir = createTempDir("premiere-app-icons-bin-");
    // Note: use a temporary non-.exe filename in tmpdir as well, or .bin/.exe in os.tmpdir()
    const peFile = path.join(dir, "SampleAgent.exe");
    writeFileSync(peFile, makeSyntheticPeWithPngIcon(png));
    expect(extractPngFromPeFile(peFile)?.equals(png)).toBe(true);
    expect(extractIconDataUrl(peFile, { platform: "linux" })).toBe(`data:image/png;base64,${png.toString("base64")}`);

    const msixDir = path.join(dir, "OpenAI.Codex_Test");
    mkdirSync(path.join(msixDir, "assets"), { recursive: true });
    writeFileSync(
      path.join(msixDir, "AppxManifest.xml"),
      `<Package><Applications><Application><uap:VisualElements Square44x44Logo="assets\\Square44x44Logo.png"/></Application></Applications></Package>`,
    );
    const unplated = path.join(msixDir, "assets", "Square44x44Logo.targetsize-64_altform-unplated.png");
    writeFileSync(unplated, png);
    expect(resolveAppxLogoPng(msixDir)).toBe(unplated);
    expect(extractIconDataUrl(msixDir)).toBe(`data:image/png;base64,${png.toString("base64")}`);
  });

  it("discovers apps across Squirrel/Programs, MSIX, Start Menu shortcuts, macOS .app, and leaves missing apps without an icon", () => {
    const root = createTempDir("premiere-app-discovery-");
    const home = path.join(root, "home");
    const localAppData = path.join(home, "AppData", "Local");
    const pngCodex = makeSyntheticPng(64, 64);
    const pngGemini = makeSyntheticPng(48, 48);

    // Case A: Codex via MSIX catalog
    const codexMsix = path.join(root, "WindowsApps", "OpenAI.Codex_1.0");
    mkdirSync(path.join(codexMsix, "assets"), { recursive: true });
    writeFileSync(path.join(codexMsix, "AppxManifest.xml"), `<Package><Logo>assets/icon.png</Logo></Package>`);
    writeFileSync(path.join(codexMsix, "assets", "icon.png"), pngCodex);

    // Case B: Gemini (Antigravity) via Start Menu shortcut pointing to custom drive folder with app.ico
    const customDriveDir = path.join(root, "CustomDrive", "Antigravity");
    mkdirSync(customDriveDir, { recursive: true });
    const agyExe = path.join(customDriveDir, "Antigravity.exe");
    writeFileSync(agyExe, Buffer.from("stub"));
    writeFileSync(path.join(customDriveDir, "app.ico"), makeSyntheticIco(pngGemini, 48, 48));

    // Case C: Claude is NOT installed anywhere in this synthetic environment
    const detected = detectInstalledAgentApps({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localAppData },
      bypassCache: true,
      execRunner(cmd: string) {
        if (cmd === "powershell.exe") {
          return {
            status: 0,
            stdout: JSON.stringify({
              appx: [{ name: "OpenAI.Codex", path: codexMsix }],
              shortcuts: [{ name: "Antigravity", target: agyExe, icon: `${agyExe},0` }],
              registry: [],
            }),
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "" };
      },
    });

    expect(detected.codex.installed).toBe(true);
    expect(detected.codex.source).toBe("msix");
    expect(detected.codex.iconDataUrl).toBe(`data:image/png;base64,${pngCodex.toString("base64")}`);

    expect(detected.gemini.installed).toBe(true);
    expect(detected.gemini.source).toBe("start-menu");
    expect(detected.gemini.iconDataUrl).toBe(`data:image/png;base64,${pngGemini.toString("base64")}`);

    // Missing app -> not installed and no icon!
    expect(detected.claude).toEqual({
      installed: false,
      appPath: null,
      source: null,
      iconDataUrl: null,
    });

    // macOS .app bundle discovery
    const macHome = path.join(root, "mac-home");
    const claudeBundle = path.join(macHome, "Applications", "Claude.app");
    mkdirSync(path.join(claudeBundle, "Contents", "Resources"), { recursive: true });
    writeFileSync(
      path.join(claudeBundle, "Contents", "Info.plist"),
      `<plist><dict><key>CFBundleIconFile</key><string>electron</string></dict></plist>`,
    );
    writeFileSync(path.join(claudeBundle, "Contents", "Resources", "electron.icns"), makeSyntheticIcns(pngCodex));

    const macDetected = detectInstalledAgentApps({
      platform: "darwin",
      home: macHome,
      env: {},
      bypassCache: true,
      execRunner: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(macDetected.claude.installed).toBe(true);
    expect(macDetected.claude.source).toBe("mac-app");
    expect(macDetected.claude.iconDataUrl).toBe(`data:image/png;base64,${pngCodex.toString("base64")}`);
    expect(macDetected.codex.installed).toBe(false);
    expect(macDetected.codex.iconDataUrl).toBeNull();
  });
});
