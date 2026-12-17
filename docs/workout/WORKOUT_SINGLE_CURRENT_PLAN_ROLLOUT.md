# Workout Plan — One Current Plan Per Client: Migration & Index Rollout Guide

## 1. Rule Summary

Each client may have **at most one** current workout plan at any time:
- Either **one active `PlanAssignment`** (`status: 'active'`),
- Or **one client-scoped `WorkoutPlan` Draft** (`status: 'draft'` with `draftMeta.clientId`).

Global `WorkoutPlan` templates/library plans and global Drafts (`draftMeta.clientId: null` or absent) are unrestricted.

---

## 2. Database Indexes & Guard Collection

| Collection / Model | Index Name | Keys & Partial Filter | Purpose |
|---|---|---|---|
| `PlanAssignment` | `clientId_1_active_unique` | `{ clientId: 1 }` (`unique: true`, `partialFilterExpression: { status: 'active' }`) | Enforces at most 1 active assignment per client regardless of `planId`. Replaces redundant `planId_1_clientId_1_active_unique`. |
| `WorkoutPlan` | `draftMeta_clientId_1_draft_unique` | `{ 'draftMeta.clientId': 1 }` (`unique: true`, `partialFilterExpression: { status: 'draft', 'draftMeta.clientId': { $type: 'objectId' } }`) | Enforces at most 1 client-scoped Draft per client while leaving global Drafts (`null`/unset) unrestricted. |
| `WorkoutPlan` | `trainer_client_drafts_updated_idx` | `{ 'ownership.type': 1, 'ownership.trainerId': 1, 'draftMeta.clientId': 1, updatedAt: -1 }` (non-unique, partial `status: 'draft'` & `ObjectId` `draftMeta.clientId`) | Retained for trainer-scoped client Draft listing & sorting. |
| `ClientWorkoutPlanGuard` | `clientId_1_unique` | `{ clientId: 1 }` (`unique: true`) | Shared transaction lock document used to prevent cross-collection write-skew between `PlanAssignment` and `WorkoutPlan`. |

---

## 3. Rollout Order (Mandatory)

> Never deploy `syncIndexes` / index rollout before existing conflicting rows have been reconciled, or unique index creation will fail. Application startup disables `autoIndex` and `autoCreate`.

### Step A — Inspect Conflicts (Dry-Run, Read-Only)

```bash
node scripts/reconcile-workout-plan-single-current.mjs --target=testing --confirm-db-name=<DB_NAME> --dry-run
```

For production (requires explicit target and DB confirmation):

```bash
node scripts/reconcile-workout-plan-single-current.mjs --target=production --confirm-db-name=<PROD_DB_NAME> --dry-run
```

Dry-run performs zero writes and prints every client with `> 1` current-plan candidates (`PlanAssignment` `status: 'active'` or client-scoped `WorkoutPlan` `status: 'draft'`).

### Step B — Deterministic Selection & Cleanup Policy

For each conflicting client, all candidates are sorted by:
1. `createdAt DESC`
2. `_id DESC` (stable tie-breaker)

The newest candidate is preserved. Every older candidate is handled as follows:
- **Active `PlanAssignment`**: transitioned to `status: 'cancelled'` inside a client transaction. `startDate`, `endDate`, `progress`, `completedSessions`, `totalSessions`, `WorkoutSession`, and `WorkoutSetLog` are preserved.
- **Client-scoped Draft (`WorkoutPlan`)**: checked for references across `PlanAssignment`, `WorkoutSession`, `WorkoutSetLog`, and `WorkoutPlanVersion`.
  - If unreferenced: permanently deleted inside the client transaction.
  - If referenced: **never force-deleted**. The client's transaction makes no writes, and the script reports `unresolved_referenced_draft` (exit code `2`) for manual review.

### Step C — Execute Reconciliation

```bash
node scripts/reconcile-workout-plan-single-current.mjs --target=testing --confirm-db-name=<DB_NAME> --execute
```

Production execution additionally requires `--confirm-production-execute`. Re-running `--execute` is idempotent and reports `0` conflicting clients once clean.

### Step D — Install Indexes & Drop Redundant `planId_1_clientId_1_active_unique`

```bash
node scripts/ensure-workout-assignment-unique-index.mjs --target=testing --confirm-db-name=<DB_NAME>
```

For production:

```bash
node scripts/ensure-workout-assignment-unique-index.mjs --target=production --confirm-db-name=<PROD_DB_NAME>
```

The index rollout script:
1. Verifies zero duplicate active `PlanAssignment`s per `clientId`.
2. Verifies zero duplicate client-scoped `WorkoutPlan` Drafts per `draftMeta.clientId`.
3. Drops legacy `planId_1_clientId_1` / `planId_1_clientId_1_active_unique` if present.
4. Calls `syncIndexes()` on `PlanAssignment`, `WorkoutPlan`, and `ClientWorkoutPlanGuard`, failing loudly on any error.
