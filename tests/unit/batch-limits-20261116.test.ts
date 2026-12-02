import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BridgeRequest, BridgeResponse } from "@premiere-uxp/contracts";
import { HostExecutor } from "../../apps/mcp-server/src/host-executor.js";
import { AuditLog, ReceiptStore } from "../../apps/mcp-server/src/audit.js";
import { batchTimeoutMs } from "../../apps/mcp-server/src/host-command-policy.js";
import { batchPartSize, mutateBatch } from "../../apps/mcp-server/src/batch-parts.js";
import { freshTestDirectory } from "../helpers/workspace.js";

/** 2026-11-16 user request: "500개 제한 이런 개수도 없애고 싶어". Edit and
 * delivery tools register only when their profiles are enabled at import time. */
vi.hoisted(() => { process.env.PREMIERE_MCP_PROFILE = "inspect,edit,delivery"; });
const noop: any = new Proxy(function () {}, { get: (_t, key) => (key === "then" ? undefined : noop), apply: () => noop, construct: () => noop });

async function registeredSchemas() {
  const { registerTools } = await import("../../apps/mcp-server/src/tools.js");
  const tools = new Map<string, any>();
  const server: any = new Proxy({}, { get: (_t, key) => (key === "registerTool" ? (name: string, def: any) => { tools.set(name, def); return noop; } : () => noop) });
  registerTools(server, noop, noop, noop, noop);
  return (name: string) => {
    const shape = tools.get(name)?.inputSchema;
    return z.toJSONSchema(shape instanceof z.ZodType ? shape : z.object(shape), { unrepresentable: "any", io: "input" }) as any;
  };
}

describe("batch tools accept any item count", () => {
  it.each([
    ["query_timeline", "ids"], ["query_media", "ids"], ["set_track_locks", "edits"], ["focus_timeline", "trackItemIds"],
    ["focus_timeline", "tracks"], ["set_timeline_selection", "trackItemIds"], ["set_track_state", "edits"],
    ["set_timeline_item_state", "edits"], ["clone_clips", "clones"], ["trim_clips", "edits"], ["remove_clips", "targets"],
    ["detect_scene_cuts", "trackItemIds"], ["add_markers", "markers"], ["place_clips", "placements"], ["import_media", "filePaths"],
    ["rename_project_items", "renames"], ["move_project_items", "projectItemIds"], ["set_project_item_labels", "labels"],
    ["export_review_frames", "timesSeconds"], ["export_review_frames", "outputPaths"], ["edit_existing_sequence_structure", "removeTracks"],
    ["edit_caption_items", "items"],
  ])("%s.%s has no maxItems", async (tool, key) => {
    const schema = (await registeredSchemas())(tool);
    expect(schema.properties[key]).toBeDefined();
    expect(schema.properties[key].maxItems).toBeUndefined();
  });
});

describe("batch budgets", () => {
  it("scale with the item count, clamp at the 300 s bridge deadline and ignore non-batches", () => {
    expect(batchTimeoutMs("set_project_item_labels", { labels: Array(958).fill({}) })).toBe(15_000 + 95_800);
    expect(batchTimeoutMs("remove_clips", { targets: Array(21).fill({}) })).toBe(15_000 + 10_500);
    expect(batchTimeoutMs("place_clips", { placements: Array(1000).fill({}) })).toBe(300_000);
    expect(batchTimeoutMs("get_agent_context", { ids: [1] })).toBeUndefined();
    expect(batchTimeoutMs("remove_clips", { targets: [] })).toBeUndefined();
  });

  it("split only commands whose meaning survives splitting, at the deadline-sized part", () => {
    expect([batchPartSize("place_clips"), batchPartSize("remove_clips"), batchPartSize("set_project_item_labels"), batchPartSize("detect_scene_cuts")])
      .toEqual([285, 570, 2850, 19]);
    expect([batchPartSize("set_timeline_selection"), batchPartSize("focus_timeline"), batchPartSize("set_track_locks"), batchPartSize("query_timeline")])
      .toEqual([undefined, undefined, undefined, undefined]);
  });
});

type Receipt = Record<string, any>;
function fakeHost(answer: (args: any, id: string, part: number) => Receipt) {
  let part = 0;
  const mutate = vi.fn(async (command: string, args: any, id: string) => ({ commandId: id, command, changedFiles: [], errors: [], ...answer(args, id, ++part) }));
  const mutateLocal = vi.fn(async (command: string, _args: any, action: () => Promise<any>, id: string) => {
    const outcome = await action();
    return { commandId: id, command, status: outcome.status, hostResult: outcome.result, before: outcome.before, after: outcome.after, errors: outcome.errors, recovery: outcome.recovery };
  });
  return { host: { mutate, mutateLocal } as any, mutate, mutateLocal };
}
const targets = (count: number) => Array.from({ length: count }, (_, index) => ({ trackItemId: `video:0:${index}:p` }));

describe("mutateBatch", () => {
  it("sends a batch that fits one deadline as the same single command", async () => {
    const f = fakeHost(() => ({ status: "pass" }));
    await mutateBatch(f.host, "remove_clips", { targets: targets(570) }, "targets", "root");
    expect(f.mutate).toHaveBeenCalledOnce();
    expect(f.mutate.mock.calls[0]).toEqual(["remove_clips", { targets: targets(570) }, "root"]);
    expect(f.mutateLocal).not.toHaveBeenCalled();
  });

  it("runs a larger batch as ordered parts under one root and keeps the final full snapshot", async () => {
    const f = fakeHost((args, _id, part) => ({ status: "pass", before: { items: [`before-${part}`] }, after: { items: [`after-${part}`] }, hostResult: { transaction: true } }));
    const receipt: Receipt = await mutateBatch(f.host, "remove_clips", { pins: 1, targets: targets(1200) }, "targets", "root");
    expect(f.mutate.mock.calls.map((call) => [call[1].targets.length, call[2]])).toEqual([[570, "root:part-1-of-3"], [570, "root:part-2-of-3"], [60, "root:part-3-of-3"]]);
    expect(f.mutate.mock.calls[2]![1].targets[0]).toEqual({ trackItemId: "video:0:1140:p" });
    expect(receipt).toMatchObject({ commandId: "root", status: "pass", before: { items: ["before-1"] }, after: { items: ["after-3"] },
      hostResult: { transaction: true, batchParts: { partSize: 570, totalItems: 1200, passedParts: 3, totalParts: 3 } } });
  });

  it("joins per-request results and sums counts", async () => {
    const labels = await mutateBatch(fakeHost((_a, _i, part) => ({ status: "pass", before: [`b${part}`], after: [`a${part}`] })).host,
      "set_project_item_labels", { labels: Array(2900).fill({}) }, "labels", "root");
    expect(labels).toMatchObject({ status: "pass", before: ["b1", "b2"], after: ["a1", "a2"] });
    const clones = await mutateBatch(fakeHost((_a, _i, part) => ({ status: "pass", hostResult: { steps: [`s${part}`], completedClones: part === 1 ? 285 : 15 } })).host,
      "clone_clips", { clones: Array(300).fill({}) }, "clones", "root");
    expect(clones.hostResult).toMatchObject({ steps: ["s1", "s2"], completedClones: 300 });
  });

  it("stops at a part refused before dispatch as PARTIAL, naming the first unsent item", async () => {
    const f = fakeHost((_a, _i, part) => (part === 2 ? { status: "fail", hostResult: { contentDispatched: false }, errors: ["TRACK_ITEM_NOT_FOUND"] } : { status: "pass" }));
    const receipt: Receipt = await mutateBatch(f.host, "remove_clips", { targets: targets(1200) }, "targets", "root");
    expect(f.mutate).toHaveBeenCalledTimes(2);
    expect(receipt).toMatchObject({ status: "partial", errors: ["part 2: TRACK_ITEM_NOT_FOUND"], hostResult: { batchParts: { passedParts: 1, firstUnfinishedItemOffset: 570 } } });
    expect(receipt.recovery).toContain("send only items from offset 570");
  });

  it("keeps an uncertain part UNVERIFIED and a refused first part a plain undispatched failure", async () => {
    const uncertain: Receipt = await mutateBatch(fakeHost((_a, _i, part) => ({ status: part === 2 ? "unverified" : "pass" })).host,
      "remove_clips", { targets: targets(1200) }, "targets", "root");
    expect(uncertain.status).toBe("unverified");
    expect(uncertain.recovery).toContain("Do not resend anything");
    const refused: Receipt = await mutateBatch(fakeHost(() => ({ status: "fail", hostResult: { contentDispatched: false } })).host,
      "remove_clips", { targets: targets(1200) }, "targets", "root");
    expect(refused).toMatchObject({ status: "fail", hostResult: { contentDispatched: false, batchParts: { passedParts: 0 } } });
  });
});

describe("split run through the real executor", () => {
  it("stores one root receipt with joined results and per-part deadline budgets", async () => {
    const directory = await freshTestDirectory("batch-parts-" + randomUUID()), requests: BridgeRequest[] = [];
    const snapshot = { projectId: "p", projectName: "P", projectPath: "C:/work/p.prproj", capturedAt: new Date().toISOString(), activeSequence: null,
      sequences: [{ id: "s", name: "S" }], projectItems: [], projectItemLimit: Number.MAX_SAFE_INTEGER, projectItemsTruncated: false,
      offlineMediaIds: [], proxyAttachments: [], markers: [], mogrtItems: [], effects: [], audioState: [], unsupportedFields: [] };
    const bridge = { async call(request: BridgeRequest): Promise<BridgeResponse> {
      requests.push(request);
      if (request.command === "inspect_project") return { version: 1, id: request.id, ok: true, durationMs: 1, result: snapshot };
      const labels = (request.args as any).labels as any[];
      return { version: 1, id: request.id, ok: true, durationMs: 1, result: { status: "pass", errors: [],
        before: labels.map((label) => ({ id: label.projectItemId, colorLabelIndex: 0 })), after: labels.map((label) => ({ id: label.projectItemId, colorLabelIndex: 3 })) } };
    } };
    const host = new HostExecutor(bridge as any, new AuditLog(path.join(directory, "audit.jsonl")), new ReceiptStore(path.join(directory, "receipts.json")), 15_000);
    const labels = Array.from({ length: 2900 }, (_, index) => ({ projectItemId: `item-${index}`, colorLabelIndex: 3 }));
    const root = randomUUID();
    const receipt: Receipt = await mutateBatch(host, "set_project_item_labels", { expectedProjectId: "p", expectedSequenceId: "s", labels }, "labels", root);
    expect(receipt).toMatchObject({ commandId: root, status: "pass", hostResult: { batchParts: { totalParts: 2, passedParts: 2 } } });
    expect(receipt.after).toHaveLength(2900);
    expect(receipt.after[2899]).toEqual({ id: "item-2899", colorLabelIndex: 3 });
    const sent = requests.filter((request) => request.command === "set_project_item_labels");
    expect(sent.map((request) => [request.id, (request.args as any).labels.length, request.timeoutMs]))
      .toEqual([[`${root}:part-1-of-2`, 2850, 300_000], [`${root}:part-2-of-2`, 50, 20_000]]);
    expect(await host.mutate("set_project_item_labels", { expectedProjectId: "p", expectedSequenceId: "s", labels }, root)).toMatchObject({ commandId: root, status: "pass" });
    expect(requests.filter((request) => request.command === "set_project_item_labels")).toHaveLength(2);
  });
});
