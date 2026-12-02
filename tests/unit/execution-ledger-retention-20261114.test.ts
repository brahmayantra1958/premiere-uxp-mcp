import { describe, expect, it } from 'vitest';
import type { BridgeRequest } from '../../apps/uxp-plugin/src/wire.js';
import { CommandExecutionLedger } from '../../apps/uxp-plugin/src/command-execution-ledger.js';

const request = (id: string, command: string): BridgeRequest => ({ version: 1, id, command, args: { expectedProjectId: 'p' }, timeoutMs: 15_000 } as BridgeRequest);
const finish = (ledger: CommandExecutionLedger, id: string, result: unknown) => ledger.complete({ version: 1, id, ok: true, durationMs: 1, result } as any);

describe('the panel ledger keeps edit evidence, not read results (2026-11-14 place/move crash review)', () => {
  it('releases a finished project snapshot read and lets the same read ID run again', () => {
    const ledger = new CommandExecutionLedger(), snapshot = { effects: Array.from({ length: 1000 }, (_, i) => ({ i })) };
    expect(ledger.begin(request('r1', 'inspect_project'))).toBeUndefined();
    expect(ledger.inspect(['r1']).commands[0]).toMatchObject({ id: 'r1', state: 'running' });
    finish(ledger, 'r1', snapshot);
    expect(ledger.inspect(['r1']).commands[0]).toEqual({ id: 'r1', state: 'unknown' });
    expect(ledger.begin(request('r1', 'inspect_project'))).toBeUndefined();
  });
  it.each(['get_agent_context', 'query_timeline', 'read_track_locks', 'premiere_ping'])('releases %s on completion', command => {
    const ledger = new CommandExecutionLedger();
    ledger.begin(request('r', command)); finish(ledger, 'r', { status: 'pass' });
    expect(ledger.inspect(['r']).commands[0]!.state).toBe('unknown');
  });
  it.each(['move_clips', 'place_clips', 'inspect_native_masks'])('keeps the full terminal response of %s for recovery', command => {
    const ledger = new CommandExecutionLedger(), result = { status: 'pass', after: { items: [1, 2] } };
    ledger.begin(request('m', command)); finish(ledger, 'm', result);
    expect(ledger.inspect(['m']).commands[0]).toMatchObject({ state: 'complete', command, response: { id: 'm', result } });
    expect(ledger.begin(request('m', command))).toMatchObject({ id: 'm', result });
  });
});
