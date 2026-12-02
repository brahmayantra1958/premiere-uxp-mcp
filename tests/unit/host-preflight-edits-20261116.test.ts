import { describe, expect, it, vi } from "vitest";
import { HOST_PREFLIGHT_EDITS, prepareHostMutation } from "../../apps/mcp-server/src/host-mutation-plan.js";

/** 2026-11-16: the DMZ nested-sequence loop read the whole project (~340 KB)
 * before nearly every edit; Premiere crashed in that loop at 10:53. */
const pins = { expectedProjectId: "p", expectedSequenceId: "s" };
const snapshot = { projectId: "p", projectName: "P", projectPath: "C:/work/p.prproj", capturedAt: new Date().toISOString(),
  activeSequence: null, sequences: [{ id: "s", name: "S" }], projectItems: [], projectItemLimit: Number.MAX_SAFE_INTEGER,
  projectItemsTruncated: false, offlineMediaIds: [], proxyAttachments: [], markers: [], mogrtItems: [], effects: [], audioState: [], unsupportedFields: [] };
function harness() {
  const read = vi.fn(async () => snapshot), rows: any[] = [];
  return { read, rows, audit: { append: vi.fn(async (row: any) => { rows.push(row); }) } as any };
}

describe("tracked host edits skip the full project planning read", () => {
  it("covers the DMZ loop's hot edits and the project-item edits", () => {
    for (const command of ["create_sequence", "place_on_new_layer", "set_timeline_item_state", "move_project_items", "rename_project_items", "set_project_item_labels"]) {
      expect(HOST_PREFLIGHT_EDITS.has(command)).toBe(true);
    }
  });

  it.each([...HOST_PREFLIGHT_EDITS])("%s records a host preflight plan without reading the project", async (command) => {
    const h = harness();
    expect(await prepareHostMutation(command, { ...pins }, "id", undefined, h.read, h.audit)).toBeUndefined();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.rows).toEqual([expect.objectContaining({ kind: "host-preflight-plan", command, commandId: "id" })]);
  });

  it("refuses a moved edit without exact project and sequence pins, before any read", async () => {
    const h = harness();
    for (const args of [{}, { expectedProjectId: "p" }, { expectedSequenceId: "s" }]) {
      await expect(prepareHostMutation("create_sequence", args, "id", undefined, h.read, h.audit)).rejects.toThrow("EXACT_EDIT_TARGET_REQUIRED");
    }
    expect(h.read).not.toHaveBeenCalled();
    expect(h.rows).toEqual([]);
  });

  it.each(["set_track_state", "move_clip_to_track", "apply_transition", "insert_editable_graphic"])("%s keeps its server planning baseline", async (command) => {
    const h = harness(), args = { ...pins, expectedSequenceName: "S" };
    const plan = await prepareHostMutation(command, args, "id", undefined, h.read, h.audit);
    expect(h.read).toHaveBeenCalledWith("inspect_project", args);
    expect(plan).toMatchObject({ baseProjectId: "p", workingProjectPath: "C:/work/p.prproj" });
    expect(h.rows).toEqual([expect.objectContaining({ kind: "plan", commandId: "id" })]);
  });
});
