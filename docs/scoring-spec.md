# Scoring Algorithm Specification

## Version: v2

Every response from the scoring engine is tagged with `algorithmVersion: "v2"`.
Any consumer can recompute a score independently from raw on-chain attestations
using this spec, without trusting the backend.

---

## Overview

The scoring engine runs entirely off-chain. It reads non-revoked, non-disputed
records from both `attestations` (legacy `JobType` records) and
`schema_attestations` (schema-agnostic typed records), joined against `issuers`
for trust weighting:

- **Time decay** — recent attestations carry more weight than old ones.
- **Issuer trust weighting** — `delisted` issuers carry weight `0`, `suspended` issuers carry `0.25`, and `active` issuers scale gently with locked SEP-41 stake.
- **Dispute exclusion** — active `disputed = true` attestations are excluded from the score and surfaced in `disputedCount`.
- **Per-category & per-schema breakdown** — separate scores for legacy job types (`breakdown`) and schema IDs (`schemaBreakdown`).

---

## Formula

### 1. Time decay

```
age_days(a) = max(0, (now_unix_seconds - a.timestamp) / 86400)
decay(a)    = e^(−λ × age_days(a))
```

- `λ = 0.001` per day (half-life ≈ **693 days**).

### 2. Issuer trust multiplier

```
trust(issuer):
  delisted   → 0
  suspended  → 0.25
  active     → clamp(1 + log10(1 + stake_xlm), 1.0, 3.0)   (1.0 if unindexed)
```

where `stake_xlm = stake_stroops / 10_000_000`.

### 3. Effective weight & normalized rating

```
effective_weight(a)  = a.weight × trust(a.issuer) × decay(a)
normalized_rating(a) = a.rating / 100   (or a.score / 100 for schema attestations)
```

### 4. Overall, category, and schema scores

```
score_overall     = Σ_all(effective_weight(a) × normalized_rating(a)) / Σ_all(effective_weight(a))
score_category(c) = Σ_{a in c}(...) / Σ_{a in c}(...)
score_schema(s)   = Σ_{a in s}(...) / Σ_{a in s}(...)
```

All output scores are rounded to 2 decimal places (`0` if denominator is `0`).

---

## Response shape

```json
{
  "score": 4.72,
  "breakdown": {
    "delivery": 4.8
  },
  "schemaBreakdown": {
    "aa...aa": 4.95
  },
  "attestationCount": 14,
  "disputedCount": 1,
  "algorithmVersion": "v2"
}
```
