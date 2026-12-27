/*!
# issuer-registry

Allowlist of platforms (issuers) permitted to write attestations to the
`attestation-registry`.  Tracks stake/bond amounts and issuer lifecycle status
(`active` / `suspended` / `delisted`).

## Issuer lifecycle

```text
 (unregistered) ──register_issuer──> Active
      Active     ──suspend_issuer──> Suspended
   Suspended     ──reactivate_issuer──> Active
      Active     ──delist_issuer──>  Delisted
   Suspended     ──delist_issuer──>  Delisted
```

`suspend_issuer` and `delist_issuer` are admin-gated (only the contract admin
can call them).  `register_issuer` and `reactivate_issuer` are callable by the
issuer address itself.

## Storage layout

| Key                          | Value          | Description                      |
|------------------------------|----------------|----------------------------------|
| `DataKey::Admin`             | `Address`      | Contract administrator           |
| `DataKey::Issuer(addr)`      | `IssuerRecord` | Per-issuer state                 |
| `DataKey::MinStake`          | `i128`         | Minimum stake in stroops         |

## Events

| Topic                    | Data                         | When                        |
|--------------------------|------------------------------|-----------------------------|
| `["issuer_registered"]`  | `{ issuer, stake }`          | New issuer registers        |
| `["issuer_suspended"]`   | `{ issuer }`                 | Admin suspends issuer       |
| `["issuer_reactivated"]` | `{ issuer }`                 | Admin/governance reactivates issuer |
| `["issuer_delisted"]`    | `{ issuer }`                 | Admin delists issuer        |
| `["stake_updated"]`      | `{ issuer, new_stake }`      | Issuer adds more stake      |
*/

#![no_std]

mod events;
mod storage;

use reputation_passport_shared::{
    Error, Governance, IssuerStatus, INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD,
    PERSISTENT_TTL_EXTEND_TO, PERSISTENT_TTL_THRESHOLD,
};
use soroban_sdk::{contract, contractimpl, contracttype, token::TokenClient, Address, BytesN, Env, Vec};

pub use storage::IssuerRecord;

#[cfg(test)]
mod tests;

// ── Storage key enum ────────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    /// Per-issuer state; keyed by the issuer's Stellar address.
    Issuer(Address),
    /// Minimum stake (in stroops) required to register as an issuer.
    MinStake,
    /// Optional SEP-41 token used to lock issuer stake on-chain.
    StakeToken,
    /// Optional multisig governance council overriding single-key Admin checks.
    Governance,
    /// Distinct council signer approvals collected for a k-of-n action ID.
    ActionApprovals(BytesN<32>),
}

// ── Contract ────────────────────────────────────────────────────────────────

#[contract]
pub struct IssuerRegistryContract;

#[contractimpl]
impl IssuerRegistryContract {
    // ── Initialisation ───────────────────────────────────────────────────

    /// Initialise the contract, setting the admin address and the minimum
    /// stake amount (in stroops).  Must be called exactly once after
    /// deployment.  Subsequent calls will panic.
    pub fn initialize(env: Env, admin: Address, min_stake: i128) {
        // Prevent re-initialisation.
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::MinStake, &min_stake);
    }

    /// Initialise the contract with an admin, minimum stake, and an on-chain
    /// SEP-41 stake token so stake is transferred and locked in the contract.
    pub fn initialize_with_token(env: Env, admin: Address, min_stake: i128, stake_token: Address) {
        Self::initialize(env.clone(), admin, min_stake);
        env.storage()
            .instance()
            .set(&DataKey::StakeToken, &stake_token);
    }

    /// Set or update the SEP-41 stake token (admin only).
    pub fn set_stake_token(env: Env, stake_token: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::StakeToken, &stake_token);
        Self::extend_instance_ttl(&env);
        Ok(())
    }

    /// Rotate the admin address (e.g., to a Stellar multisig account or Soroban
    /// governance contract). Requires current admin/governance authorization.
    pub fn set_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        Self::extend_instance_ttl(&env);
        Ok(())
    }

    /// Configure a multisig governance council. Once set, all admin-gated
    /// operations (`suspend_issuer`, `reactivate_issuer`, `delist_issuer`,
    /// `slash_stake`, `set_stake_token`, `set_admin`, `set_governance`)
    /// require authorization from the configured governance signers.
    pub fn set_governance(env: Env, signers: Vec<Address>, threshold: u32) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if signers.is_empty() || threshold == 0 || threshold > signers.len() {
            return Err(Error::InvalidGovernance);
        }
        let gov = Governance { signers, threshold };
        env.storage().instance().set(&DataKey::Governance, &gov);
        Self::extend_instance_ttl(&env);
        Ok(())
    }

    /// Return the configured multisig governance council, if any.
    pub fn get_governance(env: Env) -> Option<Governance> {
        Self::extend_instance_ttl(&env);
        env.storage().instance().get(&DataKey::Governance)
    }

    /// Record a governance signer's approval for an `action_id` (enables true
    /// `k`-of-`n` multisig when `threshold < signers.len()`).
    pub fn approve_action(env: Env, signer: Address, action_id: BytesN<32>) -> Result<u32, Error> {
        signer.require_auth();
        let gov: Governance = env
            .storage()
            .instance()
            .get(&DataKey::Governance)
            .ok_or(Error::InvalidGovernance)?;
        if !gov.signers.contains(&signer) {
            return Err(Error::Unauthorized);
        }

        let key = DataKey::ActionApprovals(action_id);
        let mut approvals: Vec<Address> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        if !approvals.contains(&signer) {
            approvals.push_back(signer);
            env.storage().persistent().set(&key, &approvals);
            Self::extend_persistent_ttl(&env, &key);
        }
        Self::extend_instance_ttl(&env);
        Ok(approvals.len())
    }

    /// Return the number of distinct council approvals recorded for `action_id`.
    pub fn get_approval_count(env: Env, action_id: BytesN<32>) -> u32 {
        env.storage()
            .persistent()
            .get::<_, Vec<Address>>(&DataKey::ActionApprovals(action_id))
            .map(|v| v.len())
            .unwrap_or(0)
    }

    /// Suspend an issuer once `action_id` has reached the `k`-of-`n` threshold.
    pub fn suspend_issuer_with_quorum(
        env: Env,
        issuer: Address,
        action_id: BytesN<32>,
    ) -> Result<(), Error> {
        Self::consume_quorum(&env, &action_id)?;
        Self::set_issuer_status(&env, &issuer, IssuerStatus::Suspended, true)
    }

    /// Reactivate a suspended issuer once `action_id` has reached the `k`-of-`n` threshold.
    pub fn reactivate_issuer_with_quorum(
        env: Env,
        issuer: Address,
        action_id: BytesN<32>,
    ) -> Result<(), Error> {
        Self::consume_quorum(&env, &action_id)?;
        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;
        match record.status {
            IssuerStatus::Active => return Err(Error::IssuerNotFound),
            IssuerStatus::Delisted => return Err(Error::IssuerDelisted),
            IssuerStatus::Suspended => {}
        }
        record.status = IssuerStatus::Active;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);
        events::emit_reactivated(&env, &issuer);
        Ok(())
    }

    /// Permanently delist an issuer once `action_id` has reached the `k`-of-`n` threshold.
    pub fn delist_issuer_with_quorum(
        env: Env,
        issuer: Address,
        action_id: BytesN<32>,
    ) -> Result<(), Error> {
        Self::consume_quorum(&env, &action_id)?;
        Self::set_issuer_status(&env, &issuer, IssuerStatus::Delisted, false)
    }

    // ── Issuer write operations ──────────────────────────────────────────

    /// Register a new issuer.
    ///
    /// The `issuer` address must authorise this call.  The supplied `stake`
    /// must be ≥ the contract's `min_stake`.  Fails if the issuer is already
    /// registered.
    ///
    /// In a full implementation the stake would be transferred from the
    /// issuer's token balance; for the on-chain prototype we record the
    /// stated amount and rely on an off-chain bond mechanism — noted as a
    /// **Needs decision** item in `Plan.md`.
    pub fn register_issuer(env: Env, issuer: Address, stake: i128) -> Result<(), Error> {
        issuer.require_auth();

        let min_stake: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinStake)
            .unwrap_or(0);

        if stake < min_stake {
            return Err(Error::InsufficientStake);
        }

        let key = DataKey::Issuer(issuer.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::IssuerAlreadyRegistered);
        }

        if let Some(stake_token) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::StakeToken)
        {
            if stake > 0 {
                TokenClient::new(&env, &stake_token).transfer(
                    &issuer,
                    &env.current_contract_address(),
                    &stake,
                );
            }
        }

        let record = IssuerRecord {
            status: IssuerStatus::Active,
            stake,
            registered_at: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_registered(&env, &issuer, stake);
        Ok(())
    }

    /// Add more stake to an existing, non-delisted issuer account.
    ///
    /// The `issuer` address must authorise this call.
    pub fn add_stake(env: Env, issuer: Address, additional_stake: i128) -> Result<(), Error> {
        issuer.require_auth();

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;

        if record.status == IssuerStatus::Delisted {
            return Err(Error::IssuerDelisted);
        }

        if let Some(stake_token) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::StakeToken)
        {
            if additional_stake > 0 {
                TokenClient::new(&env, &stake_token).transfer(
                    &issuer,
                    &env.current_contract_address(),
                    &additional_stake,
                );
            }
        }

        record.stake = record.stake.saturating_add(additional_stake);
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_stake_updated(&env, &issuer, record.stake);
        Ok(())
    }

    /// Withdraw staked tokens (excess above `min_stake` when active, or full
    /// stake after delisting).
    pub fn withdraw_stake(env: Env, issuer: Address, amount: i128) -> Result<(), Error> {
        issuer.require_auth();
        if amount <= 0 {
            return Err(Error::InsufficientStake);
        }

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;

        let min_stake: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinStake)
            .unwrap_or(0);
        let floor = if record.status == IssuerStatus::Delisted {
            0
        } else {
            min_stake
        };
        if record.stake - amount < floor {
            return Err(Error::InsufficientStake);
        }

        record.stake -= amount;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        if let Some(stake_token) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::StakeToken)
        {
            TokenClient::new(&env, &stake_token).transfer(
                &env.current_contract_address(),
                &issuer,
                &amount,
            );
        }

        events::emit_stake_updated(&env, &issuer, record.stake);
        Ok(())
    }

    /// Slash an issuer's locked stake (admin only), sending `amount` to `recipient`.
    pub fn slash_stake(
        env: Env,
        issuer: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if amount <= 0 {
            return Err(Error::InsufficientStake);
        }

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;
        if record.stake < amount {
            return Err(Error::InsufficientStake);
        }

        record.stake -= amount;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        if let Some(stake_token) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::StakeToken)
        {
            TokenClient::new(&env, &stake_token).transfer(
                &env.current_contract_address(),
                &recipient,
                &amount,
            );
        }

        events::emit_stake_updated(&env, &issuer, record.stake);
        Ok(())
    }

    /// Reactivate a suspended issuer.
    ///
    /// Restricted to admin/governance — a suspended issuer cannot reinstate
    /// itself. Only `Suspended` issuers can be reactivated; `Active` issuers
    /// return an error, and `Delisted` issuers cannot be reactivated.
    pub fn reactivate_issuer(env: Env, issuer: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;

        match record.status {
            IssuerStatus::Active => return Err(Error::IssuerNotFound), // already active — surface as not-found to avoid leaking state
            IssuerStatus::Delisted => return Err(Error::IssuerDelisted),
            IssuerStatus::Suspended => {}
        }

        record.status = IssuerStatus::Active;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_reactivated(&env, &issuer);
        Ok(())
    }

    // ── Admin-gated operations ───────────────────────────────────────────

    /// Suspend an active issuer.
    ///
    /// Requires admin authorization.  A suspended issuer's attestation writes
    /// will be rejected by `attestation-registry`.
    pub fn suspend_issuer(env: Env, issuer: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;

        if record.status == IssuerStatus::Delisted {
            return Err(Error::IssuerDelisted);
        }

        record.status = IssuerStatus::Suspended;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_suspended(&env, &issuer);
        Ok(())
    }

    /// Permanently delist an issuer.
    ///
    /// Requires admin authorization.  Delisting is terminal — the issuer
    /// cannot be reactivated through normal operations.  Existing attestations
    /// written by a delisted issuer remain on-chain (append-only principle)
    /// but their weight in scoring is a scoring-engine concern, not a contract
    /// concern.
    pub fn delist_issuer(env: Env, issuer: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;

        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;

        record.status = IssuerStatus::Delisted;
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_instance_ttl(&env);

        events::emit_delisted(&env, &issuer);
        Ok(())
    }

    // ── Read operations ──────────────────────────────────────────────────

    /// Return the full `IssuerRecord` for a registered issuer.
    pub fn get_issuer(env: Env, issuer: Address) -> Result<IssuerRecord, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Issuer(issuer))
            .ok_or(Error::IssuerNotFound)
    }

    /// Return just the status of a registered issuer.
    ///
    /// Convenience method used by `attestation-registry` for cross-contract
    /// status checks without deserialising the full record.
    pub fn get_issuer_status(env: Env, issuer: Address) -> Result<IssuerStatus, Error> {
        let record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Issuer(issuer))
            .ok_or(Error::IssuerNotFound)?;
        Ok(record.status)
    }

    /// Return the minimum stake required to register.
    pub fn get_min_stake(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MinStake)
            .unwrap_or(0)
    }

    /// Return the admin address.
    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("contract not initialized")
    }

    // ── Internal helpers ─────────────────────────────────────────────────

    /// Require that the invoker is the contract admin or configured governance council.
    fn require_admin(env: &Env) -> Result<(), Error> {
        if let Some(gov) = env.storage().instance().get::<_, Governance>(&DataKey::Governance) {
            for signer in gov.signers.iter() {
                signer.require_auth();
            }
            return Ok(());
        }
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("contract not initialized");
        admin.require_auth();
        Ok(())
    }

    /// Extend instance storage TTL so contract configuration never archives.
    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
    }

    /// Extend persistent storage TTL for an issuer record.
    fn extend_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
    }

    /// Verify and consume a `k`-of-`n` governance quorum for `action_id`.
    fn consume_quorum(env: &Env, action_id: &BytesN<32>) -> Result<(), Error> {
        let gov: Governance = env
            .storage()
            .instance()
            .get(&DataKey::Governance)
            .ok_or(Error::InvalidGovernance)?;
        let key = DataKey::ActionApprovals(action_id.clone());
        let approvals: Vec<Address> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(env));
        if approvals.len() < gov.threshold {
            return Err(Error::Unauthorized);
        }
        env.storage().persistent().remove(&key);
        Ok(())
    }

    fn set_issuer_status(
        env: &Env,
        issuer: &Address,
        status: IssuerStatus,
        reject_delisted: bool,
    ) -> Result<(), Error> {
        let key = DataKey::Issuer(issuer.clone());
        let mut record: IssuerRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::IssuerNotFound)?;
        if reject_delisted && record.status == IssuerStatus::Delisted {
            return Err(Error::IssuerDelisted);
        }
        record.status = status.clone();
        env.storage().persistent().set(&key, &record);
        Self::extend_persistent_ttl(env, &key);
        Self::extend_instance_ttl(env);
        match status {
            IssuerStatus::Suspended => events::emit_suspended(env, issuer),
            IssuerStatus::Delisted => events::emit_delisted(env, issuer),
            IssuerStatus::Active => events::emit_reactivated(env, issuer),
        }
        Ok(())
    }
}
