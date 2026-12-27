import { Test, TestingModule } from '@nestjs/testing';
import { ScoringService, issuerTrustMultiplier } from './scoring.service';
import { DATABASE_POOL } from '../database/database.module';

function makeRow(
  job_type: string,
  rating: number,
  weight: number,
  ageSeconds = 0,
  extra: Record<string, unknown> = {},
) {
  const timestamp = Math.floor(Date.now() / 1000) - ageSeconds;
  return {
    job_type,
    rating,
    weight,
    timestamp: String(timestamp),
    disputed: false,
    issuer_status: 'active',
    issuer_stake: undefined,
    ...extra,
  };
}

describe('ScoringService', () => {
  let service: ScoringService;
  let mockPool: { query: jest.Mock };

  beforeEach(async () => {
    mockPool = { query: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScoringService,
        { provide: DATABASE_POOL, useValue: mockPool },
      ],
    }).compile();
    service = module.get<ScoringService>(ScoringService);
  });

  it('returns score 0 with no attestations', async () => {
    mockPool.query.mockResolvedValue({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBe(0);
    expect(result.attestationCount).toBe(0);
    expect(result.breakdown).toEqual({});
    expect(result.schemaBreakdown).toEqual({});
    expect(result.algorithmVersion).toBe('v2');
  });

  it('computes correct score for a single attestation', async () => {
    mockPool.query
      .mockResolvedValueOnce({ rows: [makeRow('delivery', 400, 1)] })
      .mockResolvedValueOnce({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBeCloseTo(4.0, 1);
    expect(result.breakdown['delivery']).toBeCloseTo(4.0, 1);
    expect(result.attestationCount).toBe(1);
  });

  it('computes weighted average across two attestations', async () => {
    mockPool.query
      .mockResolvedValueOnce({
        rows: [makeRow('delivery', 500, 2), makeRow('delivery', 300, 1)],
      })
      .mockResolvedValueOnce({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBeCloseTo(4.33, 1);
    expect(result.attestationCount).toBe(2);
  });

  it('produces per-category breakdown', async () => {
    mockPool.query
      .mockResolvedValueOnce({
        rows: [makeRow('delivery', 480, 1), makeRow('rideshare', 420, 1)],
      })
      .mockResolvedValueOnce({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.breakdown['delivery']).toBeCloseTo(4.8, 1);
    expect(result.breakdown['rideshare']).toBeCloseTo(4.2, 1);
  });

  it('time decay reduces influence of old attestations', async () => {
    const OLD = 730 * 86400;
    mockPool.query
      .mockResolvedValueOnce({
        rows: [makeRow('delivery', 500, 1, 0), makeRow('delivery', 100, 1, OLD)],
      })
      .mockResolvedValueOnce({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBeGreaterThan(3.0);
  });

  it('excludes disputed attestations and delisted issuers', async () => {
    mockPool.query
      .mockResolvedValueOnce({
        rows: [
          makeRow('delivery', 500, 1, 0, { disputed: false, issuer_status: 'active' }),
          makeRow('delivery', 100, 5, 0, { disputed: true, issuer_status: 'active' }),
          makeRow('delivery', 100, 5, 0, { disputed: false, issuer_status: 'delisted' }),
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBe(5);
    expect(result.attestationCount).toBe(1);
    expect(result.disputedCount).toBe(1);
  });

  it('includes schema_attestations in schemaBreakdown and overall score', async () => {
    const now = String(Math.floor(Date.now() / 1000));
    mockPool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            schema_id: 'aa'.repeat(32),
            score: 490,
            weight: 2,
            timestamp: now,
            issuer_status: 'active',
          },
        ],
      });
    const result = await service.computeScore('GWORKER');
    expect(result.score).toBeCloseTo(4.9, 1);
    expect(result.schemaBreakdown?.['aa'.repeat(32)]).toBeCloseTo(4.9, 1);
    expect(result.attestationCount).toBe(1);
  });

  it('SQL query filters revoked attestations', async () => {
    mockPool.query.mockResolvedValue({ rows: [] });
    await service.computeScore('GWORKER');
    const sql = mockPool.query.mock.calls[0][0] as string;
    expect(sql).toContain('revoked = false');
  });

  it('computes issuer trust multiplier by status and stake', () => {
    expect(issuerTrustMultiplier('delisted', '1000000000')).toBe(0);
    expect(issuerTrustMultiplier('suspended', '1000000000')).toBe(0.25);
    expect(issuerTrustMultiplier('active')).toBe(1);
    expect(issuerTrustMultiplier('active', '1000000000')).toBeGreaterThan(2);
    expect(issuerTrustMultiplier('active', '999999999999')).toBe(3);
  });
});
