/*!
# profile-registry

Maps a worker's canonical identity to their Stellar address, supports key
rotation, and stores a metadata hash pointing to encrypted off-chain profile
data (name, categories, etc.) that the worker controls.

No PII lives on-chain — only hashes and pointers, per README.md's privacy
design principle.

## Worker lifecycle

```text
register_worker(worker, metadata_hash) → Worker record created
update_metadata(worker, new_hash)      → metadata_hash updated
rotate_key(old_key, new_key)           → record moved, old key removed
```

## Storage layout

| Key                     | Value     | Description              |
|-------------------------|-----------|--------------------------|
| `DataKey::Admin`        | `Address` | Contract administrator   |
| `DataKey::Worker(addr)` | `Worker`  | Per-worker profile record |

## Events

| Topics                            | Data              | When                      |
|-----------------------------------|-------------------|---------------------------|
| `["worker_registered"]`           | `{ worker }`      | Worker registers          |
| `["metadata_updated", worker]`    | `{ worker }`      | Metadata hash updated     |
| `["key_rotated"]`                 | `{ old_key, new_key }` | Key rotation      |
*/

#![no_std]

mod events;

use reputation_passport_shared::{
    Error, INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO,
    PERSISTENT_TTL_THRESHOLD,
};
use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, Symbol};

#[cfg(test)]
mod tests;

// ── Worker struct ─────────────────────────────────────────────────────────────

/// On-chain worker profile, exactly matching the README.md data model.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Worker {
    /// The worker's canonical Stellar address / identity.
    pub id: Address,
    /// Ledger timestamp when the profile was first created.
    pub created_at: u64,
    /// Hash of the off-chain profile data (encrypted, worker-controlled).
    /// The worker updates this when their off-chain data changes.
    pub metadata_hash: BytesN<32>,
}

// ── Storage keys ─────────────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Contract administrator address.
    Admin,
    /// Per-worker profile record, keyed by the worker's Stellar address.
    Worker(Address),
    /// Authorized SEP-10 / Anchor-KYC / Passkey uniqueness verifier.
    UniquenessVerifier,
    /// Nullifier commitment bound to a verified worker address (no PII).
    UniquenessProof(Address),
    /// Tracks spent nullifier hashes to prevent Sybil multi-wallet farming.
    UsedNullifier(BytesN<32>),
}

// ── Contract ──────────────────────────────────────────────────────────────────

#[contract]
pub struct ProfileRegistryContract;

#[contractimpl]
impl ProfileRegistryContract {
    // ── Initialisation ────────────────────────────────────────────────────

    /// Initialise the contract with an admin address.
    /// Must be called exactly once after deployment.
    pub fn initialize(env: Env, admin: Address) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    // ── Worker write operations ───────────────────────────────────────────

    /// Register a new worker profile.
    ///
    /// The `worker` address must authorise this call.
    /// Fails if a profile for this address already exists.
    pub fn register_worker(
        env: Env,
        worker: Address,
        metadata_hash: BytesN<32>,
    ) -> Result<(), Error> {
        worker.require_auth();

        let key = DataKey::Worker(worker.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::ProfileAlreadyExists);
        }

        let record = Worker {
            id: worker.clone(),
            created_at: env.ledger().timestamp(),
            metadata_hash,
        };
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_registered(&env, &worker);
        Ok(())
    }

    /// Update the metadata hash for an existing worker profile.
    ///
    /// The `worker` address must authorise this call.
    /// Fails if no profile exists for this address.
    pub fn update_metadata(
        env: Env,
        worker: Address,
        metadata_hash: BytesN<32>,
    ) -> Result<(), Error> {
        worker.require_auth();

        let key = DataKey::Worker(worker.clone());
        let mut record: Worker = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::ProfileNotFound)?;

        record.metadata_hash = metadata_hash;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_metadata_updated(&env, &worker);
        Ok(())
    }

    /// Rotate the worker's key: move the profile to a new address and remove
    /// the old entry.
    ///
    /// The `old_key` address must authorise this call.
    /// Fails if no profile exists under `old_key`, or if `new_key` already
    /// has a profile.
    pub fn rotate_key(env: Env, old_key: Address, new_key: Address) -> Result<(), Error> {
        old_key.require_auth();

        let old_storage_key = DataKey::Worker(old_key.clone());
        let new_storage_key = DataKey::Worker(new_key.clone());

        if env.storage().persistent().has(&new_storage_key) {
            return Err(Error::ProfileAlreadyExists);
        }

        let mut record: Worker = env
            .storage()
            .persistent()
            .get(&old_storage_key)
            .ok_or(Error::ProfileNotFound)?;

        // Update the stored identity to the new address.
        record.id = new_key.clone();
        env.storage().persistent().set(&new_storage_key, &record);
        env.storage().persistent().remove(&old_storage_key);

        // Migrate uniqueness proof if present so the worker retains Sybil verification.
        let old_proof_key = DataKey::UniquenessProof(old_key.clone());
        if let Some(proof) = env
            .storage()
            .persistent()
            .get::<_, BytesN<32>>(&old_proof_key)
        {
            env.storage()
                .persistent()
                .set(&DataKey::UniquenessProof(new_key.clone()), &proof);
            env.storage().persistent().remove(&old_proof_key);
        }

        events::emit_key_rotated(&env, &old_key, &new_key);
        Ok(())
    }

    // ── Sybil resistance (SEP-10 / Anchor-KYC / Passkey uniqueness) ───────

    /// Set the trusted uniqueness verifier (admin only).
    pub fn set_uniqueness_verifier(env: Env, verifier: Address) -> Result<(), Error> {
        let admin = Self::get_admin(env.clone());
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::UniquenessVerifier, &verifier);
        Ok(())
    }

    /// Bind a unique nullifier hash (e.g., salted SEP-10/KYC or passkey commitment)
    /// to `worker`. Fails if `nullifier_hash` was already used by another wallet.
    pub fn verify_uniqueness(
        env: Env,
        worker: Address,
        nullifier_hash: BytesN<32>,
    ) -> Result<(), Error> {
        let verifier: Address = env
            .storage()
            .instance()
            .get(&DataKey::UniquenessVerifier)
            .ok_or(Error::Unauthorized)?;
        verifier.require_auth();

        if !env.storage().persistent().has(&DataKey::Worker(worker.clone())) {
            return Err(Error::ProfileNotFound);
        }

        let used_key = DataKey::UsedNullifier(nullifier_hash.clone());
        if env.storage().persistent().has(&used_key) {
            return Err(Error::ProfileAlreadyExists);
        }

        env.storage().persistent().set(&used_key, &true);
        env.storage()
            .persistent()
            .set(&DataKey::UniquenessProof(worker.clone()), &nullifier_hash);
        env.events().publish(
            (Symbol::new(&env, "uniqueness_verified"), worker),
            nullifier_hash,
        );
        Ok(())
    }

    /// Returns true if `worker` has a verified non-Sybil uniqueness commitment.
    pub fn is_sybil_verified(env: Env, worker: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::UniquenessProof(worker))
    }

    // ── Read operations ───────────────────────────────────────────────────

    /// Return the worker profile for the given address.
    pub fn get_worker(env: Env, worker: Address) -> Result<Worker, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Worker(worker))
            .ok_or(Error::ProfileNotFound)
    }

    /// Return the contract admin address.
    pub fn get_admin(env: Env) -> Address {
        Self::extend_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("contract not initialized")
    }

    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
    }

    fn extend_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
    }
}
