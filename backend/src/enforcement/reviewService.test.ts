import { describe, expect, test, vi } from 'vitest';
import { ReviewService } from './reviewService.js';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';

function makeDeps() {
  const pendingFlag = {
    id: 7,
    account: ALICE,
    txHash: 'hash-1',
    score: 90,
    tier: 'high' as const,
    reasons: [{ rule: 'denylist', score: 100, detail: 'x' }],
    status: 'approved' as const,
    createdAt: new Date(),
    resolvedAt: new Date(),
    resolvedBy: 'ops',
    resolutionNote: null,
  };
  const flags = {
    resolve: vi.fn().mockResolvedValue(pendingFlag),
    reopen: vi.fn().mockResolvedValue(undefined),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const contract = { flagAndFreeze: vi.fn().mockResolvedValue('ontxhash') };
  const service = new ReviewService({
    flags: flags as never,
    audit: audit as never,
    contract: contract as never,
  });
  return { service, flags, audit, contract };
}

describe('ReviewService.approve', () => {
  test('resolves the flag, freezes on-chain, and records the audit trail', async () => {
    const { service, flags, audit, contract } = makeDeps();

    const result = await service.approve(7, 'ops@guardian', 'confirmed');

    expect(flags.resolve).toHaveBeenCalledWith(7, 'approved', 'ops@guardian', 'confirmed');
    expect(contract.flagAndFreeze).toHaveBeenCalledWith(
      ALICE,
      expect.stringContaining('denylist'),
    );
    expect(result?.onChainTx).toBe('ontxhash');
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('freeze_approved');
  });

  test('returns null for an already-resolved flag without touching the chain', async () => {
    const { service, flags, contract } = makeDeps();
    flags.resolve.mockResolvedValue(null);

    const result = await service.approve(7, 'ops', null);

    expect(result).toBeNull();
    expect(contract.flagAndFreeze).not.toHaveBeenCalled();
  });

  test('reopens the flag and records failure when on-chain freeze fails', async () => {
    const { service, flags, audit, contract } = makeDeps();
    contract.flagAndFreeze.mockRejectedValue(new Error('rpc down'));

    await expect(service.approve(7, 'ops', null)).rejects.toThrow('rpc down');

    expect(flags.reopen).toHaveBeenCalledWith(7);
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('enforcement_failed');
  });
});

describe('ReviewService.dismiss', () => {
  test('resolves as dismissed with audit, never calls the contract', async () => {
    const { service, flags, audit, contract } = makeDeps();

    await service.dismiss(7, 'ops', 'false positive');

    expect(flags.resolve).toHaveBeenCalledWith(7, 'dismissed', 'ops', 'false positive');
    expect(contract.flagAndFreeze).not.toHaveBeenCalled();
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('flag_dismissed');
  });
});
