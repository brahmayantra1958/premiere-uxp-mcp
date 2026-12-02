/** Track item list order, as Premiere reports it through Track.getTrackItems().
 *
 * Premiere keeps a clip moved with TrackItem.createMoveAction at its old index
 * in the track's item list; only its times change. 2026-11-15 receipts: every
 * clip placed in a staging area after the last clip and then moved into the
 * timeline kept its last-list index. Playback and the timeline view then skip
 * each clip that starts before an earlier-listed clip on the same track: all
 * nine black clips of that sequence were exactly those clips (HUD overlays in
 * the same position vanished without turning the frame black), and the
 * sequence end stopped three frames short of its last clip. A duplicated
 * sequence was rebuilt in time order and rendered every clip.
 *
 * API order is the only evidence of this state. Callers must pass items in the
 * order Premiere listed them; a time-sorted copy hides the defect. */

export type OrderedTrackItem = {
  id: string;
  name?: unknown;
  mediaType: unknown;
  trackIndex: unknown;
  start: { ticks?: unknown };
};

export type DisplacedTrackItem = { id: string; name: string; startTicks: string };
export type TrackOrderIssue = { mediaType: string; trackIndex: number; displaced: DisplacedTrackItem[] };

function startTicks(item: OrderedTrackItem): bigint | undefined {
  const ticks = String(item.start?.ticks ?? "");
  return /^-?\d+$/.test(ticks) ? BigInt(ticks) : undefined;
}

/** Every clip that starts before some earlier-listed clip on its own track. A
 * time-ordered track returns no issue. Clips at equal starts are not displaced.
 * A clip without readable start ticks is skipped, never guessed. */
export function trackOrderIssues(items: readonly OrderedTrackItem[]): TrackOrderIssue[] {
  const tracks = new Map<string, { mediaType: string; trackIndex: number; latestStart: bigint; displaced: DisplacedTrackItem[] }>();
  for (const item of items) {
    const key = `${String(item.mediaType)}:${String(item.trackIndex)}`;
    const start = startTicks(item);
    if (start === undefined) continue;
    const track = tracks.get(key);
    if (!track) {
      tracks.set(key, { mediaType: String(item.mediaType), trackIndex: Number(item.trackIndex), latestStart: start, displaced: [] });
    } else if (start < track.latestStart) {
      track.displaced.push({ id: item.id, name: String(item.name ?? ""), startTicks: start.toString() });
    } else {
      track.latestStart = start;
    }
  }
  return [...tracks.values()]
    .filter((track) => track.displaced.length)
    .map(({ mediaType, trackIndex, displaced }) => ({ mediaType, trackIndex, displaced }));
}

/** Clips that one createMoveAction would newly displace: the moved clip keeps
 * its list index and only its start changes. Clips displaced already are not
 * blamed on this move, so an affected track can still be edited in place. */
export function newlyDisplacedByMove(items: readonly OrderedTrackItem[], movedId: string, destinationStartTicks: string): DisplacedTrackItem[] {
  const known = new Set(trackOrderIssues(items).flatMap((track) => track.displaced.map((item) => item.id)));
  const moved = items.map((item) => (item.id === movedId ? { ...item, start: { ticks: destinationStartTicks } } : item));
  return trackOrderIssues(moved).flatMap((track) => track.displaced).filter((item) => !known.has(item.id));
}
