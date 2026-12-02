import { expect, it } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BridgeRequest, BridgeResponse } from '@premiere-uxp/contracts';
import { HostExecutor } from '../../apps/mcp-server/src/host-executor.js';
import { AuditLog, ReceiptStore } from '../../apps/mcp-server/src/audit.js';
import { EXPORT_TIMEOUT_MS } from '../../apps/mcp-server/src/host-command-policy.js';
import { freshTestDirectory } from '../helpers/workspace.js';

async function fixture(defaultTimeoutMs = 15_000) {
  const directory = await freshTestDirectory('export-timeout-' + randomUUID()), requests: BridgeRequest[] = [];
  const bridge = { async call(request: BridgeRequest): Promise<BridgeResponse> {
    requests.push(request);
    // The generic planning path reads one project snapshot before dispatch.
    if (request.command === 'inspect_project') return { version: 1, id: request.id, ok: true, durationMs: 1, result: snapshot };
    return { version: 1, id: request.id, ok: true, durationMs: 1, result: { status: 'pass', errors: [] } };
  } };
  const host = new HostExecutor(bridge as any, new AuditLog(path.join(directory, 'audit.jsonl')), new ReceiptStore(path.join(directory, 'receipts.json')), defaultTimeoutMs);
  return { host, requests };
}
const pins = { expectedProjectId: 'p', expectedSequenceId: 's', expectedSequenceName: 'S' };
const snapshot = { projectId: 'p', projectName: 'P', projectPath: 'C:/work/p.prproj', capturedAt: new Date().toISOString(), activeSequence: null, sequences: [{ id: 's', name: 'S' }],
  projectItems: [], projectItemLimit: 500, projectItemsTruncated: false, offlineMediaIds: [], proxyAttachments: [], markers: [], mogrtItems: [], effects: [], audioState: [], unsupportedFields: [] };

it('waits the 300 s export budget instead of the 15 s default (agent-bridge exports took 16-18 s, 2026-11-06 agent-bridge #3)', async () => {
  const f = await fixture();
  await f.host.mutate('export_sequence', { ...pins, outputPath: 'C:/out/review.mp4', presetPath: 'C:/presets/h264.epr', exportFull: true }, randomUUID());
  expect(EXPORT_TIMEOUT_MS).toBe(300_000);
  expect(f.requests.filter(request => request.command === 'export_sequence').map(request => request.timeoutMs)).toEqual([300_000]);
});

it('keeps other delivery commands at the default and never lowers a longer configured budget', async () => {
  const f = await fixture();
  await f.host.mutate('export_frame', { ...pins, outputPath: 'C:/out/frame.png', timeSeconds: 1 }, randomUUID());
  expect(f.requests.filter(request => request.command === 'export_frame').map(request => request.timeoutMs)).toEqual([15_000]);
  const longer = await fixture(400_000);
  await longer.host.mutate('export_sequence', { ...pins, outputPath: 'C:/out/review.mp4', presetPath: 'C:/presets/h264.epr', exportFull: true }, randomUUID());
  expect(longer.requests.filter(request => request.command === 'export_sequence').map(request => request.timeoutMs)).toEqual([400_000]);
});
