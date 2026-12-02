/** Deadlines are budgets, never sleeps or permission to retry. Kept below the
 * executor and archive adapters to avoid importing their stateful machinery. */
export const PROJECT_OPEN_TIMEOUT_MS = 240_000;

/** Cold disclosure can include two bounded 8.5 s observations and saved-chain
 * proof. Warm work still returns immediately; mutation timeouts stay unknown. */
export const EFFECT_PROOF_TIMEOUT_MS = 45_000;

/** export_sequence returns when Premiere finishes encoding. A 3-minute 1080p30
 * review took 16-18 s (agent-bridge, 2026-11-06), so the 15 s default left
 * every export UNVERIFIED. This is the contract's 300 s cap; an export that
 * runs longer stays UNVERIFIED and is inspected, never replayed. */
export const EXPORT_TIMEOUT_MS = 300_000;

/** Batch tools have no item-count cap (2026-11-16 user request: "500개 제한 이런
 * 개수도 없애고 싶어"); one host command still handles every requested item. The
 * budget grows with the count so a long batch is not abandoned as UNVERIFIED at
 * the 15 s default. Per-item figures: a verified clone/placement/trim ~0.3-1 s,
 * an import or lift ~0.5 s, a project-item edit one tree-traversal step, a
 * scene-detection pass up to 15 s. A larger configured budget is never lowered. */
const BATCH_ITEM_BUDGET_MS: Readonly<Record<string, readonly [argument: string, perItemMs: number]>> = {
  clone_clips: ["clones", 1_000],
  place_clips: ["placements", 1_000],
  trim_clips: ["edits", 1_000],
  import_media: ["filePaths", 500],
  remove_clips: ["targets", 500],
  set_timeline_item_state: ["edits", 300],
  set_track_state: ["edits", 300],
  set_track_locks: ["edits", 300],
  add_markers: ["markers", 200],
  set_project_item_labels: ["labels", 100],
  rename_project_items: ["renames", 100],
  move_project_items: ["projectItemIds", 100],
  set_timeline_selection: ["trackItemIds", 100],
  focus_timeline: ["trackItemIds", 100],
  detect_scene_cuts: ["trackItemIds", 15_000],
};
export const BATCH_BASE_TIMEOUT_MS = 15_000;
/** The bridge request contract's largest command deadline. A batch whose budget
 * would exceed it is split by batch-parts.ts instead of being cut short. */
export const BRIDGE_TIMEOUT_CAP_MS = 300_000;

export function batchItemRule(command: string): readonly [argument: string, perItemMs: number] | undefined {
  return BATCH_ITEM_BUDGET_MS[command];
}

export function batchTimeoutMs(command: string, args: Record<string, unknown>): number | undefined {
  const rule = BATCH_ITEM_BUDGET_MS[command];
  const items = rule ? args[rule[0]] : undefined;
  return rule && Array.isArray(items) && items.length
    ? Math.min(BRIDGE_TIMEOUT_CAP_MS, BATCH_BASE_TIMEOUT_MS + items.length * rule[1]) : undefined;
}

// These handlers perform exact clip preflight and capture their before state in
// the same serialized host command as the edit. A second planning snapshot adds
// latency and can go stale; it provides no additional mutation authorization.
export const HOST_PLANNED_EFFECTS:ReadonlySet<string> = new Set(["apply_video_effect", "apply_audio_effect", "remove_effect", "set_effect_values", "set_effect_keyframes", "edit_effect_keyframes", "set_transform", "set_basic_grade", "set_audio_level", "apply_color_adjustments", "scale_clip_to_fill"]);
