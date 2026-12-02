import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildRepairPrompt,
  copyTextToSystemClipboard,
  discoverAgentBridge,
  saveRepairPrompt,
  sendRepairViaAgentBridge,
} from "../../installer/agent-repair.mjs";
import { deriveInstallationRoot, formatPanelRepairPrompt } from "../../apps/uxp-plugin/src/panel-repair.js";
import { TaskHistory } from "../../apps/uxp-plugin/src/task-activity.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("local-agent-bridge discovery and repair prompt dispatch", () => {
  it("reports unavailable when no agent-bridge skill or CLI exists", () => {
    const home = createTempDir("premiere-repair-empty-home-");
    const root = createTempDir("premiere-repair-root-");
    const status = discoverAgentBridge({
      root,
      home,
      env: {},
    });
    expect(status).toEqual({
      available: false,
      apps: [],
      preferredApp: null,
      sessions: [],
    });
  });

  it("discovers agent-bridge from installed skill files and prefers registered Premiere AI app", () => {
    const home = createTempDir("premiere-repair-home-");
    const root = createTempDir("premiere-repair-install-");
    const bridgeRoot = createTempDir("premiere-fake-bridge-");
    const bridgeCli = path.join(bridgeRoot, "bin", "agent-bridge.mjs");
    mkdirSync(path.dirname(bridgeCli), { recursive: true });
    writeFileSync(bridgeCli, "// fake cli\n");

    const codexSkill = path.join(home, ".codex", "skills", "agent-bridge", "SKILL.md");
    const geminiSkill = path.join(home, ".gemini", "config", "skills", "agent-bridge", "SKILL.md");
    mkdirSync(path.dirname(codexSkill), { recursive: true });
    mkdirSync(path.dirname(geminiSkill), { recursive: true });
    const skillBody = [
      "---",
      "name: agent-bridge",
      "---",
      `$bridgeCli = '${bridgeCli}'`,
      `$bridgeRoot = '${bridgeRoot}'`,
    ].join("\n");
    writeFileSync(codexSkill, skillBody);
    writeFileSync(geminiSkill, skillBody);

    mkdirSync(path.join(root, "artifacts", "install"), { recursive: true });
    writeFileSync(
      path.join(root, "artifacts", "install", "client-registration.json"),
      JSON.stringify({ clients: { gemini: { configured: true } } }),
    );

    const calls: Array<{ command: string; args: string[] }> = [];
    const status = discoverAgentBridge({
      root,
      home,
      env: {},
      probeSessions: true,
      execRunner(command: string, args: string[]) {
        calls.push({ command, args });
        return {
          status: 0,
          stdout: JSON.stringify([
            { address: "gemini:abc123", app: "gemini", title: "Premiere Editing", registered: true },
          ]),
          stderr: "",
        };
      },
    });

    expect(status.available).toBe(true);
    expect(status.apps).toEqual(["codex", "gemini"]);
    expect(status.preferredApp).toBe("gemini");
    expect(status.sessions).toHaveLength(1);
    expect(status.sessions[0]?.address).toBe("gemini:abc123");
    expect(calls[0]?.args).toContain("discover");
  });

  it("builds and saves repair prompts with audit logs and bundled Git-report skill guidance", () => {
    const root = createTempDir("premiere-repair-prompt-");
    mkdirSync(path.join(root, "artifacts", "audit"), { recursive: true });
    mkdirSync(path.join(root, "artifacts", "runtime"), { recursive: true });
    writeFileSync(
      path.join(root, "artifacts", "audit", "operations.jsonl"),
      `${JSON.stringify({
        kind: "mutation_finish",
        request: { command: "place_clips" },
        receipt: { status: "fail", error: { code: "TRACK_LOCKED", message: "Track V1 is locked" } },
        operationId: "op-test-42",
      })}\n`,
    );
    writeFileSync(
      path.join(root, "artifacts", "runtime", "runtime-daemon.stderr.log"),
      "Bridge warning: host verification failed on V1\n",
    );

    const saved = saveRepairPrompt(root, {
      phase: "mcp-tool",
      command: "place_clips",
      operationId: "op-test-42",
      status: "failed",
      errorCode: "TRACK_LOCKED",
      errorMessage: "Track V1 is locked",
      projectName: "SampleEdit.prproj",
      sequenceName: "MainSeq",
      panelVersion: "0.16.10",
    });

    expect(saved.promptText).toContain("USER-premiere-fix-errors-git");
    expect(saved.promptText).not.toContain("ReportError.cmd");
    expect(saved.promptText).toContain("[TRACK_LOCKED] Track V1 is locked");
    expect(saved.promptText).toContain("place_clips (operationId: op-test-42)");
    expect(saved.promptText).toContain("Bridge warning: host verification failed on V1");
    expect(readFileSync(saved.promptFile, "utf8")).toBe(saved.promptText);
  });

  it("sends repair task via agent-bridge and falls back to :new: session when active target fails", () => {
    const home = createTempDir("premiere-send-home-");
    const root = createTempDir("premiere-send-root-");
    const bridgeRoot = createTempDir("premiere-send-bridge-");
    const bridgeCli = path.join(bridgeRoot, "bin", "agent-bridge.mjs");
    mkdirSync(path.dirname(bridgeCli), { recursive: true });
    writeFileSync(bridgeCli, "// fake cli\n");

    const calls: string[][] = [];
    const sent = sendRepairViaAgentBridge({
      root,
      home,
      env: { AGENT_BRIDGE_CLI: bridgeCli, AGENT_BRIDGE_ROOT: bridgeRoot },
      targetApp: "codex",
      promptOptions: {
        phase: "install",
        status: "failed",
        errorMessage: "npm ci ETIMEDOUT",
      },
      execRunner(_command: string, args: string[]) {
        calls.push(args);
        if (args[1] === "discover") {
          return { status: 0, stdout: "[]", stderr: "" };
        }
        if (args.includes("codex")) {
          return { status: 1, stdout: "", stderr: "no active codex session" };
        }
        return {
          status: 0,
          stdout: JSON.stringify({ state: "created", chat: "codex:new-session-1", id: "msg-99" }),
          stderr: "",
        };
      },
    });

    expect(sent.status).toBe("SENT");
    expect(sent.recipient).toBe("codex:new-session-1");
    expect(sent.messageId).toBe("msg-99");
    expect(calls.some((args) => args.includes("codex:new:Premiere MCP 오류 수리"))).toBe(true);
  });

  it("returns UNAVAILABLE with promptText preserved when agent-bridge is absent, and copies via system clipboard helper", () => {
    const home = createTempDir("premiere-unavail-home-");
    const root = createTempDir("premiere-unavail-root-");
    const res = sendRepairViaAgentBridge({
      root,
      home,
      env: {},
      promptText: buildRepairPrompt({ root, phase: "connect", errorMessage: "Panel timeout" }),
    });
    expect(res.status).toBe("UNAVAILABLE");
    expect(res.promptText).toContain("Panel timeout");

    let capturedInput = "";
    const copied = copyTextToSystemClipboard(res.promptText, {
      platform: "win32",
      execRunner(_cmd: string, _args: string[], opts: { input?: string }) {
        capturedInput = opts.input ?? "";
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(copied).toBe(true);
    expect(capturedInput).toContain("Panel timeout");
  });
});

describe("Premiere UXP panel repair formatting and task error extraction", () => {
  it("derives installation root from scratchRoot and formats panel repair prompts", () => {
    expect(deriveInstallationRoot("/workspace/premiere-uxp-mcp/artifacts/scratch")).toBe("/workspace/premiere-uxp-mcp");
    expect(deriveInstallationRoot("D:\\Tools\\PremiereMCP\\artifacts\\scratch\\")).toBe("D:\\Tools\\PremiereMCP");

    const text = formatPanelRepairPrompt({
      phase: "mcp-tool",
      command: "apply_transition",
      operationId: "op-77",
      status: "failed",
      errorCode: "NO_CLIP_AT_CUT",
      errorMessage: "Cut point has no adjacent clip",
      projectName: "Demo.prproj",
      sequenceName: "Seq 01",
      panelVersion: "0.16.10",
      premiereVersion: "26.3.0",
      uxpVersion: "8.1.0",
      logLines: ["12:00:01 · Bridge ready"],
    });
    expect(text).toContain("USER-premiere-fix-errors-git");
    expect(text).toContain("[NO_CLIP_AT_CUT] Cut point has no adjacent clip");
    expect(text).toContain("apply_transition (operationId: op-77)");
    expect(text).toContain("12:00:01 · Bridge ready");
  });

  it("extracts bounded error details for failed and unverified tasks in TaskHistory", () => {
    const history = new TaskHistory(10);
    history.apply({ phase: "started", id: "1", command: "place_clips", startedAt: 1000 });
    const failed = history.apply({
      phase: "finished",
      id: "1",
      response: {
        id: "1",
        ok: false,
        durationMs: 45,
        error: { code: "CLIP_ERR", message: "Failed to insert clip on V1" },
      },
    });
    expect(failed?.state).toBe("failed");
    expect(failed?.errorCode).toBe("CLIP_ERR");
    expect(failed?.errorMessage).toBe("Failed to insert clip on V1");

    history.apply({ phase: "started", id: "2", command: "ripple_timeline", startedAt: 2000 });
    const hostFail = history.apply({
      phase: "finished",
      id: "2",
      response: {
        id: "2",
        ok: true,
        durationMs: 80,
        result: { status: "UNVERIFIED", errors: ["Readback timed out before tick verification"] },
      },
    });
    expect(hostFail?.state).toBe("unverified");
    expect(hostFail?.errorMessage).toContain("Readback timed out");
  });
});
