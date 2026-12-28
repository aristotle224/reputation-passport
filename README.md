# reputation-passport

Gig workers today rebuild their reputation from zero every time they join a new platform. Ratings, completed jobs, and history are siloed inside each platform's database and disappear the moment the worker moves on. **reputation-passport** turns that history into a set of on-chain attestations that any participating platform can write to, read from, and independently verify — without trusting a central authority to hold the data hostage.

---

## Table of Contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Repository structure](#repository-structure)
- [Tech stack](#tech-stack)
- [Data model](#data-model)
- [Contracts](#contracts)
- [SDK](#sdk)
- [Backend (indexer + scoring API)](#backend-indexer--scoring-api)
- [Frontend (reference UI)](#frontend-reference-ui)
- [Getting started](#getting-started)
- [Trust & security model](#trust--security-model)
- [Open design decisions](#open-design-decisions)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## Why this exists

Reputation on Stellar shouldn't be locked inside individual apps or limited to Web2 gig platforms that have little incentive to share their data. **reputation-passport** is a **schema-agnostic Soroban attestation primitive** focused on Stellar-aligned ecosystems where shared trust creates immediate mutual upside:

- **Anchor & remittance credit history** — SEP-10 / SEP-24 anchors can attest to repayment reliability, settlement history, and verified KYC uniqueness (no PII on-chain).
- **Soroban freelance, bounty & SCF grant ecosystems** — protocols can issue non-revocable milestone/grant completions and bounty delivery records using custom schemas.
- **DeFi undercollateralized lending signals** — lending protocols can verify borrower attestation histories directly on-chain via the SDK without trusting a centralized API.

Workers and builders **own** their history (tied to their wallet with key rotation), platforms **register schemas and attest** (backed by SEP-41 stake), and anyone can **verify directly on-chain** with multisig-governed registries and Soroban TTL lifecycle extensions.

---

## How it works

1. A platform (an **Issuer**) registers with the protocol and stakes/bonds a small amount, establishing accountability.
2. When a worker completes a job, the issuing platform writes an **Attestation** — a small, structured record (job type, rating, weight, timestamp, evidence hash) — to the worker's on-chain profile.
3. Raw attestations are the on-chain source of truth. No scoring logic runs on-chain — it's too expensive and too rigid to iterate on.
4. An off-chain **indexer** listens to contract events and mirrors them into a queryable database.
5. A **scoring engine** computes a composite reputation score (weighted, time-decayed, category-aware) from the indexed attestations. The scoring formula is versioned and public, so any platform can recompute it independently rather than blindly trusting our number.
6. Other platforms query the worker's profile — via our API/SDK or directly from the chain — before onboarding them, instantly seeing verified history instead of starting from zero.

---

## Architecture

```
                     ┌─────────────────────────┐
                     │   Soroban Contracts      │
                     │  (Stellar testnet/mainnet)│
                     │                          │
                     │  IssuerRegistry          │
                     │  AttestationRegistry     │
                     │  ProfileRegistry         │
                     └────────────┬─────────────┘
                                  │ events (AttestationWritten, IssuerRegistered, ...)
                                  ▼
                     ┌─────────────────────────┐
                     │   NestJS Backend         │
                     │                          │
                     │  Indexer  → Postgres     │
                     │  Scoring Engine          │
                     │  Issuer API (auth)       │
                     │  Verification API        │
                     │  Fee-sponsorship service │
                     └────────────┬─────────────┘
                                  │ REST / GraphQL
                     ┌────────────┴─────────────┐
                     ▼                           ▼
        ┌───────────────────────┐   ┌───────────────────────────┐
        │   TypeScript SDK       │   │   Angular Reference UI     │
        │  (primary integration  │   │  Worker dashboard          │
        │   surface for partner  │   │  Issuer console             │
        │   platforms)           │   │  Public profile / widget    │
        └───────────────────────┘   └───────────────────────────┘
```

**Design principle:** the contract is the source of truth, the SDK is the primary integration surface (most platforms will never touch the UI), and the backend exists to make querying and scoring practical without putting that cost on-chain.

---

## Repository structure

```
reputation-passport/
├── contracts/                  # Soroban smart contracts (Rust)
│   ├── issuer-registry/
│   ├── attestation-registry/
│   ├── profile-registry/
│   └── shared/                 # shared types, error codes, test utils
├── sdk/
│   ├── ts/                     # @reputation-passport/sdk (issuer + read client)
│   └── widget/                 # lightweight browser-safe read-only client
├── backend/
│   ├── src/
│   │   ├── indexer/            # Soroban RPC event subscriber
│   │   ├── scoring/            # scoring engine, versioned algorithms
│   │   ├── issuer-api/         # authenticated write endpoints
│   │   ├── verification-api/   # public read + proof endpoints
│   │   └── sponsorship/        # fee-bump transaction service
│   └── test/
├── frontend/
│   ├── worker-dashboard/       # Angular app
│   ├── issuer-console/         # Angular app (or shared app, gated by role)
│   └── embeddable-widget/      # drop-in reputation badge
├── docs/
│   ├── architecture.md
│   ├── data-model.md
│   ├── scoring-spec.md
│   └── taxonomy.md             # shared job-type / rating ontology
├── docker-compose.yml
└── README.md
```

---

## Tech stack

| Layer | Technology |
|---|---|
| Smart contracts | Rust, Soroban SDK, Stellar (testnet → mainnet) |
| Backend | NestJS, TypeScript, PostgreSQL, Redis (caching/queues), Soroban RPC |
| SDK | TypeScript, `stellar-sdk` / `soroban-client` |
| Frontend | Angular, TypeScript, Freighter/Albedo wallet integration |
| Infra | Docker Compose (local), CI via GitHub Actions |

---

## Data model

### Worker profile
```rust
struct Worker {
    id: Address,                // Stellar account or dedicated identity contract
    created_at: u64,
    metadata_hash: BytesN<32>,  // hash of off-chain profile data (name, categories, etc.)
}
```

### Attestation
```rust
struct Attestation {
    issuer: Address,            // registered platform
    subject: Address,           // worker
    job_type: Symbol,           // "delivery" | "rideshare" | "freelance-dev" | ...
    rating: u32,                // normalized 0–500 scale
    weight: u32,                // e.g. job value/duration, used in weighted scoring
    timestamp: u64,
    evidence_hash: BytesN<32>,  // pointer to off-chain proof (IPFS/Arweave)
    revoked: bool,
}
```

Attestations are stored keyed by `(subject, issuer, nonce)` and never mutated in place — corrections are issued as new attestations plus a revocation flag on the original, preserving full audit history.

**No PII lives on-chain.** Only hashes and pointers to encrypted off-chain storage the worker controls access to (selective disclosure).

---

## Contracts

Three focused contracts instead of one monolith (deployed on **Stellar Testnet**):

- **`issuer-registry`** (`CDFDN3ZXU7EYYG3JWTJUBYO4VOK2D57TFI3IG5PQTYYOJD36ZZ5NTUMK`) — allowlist of platforms permitted to write attestations, tracks SEP-41 token stake locking/slashing/withdrawal, status (`active` / `suspended` / `delisted`), admin-only `reactivate_issuer`, `k`-of-`n` multisig governance (`approve_action` / `*_with_quorum`), and Soroban `extend_ttl`.
- **`attestation-registry`** (`CBKITV6VY7O2PETV7ZEK5AES3EHJYG4L5IHZYZU3RCUF6WKTQ4723VIO`) — append-only ledger supporting both legacy `JobType` attestations and **schema-agnostic typed attestations** (`register_schema`, `write_schema_attestation`, `revoke_schema_attestation`), on-chain disputes (`dispute_attestation`, `resolve_dispute_with_quorum`), and `extend_ttl`.
- **`profile-registry`** (`CARM6LLL556D2JZAD2U7EN3XS44PEN4BJBTZKXFUHXO3V4TF7ASROWCX`) — maps a worker's canonical identity to their Stellar address, supports key rotation, metadata hashes, nullifier-based Sybil uniqueness proofs, and `extend_ttl`.

See [`docs/data-model.md`](docs/data-model.md) for the full storage layout and [`contracts/`](contracts/) for implementation and tests.

---

## SDK

The SDK is the **primary integration surface** — most partner platforms will never touch the UI. It wraps XDR construction, signing, RPC submission, event parsing, direct-chain verification, and the backend's scoring API behind a small, typed interface.

```ts
import { ReputationClient } from '@reputation-passport/sdk';

const client = new ReputationClient({ network: 'testnet', issuerKey: myIssuerKey });

// Register a custom schema & write a typed attestation
await client.registerSchema({
  schemaId,
  name: 'anchor_repay',
  uriHash,
  revocable: true,
});
await client.attestWithSchema({
  schemaId,
  subject: subjectAddress,
  dataHash,
  score: 495, // 0–500 scale
  weight: 10,
});

// Verify directly on-chain without trusting any backend
const verification = await client.verifyAttestationOnChain(subjectAddress, issuerAddress, 0n);

// Or read the scored profile from the verification API (v2)
const profile = await client.getProfile(subjectAddress);
```

Two packages:

- **`sdk/ts`** — full issuer SDK (Node/server-side): signing, schema registration, typed attestations, direct-chain verification, lifecycle event parsers.
- **`sdk/widget`** — read-only, browser-safe client for embeddable reputation badges and schema queries. No wallet or signing required.

---

## Backend (indexer + scoring API)

- **Indexer** — subscribes to Soroban RPC `getEvents` across all three contracts (`attestation_written`, `attestation_revoked`, `attestation_disputed`, `issuer_registered`, `issuer_suspended`, `issuer_reactivated`, `issuer_delisted`, `stake_updated`, `schema_registered`, `schema_att_written`, `schema_att_revoked`, and `key_rotated`) and mirrors them into Postgres.
- **Scoring engine (v2)** — computes composite reputation (weighted average, time decay, issuer trust multiplier based on status & stake, dispute exclusion, per-category `breakdown`, and per-schema `schemaBreakdown`). Every response is tagged with `algorithmVersion: "v2"`.
- **Issuer API** — authenticated endpoints for registered platforms to submit attestations. Returns unsigned XDR by default (trust-minimized) with a custodial path available.
- **Verification API** — public endpoints for profiles, attestations, per-attestation verification, registered schemas, and schema attestations.
- **Fee sponsorship** — uses Stellar fee-bump transactions so workers never need to hold XLM for attestations to be written about them.

---

## Frontend (reference UI)

The frontend is a reference implementation, not the primary product surface:

- **Worker dashboard** — connect a wallet (Freighter/Albedo), view attestation history and score breakdown by category, generate a shareable public profile link/QR.
- **Issuer console** — for platforms to check registry status, submit attestations manually, and review disputes, without writing any integration code.
- **Embeddable widget** — a drop-in component other platforms can embed to display a worker's verified reputation pulled live from the API.

---

## Getting started

### Prerequisites
- Rust + `stellar-cli` (`wasm32v1-none` target)
- Node.js 20+, npm
- Docker (for local Postgres/Redis)
- A funded Stellar testnet account ([Friendbot](https://friendbot.stellar.org))

### Local setup

```bash
git clone https://github.com/aristotle224/reputation-passport.git
cd reputation-passport

# 1. Build, test, and deploy contracts to testnet
cd contracts
cargo test --workspace
make build
make deploy-testnet

# 2. Start backend services
cd ../backend
docker compose up -d        # Postgres, Redis
npm install
npm run migrate
npm run start:dev

# 3. Run the SDK tests / examples
cd ../sdk/ts
npm install
npm test

# 4. Run the frontend
cd ../../frontend/worker-dashboard
npm install
npm start
```

Full setup and environment variable reference: [`docs/architecture.md`](docs/architecture.md).

---

## Trust & security model

- **Issuer accountability** — platforms must register and stake to write attestations; bad actors can be suspended or slashed by contract governance.
- **No central rewrite authority** — attestations are append-only; corrections happen via new attestations + revocation flags, preserving history.
- **Verifiable, not just trusted, scores** — the scoring algorithm is versioned and published so any consumer can recompute a score from raw on-chain attestations independently of our backend.
- **Privacy by design** — no PII on-chain; only hashes, with actual data in encrypted off-chain storage under the worker's control.
- **Sybil resistance** — enforced at two levels: issuer registration (stake/bond) and, optionally, worker-level identity binding (see [Open design decisions](#open-design-decisions)).

This project does not currently have a formal third-party security audit. **Do not use in production with real funds or real worker data until contracts have been audited.**

---

## Open design decisions

These are deliberately still evolving:

- **Cross-platform rating semantics** — a "5-star rating" on one platform isn't the same signal as a "completion rate" on another. Schema-defined semantics help isolate signals per schema; cross-schema normalization remains open (see [`docs/taxonomy.md`](docs/taxonomy.md)).
- **Dispute economics** — on-chain disputes and `k`-of-`n` multisig resolution are implemented, but dispute bonding/spam prevention is still open before mainnet.
- **Issuer trust calibration** — scoring v2 weights issuers by status and locked SEP-41 stake (`1x–3x` for active, `0.25x` suspended, `0x` delisted); long-term calibration curves remain open.

---

## Roadmap

- [x] `attestation-registry` + `issuer-registry` + `profile-registry` contracts with full test coverage (testnet)
- [x] Schema-agnostic attestation primitive (`register_schema`, `write_schema_attestation`, `revoke_schema_attestation`)
- [x] `k`-of-`n` multisig governance approvals & Soroban `extend_ttl` lifecycle handling
- [x] TypeScript SDK (`attest`, `registerSchema`, `attestWithSchema`, `getProfile`, `verifyAttestationOnChain`)
- [x] Full lifecycle event indexer (including revocations, disputes, status/stake updates, schemas, `key_rotated`)
- [x] Scoring engine v2 (trust-weighted, time-decayed, disputed-excluded, schema-aware)
- [x] Verification API with legacy & schema endpoints
- [x] Worker dashboard & issuer console (Angular) + embeddable `<reputation-badge>` widget
- [x] Dispute resolution mechanism (on-chain + `k`-of-`n` quorum + API + UI)
- [ ] Dispute bonding / spam protection
- [ ] End-to-end Stellar-native wedge demo (e.g. SEP-10/SEP-24 anchor or SCF grant schema)
- [ ] Third-party security audit and mainnet deployment

---

## Contributing

Issues and PRs are welcome. Please open an issue to discuss significant architectural changes (especially to the contract storage layout or scoring algorithm) before submitting a PR. See [`docs/architecture.md`](docs/architecture.md) for the fuller design rationale before diving in.

---

## License

MIT — see [`LICENSE`](LICENSE).
