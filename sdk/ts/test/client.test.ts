/**
 * Unit tests for ReputationClient with mocked Soroban RPC.
 */

jest.mock('@stellar/stellar-sdk', () => {
  const actual = jest.requireActual('@stellar/stellar-sdk') as Record<string, unknown>;
  return {
    ...actual,
    rpc: {
      ...((actual['rpc'] as Record<string, unknown>) ?? {}),
      Server: jest.fn().mockImplementation(() => ({
        getAccount: jest.fn().mockResolvedValue({
          accountId: () => 'GDUMMYACCOUNT',
          sequence: '100',
          incrementSequenceNumber: jest.fn(),
        }),
        simulateTransaction: jest.fn().mockResolvedValue({
          result: { retval: null },
          transactionData: '',
          minResourceFee: '100',
        }),
        sendTransaction: jest.fn().mockResolvedValue({
          status: 'PENDING',
          hash: 'mock-tx-hash-abc123',
        }),
        getTransaction: jest.fn().mockResolvedValue({
          status: 'SUCCESS',
          returnValue: null,
        }),
      })),
      Api: {
        isSimulationError: jest.fn().mockReturnValue(false),
        isSimulationSuccess: jest.fn().mockReturnValue(true),
        GetTransactionStatus: { SUCCESS: 'SUCCESS', FAILED: 'FAILED', NOT_FOUND: 'NOT_FOUND' },
      },
      assembleTransaction: jest.fn().mockImplementation(() => ({
        build: () => ({
          sign: jest.fn(),
          toXDR: jest.fn().mockReturnValue('mock-xdr'),
        }),
      })),
    },
  };
});

import { ReputationClient } from '../src/client';

describe('ReputationClient', () => {
  describe('constructor', () => {
    it('creates a client with minimal config', () => {
      const client = new ReputationClient({ network: 'testnet' });
      expect(client).toBeInstanceOf(ReputationClient);
    });

    it('creates a client with full config', () => {
      const client = new ReputationClient({
        network: 'testnet',
        issuerKey: 'SCZANGBA5AKIA4MXKPTLBGXF4WBNBHYEXS7HLO6BCMZEZNWBEVULRK2T',
        backendUrl: 'http://localhost:3000',
        contractIds: {
          attestationRegistry: 'C123',
          issuerRegistry: 'C456',
          profileRegistry: 'C789',
        },
      });
      expect(client).toBeInstanceOf(ReputationClient);
    });
  });

  describe('attest()', () => {
    it('throws if no issuerKey is configured', async () => {
      const client = new ReputationClient({ network: 'testnet' });
      await expect(
        client.attest({
          subject: 'GDUMMYWORKER',
          jobType: 'delivery',
          rating: 480,
          weight: 1,
          evidenceHash: 'a'.repeat(64),
        }),
      ).rejects.toThrow('issuerKey is required');
    });

    it('throws if attestationRegistry contract ID is missing', async () => {
      const client = new ReputationClient({
        network: 'testnet',
        issuerKey: 'SCZANGBA5AKIA4MXKPTLBGXF4WBNBHYEXS7HLO6BCMZEZNWBEVULRK2T',
      });
      await expect(
        client.attest({
          subject: 'GDUMMYWORKER',
          jobType: 'delivery',
          rating: 480,
          weight: 1,
          evidenceHash: 'a'.repeat(64),
        }),
      ).rejects.toThrow('attestationRegistry contract ID is not configured');
    });
  });

  describe('getProfile()', () => {
    it('calls backend URL when backendUrl is configured', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          score: 4.8,
          breakdown: { delivery: 4.8 },
          attestationCount: 10,
          algorithmVersion: 'v1',
        }),
      });
      global.fetch = fetchMock as typeof fetch;

      const client = new ReputationClient({
        network: 'testnet',
        backendUrl: 'http://localhost:3000',
      });

      const profile = await client.getProfile('GDUMMYWORKER');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:3000/api/v1/verification/profile/GDUMMYWORKER',
      );
      expect(profile.score).toBe(4.8);
      expect(profile.algorithmVersion).toBe('v1');
    });

    it('falls back to chain read when backend call fails', async () => {
      const fetchMock = jest.fn().mockRejectedValue(new Error('Network error'));
      global.fetch = fetchMock as typeof fetch;

      const client = new ReputationClient({
        network: 'testnet',
        backendUrl: 'http://unreachable',
        contractIds: { attestationRegistry: 'C_MOCK', issuerRegistry: '', profileRegistry: '' },
      });

      const profile = await client.getProfile('GDUMMYWORKER');
      expect(profile).toHaveProperty('score');
      expect(profile).toHaveProperty('algorithmVersion');
    });

    it('returns zero score when no backendUrl and no contract ID', async () => {
      const client = new ReputationClient({ network: 'testnet' });
      const profile = await client.getProfile('GDUMMYWORKER');
      expect(profile.score).toBe(0);
      expect(profile.attestationCount).toBe(0);
    });
  });

  describe('verifyAttestationOnChain()', () => {
    it('returns verified: false when contract ID is missing', async () => {
      const client = new ReputationClient({ network: 'testnet' });
      const res = await client.verifyAttestationOnChain('GWORKER', 'GISSUER', 0n);
      expect(res.verified).toBe(false);
      expect(res.error).toContain('not configured');
    });

    it('batch-verifies multiple attestation keys', async () => {
      const client = new ReputationClient({ network: 'testnet' });
      const results = await client.verifyAttestationsOnChain([
        { subject: 'GWORKER', issuer: 'GISSUER', nonce: 0 },
        { subject: 'GWORKER', issuer: 'GISSUER', nonce: 1 },
      ]);
      expect(results).toHaveLength(2);
      expect(results[0].nonce).toBe(0n);
      expect(results[1].nonce).toBe(1n);
    });
  });

  describe('registerSchema() / attestWithSchema()', () => {
    it('throws when issuerKey is missing', async () => {
      const client = new ReputationClient({ network: 'testnet' });
      await expect(
        client.registerSchema({
          schemaId: 'a'.repeat(64),
          name: 'scf_grant',
          uriHash: 'b'.repeat(64),
          revocable: false,
        }),
      ).rejects.toThrow('issuerKey is required');

      await expect(
        client.attestWithSchema({
          schemaId: 'a'.repeat(64),
          subject: 'GWORKER',
          dataHash: 'c'.repeat(64),
          score: 500,
          weight: 5,
        }),
      ).rejects.toThrow('issuerKey is required');
    });
  });
});
