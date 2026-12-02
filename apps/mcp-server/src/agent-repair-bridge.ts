import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod/v4";
import { repositoryRoot } from "./config.js";

const agentRepairPayloadSchema = z.object({
  phase: z.string().max(64).default("runtime"),
  command: z.string().max(120).nullish(),
  operationId: z.string().max(120).nullish(),
  status: z.string().max(40).default("failed"),
  errorCode: z.string().max(120).nullish(),
  errorMessage: z.string().max(2000).default("오류 상세 없음"),
  projectName: z.string().max(300).nullish(),
  sequenceName: z.string().max(300).nullish(),
  panelVersion: z.string().max(40).nullish(),
  premiereVersion: z.string().max(40).nullish(),
  uxpVersion: z.string().max(40).nullish(),
  targetApp: z.enum(["codex", "claude", "gemini"]).optional(),
  logLines: z.array(z.string().max(500)).max(25).default([]),
}).strict();

type RepairModule = {
  discoverAgentBridge: (options?: Record<string, unknown>) => {
    available: boolean;
    apps: string[];
    preferredApp: string | null;
  };
  saveRepairPrompt: (root: string, options: Record<string, unknown>) => {
    promptText: string;
    promptFile: string;
  };
  sendRepairViaAgentBridge: (options: Record<string, unknown>) => {
    status: "SENT" | "UNAVAILABLE" | "FAILED";
    recipient?: string;
    targetApp?: string;
    deliveryState?: string;
    messageId?: string | null;
    reason?: string;
    promptText: string;
  };
};

let cachedModule: Promise<RepairModule> | undefined;
function loadRepairModule(): Promise<RepairModule> {
  cachedModule ??= import(pathToFileURL(path.join(repositoryRoot, "installer/agent-repair.mjs")).href) as Promise<RepairModule>;
  return cachedModule;
}

export async function inspectLocalAgentBridge(): Promise<{
  available: boolean;
  apps: string[];
  preferredApp: string | null;
}> {
  try {
    const mod = await loadRepairModule();
    const info = mod.discoverAgentBridge({ root: repositoryRoot, probeSessions: false });
    return {
      available: Boolean(info.available),
      apps: Array.isArray(info.apps) ? info.apps : [],
      preferredApp: info.preferredApp ?? null,
    };
  } catch {
    return { available: false, apps: [], preferredApp: null };
  }
}

export async function dispatchPanelAgentRepair(rawPayload: unknown): Promise<Record<string, unknown>> {
  const parsed = agentRepairPayloadSchema.safeParse(rawPayload ?? {});
  if (!parsed.success) {
    return { status: "FAILED", reason: "Invalid repair request payload" };
  }
  try {
    const mod = await loadRepairModule();
    const saved = mod.saveRepairPrompt(repositoryRoot, parsed.data);
    const sent = mod.sendRepairViaAgentBridge({
      root: repositoryRoot,
      targetApp: parsed.data.targetApp,
      promptOptions: parsed.data,
      promptText: saved.promptText,
    });
    return {
      status: sent.status,
      recipient: sent.recipient ?? null,
      targetApp: sent.targetApp ?? null,
      deliveryState: sent.deliveryState ?? null,
      messageId: sent.messageId ?? null,
      reason: sent.reason ?? null,
      promptText: sent.promptText,
    };
  } catch (error) {
    return {
      status: "FAILED",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
