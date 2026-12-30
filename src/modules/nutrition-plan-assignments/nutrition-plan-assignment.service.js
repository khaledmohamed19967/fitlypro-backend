import mongoose from 'mongoose';
import NutritionPlan from '../nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from './nutrition-plan-assignment.model.js';
import User from '../users/user.model.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    canModifyNutritionPlan,
    isSystemNutritionPlan,
} from '../nutrition-plans/nutrition-plan.helpers.js';
import { loadAccessibleClientDocument } from '../nutrition-profiles/nutrition-profile.helpers.js';
import { isClientOwnedByTrainer } from '../clients/client.access.js';
import {
    mapNutritionAssignmentToPublic,
    mapClientDetailsNutritionPlanSummary,
    mapPlayerNutritionAssignment,
    mapPlayerNutritionPlan,
} from './nutrition-plan-assignment.helpers.js';
import { CANCELLABLE_ASSIGNMENT_STATUSES } from './nutrition-plan-assignment.constants.js';
import {
    acquireNutritionClientGuards,
    buildClientHasCurrentPlanError,
    buildClientHasDraftError,
    runInNutritionPlanTransaction,
    setNutritionClientGuardState,
    syncNutritionClientGuardFromSources,
} from './nutrition-plan-guard.helpers.js';

/**
 * Nutrition Plan Assignment Service (Phase 6)
 */

const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

const emptyToNull = (value) => (value === '' || value === undefined ? null : value);

/**
 * Load trainer-owned plan for assignment listing (not system templates).
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadOwnedTrainerPlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid nutrition plan ID');
    }

    const plan = await NutritionPlan.findById(planId);

    if (!plan) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    if (isSystemNutritionPlan(plan)) {
        throw new ApiError(403, 'System nutrition templates cannot be modified');
    }

    if (!canModifyNutritionPlan(plan, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    return plan;
};

/**
 * Load plan eligible for new assignments.
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadAssignablePlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid nutrition plan ID');
    }

    const plan = await NutritionPlan.findById(planId);

    if (!plan) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    if (isSystemNutritionPlan(plan)) {
        throw new ApiError(400, 'System nutrition templates cannot be assigned');
    }

    if (!canModifyNutritionPlan(plan, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    if (plan.status === 'archived') {
        throw new ApiError(400, 'Cannot assign an archived nutrition plan');
    }

    if (plan.status === 'draft') {
        throw new ApiError(400, 'Cannot assign a draft nutrition plan');
    }

    return plan;
};

/**
 * Map Mongo duplicate-key races on active assignments to domain 409.
 *
 * @param {unknown} err
 */
const throwIfDuplicateActiveAssignment = (err) => {
    if (err?.code === 11000) {
        throw new ApiError(409, 'Client already has an active nutrition plan assignment', [
            {
                field: 'clientIds',
                message: 'Client already has an active nutrition plan assignment',
                code: 'CLIENT_HAS_CURRENT_PLAN',
            },
        ]);
    }
};

/**
 * @param {string} clientId
 * @param {string} trainerId
 */
const verifyTrainerClient = async (clientId, trainerId, session = null) => {
    if (!isValidObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID', [
            { field: 'clientIds', message: 'Must be a valid ObjectId' },
        ]);
    }

    let query = User.findOne({
        _id: clientId,
        role: 'client',
        trainer: trainerId,
    });
    if (session) query = query.session(session);
    const client = await query;

    if (!client) {
        throw new ApiError(400, 'Client is not accessible', [
            {
                field: 'clientIds',
                message: 'Client not found or not assigned to you',
            },
        ]);
    }

    if (!client.isActive) {
        throw new ApiError(403, 'Client is deactivated', [
            {
                field: 'clientIds',
                message: 'Client is deactivated',
                code: 'CLIENT_DEACTIVATED',
            },
        ]);
    }

    return client;
};

/**
 * @param {string|null|undefined} planVersionId
 */
const rejectPlanVersionReference = (planVersionId) => {
    if (planVersionId) {
        throw new ApiError(400, 'Plan versions are not supported yet', [
            { field: 'planVersionId', message: 'Plan version pinning is not available' },
        ]);
    }
};

/**
 * Product rule: one client may have only one active Nutrition Plan at a time
 * (across all plans for this trainer).
 *
 * @param {string} planId
 * @param {object} body
 * @param {string} trainerId
 */
const createAssignments = async (planId, body, trainerId) => {
    await loadAssignablePlan(planId, trainerId);
    rejectPlanVersionReference(body.planVersionId);
    try {
        const created = await runInNutritionPlanTransaction(async (session) => {
            // A conditional write serializes assignment with archival. If archival
            // wins first, this write no longer matches; if assignment wins, the
            // archive write follows it and existing assignments remain untouched.
            const livePlan = await NutritionPlan.findOneAndUpdate(
                { _id: planId, trainerId, status: 'active' },
                { $inc: { __v: 1 } },
                { returnDocument: 'after', session, timestamps: false }
            );
            if (!livePlan || !canModifyNutritionPlan(livePlan, trainerId) || livePlan.status !== 'active') {
                throw new ApiError(409, 'Nutrition plan is no longer assignable');
            }
            const clients = [];
            for (const clientId of body.clientIds) clients.push(await verifyTrainerClient(clientId, trainerId, session));
            const states = await acquireNutritionClientGuards(
                body.clientIds.map((clientId) => ({ trainerId, clientId })), session
            );
            const assignments = [];
            for (let index = 0; index < body.clientIds.length; index += 1) {
                const clientId = body.clientIds[index];
                const state = states.get(`${trainerId}:${clientId}`);
                if (state?.assignment) throw buildClientHasCurrentPlanError('clientIds');
                if (state?.draft) {
                    const currentTrainerId = String(trainerId);
                    const draftTrainerId = state.draft.trainerId == null ? null : String(state.draft.trainerId);
                    const ownershipTrainerId = state.draft.ownership?.trainerId == null
                        ? null
                        : String(state.draft.ownership.trainerId);
                    if (draftTrainerId !== currentTrainerId
                        || (ownershipTrainerId !== null && ownershipTrainerId !== currentTrainerId)) {
                        throw buildClientHasDraftError('clientIds');
                    }
                    const referenced = await NutritionPlanAssignment.exists({ planId: state.draft._id }).session(session);
                    if (referenced) {
                        throw new ApiError(409, 'Draft nutrition plan has existing assignment references', [
                            { field: 'planId', message: 'Cannot replace a referenced nutrition plan Draft', code: 'DRAFT_HAS_REFERENCES' },
                        ]);
                    }
                    const deleted = await NutritionPlan.deleteOne({
                        _id: state.draft._id,
                        trainerId,
                        ...(ownershipTrainerId !== null ? { 'ownership.trainerId': trainerId } : {}),
                        status: 'draft',
                        'draftMeta.clientId': clientId,
                    }, { session });
                    if (deleted.deletedCount !== 1) throw buildClientHasDraftError();
                }
                const [assignment] = await NutritionPlanAssignment.create([{
                    trainerId, planId: livePlan._id, planVersionId: null, clientId,
                    startDate: body.startDate, endDate: body.endDate || null,
                    status: 'active', notes: emptyToNull(body.notes),
                }], { session });
                assignments.push({ assignment, client: clients[index] });
                await setNutritionClientGuardState({
                    trainerId, clientId, state: 'active', planId: livePlan._id,
                    assignmentId: assignment._id, session,
                });
            }
            return assignments;
        });
        return created.map(({ assignment, client }) => mapNutritionAssignmentToPublic(assignment, client));
    } catch (err) {
        throwIfDuplicateActiveAssignment(err);
        throw err;
    }
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const getAssignments = async (planId, trainerId) => {
    await loadOwnedTrainerPlan(planId, trainerId);

    const assignments = await NutritionPlanAssignment.find({ planId, trainerId })
        .sort({ startDate: -1 })
        .populate('clientId');

    return assignments.map((assignment) => {
        const client = assignment.clientId;
        const visible =
            client?.role === 'client' && isClientOwnedByTrainer(client, trainerId);
        return mapNutritionAssignmentToPublic(assignment, visible ? client : null);
    });
};

/**
 * Client Details → Nutrition tab: the client's single active assignment.
 * Does not sort/limit among multiples — multiple actives are a data-integrity error.
 *
 * @param {string} clientId
 * @param {string} trainerId
 * @returns {Promise<object|null>}
 */
const getActiveAssignmentByClient = async (clientId, trainerId) => {
    await loadAccessibleClientDocument(clientId, trainerId);

    const assignments = await NutritionPlanAssignment.find({
        clientId,
        trainerId,
        status: 'active',
    }).populate({ path: 'planId', select: 'name' });

    if (assignments.length === 0) {
        return null;
    }

    if (assignments.length > 1) {
        const ids = assignments.map((a) => a._id?.toString?.() ?? String(a._id)).join(', ');
        console.error(
            `[nutrition-plan-assignment] Data integrity conflict: trainer=${trainerId} client=${clientId} has ${assignments.length} active assignments (${ids}). Product rule allows only one active Nutrition Plan per client.`
        );
        throw new ApiError(
            500,
            'Data integrity conflict: multiple active nutrition plan assignments for this client'
        );
    }

    return mapNutritionAssignmentToPublic(assignments[0]);
};

/**
 * Allowlisted nutrition summary for GET /clients/:id.
 * Reuses getActiveAssignmentByClient selection (including multi-active integrity errors).
 *
 * @param {string} clientId
 * @param {string} trainerId
 * @returns {Promise<object|null>}
 */
const getClientDetailsNutritionPlanSummary = async (clientId, trainerId) => {
    const assignment = await getActiveAssignmentByClient(clientId, trainerId);
    return mapClientDetailsNutritionPlanSummary(assignment);
};

/**
 * Player: authenticated client's active nutrition assignment + live plan content.
 * Selection is client-scoped (`status === 'active'` only; endDate not applied).
 * Multiple actives → data-integrity 500 (do not pick newest/arbitrary).
 *
 * @param {string} clientId — req.user.id
 * @returns {Promise<{ assignment: object, plan: object }|null>}
 */
const getMyActiveNutritionAssignment = async (clientId) => {
    if (!isValidObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }

    const assignments = await NutritionPlanAssignment.find({
        clientId,
        status: 'active',
    });

    if (assignments.length === 0) {
        return null;
    }

    if (assignments.length > 1) {
        const ids = assignments.map((a) => a._id?.toString?.() ?? String(a._id)).join(', ');
        console.error(
            `[nutrition-plan-assignment] Data integrity conflict: client=${clientId} has ${assignments.length} active assignments (${ids}). Product rule allows only one active Nutrition Plan per client.`
        );
        throw new ApiError(
            500,
            'Data integrity conflict: multiple active nutrition plan assignments for this client'
        );
    }

    const assignment = assignments[0];
    const planId =
        assignment.planId && typeof assignment.planId === 'object'
            ? assignment.planId._id ?? assignment.planId.id
            : assignment.planId;

    const plan = await NutritionPlan.findById(planId);

    // Draft plans cannot be newly assigned; archived plans may still have active
    // assignments (assignments survive archive). Player may continue the program.
    if (!plan || plan.status === 'draft') {
        throw new ApiError(404, 'Assigned nutrition plan not found');
    }

    return {
        assignment: mapPlayerNutritionAssignment(assignment),
        plan: mapPlayerNutritionPlan(plan),
    };
};

/**
 * "Remove from Client" — cancel an active assignment.
 * Only active → cancelled; the document and all other fields are preserved.
 *
 * @param {string} planId
 * @param {string} assignmentId
 * @param {string} trainerId
 * @returns {Promise<object>}
 */
const cancelAssignment = async (planId, assignmentId, trainerId) => {
    await loadOwnedTrainerPlan(planId, trainerId);

    if (!isValidObjectId(assignmentId)) {
        throw new ApiError(400, 'Invalid assignment ID');
    }

    const assignment = await runInNutritionPlanTransaction(async (session) => {
        const firstRead = await NutritionPlanAssignment.findOne({ _id: assignmentId, planId, trainerId }).session(session);
        if (!firstRead) throw new ApiError(404, 'Nutrition plan assignment not found');
        await acquireNutritionClientGuards([{ trainerId, clientId: firstRead.clientId }], session);
        const current = await NutritionPlanAssignment.findOne({ _id: assignmentId, planId, trainerId }).session(session);
        if (!current) throw new ApiError(404, 'Nutrition plan assignment not found');
        if (!CANCELLABLE_ASSIGNMENT_STATUSES.includes(current.status)) {
            throw new ApiError(409, `Only active assignments can be cancelled (current status: ${current.status})`);
        }
        current.status = 'cancelled';
        await current.save({ session });
        await syncNutritionClientGuardFromSources({ trainerId, clientId: current.clientId, session });
        await current.populate({ path: 'planId', select: 'name', options: { session } });
        return current;
    });
    return mapNutritionAssignmentToPublic(assignment);
};

export default {
    createAssignments,
    getAssignments,
    getActiveAssignmentByClient,
    getClientDetailsNutritionPlanSummary,
    getMyActiveNutritionAssignment,
    cancelAssignment,
};
