import { describe, expect, it, vi } from "vitest";
import { uxpModules } from "../helpers/uxp-modules.js";
import { newlyDisplacedByMove, trackOrderIssues } from "../../apps/uxp-plugin/src/track-item-order.js";

const TPS = 254016000000;
const FRAME = 10584000000n; // 24 fps
const frames = (count: number) => BigInt(count) * FRAME;
const tickTime = (ticks: bigint) => ({ ticks: String(ticks), seconds: Number(ticks) / TPS });
const item = (id: string, trackIndex: number, startFrame: number) => ({ id, name: id, mediaType: "video", trackIndex, start: { ticks: String(frames(startFrame)) } });

describe("track item list order", () => {
  it("names every clip that starts before an earlier-listed clip on its own track", () => {
    // 2026-11-15 shape: a staged clip moved to frame 229 stayed first in the list.
    const items = [item("b2", 0, 229), item("s1", 0, 0), item("s2", 0, 52), item("s3", 0, 301), item("v2", 1, 10), item("v2b", 1, 5)];
    expect(trackOrderIssues(items)).toEqual([
      { mediaType: "video", trackIndex: 0, displaced: [{ id: "s1", name: "s1", startTicks: String(frames(0)) }, { id: "s2", name: "s2", startTicks: String(frames(52)) }] },
      { mediaType: "video", trackIndex: 1, displaced: [{ id: "v2b", name: "v2b", startTicks: String(frames(5)) }] },
    ]);
    expect(trackOrderIssues([item("a", 0, 0), item("b", 0, 10), item("c", 1, 0)])).toEqual([]);
  });

  it("blames a move only for clips it newly displaces", () => {
    const sorted = [item("a", 0, 0), item("b", 0, 20), item("staged", 0, 6000)];
    expect(newlyDisplacedByMove(sorted, "staged", String(frames(40)))).toEqual([]);
    expect(newlyDisplacedByMove(sorted, "staged", String(frames(10))).map((clip) => clip.id)).toEqual(["staged"]);
    expect(newlyDisplacedByMove(sorted, "a", String(frames(30))).map((clip) => clip.id)).toEqual(["b"]);
    const affected = [item("late", 0, 229), item("early", 0, 0), item("next", 0, 52)];
    expect(newlyDisplacedByMove(affected, "early", String(frames(1)))).toEqual([]);
  });
});

/** Fake Premiere track whose createMoveAction changes times but keeps each
 * clip's list index, as the 2026-11-15 receipts showed. */
function fixture(startFrames: number[]) {
  const clips = startFrames.map((startFrame, index) => {
    let start = frames(startFrame), end = frames(startFrame + 10);
    const source = { name: `clip-${index}`, getId: () => `source-${index}`, getMediaFilePath: () => `C:/clip-${index}.mov`, isSequence: () => false, isOffline: () => false };
    return { source, getName: () => `clip-${index}`, getProjectItem: () => source, getStartTime: () => tickTime(start), getEndTime: () => tickTime(end),
      getInPoint: () => tickTime(0n), getOutPoint: () => tickTime(frames(10)), isDisabled: () => false, getSpeed: () => 1, isSpeedReversed: () => false,
      getComponentChain: () => ({ getComponentCount: () => 0 }),
      createMoveAction: (offset: any) => () => { const delta = BigInt(offset.ticks); start += delta; end += delta; } };
  });
  const track = { getTrackItems: (type: number) => (type === 1 ? clips : []), isMuted: () => false };
  const sequence = { guid: "s", name: "Sequence", getTimebase: () => String(FRAME), getVideoTrackCount: () => 1, getAudioTrackCount: () => 0, getCaptionTrackCount: () => 0,
    getVideoTrack: () => track, getEndTime: () => tickTime(frames(9000)),
    getSettings: () => ({ getVideoFrameRect: () => ({ width: 640, height: 360 }), getVideoFrameRate: () => ({ value: 24 }) }) };
  const root = { getId: () => "root", getItems: () => clips.map((clip) => clip.source) };
  const executeTransaction = vi.fn((work: any) => { const deferred: any[] = []; work({ addAction: (action: any) => deferred.push(action) }); deferred.forEach((action) => action()); return true; });
  const project = { guid: "p", path: "C:/scratch/project.prproj", getActiveSequence: () => sequence, getRootItem: () => root, lockedAccess: (work: any) => work(), executeTransaction };
  const load = uxpModules({ Project: { getActiveProject: () => project }, ClipProjectItem: { cast: (raw: any) => raw }, FolderItem: { cast: (raw: any) => (raw === root ? raw : null) },
    Constants: { TrackItemType: { CLIP: 1, TRANSITION: 2 }, MediaType: { VIDEO: "video", AUDIO: "audio" } },
    TickTime: { createWithSeconds: (seconds: number) => tickTime(BigInt(Math.round(seconds * TPS))), createWithTicks: (ticks: string) => tickTime(BigInt(ticks)), TIME_ZERO: tickTime(0n) } });
  load("apps/uxp-plugin/src/work-follow.ts").workFollow.enabled = false;
  const host = new (load("apps/uxp-plugin/src/premiere-host.ts").PremiereHost)();
  const move = (index: number, toFrame: number) => {
    const from = startFrames[index]!;
    return host.dispatch({ version: 1, id: `move-${index}-${toFrame}`, command: "move_clips", timeoutMs: 5000, args: {
      expectedProjectId: "p", expectedSequenceId: "s", expectedSequenceName: "Sequence",
      move: { trackItemId: `video:0:${frames(from)}:source-${index}`, expectedProjectItemId: `source-${index}`, expectedMediaType: "video", expectedTrackIndex: 0,
        expectedStartSeconds: Number(frames(from)) / TPS, expectedEndSeconds: Number(frames(from + 10)) / TPS, offsetSeconds: (toFrame - from) / 24 } } });
  };
  return { host, clips, executeTransaction, move, load };
}

describe("move_clips keeps Premiere's track clip list in time order", () => {
  it("refuses a staged clip moved past other clips before any transaction", async () => {
    const { move, executeTransaction, clips } = fixture([0, 20, 6000]);
    // Frames 10-20 are empty, so only the list-order guard can refuse this move.
    const error = await move(2, 10).catch((caught: any) => caught);
    expect(error).toMatchObject({ code: "MOVE_WOULD_BREAK_TRACK_ORDER" });
    expect(error.message).toContain("No edit was made");
    expect(executeTransaction).not.toHaveBeenCalled();
    expect(clips[2]!.getStartTime().ticks).toBe(String(frames(6000)));
  });

  it("still moves a clip between its neighbouring clips", async () => {
    const { move, executeTransaction, clips } = fixture([0, 20, 6000]);
    const response = await move(2, 40);
    expect(response).toMatchObject({ status: "pass", errors: [] });
    expect(executeTransaction).toHaveBeenCalledOnce();
    expect(clips[2]!.getStartTime().ticks).toBe(String(frames(40)));
    expect(response.after.trackOrderIssues).toBeUndefined();
  });

  it("reports displaced clips in sequence snapshots and compares clone content order-free", async () => {
    const { move, load } = fixture([229, 0, 52, 400]);
    const response = await move(3, 450);
    expect(response.status).toBe("pass");
    expect(response.after.trackOrderIssues).toEqual([{ mediaType: "video", trackIndex: 0,
      displaced: [{ id: `video:0:0:source-1`, name: "clip-1", startTicks: "0" }, { id: `video:0:${frames(52)}:source-2`, name: "clip-2", startTicks: String(frames(52)) }] }]);
    const { sequenceContentSignature } = load("apps/uxp-plugin/src/host-sequence.ts");
    const source = response.after;
    const clone = { ...source, items: [...source.items].sort((a: any, b: any) => (BigInt(a.start.ticks) < BigInt(b.start.ticks) ? -1 : 1)) };
    expect(clone.items.map((clip: any) => clip.name)).not.toEqual(source.items.map((clip: any) => clip.name));
    expect(sequenceContentSignature(clone)).toBe(sequenceContentSignature(source));
    expect(sequenceContentSignature({ ...clone, items: clone.items.slice(1) })).not.toBe(sequenceContentSignature(source));
  });
});

describe("query_timeline reports displaced clips from identities it already read", () => {
  it("adds trackOrderIssues to the page only when the list is out of time order", async () => {
    const pins = { expectedProjectId: "p", expectedSequenceId: "s" };
    const affected = await fixture([229, 0, 52, 400]).host.dispatch({ version: 1, id: "query-affected", command: "query_timeline", timeoutMs: 5000, args: pins });
    expect(affected.page.trackOrderIssues).toEqual([{ mediaType: "video", trackIndex: 0,
      displaced: [{ id: "video:0:0:source-1", name: "clip-1", startTicks: "0" }, { id: `video:0:${frames(52)}:source-2`, name: "clip-2", startTicks: String(frames(52)) }] }]);
    const ordered = await fixture([0, 52, 229]).host.dispatch({ version: 1, id: "query-ordered", command: "query_timeline", timeoutMs: 5000, args: pins });
    expect(ordered.items).toHaveLength(3);
    expect(ordered.page.trackOrderIssues).toBeUndefined();
  });
});
