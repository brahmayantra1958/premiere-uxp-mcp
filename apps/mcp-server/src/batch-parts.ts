import { randomUUID } from "node:crypto";
import type { OperationReceipt } from "@premiere-uxp/contracts";
import type { HostExecutor } from "./host-executor.js";
import { BATCH_BASE_TIMEOUT_MS, BRIDGE_TIMEOUT_CAP_MS, batchItemRule } from "./host-command-policy.js";

/** Batch tools have no item-count cap (2026-11-16 user request: "500개 제한 이런
 * 개수도 없애고 싶어"). One host command handles every item while its scaled
 * budget fits the bridge's 5-minute command deadline. A larger request runs as
 * one root operation whose parts are ordinary host commands (child IDs
 * `<root>:part-<n>-of-<total>`), sent one after another under the root's write
 * lease. The first part that does not pass stops the run:
 * - a part refused before dispatch after earlier parts passed: PARTIAL, with the
 *   verified parts and the first unsent item offset; the lease is released;
 * - any dispatched part that did not pass: UNVERIFIED; the lease stays held,
 *   exactly like an uncertain single command.
 * Completed parts are never replayed. Commands whose meaning changes when split
 * (selection replacement, navigation, track state) are never split. */

type Section = "before" | "after" | "hostResult";
type MergeRule = { concat?: readonly string[]; sum?: readonly string[] };

/** Per-request results are joined; full-state snapshots come from the first
 * part (before) and the last part (after). Paths were read from host results. */
const SPLITTABLE: Readonly<Record<string, MergeRule>> = {
  place_clips: { concat: ["before.items", "after.items", "after.editability", "after.placementTiming"] },
  import_media: { concat: ["after.imported", "after.importedItems", "hostResult.skippedAlreadyImported"] },
  clone_clips: { concat: ["hostResult.steps"], sum: ["hostResult.completedClones"] },
  remove_clips: {},
  trim_clips: {},
  set_timeline_item_state: {},
  add_markers: { sum: ["hostResult.added", "hostResult.skippedAlreadyPresent"] },
  set_project_item_labels: { concat: ["before", "after"] },
  rename_project_items: { concat: ["before", "after"] },
  move_project_items: { concat: ["before", "after"] },
  detect_scene_cuts: { concat: ["before.selected", "after.targets"], sum: ["after.detectedCutCount"] },
};

/** Items one host command can finish inside the bridge deadline. */
export function batchPartSize(command: string): number | undefined {
  const rule = batchItemRule(command);
  if (!rule || !(command in SPLITTABLE)) return undefined;
  return Math.max(1, Math.floor((BRIDGE_TIMEOUT_CAP_MS - BATCH_BASE_TIMEOUT_MS) / rule[1]));
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function merged(parts: readonly OperationReceipt[], rule: MergeRule): Record<Section, unknown> {
  const pick = (section: Section) => {
    const value = section === "before" ? parts[0]?.[section] : parts.at(-1)?.[section];
    return Array.isArray(value) ? [...value] : isRecord(value) ? { ...value } : value;
  };
  const out: Record<Section, unknown> = { before: pick("before"), after: pick("after"), hostResult: pick("hostResult") };
  const values = (section: Section, key?: string) => parts.map((part) => {
    const value = part[section];
    return key === undefined ? value : isRecord(value) ? value[key] : undefined;
  });
  const assign = (section: Section, key: string | undefined, value: unknown) => {
    if (key === undefined) { out[section] = value; return; }
    out[section] = { ...(isRecord(out[section]) ? out[section] as Record<string, unknown> : {}), [key]: value };
  };
  for (const path of rule.concat ?? []) {
    const [section, key] = path.split(".") as [Section, string | undefined];
    const found = values(section, key);
    if (found.some(Array.isArray)) assign(section, key, found.flatMap((value) => (Array.isArray(value) ? value : [])));
  }
  for (const path of rule.sum ?? []) {
    const [section, key] = path.split(".") as [Section, string | undefined];
    const found = values(section, key);
    if (found.length && found.every((value) => typeof value === "number")) assign(section, key, (found as number[]).reduce((a, b) => a + b, 0));
  }
  return out;
}

export type PartSummary = { part: number; operationId: string; offset: number; count: number; status: OperationReceipt["status"]; errors?: string[] };

/** Pure outcome of a split run, kept separate so its status rules are testable. */
export function splitOutcome(command: string, total: number, size: number, parts: readonly OperationReceipt[]) {
  const summary: PartSummary[] = parts.map((receipt, index) => ({
    part: index + 1, operationId: receipt.commandId, offset: index * size,
    count: Math.min(size, total - index * size), status: receipt.status,
    ...(receipt.errors?.length ? { errors: receipt.errors } : {}),
  }));
  const last = parts.at(-1);
  const passed = parts.filter((receipt) => receipt.status === "pass").length;
  // UNSUPPORTED and preflight refusals never reached Premiere's edit actions.
  const notSent = Boolean(last && last.status !== "pass"
    && (last.status === "unsupported" || (last.hostResult as Record<string, unknown> | undefined)?.contentDispatched === false));
  const status: OperationReceipt["status"] = passed === Math.ceil(total / size) ? "pass"
    : parts.length === 1 && notSent ? (last!.status === "unsupported" ? "unsupported" : "fail")
      : notSent || last?.status === "partial" ? "partial" : "unverified";
  const view = merged(parts, SPLITTABLE[command] ?? {});
  const nextOffset = passed * size;
  const batch = { partSize: size, totalItems: total, passedParts: passed, totalParts: Math.ceil(total / size), parts: summary,
    ...(status !== "pass" ? { firstUnfinishedItemOffset: nextOffset } : {}) };
  const hostResult = { ...(isRecord(view.hostResult) ? view.hostResult : view.hostResult === undefined ? {} : { result: view.hostResult }),
    batchParts: batch, ...(status === "fail" || status === "unsupported" ? { contentDispatched: false } : {}) };
  const recovery = status === "partial"
    ? `Parts 1-${passed} passed with host readback. Part ${passed + 1} was refused before any edit; fix its cause, then send only items from offset ${nextOffset}. Never resend the passed parts.`
    : status === "unverified"
      ? `Parts 1-${passed} passed with host readback; part ${parts.length} (${last?.commandId}) is uncertain. Do not resend anything: inspect get_mutation_recovery and that part's receipt, then continue only after the state is known.`
      : undefined;
  return {
    status,
    result: hostResult,
    ...(view.before === undefined ? {} : { before: view.before }),
    ...(view.after === undefined ? {} : { after: view.after }),
    changedFiles: [...new Set(parts.flatMap((receipt) => receipt.changedFiles ?? []))],
    errors: parts.flatMap((receipt, index) => (receipt.errors ?? []).map((error) => `part ${index + 1}: ${error}`)),
    ...(recovery ? { recovery } : {}),
  };
}

/** Send a batch command, splitting it only when one host command could not
 * finish every item before the bridge deadline. */
export async function mutateBatch(
  host: HostExecutor, command: string, args: Record<string, unknown>, key: string,
  operationId?: string, options: { timeoutMs?: number } = {},
): Promise<OperationReceipt> {
  const items = args[key], size = batchPartSize(command);
  if (!Array.isArray(items) || size === undefined || items.length <= size) {
    return Object.keys(options).length ? host.mutate(command, args, operationId, options) : host.mutate(command, args, operationId);
  }
  const root = operationId || randomUUID(), total = Math.ceil(items.length / size);
  return host.mutateLocal(command, args, async () => {
    const parts: OperationReceipt[] = [];
    for (let index = 0; index < total; index++) {
      const receipt = await host.mutate(command, { ...args, [key]: items.slice(index * size, (index + 1) * size) },
        `${root}:part-${index + 1}-of-${total}`, options);
      parts.push(receipt);
      if (receipt.status !== "pass") break;
    }
    return splitOutcome(command, items.length, size, parts);
  }, root);
}
