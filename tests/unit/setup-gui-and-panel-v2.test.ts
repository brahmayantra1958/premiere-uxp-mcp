import { afterEach, describe, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { classifyMcpClientAgent } from "../../apps/mcp-server/src/host-executor.js";
import { formatSmpteTimecode, operationIconKey } from "../../apps/uxp-plugin/src/panel-icons.js";
import { TaskActivityView, TaskHistory } from "../../apps/uxp-plugin/src/task-activity.js";
import { registerClients, unregisterClient } from "../../installer/client-registration.mjs";
import { createSetupGuiServer } from "../../installer/gui.mjs";

class DomNodeStub {
  tagName: string;
  id = "";
  className = "";
  textContent = "";
  innerHTML = "";
  hidden = false;
  children: DomNodeStub[] = [];
  parent: DomNodeStub | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: any) => void>>();
  style: Record<string, string> = {};

  constructor(tagName = "div") {
    this.tagName = tagName;
  }

  get firstChild(): DomNodeStub | null {
    return this.children[0] ?? null;
  }

  append(...items: DomNodeStub[]): void {
    for (const item of items) {
      item.parent = this;
      this.children.push(item);
    }
  }

  insertBefore(item: DomNodeStub, ref: DomNodeStub | null): void {
    item.parent = this;
    if (!ref) {
      this.children.push(item);
      return;
    }
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, item);
    else this.children.unshift(item);
  }

  removeChild(child: DomNodeStub): DomNodeStub {
    this.children = this.children.filter((c) => c !== child);
    child.parent = null;
    return child;
  }

  remove(): void {
    if (this.parent) this.parent.removeChild(this);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "hidden") this.hidden = true;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
  }

  addEventListener(type: string, fn: (event: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  click(): void {
    const event = {
      target: this,
      currentTarget: this,
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    for (const fn of this.listeners.get("click") ?? []) fn(event);
  }

  findAll(predicate: (node: DomNodeStub) => boolean): DomNodeStub[] {
    const out: DomNodeStub[] = [];
    const visit = (node: DomNodeStub): void => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }
}

function httpRequest({
  port,
  pathname,
  method = "GET",
  headers = {},
  body,
}: {
  port: number;
  pathname: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; text: string; json: () => any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP client agent classification & SMPTE timecode", () => {
  it("classifies Codex, Claude, Gemini, other, and unknown MCP clients", () => {
    expect(classifyMcpClientAgent("codex-mcp-client")).toBe("codex");
    expect(classifyMcpClientAgent("ChatGPT Desktop")).toBe("codex");
    expect(classifyMcpClientAgent("claude-code")).toBe("claude");
    expect(classifyMcpClientAgent("Antigravity")).toBe("gemini");
    expect(classifyMcpClientAgent("gemini-cli")).toBe("gemini");
    expect(classifyMcpClientAgent("cursor-vscode")).toBe("other");
    expect(classifyMcpClientAgent("unknown MCP client")).toBeUndefined();
    expect(classifyMcpClientAgent("")).toBeUndefined();
  });

  it("formats Premiere tick values into SMPTE HH:MM:SS:FF across frame rates", () => {
    // 24 fps: 1 frame = 10,584,000,000 ticks. 65 seconds + 12 frames = 1572 frames = 16,638,048,000,000 ticks -> 00:01:05:12
    expect(formatSmpteTimecode("16638048000000", 65.5, "10584000000")).toBe("00:01:05:12");
    // 30 fps: 1 frame = 8,467,200,000 ticks. 3 seconds + 9 frames = 99 frames = 838,252,800,000 ticks -> 00:00:03:09
    expect(formatSmpteTimecode("838252800000", 3.3, "8467200000")).toBe("00:00:03:09");
    // Fallback to seconds when ticks are omitted
    expect(formatSmpteTimecode(undefined, 2.5, undefined)).toBe("00:00:02:12");
  });

  it("maps command categories to distinct operation icons", () => {
    expect(operationIconKey("split_clips")).toBe("opCut");
    expect(operationIconKey("apply_srt_to_caption_track")).toBe("opCaption");
    expect(operationIconKey("place_voiceover")).toBe("opAudio");
    expect(operationIconKey("apply_color_adjustments")).toBe("opColor");
    expect(operationIconKey("place_clips")).toBe("opPlace");
  });
});

describe("UXP Panel v2 TaskActivityView chips, jump callback, and filters", () => {
  it("renders agent badges, V/A/C track chips, clickable timecode jump, and filters rows", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new DomNodeStub(tag),
    });
    const list = new DomNodeStub("ol");
    const empty = new DomNodeStub("p");
    const count = new DomNodeStub("span");
    const jumped: Array<{ sequenceId?: string; ticks?: string }> = [];

    const history = new TaskHistory();
    const view = new TaskActivityView(
      list as unknown as HTMLElement,
      empty as unknown as HTMLElement,
      count as unknown as HTMLElement,
      {
        getActiveSequenceId: () => "seq-main",
        onJumpTarget: (target) => {
          jumped.push({ sequenceId: target.sequenceId, ticks: target.playhead.ticks });
        },
      },
    );

    const videoTask = history.apply({
      phase: "started",
      id: "t-video",
      command: "split_clips",
      startedAt: 100,
      agentClient: "codex",
    })!;
    history.apply({
      phase: "targeted",
      id: "t-video",
      target: {
        status: "pass",
        phase: "before_command",
        projectId: "proj-1",
        sequenceId: "seq-broll",
        sequenceName: "B-Roll Cut",
        playhead: { ticks: "838252800000", seconds: 3.3 },
        frameTicks: "8467200000",
        itemIds: ["clip-1"],
        tracks: [{ mediaType: "video", trackIndex: 1 }],
        sequenceActivation: "pass",
        playheadReadback: "pass",
        clipSelection: "pass",
        trackTargeting: "preserved",
        trackTargetingReason: "test",
      },
    });
    history.apply({
      phase: "finished",
      id: "t-video",
      response: { version: 1, id: "t-video", ok: true, result: { status: "pass" }, durationMs: 42 },
    });
    view.update(videoTask, history.items);

    const captionTask = history.apply({
      phase: "started",
      id: "t-caption",
      command: "edit_caption_items",
      startedAt: 200,
      agentClient: "claude",
    })!;
    history.apply({
      phase: "targeted",
      id: "t-caption",
      target: {
        status: "pass",
        phase: "before_command",
        projectId: "proj-1",
        sequenceId: "seq-main",
        sequenceName: "Main Edit",
        playhead: { ticks: "254016000000", seconds: 1 },
        frameTicks: "10584000000",
        itemIds: [],
        tracks: [{ mediaType: "caption", trackIndex: 0 }],
        sequenceActivation: "pass",
        playheadReadback: "pass",
        clipSelection: "preserved",
        trackTargeting: "preserved",
        trackTargetingReason: "test",
      },
    });
    history.apply({
      phase: "finished",
      id: "t-caption",
      response: {
        version: 1,
        id: "t-caption",
        ok: false,
        error: { code: "CAPTION_LOCKED", message: "Caption track is locked", retryable: false },
        durationMs: 18,
      },
    });
    view.update(captionTask, history.items);

    expect(list.children).toHaveLength(2);

    // Find the clickable timecode button on the B-Roll video task and click it
    const tcButtons = list.findAll((node) => node.className.includes("tc-jump-btn"));
    expect(tcButtons).toHaveLength(2);
    const brollTc = tcButtons.find((btn) => btn.findAll((n) => n.textContent === "00:00:03:09").length > 0);
    expect(brollTc).toBeDefined();
    // Cross-sequence name badge is rendered on the button when target.sequenceId !== active sequenceId ("seq-main")
    expect(brollTc!.findAll((n) => n.className === "tc-seq-name" && n.textContent === "B-Roll Cut")).toHaveLength(1);

    brollTc!.click();
    expect(jumped).toEqual([{ sequenceId: "seq-broll", ticks: "838252800000" }]);

    // Verify V2 and C1 track badges exist
    expect(list.findAll((n) => n.textContent === "V2").length).toBeGreaterThan(0);
    expect(list.findAll((n) => n.textContent === "C1").length).toBeGreaterThan(0);

    // Filter by agent=codex -> captionTask (claude) hides, videoTask (codex) stays visible
    view.setFilter({ agent: "codex" });
    const rows = list.children;
    const captionRow = rows.find((r) => r.getAttribute("data-agent") === "claude")!;
    const videoRow = rows.find((r) => r.getAttribute("data-agent") === "codex")!;
    expect(captionRow.hidden).toBe(true);
    expect(videoRow.hidden).toBe(false);

    // Filter by media="err" with agent=null -> only failed captionRow is visible
    view.setFilter({ agent: null, media: "err" });
    expect(captionRow.hidden).toBe(false);
    expect(videoRow.hidden).toBe(true);
  });
});

describe("Multi-client registration, unregistration, and Setup Web GUI server", () => {
  function prepareGuidanceFixtureRoot(prefix: string): string {
    const root = makeTempDir(prefix);
    for (const file of ["package.json", "README.md", "AI_INSTALL.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      cpSync(path.resolve(file), path.join(root, file));
    }
    cpSync(path.resolve("apps/uxp-plugin/package.json"), path.join(root, "apps/uxp-plugin/package.json"));
    cpSync(path.resolve("docs"), path.join(root, "docs"), { recursive: true });
    cpSync(path.resolve("skills"), path.join(root, "skills"), { recursive: true });
    cpSync(path.resolve("installer/AGENTS.template.md"), path.join(root, "installer/AGENTS.template.md"));
    return root;
  }

  it("registers comma-separated clients and cleanly unregisters premiere while preserving unrelated config & backups", () => {
    const root = prepareGuidanceFixtureRoot("premiere-reg-root-");
    const home = makeTempDir("premiere-reg-home-");

    const codexDir = path.join(home, ".codex");
    const claudeFile = path.join(home, ".claude.json");
    rmSync(codexDir, { recursive: true, force: true });
    writeFileSync(
      claudeFile,
      '\uFEFF{\r\n  "theme": "dark",\r\n  "mcpServers": {\r\n    "other-tool": {\r\n      "command": "node",\r\n      "args": ["other.js"]\r\n    }\r\n  }\r\n}\r\n',
      "utf8",
    );

    const reg = registerClients({
      root,
      node: process.execPath,
      client: "codex,claude",
      apply: true,
      home,
      environment: {},
    });
    expect(reg.status).toBe("PASS");
    expect(reg.clients).toHaveLength(2);

    const codexConfig = path.join(home, ".codex/config.toml");
    expect(readFileSync(codexConfig, "utf8")).toContain("[mcp_servers.premiere]");
    expect(JSON.parse(readFileSync(claudeFile, "utf8").replace(/^\uFEFF/, "")).mcpServers.premiere).toBeDefined();

    // Unregister both and verify backups + preserved unrelated settings/BOM/CRLF
    const unregCodex = unregisterClient({ root, client: "codex", home, environment: {} });
    expect(unregCodex.removed).toBe(true);
    expect(unregCodex.backup && existsSync(unregCodex.backup)).toBe(true);
    expect(readFileSync(codexConfig, "utf8")).not.toContain("premiere");

    const unregClaude = unregisterClient({ root, client: "claude", home, environment: {} });
    expect(unregClaude.removed).toBe(true);
    const claudeAfter = readFileSync(claudeFile, "utf8");
    expect(claudeAfter.startsWith("\uFEFF")).toBe(true);
    expect(claudeAfter.includes("\r\n")).toBe(true);
    const parsedClaude = JSON.parse(claudeAfter.slice(1));
    expect(parsedClaude.theme).toBe("dark");
    expect(parsedClaude.mcpServers["other-tool"]).toBeDefined();
    expect(parsedClaude.mcpServers.premiere).toBeUndefined();
  });

  it("enforces Host, Origin, and X-Setup-Token guards and toggles Manage apps on the Setup Web GUI server", async () => {
    const root = prepareGuidanceFixtureRoot("premiere-gui-root-");
    const home = makeTempDir("premiere-gui-home-");
    const installDir = path.join(root, "artifacts/install");
    const serverDistDir = path.join(root, "apps/mcp-server/dist");
    cpSync(path.resolve("package.json"), path.join(installDir, "placeholder"), { recursive: true });
    rmSync(path.join(installDir, "placeholder"), { recursive: true, force: true });
    cpSync(path.resolve("package.json"), path.join(serverDistDir, "placeholder"), { recursive: true });
    rmSync(path.join(serverDistDir, "placeholder"), { recursive: true, force: true });
    writeFileSync(path.join(serverDistDir, "index.js"), "// stub\n", "utf8");
    writeFileSync(
      path.join(installDir, "receipt.json"),
      JSON.stringify({ status: "INSTALLED", version: "0.3.19", at: new Date().toISOString() }),
      "utf8",
    );

    const gui = await createSetupGuiServer({
      packageRoot: root,
      nodeExecutable: process.execPath,
      home,
      env: {},
    });
    try {
      // 1. Foreign Host header -> 421 DNS rebinding block
      const badHost = await httpRequest({
        port: gui.port,
        pathname: "/api/state",
        headers: { Host: "evil.example.com", "X-Setup-Token": gui.token },
      });
      expect(badHost.status).toBe(421);

      // 2. Foreign Origin header -> 403
      const badOrigin = await httpRequest({
        port: gui.port,
        pathname: "/api/state",
        headers: { Origin: "https://evil.example.com", "X-Setup-Token": gui.token },
      });
      expect(badOrigin.status).toBe(403);

      // 3. Missing or invalid X-Setup-Token -> 403
      const noToken = await httpRequest({ port: gui.port, pathname: "/api/state" });
      expect(noToken.status).toBe(403);

      // 4. Valid token -> 200 state on Manage phase with apps
      const okState = await httpRequest({
        port: gui.port,
        pathname: "/api/state",
        headers: { "X-Setup-Token": gui.token },
      });
      expect(okState.status).toBe(200);
      const stateJson = okState.json();
      expect(stateJson.phase).toBe("manage");
      expect(stateJson.detect.apps).toHaveProperty("codex");
      expect(stateJson.detect.apps).toHaveProperty("claude");
      expect(stateJson.detect.apps).toHaveProperty("gemini");

      // 5. Manage toggle register -> unregister round-trip
      const enableRes = await httpRequest({
        port: gui.port,
        pathname: "/api/register",
        method: "POST",
        headers: {
          Origin: `http://127.0.0.1:${gui.port}`,
          "X-Setup-Token": gui.token,
        },
        body: { app: "gemini", on: true, replace: true },
      });
      expect(enableRes.status).toBe(200);
      expect(gui.state.detect.apps.gemini.reg.state).toBe("here");

      const disableRes = await httpRequest({
        port: gui.port,
        pathname: "/api/register",
        method: "POST",
        headers: {
          Origin: `http://127.0.0.1:${gui.port}`,
          "X-Setup-Token": gui.token,
        },
        body: { app: "gemini", on: false },
      });
      expect(disableRes.status).toBe(200);
      expect(gui.state.detect.apps.gemini.reg.state).toBe("none");
    } finally {
      gui.close();
    }
  });
});
