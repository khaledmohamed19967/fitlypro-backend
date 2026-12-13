# FitlyPro Workout Plan — API Implementation Report (Phase 2)

> **Phase:** Service / controller / routes  
> **Date:** 2026-08-23  
> **Base path:** `/api/v1/workout-plans`  
> **Design reference:** [WORKOUT_BACKEND_DOMAIN_DESIGN.md](./WORKOUT_BACKEND_DOMAIN_DESIGN.md)

Phase 2 implements trainer-scoped Workout Plan CRUD, list/filter/pagination, nested plan replacement, exercise visibility validation, snapshots, archive semantics, and plan assignments. Version create/list endpoints are **not** implemented.

---

## Player endpoint (active workout)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/me/workout-plan` | Authenticated **client** retrieves their active workout assignment + live plan content |

Auth:

```http
Authorization: Bearer <client-jwt>
```

Role gate: `client` only (`protect` + `authorize('client')`). Trainers and admins receive **403**.

Ownership: always `clientId = req.user.id`. No `clientId` query/body parameter is accepted.

Behavior:

- Only `status: 'active'` assignments are returned.
- `paused` / `completed` / `cancelled` are ignored.
- No active assignment → `200` with `{ "assignment": null }`.
- Content is resolved from the **live** `WorkoutPlan` via `assignment.planId`.
- `planVersionId` is **not** used for retrieval yet (version create/list APIs are still unimplemented). The service isolates resolution in `resolveAssignedPlan` so version pinning can be added later without changing the route.
- If multiple active assignments exist for one client (allowed today across different plans; uniqueness is only `{ planId, clientId }` active), the endpoint returns the **newest** by `startDate` desc, then `createdAt` desc, and logs a warning. Indexes are not changed in this phase.
- Archived plans remain readable to the player when an active assignment still points at them (assignments survive archive). Draft plans are treated as unavailable (`404`).
- Missing plan → `404` with a safe message (no Mongo internals).

Player DTO omits trainer/admin fields (`trainerId`, `ownership`, `templateKey`, `isTemplate`, plan `status`/`notes`, assignment `clientId`/`planId`/`planVersionId`, etc.). Executable `workoutDays` / exercises / sets come from `mapWorkoutPlanToDetail`, then are projected through `mapPlayerWorkoutAssignment`.

Trainer routes under `/api/v1/workout-plans` are unchanged and remain `trainer`/`admin` only.

---

## Trainer Client Details endpoint (active workout summary)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/clients/:id/workout-plan-assignment` | Trainer retrieves a client's **active** workout assignment + plan summary |

Auth: same as other Client Details nests — `protect` + `authorize('trainer','admin')` on `/clients` (admin uses `req.user.id` as trainerId, same as nutrition).

Ownership:

- `:id` is the client ID.
- Client access uses the same 400/404/403 rules as client CRUD (`Invalid client ID` / `Client not found` / `You do not have access to this client`).
- Assignment query is scoped by `{ clientId, trainerId: req.user.id, status: 'active' }`.
- Foreign trainer / foreign client → no assignment leakage.

Behavior:

- Active-only; paused/completed/cancelled → `assignment: null`.
- No active assignment → `200` + `assignment: null`.
- Multiple actives → same deterministic rule as `/me/workout-plan` (newest `startDate`, then `createdAt`); warning logged. Indexes unchanged.
- Live plan via `planId` (`resolveAssignedPlan`); `planVersionId` unused.
- Archived plan with active assignment → summary still returned (assignments survive archive).
- Missing/draft plan → `assignment: null` (safe; no crash).

Response is a **summary** DTO (`mapTrainerClientWorkoutAssignment`): assignment metadata + `plan: { id, name, description, goal, level }`. No `workoutDays` / exercises / sets (player endpoint owns executable content). Omits `trainerId`, ownership, nested client profile, and plan admin fields.

---

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/workout-plans` | List trainer plans (filter, sort incl. `updated`, pagination) |
| GET | `/api/v1/workout-plans/summary` | Status counts (`all`, `draft`, `active`, `archived`) |
| GET | `/api/v1/workout-plans/:id` | Plan detail with hydrated exercises (and `draftMeta` when `status: draft`) |
| POST | `/api/v1/workout-plans` | Create plan (strict active or explicit relaxed `status: draft` Save for later) |
| PATCH | `/api/v1/workout-plans/:id` | Partial metadata / full `workoutDays[]` replace (draft revision-checked; strict finalization if transitioning `draft -> active`) |
| POST | `/api/v1/workout-plans/:id/finalize` | Explicitly finalize a complete Draft into an `active` plan |
| DELETE | `/api/v1/workout-plans/:id` | Permanently discard an unreferenced `draft` OR archive an `active`/`archived` plan |
| POST | `/api/v1/workout-plans/:id/assignments` | Assign plan to one or more clients |
| GET | `/api/v1/workout-plans/:id/assignments` | List assignments for a plan |
| GET | `/api/v1/me/workout-plan` | **Client** active assignment + executable plan |
| GET | `/api/v1/clients/:id/workout-plan-assignment` | **Trainer** Client Details active assignment summary |
| PATCH | `/api/v1/workout-plans/:id/assignments/:assignmentId` | **Trainer** cancel assignment (`active` → `cancelled`) |
| POST | `/api/v1/me/workout-sessions` | **Client** start/resume session for a workout day |
| GET | `/api/v1/me/workout-sessions` | **Client** session history (paginated) |
| GET | `/api/v1/me/workout-sessions/:sessionId` | **Client** session detail + set logs |
| POST | `/api/v1/me/workout-sessions/:sessionId/sets` | **Client** log a prescribed set |
| PATCH | `/api/v1/me/workout-sessions/:sessionId/sets/:setLogId` | **Client** update a set log |
| POST | `/api/v1/me/workout-sessions/:sessionId/complete` | **Client** complete session |
| POST | `/api/v1/me/workout-sessions/:sessionId/abandon` | **Client** abandon session |

### Player workout execution

**Models**

- `WorkoutSession` (`workoutsessions`) — performance attempt for one assignment + workout day
- `WorkoutSetLog` (`workoutsetlogs`) — performed set data (does **not** mutate `WorkoutPlan` prescribed sets)

**Ownership chain (enforced on every mutation):**

```
authenticated client (req.user.id)
  → active PlanAssignment
  → assignment.planId → live WorkoutPlan
  → selected workoutDay
  → prescribed exercise + setNumber
  → WorkoutSetLog
```

`clientId` / `trainerId` / `planId` / `assignmentId` are never accepted from the player body.

**Session lifecycle:** `in_progress` → `completed` | `abandoned`

**Start** (`POST /me/workout-sessions`): body `{ workoutDayId }` or `{ workoutDayNumber }`. Resolves newest active assignment (same rule as `/me/workout-plan`). If an `in_progress` session already exists for that assignment + day, returns it (resume). Unique partial index enforces at most one in-progress session per `(assignmentId, workoutDayId)`.

**Set logging:** only prescribed `exerciseId` + `setNumber` for the session’s day. Unique `(sessionId, exerciseId, setNumber)`. Duplicate → **409**. Only while `in_progress`.

**Session progress (server-calculated):** `completedSets` = count of set logs with `status: completed`; `totalSets` = prescribed set count on day; `progress` = round(`completedSets / totalSets * 100`) (0 if totalSets = 0).

**Assignment progress (v1 after session complete):** `completedSessions` = count of completed sessions for the assignment; `totalSessions` = `workoutDays.length` on the live plan; `progress` = round ratio. Abandon does **not** increment completedSessions. Version snapshotting is **not** implemented — execution uses live `planId`.

**Known limitations:** no trainer session APIs yet; no RPE; no version pin; multiple active assignments still allowed (newest wins for start).

### Cancel assignment ("Remove from Client")

```http
PATCH /api/v1/workout-plans/:id/assignments/:assignmentId
Authorization: Bearer <trainer-jwt>
Content-Type: application/json

{ "status": "cancelled" }
```

- Auth: `protect` + `authorize('trainer','admin')` (router-level).
- Ownership: `loadOwnedTrainerPlan` + assignment scoped by `{ _id, planId, trainerId }`.
- Lifecycle: only `active` → `cancelled` (`CANCELLABLE_ASSIGNMENT_STATUSES`). Other statuses → **409**.
- Mutates only `status` (and Mongoose `updatedAt`). Does not change `endDate`, progress fields, or the WorkoutPlan document.
- After cancel, `/me/workout-plan` and `/clients/:id/workout-plan-assignment` ignore the row (active-only filters). Other active assignments for the same client (other plans) remain available.

All `/workout-plans` routes require:

```http
Authorization: Bearer <jwt>
```

Role gate: `trainer` or `admin` (same ownership rules as trainer; no impersonation).

---

## Request examples

### Create plan

```http
POST /api/v1/workout-plans
Content-Type: application/json
```

```json
{
  "name": "Upper / Lower Split",
  "description": "8-week hypertrophy block",
  "duration": 8,
  "daysPerWeek": 4,
  "goal": "muscle_gain",
  "level": "intermediate",
  "isTemplate": false,
  "workoutDays": [
    {
      "dayNumber": 1,
      "name": "Upper A",
      "exercises": [
        {
          "exerciseId": "674abc1234567890abcdef01",
          "order": 1,
          "restBetweenSets": 90,
          "sets": [
            {
              "setNumber": 1,
              "reps": 10,
              "weight": 60,
              "weightUnit": "kg"
            }
          ]
        }
      ]
    }
  ]
}
```

Server sets: `trainerId`, default `status: active`, timestamps, subdocument `_id`s, `exerciseSnapshot` from Exercise Library.

### Update metadata only

```http
PATCH /api/v1/workout-plans/:id
```

```json
{
  "name": "Renamed Plan",
  "goal": "strength"
}
```

### Replace full nested tree

When `workoutDays` is present, the array is an **authoritative replace** (not deep merge):

```http
PATCH /api/v1/workout-plans/:id
```

```json
{
  "workoutDays": [ /* complete day/exercise/set tree */ ]
}
```

### List plans

```http
GET /api/v1/workout-plans?status=active&page=1&limit=24&sort=newest&search=upper
```

Query params: `search`, `status`, `isTemplate`, `goal`, `level`, `page`, `limit` (max 100), `sort`.

Sort values: `name`, `name-desc`, `newest`, `oldest`, `updated`, `exercises-high`, `exercises-low`. When `status=draft` and `sort` is omitted, defaults to `updated` (`updatedAt` descending).

---

## Explicit Workout Plan Drafts (Save for later & Resume)

> **Product model:** There is **no autosave**, no debounce persistence, and no background draft creation or expiration/TTL job. A Draft is created or updated **only** when the trainer explicitly chooses **Save for later**.

### 1. Draft Metadata (`draftMeta`)

Returned on trainer-facing `GET`, `POST`, `PATCH`, and list (`GET /workout-plans`) responses **only when `status === 'draft'`**. Strictly omitted from active/archived plans and from all client/player endpoints (`/me/workout-plan`, `/clients/:id/workout-plan-assignment`).

| Field | Type | Rules |
|-------|------|-------|
| `currentStep` | `integer (0..3)` | Exact wizard step (`0` Plan Basics, `1` Training Days, `2` Exercises, `3` Review) saved by the trainer; defaults to `0` for legacy drafts |
| `clientId` | `ObjectId \| null` | Optional trainer-owned client context for resuming a client-scoped builder flow. Validated (`404` missing, `403` foreign trainer); **does not create a `PlanAssignment`** |
| `revision` | `integer >= 0` | Monotonic concurrency counter initialized to `1` on draft creation (defaults to `0` for legacy drafts) and atomically incremented on every draft update |

### 2. Draft Day Kind & Ongoing Duration

- **`workoutDays[].kind`**: Optional `'training' | 'rest'` persisted on workout days so renamed rest days (e.g. `"Active Recovery Sunday"`) and training days whose names contain `"Rest"` round-trip without name-based misclassification. Untagged legacy days remain compatible (`kind: null`).
- **`duration`**: Non-negative integer (`0` = ongoing / no fixed duration, `>= 1` = fixed weeks). Both drafts and active/finalized plans preserve `duration: 0` cleanly without converting it to a default; assignment summaries continue treating `duration: 0` as `totalWeeks: null`.

### 3. Explicit Draft Creation (`POST /api/v1/workout-plans`)

When `status: 'draft'` is supplied, `validateCreateDraftWorkoutPlan` applies relaxed validation:

- Validates types, ObjectIds, enums when non-empty/non-null, array maximums (`<= 7` days, `<= 50` exercises/day, `<= 20` sets/exercise, `<= 20` warmup/cardio items/day), unique `dayNumber`/`order`/`setNumber` when provided, and catalog exercise visibility when `exerciseId` is present.
- Allows empty `name` (`""`), `null` / `""` `goal` & `level`, `null` or `0` `duration`, `null` or `0` `daysPerWeek`, `workoutDays: []`, training days with 0 exercises, `restBetweenSets: null`, `sets: []`, `reps: null` or `0`, and partial warm-up/cardio rows (including incomplete interval cardio).

Example request:

```http
POST /api/v1/workout-plans
Authorization: Bearer <trainer-jwt>
Content-Type: application/json
```

```json
{
  "name": "",
  "goal": null,
  "level": null,
  "duration": 0,
  "daysPerWeek": 0,
  "status": "draft",
  "isTemplate": false,
  "workoutDays": [],
  "draftMeta": {
    "currentStep": 0,
    "clientId": "674abc1234567890abcdef02"
  }
}
```

Response (`201 Created`):

```json
{
  "statusCode": 201,
  "success": true,
  "message": "Workout plan draft saved successfully",
  "data": {
    "workoutPlan": {
      "id": "674abc1234567890abcdef99",
      "trainerId": "674abc1234567890abcdef01",
      "ownership": { "type": "trainer", "trainerId": "674abc1234567890abcdef01" },
      "name": "",
      "duration": 0,
      "daysPerWeek": 0,
      "goal": null,
      "level": null,
      "workoutDays": [],
      "status": "draft",
      "draftMeta": {
        "currentStep": 0,
        "clientId": "674abc1234567890abcdef02",
        "revision": 1
      }
    }
  }
}
```

### 4. Explicit Draft Update (`PATCH /api/v1/workout-plans/:id`) & Revision Concurrency

- Every Draft mutation (`PATCH /:id`, `POST /:id/finalize`, and `DELETE /:id` for `status: 'draft'`) **requires** `draftMeta.revision` in the JSON request body using the single canonical format `{ "draftMeta": { "revision": <number> } }`.
- Missing `draftMeta.revision` fails with **400 Bad Request** (`Validation failed`).
- Stale/mismatched `draftMeta.revision` fails atomically with **409 Conflict** (`code: "DRAFT_REVISION_CONFLICT"`) without modifying or deleting the newer saved draft.
- When the target plan's status is `draft` and the request does not set `status: 'active'`, `validateUpdateDraftWorkoutPlan` runs relaxed draft validation and atomically updates the existing document via `findOneAndUpdate` while incrementing `draftMeta.revision`.
- Omitted top-level fields and omitted `workoutDays` / `draftMeta.clientId` are preserved.
- Active plans (`status === 'active'`) strictly enforce `validateUpdateWorkoutPlan` and reject `draftMeta` (`400`).
- Direct `PATCH` attempts to set `status: 'archived'` on a draft fail with **409 Conflict** (discard or finalize instead).
- Legacy drafts lacking `draftMeta` expose `draftMeta: { currentStep: 0, clientId: null, revision: 0 }` on read and accept `revision: 0` cleanly for updates, finalization, or discard.

Example request:

```http
PATCH /api/v1/workout-plans/674abc1234567890abcdef99
Authorization: Bearer <trainer-jwt>
Content-Type: application/json
```

```json
{
  "name": "Hypertrophy Split",
  "draftMeta": {
    "currentStep": 2,
    "revision": 1
  },
  "workoutDays": [
    {
      "dayNumber": 1,
      "kind": "training",
      "name": "Upper A",
      "exercises": [
        {
          "exerciseId": "674abc1234567890abcdef01",
          "order": 1,
          "restBetweenSets": null,
          "sets": [{ "setNumber": 1, "reps": null, "weight": 0, "weightUnit": "kg" }]
        }
      ]
    },
    {
      "dayNumber": 2,
      "kind": "rest",
      "name": "Active Recovery",
      "exercises": []
    }
  ]
}
```

Example `409 Conflict` response:

```json
{
  "statusCode": 409,
  "success": false,
  "message": "Draft was updated elsewhere; reload the latest draft",
  "errors": [
    {
      "field": "draftMeta.revision",
      "message": "Draft revision mismatch; reload before saving",
      "code": "DRAFT_REVISION_CONFLICT"
    }
  ]
}
```

### 5. List & Retrieve Drafts

- **List drafts:** `GET /api/v1/workout-plans?status=draft&sort=updated&page=1&limit=24` — returns only the authenticated trainer's drafts sorted by `updatedAt DESC` (`createdAt DESC` tie-breaker).
- **Client-scoped drafts:** `GET /api/v1/workout-plans?status=draft&clientId=<CLIENT_ID>` — returns only the authenticated trainer's drafts where `draftMeta.clientId === <CLIENT_ID>`, sorted by `updatedAt DESC`.
  - Validates `<CLIENT_ID>` format (`400`) and trainer ownership (`404` missing client, `403` foreign/unowned client).
  - Never returns active, archived, system plans, another trainer's drafts, another client's drafts, or drafts without `draftMeta.clientId` (`clientId` cannot bypass trainer ownership, even with `ownership=all` or `ownership=system`).
  - Backed by partial compound index `trainer_client_drafts_updated_idx` (`{ 'ownership.type': 1, 'ownership.trainerId': 1, 'draftMeta.clientId': 1, updatedAt: -1 }` where `status: 'draft'`).
- **Retrieve one draft:** `GET /api/v1/workout-plans/:id` — returns complete hydrated `workoutDays`, `draftMeta` (defaulted safely to `{ currentStep: 0, clientId: null, revision: 0 }` for legacy drafts created before `draftMeta`), and `day.kind`.

### 6. Discard Draft vs. Archive Plan (`DELETE /api/v1/workout-plans/:id`)

- If `plan.status === 'draft'`:
  - Requires `{ "draftMeta": { "revision": <number> } }` in the request body (missing → **400**, stale → **409 `DRAFT_REVISION_CONFLICT`**).
  - Checks for protected references (`PlanAssignment`, `WorkoutSession`, `WorkoutSetLog`, `WorkoutPlanVersion`). If any exist, rejects with **409 Conflict**.
  - Otherwise permanently deletes the draft document (`findOneAndDelete` with `{ _id, status: 'draft' }` and revision filter) and returns `200` with `{ workoutPlan, deleted: true }`.
  - Subsequent `GET`, `PATCH`, or `POST /finalize` calls return **404**.

```http
DELETE /api/v1/workout-plans/674abc1234567890abcdef99
Authorization: Bearer <trainer-jwt>
Content-Type: application/json

{ "draftMeta": { "revision": 2 } }
```

- If `plan.status === 'active'` or `'archived'`:
  - Preserves existing soft-archive behavior without requiring a body (`status = 'archived'`, `{ workoutPlan }`; passing `draftMeta` is rejected with `400`).

### 7. Finalize Draft (`POST /api/v1/workout-plans/:id/finalize`)

Requires `{ "draftMeta": { "revision": <number> } }` (missing → **400**, stale → **409 `DRAFT_REVISION_CONFLICT`**).

For **client-scoped Drafts** (`draftMeta.clientId` set), finalization optionally accepts `{ "startDate": "<ISO>", "endDate": "<ISO>|null" }` (`startDate` defaults to the server timestamp if omitted; `endDate`, if provided, must be after `startDate`; schedule fields are rejected with `400` on global drafts). Inside a single MongoDB transaction coordinated by `ClientWorkoutPlanGuard`:

1. Validates client ownership & active status (`403 CLIENT_DEACTIVATED` if inactive).
2. Verifies no other active `PlanAssignment` or conflicting client Draft exists (`409 CLIENT_HAS_CURRENT_PLAN`).
3. Transitions `WorkoutPlan.status` to `'active'` and unsets `draftMeta`.
4. Atomically creates the active `PlanAssignment` (`status: 'active'`, `clientId`, `planId`, `trainerId`, `startDate`, `endDate`) and updates the client guard.
5. Returns `200` with `{ workoutPlan, assignment }` (for global Drafts without `draftMeta.clientId`, returns `{ workoutPlan, assignment: null }` without creating a `PlanAssignment`).

Direct `PATCH /:id` with `{ "status": "active", "draftMeta": { "revision": <number> } }` executes the exact same finalization pipeline and returns the same `{ workoutPlan, assignment }` envelope.

Strict completeness validation (`assertPlanReadyForFinalization`):

1. Target must have `status === 'draft'` (otherwise **409 `NOT_A_DRAFT`**).
2. Plan basics required: `name` (2–120 trimmed chars), valid `goal`, valid `level`, integer `duration >= 0` (`0` = ongoing), integer `daysPerWeek` (1–7).
3. Schedule required: `1..7` workout days with unique `dayNumber`, at least 1 training day (`kind !== 'rest'`), and non-empty `day.name` (`1..120`). Rest days (`kind: 'rest'`) **cannot contain exercises** (rejected with `400`, `field: "workoutDays.<index>.exercises"`).
4. Training content required on every training day: at least 1 `exercise` with valid `exerciseId`, non-null `restBetweenSets >= 0`, `1..20` sets where every set has integer `reps >= 1`.
5. Warm-up and cardio activities on all days must satisfy strict active rules; interval cardio (`protocol === 'interval'`) requires positive integers `workSeconds` (`1..3600`), `recoverySeconds` (`1..3600`), and `rounds` (`1..100`) — zero, negative, decimal, null, or missing values are rejected with `400`.

```http
POST /api/v1/workout-plans/674abc1234567890abcdef99/finalize
Authorization: Bearer <trainer-jwt>
Content-Type: application/json

{
  "draftMeta": { "revision": 2 },
  "startDate": "2026-08-23T00:00:00.000Z"
}
```

Example conflict response when client already has a current plan or draft (`409 Conflict`):

```json
{
  "statusCode": 409,
  "success": false,
  "message": "Client already has a current workout plan",
  "errors": [
    {
      "field": "clientIds",
      "message": "Client already has a current workout plan; close or discard it first",
      "code": "CLIENT_HAS_CURRENT_PLAN"
    }
  ]
}
```

Example error response (`400 Bad Request`):

```json
{
  "statusCode": 400,
  "success": false,
  "message": "Workout plan is incomplete for activation",
  "errors": [
    { "field": "goal", "message": "Goal must be a valid workout goal" },
    { "field": "workoutDays.0.exercises.0.sets.0.reps", "message": "Each set must specify reps of at least 1" }
  ]
}
```

### Assign plan & One Current Plan Per Client

```http
POST /api/v1/workout-plans/:id/assignments
```

```json
{
  "clientIds": ["674abc1234567890abcdef02"],
  "startDate": "2026-08-23T00:00:00.000Z",
  "endDate": "2026-11-23T00:00:00.000Z",
  "planVersionId": null,
  "notes": "Start with RPE 7"
}
```

- Enforces **at most one current workout plan per client** (either one active `PlanAssignment` across all plans, OR one client-scoped Draft `WorkoutPlan`).
- **Draft Replacement on Assignment:** If a target client currently has an unreferenced client-scoped Draft (and no active `PlanAssignment`), `POST /api/v1/workout-plans/:id/assignments` permanently deletes that client-scoped Draft and creates the new active `PlanAssignment` inside the same MongoDB transaction and `ClientWorkoutPlanGuard` lock. Global Drafts (`draftMeta.clientId: null`) and other clients' Drafts are never affected. If the Draft has references (`PlanAssignment`, `WorkoutSession`, `WorkoutSetLog`, `WorkoutPlanVersion`), replacement fails closed with **`409 DRAFT_HAS_REFERENCES`** and rolls back cleanly.
- Multi-client batch assignment runs all-or-nothing inside a MongoDB transaction guarded by `ClientWorkoutPlanGuard`; if any target client has an existing active assignment (`409 CLIENT_HAS_CURRENT_PLAN`), a non-replaceable referenced Draft (`409 DRAFT_HAS_REFERENCES`), or is deactivated (`403 CLIENT_DEACTIVATED`), zero Drafts are deleted and zero assignments are created.
- Cancelling an active assignment (`PATCH /api/v1/workout-plans/:id/assignments/:assignmentId` with `{ "status": "cancelled" }`) or discarding a client Draft releases that client's slot while preserving workout sessions, set logs, and plan documents. Archiving a shared `WorkoutPlan` (`DELETE /:id`) does not cancel active client assignments.
- See [WORKOUT_SINGLE_CURRENT_PLAN_ROLLOUT.md](./WORKOUT_SINGLE_CURRENT_PLAN_ROLLOUT.md) for reconciliation migration and index rollout steps.

---

## Response examples

### List

```json
{
  "statusCode": 200,
  "success": true,
  "message": "Workout plans retrieved successfully",
  "data": {
    "workoutPlans": [
      {
        "id": "...",
        "name": "Upper / Lower Split",
        "goal": "muscle_gain",
        "level": "intermediate",
        "duration": 8,
        "daysPerWeek": 4,
        "isTemplate": false,
        "status": "active",
        "totalExercises": 12,
        "totalDays": 4,
        "createdAt": "...",
        "updatedAt": "..."
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 24,
      "total": 1,
      "pages": 1
    }
  }
}
```

### Detail

```json
{
  "statusCode": 200,
  "success": true,
  "message": "Workout plan retrieved successfully",
  "data": {
    "workoutPlan": {
      "id": "...",
      "trainerId": "...",
      "name": "Upper / Lower Split",
      "workoutDays": [
        {
          "id": "...",
          "dayNumber": 1,
          "name": "Upper A",
          "exercises": [
            {
              "id": "...",
              "exerciseId": "...",
              "order": 1,
              "restBetweenSets": 90,
              "sets": [ { "id": "...", "setNumber": 1, "reps": 10, "weight": 60, "weightUnit": "kg", "isWarmup": false, "isDropset": false } ],
              "exerciseSnapshot": { "name": "Bench Press", "thumbnailUrl": null },
              "exercise": { "id": "...", "name": "Bench Press", "thumbnailUrl": null, "status": "active" }
            }
          ]
        }
      ],
      "totalExercises": 1,
      "totalDays": 1
    }
  }
}
```

### Assignments

```json
{
  "statusCode": 201,
  "success": true,
  "message": "Workout plan assigned successfully",
  "data": {
    "assignments": [
      {
        "id": "...",
        "planId": "...",
        "clientId": "...",
        "client": { "id": "...", "firstName": "...", "email": "..." },
        "startDate": "...",
        "status": "active",
        "progress": 0
      }
    ]
  }
}
```

---

## Authorization rules

| Action | Rule |
|--------|------|
| All routes | JWT required; role `trainer` or `admin` |
| Plan CRUD | `plan.trainerId === req.user.id` |
| Foreign plan access | **404** (no ownership leak) |
| Exercise reference on write | System ∪ own trainer via `buildExerciseVisibilityFilter` |
| Assignment | Own plan (non-archived) + own client (`User.role=client`, `trainer=req.user.id`) |
| `trainerId` | Always server-set; forbidden in request body |

---

## Exercise validation

On create and when `workoutDays` is included in PATCH:

1. Each `exerciseId` must be a valid ObjectId.
2. Exercise must exist and match `buildExerciseVisibilityFilter(trainerId)`.
3. Inaccessible exercise → **400** with field path (e.g. `workoutDays.0.exercises.0.exerciseId`).
4. Server loads Exercise and writes `exerciseSnapshot: { name, thumbnailUrl }`.
5. Same `exerciseId` may appear multiple times (distinct `PlanExercise` instances).

On detail read, exercises are batch-loaded by id. Missing catalog row falls back to `exerciseSnapshot` with `status: 'archived'`.

---

## Nested save behavior

- **Renumbering:** `dayNumber`, `order`, `setNumber` sorted then assigned sequentially `1..n`.
- **Subdocument `_id`:** Preserved when valid ObjectId provided; otherwise generated.
- **Superset:** `supersetWith` must reference another exercise `_id` on the **same day**; cross-day or self-reference → **400**.
- **Full replace:** Including `workoutDays` in PATCH replaces the entire embedded tree.

---

## Assignment behavior

- Bulk assign via `clientIds[]` (min 1).
- Default assignment `status: active`.
- Duplicate active assignment for same `(planId, clientId)` → **409**.
- Archived plans cannot receive new assignments → **400**.
- Optional `planVersionId`: validated if present (must belong to plan + trainer); version APIs not exposed yet.
- GET assignments: scoped to plan owner; client populated via `getPublicProfile()`.

---

## Errors

| Code | When |
|------|------|
| 400 | Validation, invalid ObjectId, inaccessible exercise/client, archived/draft plan assign, invalid superset/version, incomplete plan on finalization |
| 403 | System template modification or unowned client context |
| 404 | Plan not found, discarded, or not owned by trainer |
| 409 | Duplicate active assignment, stale `draftMeta.revision` conflict, protected draft discard conflict, or non-draft finalization |
| 500 | Unexpected (global handler) |

Validation errors use `ApiError` with `errors: [{ field, message }]`.

---

## Files added / modified (Phase 2)

**Added**

- `src/modules/workout-plans/workout-plan.service.js`
- `src/modules/workout-plans/workout-plan.controller.js`
- `src/modules/workout-plans/workout-plan.routes.js`
- `src/modules/workout-plans/index.js`
- `scripts/test-workout-plans-phase2.mjs` (manual verification)
- `docs/workout/WORKOUT_API_IMPLEMENTATION_REPORT.md`

**Modified**

- `src/modules/workout-plans/workout-plan.helpers.js` — detail hydration, assignment mapper
- `src/modules/workout-plans/workout-plan.validator.js` — query boolean coercion for `isTemplate`
- `src/routes/index.js` — mount `/workout-plans`

**Not implemented (Phase 2)**

- Version list/create/restore endpoints
- `GET /assignments` (trainer-wide dashboard)
- Denormalized `totalExerciseCount` on plan document (computed at read time)

---

## Tests performed

Automated test suite: **not configured** (`pnpm test` exits with placeholder).

Manual verification via `node scripts/test-workout-plans-phase2.mjs` against running dev server — **23/23 passed**:

1. Create valid plan  
2. Get own plan  
3. List own plans  
4. Update metadata  
5. Replace workoutDays  
6. Archive plan  
7. Archived excluded from default list  
8. Archived plan cannot be assigned  
9. System exercise allowed  
10. Own trainer exercise allowed  
11. Other trainer exercise rejected  
12. Invalid exercise rejected  
13. Duplicate exercise allowed  
14. Superset same-day allowed  
15. Cross-day superset rejected  
16. Assign to own client  
17. Foreign client rejected  
18. Duplicate active assignment rejected  
19. Get assignments  
20. Foreign plan read → 404  
21. Foreign plan update → 404  
22. Foreign plan archive → 404  

`pnpm lint`: **not configured** (no lint script).

---

## Known limitations

- No version create/list/restore APIs (reference validation only on assign).
- Exercise count sort uses aggregation; other sorts use standard Mongo queries.
- List responses do not hydrate Exercise catalog (by design).
- Admin follows trainer ownership rules; no cross-trainer admin access.
- Bulk assignment fails entirely on first duplicate active assignment conflict (409).
