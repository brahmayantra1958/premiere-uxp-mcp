import { describe, expect, it } from 'vitest';
import { exactTicksFromSeconds, snapTicksToFrameGrid } from '../../apps/uxp-plugin/src/tick-conversion.js';
import { placementDurationTicks } from '../../apps/uxp-plugin/src/placement-interval.js';

const frame30 = '8467200000', frameNtsc = '8475667200';
const frames = (count: number | bigint, frame = frame30) => String(BigInt(count) * BigInt(frame));

describe('subclip snapping and placement prediction share one decimal-noise rule (2026-11-06 G10-2)', () => {
  it('reads a 6-decimal 3.933333 s as frame 118 in both create_subclip and place_clips', () => {
    expect(snapTicksToFrameGrid(exactTicksFromSeconds(3.933333), frame30)).toEqual({ ticks: frames(118), frame: '118', snapped: true });
    expect(placementDurationTicks(3.933333, frame30)).toBe(frames(118));
    expect(placementDurationTicks(111.133333, frame30)).toBe(frames(3334));
  });

  it('keeps flooring real partial frames, including the recorded 5.372 s audio at 29.97 fps', () => {
    expect(placementDurationTicks(5.372, frameNtsc)).toBe(frames(160, frameNtsc));
    expect(placementDurationTicks(12, '10594584000')).toBe(frames(287, '10594584000'));
    expect(snapTicksToFrameGrid(exactTicksFromSeconds(5.372), frameNtsc)).toBeNull();
  });

  it('refuses a subclip time 1/2000 frame off the grid, which the old 1/1000 rule snapped', () => {
    const halfThousandth = (160n * 8467200000n) - 8467200000n / 2000n;
    expect(snapTicksToFrameGrid(String(halfThousandth), frame30)).toBeNull();
  });

  it('treats one frame minus decimal noise as one frame and still rejects shorter durations', () => {
    expect(placementDurationTicks(0.033333, frame30)).toBe(frames(1));
    expect(() => placementDurationTicks(0.02, frame30)).toThrow('PLACEMENT_DURATION_BELOW_ONE_FRAME');
  });
});
