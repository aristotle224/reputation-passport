import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Pool } from 'pg';
import {
  BASE_FEE,
  Contract,
  Keypair,
  rpc as SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { DATABASE_POOL } from '../database/database.module';
import { AttestDto, AttestResponseDto } from './dto/attest.dto';

const NETWORK_PASSPHRASE =
  process.env.NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015';
const SOROBAN_RPC_URL =
  process.env.SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org';

/**
 * Simple API-key auth: ISSUER_API_KEYS env var holds a comma-separated list
 * of "address:apikey" pairs.
 */
function validateApiKey(issuerAddress: string, apiKey: string | undefined): boolean {
  const keys = process.env.ISSUER_API_KEYS ?? '';
  if (!keys) return true; // no keys configured — open for dev
  return keys.split(',').some((pair) => {
    const [addr, key] = pair.trim().split(':');
    return addr === issuerAddress && key === apiKey;
  });
}

@Injectable()
export class IssuerApiService {
  private readonly logger = new Logger(IssuerApiService.name);
  private readonly server = new SorobanRpc.Server(SOROBAN_RPC_URL, { allowHttp: true });

  constructor(
    @Optional() @Inject(DATABASE_POOL) private readonly db?: Pool,
  ) {}

  /**
   * Build an attestation transaction.
   *
   * Default (trust-minimized) path: returns unsigned XDR for the platform to
   * sign and submit itself.
   *
   * Custodial path (custodialSign=true + SPONSOR_SECRET configured): signs
   * and submits on behalf of the issuer, returns txHash.
   */
  async buildAttest(dto: AttestDto, apiKey: string | undefined): Promise<AttestResponseDto> {
    if (!validateApiKey(dto.issuerAddress, apiKey)) {
      throw new Error('Unauthorized: invalid API key for issuer address');
    }

    const contractId = process.env.ATTESTATION_REGISTRY_ID ?? '';
    if (!contractId) throw new Error('ATTESTATION_REGISTRY_ID is not configured');

    const sourceAccount = await this.server.getAccount(dto.issuerAddress);
    const contract = new Contract(contractId);

    const jobTypeVariant = jobTypeToVariant(dto.jobType);
    const evidenceBytes = hexToBytes32(dto.evidenceHash);

    const args: xdr.ScVal[] = [
      nativeToScVal(dto.issuerAddress, { type: 'address' }),
      nativeToScVal(dto.subject, { type: 'address' }),
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(jobTypeVariant)]),
      nativeToScVal(dto.rating, { type: 'u32' }),
      nativeToScVal(dto.weight, { type: 'u32' }),
      xdr.ScVal.scvBytes(Buffer.from(evidenceBytes)),
    ];

    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(contract.call('write_attestation', ...args))
      .setTimeout(30)
      .build();

    // Simulate to attach footprint.
    const simResult = await this.server.simulateTransaction(tx);
    if (SorobanRpc.Api.isSimulationError(simResult)) {
      throw new Error(`Simulation failed: ${simResult.error}`);
    }
    const prepared = SorobanRpc.assembleTransaction(tx, simResult).build();

    // Trust-minimized default: return unsigned XDR.
    if (!dto.custodialSign) {
      return { unsignedXdr: prepared.toXDR() };
    }

    // Custodial path: sign and submit using SPONSOR_SECRET.
    const sponsorSecret = process.env.SPONSOR_SECRET;
    if (!sponsorSecret) {
      throw new Error(
        'custodialSign=true but SPONSOR_SECRET is not configured. ' +
          'Use the unsigned XDR path instead.',
      );
    }
    prepared.sign(Keypair.fromSecret(sponsorSecret));
    const result = await this.server.sendTransaction(prepared);
    if (result.status === 'ERROR') {
      throw new Error(`Submit error: ${JSON.stringify(result.errorResult)}`);
    }
    return { txHash: result.hash };
  }

  /** Submit a pre-signed transaction XDR. */
  async submitSigned(signedXdr: string): Promise<{ txHash: string }> {
    const result = await this.server.sendTransaction(
      // Decode XDR back to a Transaction
      new (require('@stellar/stellar-sdk').Transaction)(signedXdr),
    );
    if (result.status === 'ERROR') {
      throw new Error(`Submit error: ${JSON.stringify(result.errorResult)}`);
    }
    return { txHash: result.hash };
  }

  /**
   * Build an unsigned XDR transaction for `dispute_attestation` or
   * `resolve_dispute` on `attestation-registry`.
   */
  async buildDisputeTx(dto: {
    action: 'dispute' | 'resolve';
    subjectAddress: string;
    issuerAddress: string;
    nonce: number;
    reasonHash?: string;
    upholdAttestation?: boolean;
  }): Promise<AttestResponseDto> {
    const contractId = process.env.ATTESTATION_REGISTRY_ID ?? '';
    if (!contractId) throw new Error('ATTESTATION_REGISTRY_ID is not configured');

    const sourceAddr =
      dto.action === 'dispute' ? dto.subjectAddress : dto.issuerAddress;
    const sourceAccount = await this.server.getAccount(sourceAddr);
    const contract = new Contract(contractId);

    const args: xdr.ScVal[] =
      dto.action === 'dispute'
        ? [
            nativeToScVal(dto.subjectAddress, { type: 'address' }),
            nativeToScVal(dto.issuerAddress, { type: 'address' }),
            nativeToScVal(BigInt(dto.nonce), { type: 'u64' }),
            nativeToScVal(hexToBytes32(dto.reasonHash ?? ''), { type: 'bytes' }),
          ]
        : [
            nativeToScVal(dto.subjectAddress, { type: 'address' }),
            nativeToScVal(dto.issuerAddress, { type: 'address' }),
            nativeToScVal(BigInt(dto.nonce), { type: 'u64' }),
            nativeToScVal(Boolean(dto.upholdAttestation), { type: 'bool' }),
          ];

    const method =
      dto.action === 'dispute' ? 'dispute_attestation' : 'resolve_dispute';
    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const simResult = await this.server.simulateTransaction(tx);
    if (SorobanRpc.Api.isSimulationError(simResult)) {
      throw new Error(`Simulation failed: ${simResult.error}`);
    }
    const prepared = SorobanRpc.assembleTransaction(tx, simResult).build();
    return { unsignedXdr: prepared.toXDR() };
  }

  /**
   * Look up issuer status from Postgres `issuers` table, with Soroban RPC
   * fallback to `issuer-registry` if `ISSUER_REGISTRY_ID` is configured.
   */
  async getIssuerStatus(address: string): Promise<{
    address: string;
    status: string;
    stake: string;
    registeredAt: number | null;
  }> {
    if (this.db) {
      try {
        const res = await this.db.query(
          'SELECT address, status, stake, registered_at FROM issuers WHERE address = $1 LIMIT 1',
          [address],
        );
        if (res.rows.length > 0) {
          const row = res.rows[0];
          return {
            address: row.address,
            status: String(row.status).toLowerCase(),
            stake: String(row.stake ?? '0'),
            registeredAt: row.registered_at ? Number(row.registered_at) : null,
          };
        }
      } catch (err) {
        this.logger.warn(`DB issuer lookup failed: ${(err as Error).message}`);
      }
    }

    const registryId = process.env.ISSUER_REGISTRY_ID ?? '';
    if (registryId) {
      try {
        const account = await this.server.getAccount(address);
        const contract = new Contract(registryId);
        const tx = new TransactionBuilder(account, {
          fee: BASE_FEE,
          networkPassphrase: NETWORK_PASSPHRASE,
        })
          .addOperation(
            contract.call('get_issuer', nativeToScVal(address, { type: 'address' })),
          )
          .setTimeout(30)
          .build();
        const sim = await this.server.simulateTransaction(tx);
        if (SorobanRpc.Api.isSimulationSuccess(sim) && sim.result?.retval) {
          const record = scValToNative(sim.result.retval) as {
            status?: unknown;
            stake?: bigint;
            registered_at?: bigint;
          };
          return {
            address,
            status: String(record.status ?? 'active').toLowerCase(),
            stake: String(record.stake ?? '0'),
            registeredAt: record.registered_at ? Number(record.registered_at) : null,
          };
        }
      } catch {
        // Fall through to unregistered
      }
    }

    return {
      address,
      status: 'unregistered',
      stake: '0',
      registeredAt: null,
    };
  }
}

function jobTypeToVariant(jobType: string): string {
  const map: Record<string, string> = {
    delivery: 'Delivery',
    rideshare: 'Rideshare',
    'freelance-dev': 'FreelanceDev',
    other: 'Other',
  };
  return map[jobType] ?? 'Other';
}

function hexToBytes32(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const bytes = new Uint8Array(32);
  const len = Math.min(clean.length / 2, 32);
  for (let i = 0; i < len; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
