import mongoose from 'mongoose';
import ClientNutritionPlanGuard from './client-nutrition-plan-guard.model.js';
import NutritionPlan from '../nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from './nutrition-plan-assignment.model.js';
import { ApiError } from '../../utils/ApiError.js';

export const NUTRITION_PLAN_ERROR_CODES = Object.freeze({
    CLIENT_HAS_CURRENT_PLAN: 'CLIENT_HAS_CURRENT_PLAN',
    CLIENT_HAS_DRAFT: 'CLIENT_HAS_DRAFT',
    DRAFT_REVISION_CONFLICT: 'DRAFT_REVISION_CONFLICT',
    DRAFT_HAS_REFERENCES: 'DRAFT_HAS_REFERENCES',
    NOT_A_DRAFT: 'NOT_A_DRAFT',
    CLIENT_DEACTIVATED: 'CLIENT_DEACTIVATED',
    TRANSACTION_OUTCOME_UNKNOWN: 'TRANSACTION_OUTCOME_UNKNOWN',
});

const objectId = (value) => value instanceof mongoose.Types.ObjectId
    ? value
    : new mongoose.Types.ObjectId(String(value));

export const buildClientHasCurrentPlanError = (field = 'clientId') => new ApiError(
    409,
    'Client already has a current nutrition plan',
    [{ field, message: 'Client already has a current nutrition plan', code: NUTRITION_PLAN_ERROR_CODES.CLIENT_HAS_CURRENT_PLAN }]
);

export const buildClientHasDraftError = (field = 'draftMeta.clientId') => new ApiError(
    409,
    'Client already has a client-scoped nutrition Draft',
    [{ field, message: 'Client already has a client-scoped nutrition Draft', code: NUTRITION_PLAN_ERROR_CODES.CLIENT_HAS_DRAFT }]
);

export const assertNutritionTransactionTopology = () => {
    let topology;
    try { topology = mongoose.connection.getClient()?.topology?.description?.type; } catch { topology = null; }
    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topology)) {
        throw new ApiError(503, 'Nutrition plan slot operations require a transaction-capable MongoDB topology');
    }
};

const hasErrorLabel = (error, label) =>
    typeof error?.hasErrorLabel === 'function'
        ? error.hasErrorLabel(label)
        : error?.errorLabels?.includes?.(label) === true;

const isTransientTransactionError = (error) => hasErrorLabel(error, 'TransientTransactionError');
const isUnknownCommitResult = (error) => hasErrorLabel(error, 'UnknownTransactionCommitResult');

const buildUnknownTransactionOutcomeError = (cause) => {
    const error = new ApiError(
        503,
        'Transaction commit outcome is unknown; verify the operation state before retrying',
        [{ field: 'transaction', message: 'The database may have committed this operation', code: NUTRITION_PLAN_ERROR_CODES.TRANSACTION_OUTCOME_UNKNOWN }]
    );
    error.cause = cause;
    return error;
};

export const runInNutritionPlanTransaction = async (
    callback,
    { maxAttempts = 5, transactionTimeoutMS = 120_000 } = {}
) => {
    assertNutritionTransactionTopology();
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let session;
        try {
            session = await mongoose.startSession();
            let result;
            await session.withTransaction(
                async () => { result = await callback(session); },
                { timeoutMS: transactionTimeoutMS }
            );
            return result;
        } catch (error) {
            if (error instanceof ApiError) throw error;
            // MongoDB driver 7.6 retries unknown commit outcomes by retrying
            // commitTransaction on this same session inside withTransaction.
            // If it still returns unknown, never replay the business callback.
            if (isUnknownCommitResult(error)) throw buildUnknownTransactionOutcomeError(error);
            const shouldRetryWholeTransaction = isTransientTransactionError(error)
                || error?.isNutritionGuardUpsertConflict === true;
            if (shouldRetryWholeTransaction && attempt < maxAttempts) {
                await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * attempt * 25)));
                continue;
            }
            if (error?.code === 11000 && !error.isNutritionGuardUpsertConflict) {
                if (error?.keyPattern?.['draftMeta.clientId'] || String(error?.message ?? '').includes('draftMeta_clientId_1_draft_unique')) {
                    throw buildClientHasDraftError();
                }
                throw buildClientHasCurrentPlanError();
            }
            if (error?.name === 'ValidationError') throw new ApiError(400, error.message);
            throw new ApiError(503, 'Unable to complete nutrition plan operation safely; please retry');
        } finally {
            if (session) await session.endSession().catch(() => {});
        }
    }
    throw new ApiError(503, 'Temporary conflict while updating client nutrition plan; please retry');
};

/** Acquire write locks in stable trainer/client order and read authoritative state. */
export const acquireNutritionClientGuards = async (targets, session, { excludeDraftId = null } = {}) => {
    const unique = new Map();
    for (const target of targets ?? []) {
        if (target?.clientId && target?.trainerId) {
            const key = `${target.trainerId}:${target.clientId}`;
            unique.set(key, { trainerId: objectId(target.trainerId), clientId: objectId(target.clientId) });
        }
    }
    const states = new Map();
    for (const [key, target] of [...unique.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        try {
            await ClientNutritionPlanGuard.findOneAndUpdate(
                { trainerId: target.trainerId, clientId: target.clientId },
                {
                    $inc: { version: 1 },
                    $setOnInsert: { ...target, state: 'idle', planId: null, assignmentId: null },
                },
                { upsert: true, returnDocument: 'after', session }
            );
        } catch (error) {
            if (error?.code === 11000) error.isNutritionGuardUpsertConflict = true;
            throw error;
        }
        const assignment = await NutritionPlanAssignment.findOne({
            trainerId: target.trainerId, clientId: target.clientId, status: 'active',
        }).select('_id planId trainerId clientId status').session(session);
        const draftFilter = { status: 'draft', 'draftMeta.clientId': target.clientId };
        if (excludeDraftId) draftFilter._id = { $ne: objectId(excludeDraftId) };
        const draft = await NutritionPlan.findOne(draftFilter)
            .select('_id trainerId ownership draftMeta status').session(session);
        states.set(key, { guardKey: key, target, assignment, draft });
    }
    return states;
};

export const setNutritionClientGuardState = async ({ trainerId, clientId, state, planId = null, assignmentId = null, session }) => {
    await ClientNutritionPlanGuard.updateOne(
        { trainerId: objectId(trainerId), clientId: objectId(clientId) },
        { $set: { state, planId: planId ? objectId(planId) : null, assignmentId: assignmentId ? objectId(assignmentId) : null } },
        { session }
    );
};

export const syncNutritionClientGuardFromSources = async ({ trainerId, clientId, session }) => {
    const target = { trainerId: objectId(trainerId), clientId: objectId(clientId) };
    const assignment = await NutritionPlanAssignment.findOne({ ...target, status: 'active' }).session(session);
    if (assignment) {
        await setNutritionClientGuardState({ ...target, state: 'active', planId: assignment.planId, assignmentId: assignment._id, session });
        return 'active';
    }
    const draft = await NutritionPlan.findOne({ status: 'draft', 'draftMeta.clientId': target.clientId }).session(session);
    if (draft) {
        await setNutritionClientGuardState({ ...target, state: 'draft', planId: draft._id, session });
        return 'draft';
    }
    await setNutritionClientGuardState({ ...target, state: 'idle', session });
    return 'idle';
};
