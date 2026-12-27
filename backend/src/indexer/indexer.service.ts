import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Inject,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Pool } from 'pg';
import { rpc as SorobanRpc, xdr, StrKey } from '@stellar/stellar-sdk';
import { DATABASE_POOL } from '../database/database.module';

/**
 * AttestationWrittenEvent — mirrors the on-chain event emitted by
 * attestation-registry/src/events.rs. Field names must stay in sync with
 * the SDK event parsers (sdk/ts/src/events.ts).
 */
export interface AttestationWrittenEvent {
  issuer: string;
  subject: string;
  nonce: bigint;
  jobType: string;
  rating: number;
  weight: number;
  timestamp: number;
}

export interface IssuerRegisteredEvent {
  issuer: string;
  stake: bigint;
}

export interface AttestationRefEvent {
  issuer: string;
  subject: string;
  nonce: bigint;
}

export interface IssuerStatusEvent {
  issuer: string;
  status: 'active' | 'suspended' | 'delisted';
}

export interface StakeUpdatedEvent {
  issuer: string;
  newStake: bigint;
}

export interface SchemaRegisteredEvent {
  schemaId: string;
  creator: string;
  name: string;
  revocable: boolean;
}

export interface SchemaAttestationWrittenEvent {
  schemaId: string;
  issuer: string;
  subject: string;
  nonce: bigint;
  dataHash: string;
  score: number;
  weight: number;
  timestamp: number;
}

export interface SchemaAttestationRevokedEvent {
  schemaId: string;
  issuer: string;
  subject: string;
  nonce: bigint;
}

export interface KeyRotatedEvent {
  oldKey: string;
  newKey: string;
}

@Injectable()
export class IndexerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(IndexerService.name);
  private readonly rpcUrl =
    process.env.SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org';
  private readonly attestationRegistryId =
    process.env.ATTESTATION_REGISTRY_ID ?? '';
  private readonly issuerRegistryId = process.env.ISSUER_REGISTRY_ID ?? '';
  private readonly profileRegistryId = process.env.PROFILE_REGISTRY_ID ?? '';
  private server: SorobanRpc.Server;
  private lastIndexedLedger = 0;
  private polling = false;

  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {
    this.server = new SorobanRpc.Server(this.rpcUrl, { allowHttp: true });
  }

  async onApplicationBootstrap() {
    await this.loadLastIndexedLedger();
    this.logger.log(
      `Indexer starting from ledger ${this.lastIndexedLedger}`,
    );
  }

  /**
   * Poll Soroban RPC for new events every 5 seconds.
   * Uses @nestjs/schedule @Interval; called automatically after bootstrap.
   * Never re-scans full contract state — subscribes to events only.
   */
  @Interval(5000)
  async poll(): Promise<void> {
    if (this.polling) return; // prevent overlap
    if (!this.attestationRegistryId && !this.issuerRegistryId) return;
    this.polling = true;
    try {
      await this.fetchAndPersistEvents();
    } catch (err) {
      this.logger.error('Indexer poll error', err);
    } finally {
      this.polling = false;
    }
  }

  private async fetchAndPersistEvents(): Promise<void> {
    const contractIds: string[] = [];
    if (this.attestationRegistryId) contractIds.push(this.attestationRegistryId);
    if (this.issuerRegistryId) contractIds.push(this.issuerRegistryId);
    if (this.profileRegistryId) contractIds.push(this.profileRegistryId);
    if (contractIds.length === 0) return;

    const filters = contractIds.map((id) => ({ contractId: id, type: 'contract' as const }));

    const result = await this.server.getEvents({
      startLedger: this.lastIndexedLedger || undefined,
      filters,
      limit: 100,
    });

    if (!result.events || result.events.length === 0) return;

    let maxLedger = this.lastIndexedLedger;

    for (const event of result.events) {
      const ledger = event.ledger;
      if (ledger > maxLedger) maxLedger = ledger;

      // Parse and persist based on topic
      const parsed = this.parseEvent(event as unknown as SorobanRpc.Api.RawEventResponse);
      if (parsed?.type === 'attestation_written') {
        await this.persistAttestation(parsed.data as AttestationWrittenEvent, ledger);
      } else if (parsed?.type === 'attestation_revoked') {
        await this.persistAttestationRevoked(parsed.data as AttestationRefEvent);
      } else if (parsed?.type === 'attestation_disputed') {
        await this.persistAttestationDisputed(parsed.data as AttestationRefEvent);
      } else if (parsed?.type === 'issuer_registered') {
        await this.persistIssuer(parsed.data as IssuerRegisteredEvent, ledger);
      } else if (parsed?.type === 'issuer_status') {
        await this.persistIssuerStatus(parsed.data as IssuerStatusEvent);
      } else if (parsed?.type === 'stake_updated') {
        await this.persistStakeUpdated(parsed.data as StakeUpdatedEvent);
      } else if (parsed?.type === 'schema_registered') {
        await this.persistSchema(parsed.data as SchemaRegisteredEvent, ledger);
      } else if (parsed?.type === 'schema_att_written') {
        await this.persistSchemaAttestation(parsed.data as SchemaAttestationWrittenEvent, ledger);
      } else if (parsed?.type === 'schema_att_revoked') {
        await this.persistSchemaAttestationRevoked(parsed.data as SchemaAttestationRevokedEvent);
      } else if (parsed?.type === 'key_rotated') {
        await this.persistKeyRotated(parsed.data as KeyRotatedEvent);
      }
    }

    if (maxLedger > this.lastIndexedLedger) {
      await this.updateLastIndexedLedger(maxLedger + 1);
    }
  }

  private parseEvent(
    event: SorobanRpc.Api.RawEventResponse,
  ): { type: string; data: unknown } | null {
    try {
      if (!event.topic || event.topic.length === 0) return null;
      const topics = event.topic.map((t) => xdr.ScVal.fromXDR(t, 'base64'));
      const firstTopic = topics[0]?.sym()?.toString();

      if (firstTopic === 'attestation_written') {
        return { type: 'attestation_written', data: this.parseAttestationWritten(topics, event) };
      }
      if (firstTopic === 'attestation_revoked') {
        return { type: 'attestation_revoked', data: this.parseAttestationRef(topics, event) };
      }
      if (firstTopic === 'attestation_disputed') {
        return { type: 'attestation_disputed', data: this.parseAttestationDisputed(topics, event) };
      }
      if (firstTopic === 'issuer_registered') {
        return { type: 'issuer_registered', data: this.parseIssuerRegistered(topics, event) };
      }
      if (firstTopic === 'issuer_suspended') {
        return { type: 'issuer_status', data: this.parseIssuerStatus(topics, 'suspended') };
      }
      if (firstTopic === 'issuer_reactivated') {
        return { type: 'issuer_status', data: this.parseIssuerStatus(topics, 'active') };
      }
      if (firstTopic === 'issuer_delisted') {
        return { type: 'issuer_status', data: this.parseIssuerStatus(topics, 'delisted') };
      }
      if (firstTopic === 'stake_updated') {
        return { type: 'stake_updated', data: this.parseStakeUpdated(topics, event) };
      }
      if (firstTopic === 'schema_registered') {
        return { type: 'schema_registered', data: this.parseSchemaRegistered(topics, event) };
      }
      if (firstTopic === 'schema_att_written') {
        return { type: 'schema_att_written', data: this.parseSchemaAttestationWritten(topics, event) };
      }
      if (firstTopic === 'schema_att_revoked') {
        return { type: 'schema_att_revoked', data: this.parseSchemaAttestationRevoked(topics, event) };
      }
      if (firstTopic === 'key_rotated') {
        return { type: 'key_rotated', data: this.parseKeyRotated(topics, event) };
      }
      return null;
    } catch {
      return null;
    }
  }

  private parseAttestationWritten(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): AttestationWrittenEvent | null {
    try {
      const subject = this.scValToAddress(topics[1]);
      if (!subject) return null;

      const data = xdr.ScVal.fromXDR(event.value, 'base64');
      const map = data.map();
      if (!map) return null;

      const get = (key: string) =>
        map.find((e) => e.key().sym()?.toString() === key)?.val();

      return {
        subject,
        issuer: this.scValToAddress(get('issuer')) ?? '',
        nonce: BigInt(get('nonce')?.u64().toString() ?? '0'),
        jobType: this.scValEnumToString(get('job_type')),
        rating: get('rating')?.u32() ?? 0,
        weight: get('weight')?.u32() ?? 0,
        timestamp: Number(get('timestamp')?.u64().toString() ?? '0'),
      };
    } catch {
      return null;
    }
  }

  private parseIssuerRegistered(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): IssuerRegisteredEvent | null {
    try {
      const issuer = this.scValToAddress(topics[1]);
      if (!issuer) return null;

      const data = xdr.ScVal.fromXDR(event.value, 'base64');
      const map = data.map();
      if (!map) return null;

      const get = (key: string) =>
        map.find((e) => e.key().sym()?.toString() === key)?.val();

      const stakeVal = get('stake');
      const stakeI128 = stakeVal?.i128();
      const stake = stakeI128
        ? BigInt(stakeI128.hi().toString()) * BigInt(2 ** 64) +
          BigInt(stakeI128.lo().toString())
        : 0n;

      return { issuer, stake };
    } catch {
      return null;
    }
  }

  private parseAttestationRef(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): AttestationRefEvent | null {
    try {
      const subject = this.scValToAddress(topics[1]);
      if (!subject) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const get = (key: string) => map.find((e) => e.key().sym()?.toString() === key)?.val();
      const issuer = this.scValToAddress(get('issuer'));
      if (!issuer) return null;
      return { subject, issuer, nonce: BigInt(get('nonce')?.u64().toString() ?? '0') };
    } catch {
      return null;
    }
  }

  private parseAttestationDisputed(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): AttestationRefEvent | null {
    try {
      const subject = this.scValToAddress(topics[1]);
      if (!subject) return null;
      const vec = xdr.ScVal.fromXDR(event.value, 'base64').vec();
      if (!vec || vec.length < 2) return null;
      const issuer = this.scValToAddress(vec[0]);
      if (!issuer) return null;
      return { subject, issuer, nonce: BigInt(vec[1].u64().toString()) };
    } catch {
      return null;
    }
  }

  private parseIssuerStatus(
    topics: xdr.ScVal[],
    status: 'active' | 'suspended' | 'delisted',
  ): IssuerStatusEvent | null {
    const issuer = this.scValToAddress(topics[1]);
    return issuer ? { issuer, status } : null;
  }

  private parseStakeUpdated(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): StakeUpdatedEvent | null {
    try {
      const issuer = this.scValToAddress(topics[1]);
      if (!issuer) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const stakeI128 = map.find((e) => e.key().sym()?.toString() === 'new_stake')?.val().i128();
      const newStake = stakeI128
        ? BigInt(stakeI128.hi().toString()) * BigInt(2 ** 64) + BigInt(stakeI128.lo().toString())
        : 0n;
      return { issuer, newStake };
    } catch {
      return null;
    }
  }

  private parseSchemaRegistered(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): SchemaRegisteredEvent | null {
    try {
      const schemaIdBytes = topics[1]?.bytes();
      if (!schemaIdBytes) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const get = (key: string) => map.find((e) => e.key().sym()?.toString() === key)?.val();
      const creator = this.scValToAddress(get('creator'));
      if (!creator) return null;
      return {
        schemaId: Buffer.from(schemaIdBytes).toString('hex'),
        creator,
        name: get('name')?.sym()?.toString() ?? '',
        revocable: get('revocable')?.b() ?? true,
      };
    } catch {
      return null;
    }
  }

  private parseSchemaAttestationWritten(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): SchemaAttestationWrittenEvent | null {
    try {
      const subject = this.scValToAddress(topics[1]);
      if (!subject) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const get = (key: string) => map.find((e) => e.key().sym()?.toString() === key)?.val();
      const issuer = this.scValToAddress(get('issuer'));
      const schemaIdBytes = get('schema_id')?.bytes();
      const dataHashBytes = get('data_hash')?.bytes();
      if (!issuer || !schemaIdBytes || !dataHashBytes) return null;
      return {
        schemaId: Buffer.from(schemaIdBytes).toString('hex'),
        issuer,
        subject,
        nonce: BigInt(get('nonce')?.u64().toString() ?? '0'),
        dataHash: Buffer.from(dataHashBytes).toString('hex'),
        score: get('score')?.u32() ?? 0,
        weight: get('weight')?.u32() ?? 0,
        timestamp: Number(get('timestamp')?.u64().toString() ?? '0'),
      };
    } catch {
      return null;
    }
  }

  private parseSchemaAttestationRevoked(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): SchemaAttestationRevokedEvent | null {
    try {
      const subject = this.scValToAddress(topics[1]);
      if (!subject) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const get = (key: string) => map.find((e) => e.key().sym()?.toString() === key)?.val();
      const issuer = this.scValToAddress(get('issuer'));
      const schemaIdBytes = get('schema_id')?.bytes();
      if (!issuer || !schemaIdBytes) return null;
      return {
        schemaId: Buffer.from(schemaIdBytes).toString('hex'),
        issuer,
        subject,
        nonce: BigInt(get('nonce')?.u64().toString() ?? '0'),
      };
    } catch {
      return null;
    }
  }

  private parseKeyRotated(
    topics: xdr.ScVal[],
    event: SorobanRpc.Api.RawEventResponse,
  ): KeyRotatedEvent | null {
    try {
      const oldKey = this.scValToAddress(topics[1]);
      if (!oldKey) return null;
      const map = xdr.ScVal.fromXDR(event.value, 'base64').map();
      if (!map) return null;
      const newKey = this.scValToAddress(
        map.find((e) => e.key().sym()?.toString() === 'new_key')?.val(),
      );
      return newKey ? { oldKey, newKey } : null;
    } catch {
      return null;
    }
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  async persistAttestation(
    event: AttestationWrittenEvent,
    ledger: number,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO attestations
         (issuer_address, subject_address, nonce, job_type, rating, weight,
          timestamp, ledger_sequence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (issuer_address, subject_address, nonce) DO NOTHING`,
      [
        event.issuer,
        event.subject,
        event.nonce.toString(),
        event.jobType,
        event.rating,
        event.weight,
        event.timestamp.toString(),
        ledger,
      ],
    );
  }

  async persistIssuer(event: IssuerRegisteredEvent, ledger: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO issuers (address, stake, status, ledger_sequence)
       VALUES ($1,$2,'active',$3)
       ON CONFLICT (address) DO NOTHING`,
      [event.issuer, event.stake.toString(), ledger],
    );
  }

  async persistAttestationRevoked(event: AttestationRefEvent): Promise<void> {
    await this.pool.query(
      `UPDATE attestations
          SET revoked = TRUE, disputed = FALSE
        WHERE issuer_address = $1
          AND subject_address = $2
          AND nonce = $3`,
      [event.issuer, event.subject, event.nonce.toString()],
    );
  }

  async persistAttestationDisputed(event: AttestationRefEvent): Promise<void> {
    await this.pool.query(
      `UPDATE attestations
          SET disputed = TRUE
        WHERE issuer_address = $1
          AND subject_address = $2
          AND nonce = $3`,
      [event.issuer, event.subject, event.nonce.toString()],
    );
  }

  async persistIssuerStatus(event: IssuerStatusEvent): Promise<void> {
    await this.pool.query(
      `UPDATE issuers
          SET status = $1
        WHERE address = $2`,
      [event.status, event.issuer],
    );
  }

  async persistStakeUpdated(event: StakeUpdatedEvent): Promise<void> {
    await this.pool.query(
      `UPDATE issuers
          SET stake = $1
        WHERE address = $2`,
      [event.newStake.toString(), event.issuer],
    );
  }

  async persistSchema(event: SchemaRegisteredEvent, ledger: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO schemas (schema_id, creator_address, name, revocable, ledger_sequence)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (schema_id) DO NOTHING`,
      [event.schemaId, event.creator, event.name, event.revocable, ledger],
    );
  }

  async persistSchemaAttestation(
    event: SchemaAttestationWrittenEvent,
    ledger: number,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO schema_attestations
         (schema_id, issuer_address, subject_address, nonce, data_hash, score, weight, timestamp, ledger_sequence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (schema_id, issuer_address, subject_address, nonce) DO NOTHING`,
      [
        event.schemaId,
        event.issuer,
        event.subject,
        event.nonce.toString(),
        event.dataHash,
        event.score,
        event.weight,
        event.timestamp.toString(),
        ledger,
      ],
    );
  }

  async persistSchemaAttestationRevoked(event: SchemaAttestationRevokedEvent): Promise<void> {
    await this.pool.query(
      `UPDATE schema_attestations
          SET revoked = TRUE
        WHERE schema_id = $1
          AND issuer_address = $2
          AND subject_address = $3
          AND nonce = $4`,
      [event.schemaId, event.issuer, event.subject, event.nonce.toString()],
    );
  }

  async persistKeyRotated(event: KeyRotatedEvent): Promise<void> {
    await this.pool.query(
      `UPDATE workers SET address = $1, updated_at = NOW() WHERE address = $2`,
      [event.newKey, event.oldKey],
    );
    await this.pool.query(
      `UPDATE attestations SET subject_address = $1 WHERE subject_address = $2`,
      [event.newKey, event.oldKey],
    );
    await this.pool.query(
      `UPDATE schema_attestations SET subject_address = $1 WHERE subject_address = $2`,
      [event.newKey, event.oldKey],
    );
  }

  // ── Ledger state ─────────────────────────────────────────────────────────

  private async loadLastIndexedLedger(): Promise<void> {
    try {
      const { rows } = await this.pool.query(
        'SELECT last_indexed_ledger FROM indexer_state WHERE id = 1',
      );
      if (rows.length > 0) {
        this.lastIndexedLedger = rows[0].last_indexed_ledger ?? 0;
      }
    } catch {
      // Table may not exist yet (before first migration)
      this.lastIndexedLedger = 0;
    }
  }

  private async updateLastIndexedLedger(ledger: number): Promise<void> {
    this.lastIndexedLedger = ledger;
    try {
      await this.pool.query(
        `UPDATE indexer_state SET last_indexed_ledger = $1, updated_at = NOW() WHERE id = 1`,
        [ledger],
      );
    } catch {
      // Ignore if table isn't ready
    }
  }

  // ── Status ────────────────────────────────────────────────────────────────

  async getStatus(): Promise<{
    lastIndexedLedger: number;
    attestationCount: number;
    issuerCount: number;
  }> {
    try {
      const [att, iss] = await Promise.all([
        this.pool.query('SELECT COUNT(*)::int AS count FROM attestations'),
        this.pool.query('SELECT COUNT(*)::int AS count FROM issuers'),
      ]);
      return {
        lastIndexedLedger: this.lastIndexedLedger,
        attestationCount: att.rows[0]?.count ?? 0,
        issuerCount: iss.rows[0]?.count ?? 0,
      };
    } catch {
      return { lastIndexedLedger: this.lastIndexedLedger, attestationCount: 0, issuerCount: 0 };
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private scValToAddress(val: xdr.ScVal | undefined): string | null {
    if (!val) return null;
    try {
      const addr = val.address();
      if (addr.switch() === xdr.ScAddressType.scAddressTypeAccount()) {
        return StrKey.encodeEd25519PublicKey(addr.accountId().ed25519());
      }
      return null;
    } catch {
      return null;
    }
  }

  private scValEnumToString(val: xdr.ScVal | undefined): string {
    if (!val) return 'other';
    try {
      const vec = val.vec();
      if (vec && vec.length > 0) {
        const sym = vec[0]?.sym()?.toString() ?? '';
        const map: Record<string, string> = {
          Delivery: 'delivery',
          Rideshare: 'rideshare',
          FreelanceDev: 'freelance-dev',
          Other: 'other',
        };
        return map[sym] ?? sym.toLowerCase();
      }
    } catch {
      // fall through
    }
    return 'other';
  }
}
