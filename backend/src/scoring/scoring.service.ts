import { Injectable, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import { DATABASE_POOL } from '../database/database.module';
import { ReputationScoreResult } from './dto/score-result.dto';

interface LegacyRow {
  job_type: string;
  rating: number;
  weight: number;
  timestamp: string;
  disputed?: boolean;
  issuer_status?: string;
  issuer_stake?: string;
}

interface SchemaRow {
  schema_id: string;
  score: number;
  weight: number;
  timestamp: string;
  issuer_status?: string;
  issuer_stake?: string;
}

/**
 * Scoring engine v2 — computes weighted, time-decayed, issuer-trust-weighted
 * reputation scores across both legacy `attestations` and schema-agnostic
 * `schema_attestations`.
 *
 * Trust weighting:
 *   - `delisted` issuers carry weight 0 (excluded from score)
 *   - `suspended` issuers carry weight multiplier 0.25
 *   - `active` (or unindexed) issuers scale gently with stake:
 *       clamp(1 + log10(1 + stake_xlm), 1.0, 3.0)
 *
 * Disputed attestations are excluded from the score and surfaced in `disputedCount`.
 */
@Injectable()
export class ScoringService {
  readonly ALGORITHM_VERSION = 'v2';

  /** Exponential decay constant λ (per day). Half-life ≈ 693 days. */
  readonly DECAY_LAMBDA = 0.001;

  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {}

  async computeScore(workerAddress: string): Promise<ReputationScoreResult> {
    const legacyResult = await this.pool.query<LegacyRow>(
      `SELECT a.job_type, a.rating, a.weight, a.timestamp,
              COALESCE(a.disputed, false) AS disputed,
              i.status AS issuer_status,
              i.stake  AS issuer_stake
         FROM attestations a
         LEFT JOIN issuers i ON i.address = a.issuer_address
        WHERE a.subject_address = $1
          AND a.revoked = false`,
      [workerAddress],
    );

    let schemaRows: SchemaRow[] = [];
    try {
      const schemaResult = await this.pool.query<SchemaRow>(
        `SELECT s.schema_id, s.score, s.weight, s.timestamp,
                i.status AS issuer_status,
                i.stake  AS issuer_stake
           FROM schema_attestations s
           LEFT JOIN issuers i ON i.address = s.issuer_address
          WHERE s.subject_address = $1
            AND s.revoked = false`,
        [workerAddress],
      );
      schemaRows = schemaResult?.rows ?? [];
    } catch {
      schemaRows = [];
    }

    const legacyRows = legacyResult.rows ?? [];
    if (legacyRows.length === 0 && schemaRows.length === 0) {
      return {
        score: 0,
        breakdown: {},
        schemaBreakdown: {},
        attestationCount: 0,
        disputedCount: 0,
        algorithmVersion: this.ALGORITHM_VERSION,
      };
    }

    const nowSeconds = Date.now() / 1000;
    const categoryWeightedSum: Record<string, number> = {};
    const categoryWeightSum: Record<string, number> = {};
    const schemaWeightedSum: Record<string, number> = {};
    const schemaWeightSum: Record<string, number> = {};
    let overallWeightedSum = 0;
    let overallWeightSum = 0;
    let attestationCount = 0;
    let disputedCount = 0;

    for (const row of legacyRows) {
      if (row.disputed) {
        disputedCount += 1;
        continue;
      }
      const trust = issuerTrustMultiplier(row.issuer_status, row.issuer_stake);
      if (trust === 0) continue;

      const ageDays = Math.max(0, (nowSeconds - Number(row.timestamp)) / 86400);
      const effectiveWeight = row.weight * trust * Math.exp(-this.DECAY_LAMBDA * ageDays);
      const normalizedRating = row.rating / 100;

      categoryWeightedSum[row.job_type] =
        (categoryWeightedSum[row.job_type] ?? 0) + effectiveWeight * normalizedRating;
      categoryWeightSum[row.job_type] =
        (categoryWeightSum[row.job_type] ?? 0) + effectiveWeight;

      overallWeightedSum += effectiveWeight * normalizedRating;
      overallWeightSum += effectiveWeight;
      attestationCount += 1;
    }

    for (const row of schemaRows) {
      const trust = issuerTrustMultiplier(row.issuer_status, row.issuer_stake);
      if (trust === 0) continue;

      const ageDays = Math.max(0, (nowSeconds - Number(row.timestamp)) / 86400);
      const effectiveWeight = row.weight * trust * Math.exp(-this.DECAY_LAMBDA * ageDays);
      const normalizedRating = row.score / 100;

      schemaWeightedSum[row.schema_id] =
        (schemaWeightedSum[row.schema_id] ?? 0) + effectiveWeight * normalizedRating;
      schemaWeightSum[row.schema_id] =
        (schemaWeightSum[row.schema_id] ?? 0) + effectiveWeight;

      overallWeightedSum += effectiveWeight * normalizedRating;
      overallWeightSum += effectiveWeight;
      attestationCount += 1;
    }

    const breakdown: Record<string, number> = {};
    for (const category of Object.keys(categoryWeightedSum)) {
      breakdown[category] =
        categoryWeightSum[category] > 0
          ? round2(categoryWeightedSum[category] / categoryWeightSum[category])
          : 0;
    }

    const schemaBreakdown: Record<string, number> = {};
    for (const schemaId of Object.keys(schemaWeightedSum)) {
      schemaBreakdown[schemaId] =
        schemaWeightSum[schemaId] > 0
          ? round2(schemaWeightedSum[schemaId] / schemaWeightSum[schemaId])
          : 0;
    }

    return {
      score: overallWeightSum > 0 ? round2(overallWeightedSum / overallWeightSum) : 0,
      breakdown,
      schemaBreakdown,
      attestationCount,
      disputedCount,
      algorithmVersion: this.ALGORITHM_VERSION,
    };
  }
}

/**
 * Compute issuer trust multiplier from registry status and staked stroops.
 * 1 XLM = 10_000_000 stroops.
 */
export function issuerTrustMultiplier(status?: string, stakeStroops?: string): number {
  if (status === 'delisted') return 0;
  if (status === 'suspended') return 0.25;
  if (!stakeStroops) return 1;
  const xlm = Math.max(0, Number(stakeStroops) / 10_000_000);
  return Math.min(3, Math.max(1, 1 + Math.log10(1 + xlm)));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
