import mongoose from 'mongoose';
import ClientWorkoutPlanGuard from './client-workout-plan-guard.model.js';
import PlanAssignment from './plan-assignment.model.js';
import WorkoutPlan from './workout-plan.model.js';
import { ApiError } from '../../utils/ApiError.js';

export const WORKOUT_PLAN_ERROR_CODES = Object.freeze({
    CLIENT_HAS_CURRENT_PLAN: 'CLIENT_HAS_CURRENT_PLAN',
    DRAFT_REVISION_CONFLICT: 'DRAFT_REVISION_CONFLICT',
    DRAFT_HAS_REFERENCES: 'DRAFT_HAS_REFERENCES',
    CLIENT_DEACTIVATED: 'CLIENT_DEACTIVATED',
    NOT_A_DRAFT: 'NOT_A_DRAFT',
});

const toObjectId = (id) =>
    id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id));

export const buildClientHasCurrentPlanError = (
    field = 'clientId',
    message = 'Client already has a current workout plan; close or discard it first'
) =>
    new ApiError(409, 'Client already has a current workout plan', [
        {
            field,
            message,
            code: WORKOUT_PLAN_ERROR_CODES.CLIENT_HAS_CURRENT_PLAN,
        },
    ]);

export const assertTransactionTopology = () => {
    let topologyType;
    try {
        topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }

    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType)) {
        throw new ApiError(
            503,
            'Workout plan slot operations require a transaction-capable MongoDB topology'
        );
    }
};

const isRetryableTransactionError = (err) => {
    if (!err || typeof err !== 'object') return false;
    if (err.isGuardUpsertConflict === true) return true;
    if (err.code === 112 || err.code === 251) return true;
    if (typeof err.hasErrorLabel === 'function') {
        if (
            err.hasErrorLabel('TransientTransactionError') ||
            err.hasErrorLabel('UnknownTransactionCommitResult')
        ) {
            return true;
        }
    }
    const labels = err.errorLabels;
    if (
        Array.isArray(labels) &&
        (labels.includes('TransientTransactionError') ||
            labels.includes('UnknownTransactionCommitResult'))
    ) {
        return true;
    }
    return false;
};

const resolveDuplicateSlotField = (err) => {
    const keyPattern = err?.keyPattern ?? {};
    const msg = String(err?.message ?? '');
    if ('draftMeta.clientId' in keyPattern || msg.includes('draftMeta_clientId_1_draft_unique')) {
        return 'draftMeta.clientId';
    }
    return 'clientIds';
};

/**
 * Execute a callback inside a MongoDB transaction with bounded retry on
 * transient write conflicts or initial guard-upsert races.
 *
 * @template T
 * @param {(session: import('mongoose').ClientSession) => Promise<T>} callback
 * @param {{ maxAttempts?: number, duplicateField?: string }} [options]
 * @returns {Promise<T>}
 */
export const runInClientPlanTransaction = async (
    callback,
    { maxAttempts = 5, duplicateField = null } = {}
) => {
    assertTransactionTopology();

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let session;
        try {
            session = await mongoose.startSession();
            let result;
            await session.withTransaction(async () => {
                result = await callback(session);
            });
            return result;
        } catch (err) {
            if (err instanceof ApiError) {
                throw err;
            }

            if (isRetryableTransactionError(err) && attempt < maxAttempts) {
                const backoffMs = 10 + Math.floor(Math.random() * 25 * attempt);
                await new Promise((resolve) => setTimeout(resolve, backoffMs));
                continue;
            }

            if (err?.code === 11000 && !err.isGuardUpsertConflict) {
                throw buildClientHasCurrentPlanError(
                    duplicateField ?? resolveDuplicateSlotField(err)
                );
            }

            if (err?.name === 'ValidationError') {
                throw new ApiError(400, err.message);
            }

            throw new ApiError(
                503,
                'Unable to complete workout plan operation safely; please retry'
            );
        } finally {
            if (session) {
                await session.endSession().catch(() => {});
            }
        }
    }

    throw new ApiError(503, 'Temporary conflict while updating client workout plan; please retry');
};

/**
 * Acquire per-client guard write locks inside an active transaction (sorted by clientId
 * to prevent deadlocks) and read authoritative source state from PlanAssignment and WorkoutPlan.
 *
 * @param {Array<string|import('mongoose').Types.ObjectId>} clientIds
 * @param {import('mongoose').ClientSession} session
 * @param {{ excludeDraftId?: string|import('mongoose').Types.ObjectId|null }} [options]
 * @returns {Promise<Map<string, { guard: object, activeAssignment: object|null, activeDraft: object|null }>>}
 */
export const acquireAndVerifyClientGuards = async (
    clientIds,
    session,
    { excludeDraftId = null } = {}
) => {
    const sortedIds = [
        ...new Set((clientIds ?? []).filter(Boolean).map((id) => String(id))),
    ].sort();

    const stateByClient = new Map();

    for (const cid of sortedIds) {
        const clientObjectId = toObjectId(cid);
        let guard;
        try {
            guard = await ClientWorkoutPlanGuard.findOneAndUpdate(
                { clientId: clientObjectId },
                {
                    $inc: { version: 1 },
                    $setOnInsert: {
                        clientId: clientObjectId,
                        trainerId: null,
                        state: 'idle',
                        planId: null,
                        assignmentId: null,
                    },
                },
                {
                    upsert: true,
                    returnDocument: 'after',
                    session,
                }
            );
        } catch (err) {
            if (err?.code === 11000) {
                err.isGuardUpsertConflict = true;
            }
            throw err;
        }

        const draftFilter = {
            status: 'draft',
            'draftMeta.clientId': clientObjectId,
        };
        if (excludeDraftId) {
            draftFilter._id = { $ne: toObjectId(excludeDraftId) };
        }

        // Run reads sequentially on the shared ClientSession inside a transaction.
        const activeAssignment = await PlanAssignment.findOne({
            clientId: clientObjectId,
            status: 'active',
        })
            .select('_id planId trainerId clientId status')
            .session(session);
        const activeDraft = await WorkoutPlan.findOne(draftFilter)
            .select('_id name trainerId ownership draftMeta status')
            .session(session);

        stateByClient.set(cid, { guard, activeAssignment, activeDraft });
    }

    return stateByClient;
};

/**
 * Persist explicit guard state inside an active transaction.
 */
export const setClientGuardState = async ({
    clientId,
    trainerId = null,
    state,
    planId = null,
    assignmentId = null,
    session,
}) => {
    await ClientWorkoutPlanGuard.updateOne(
        { clientId: toObjectId(clientId) },
        {
            $set: {
                trainerId: trainerId ? toObjectId(trainerId) : null,
                state,
                planId: planId ? toObjectId(planId) : null,
                assignmentId: assignmentId ? toObjectId(assignmentId) : null,
            },
        },
        { session }
    );
};

/**
 * Recompute and sync guard state from authoritative collections inside an active transaction.
 */
export const syncClientGuardFromSources = async ({ clientId, session }) => {
    const clientObjectId = toObjectId(clientId);
    const activeAssignment = await PlanAssignment.findOne({
        clientId: clientObjectId,
        status: 'active',
    })
        .select('_id planId trainerId')
        .session(session);
    const activeDraft = await WorkoutPlan.findOne({
        status: 'draft',
        'draftMeta.clientId': clientObjectId,
    })
        .select('_id trainerId ownership')
        .session(session);

    if (activeAssignment) {
        await setClientGuardState({
            clientId: clientObjectId,
            trainerId: activeAssignment.trainerId ?? null,
            state: 'active',
            planId: activeAssignment.planId ?? null,
            assignmentId: activeAssignment._id,
            session,
        });
        return 'active';
    }

    if (activeDraft) {
        await setClientGuardState({
            clientId: clientObjectId,
            trainerId: activeDraft.ownership?.trainerId ?? activeDraft.trainerId ?? null,
            state: 'draft',
            planId: activeDraft._id,
            assignmentId: null,
            session,
        });
        return 'draft';
    }

    await setClientGuardState({
        clientId: clientObjectId,
        trainerId: null,
        state: 'idle',
        planId: null,
        assignmentId: null,
        session,
    });
    return 'idle';
};
