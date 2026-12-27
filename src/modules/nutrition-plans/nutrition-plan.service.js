import mongoose from 'mongoose';
import NutritionPlan from './nutrition-plan.model.js';
import NutritionPlanAssignment from '../nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import {
    acquireNutritionClientGuards,
    buildClientHasCurrentPlanError,
    buildClientHasDraftError,
    NUTRITION_PLAN_ERROR_CODES,
    runInNutritionPlanTransaction,
    setNutritionClientGuardState,
    syncNutritionClientGuardFromSources,
} from '../nutrition-plan-assignments/nutrition-plan-guard.helpers.js';
import { mapNutritionAssignmentToPublic } from '../nutrition-plan-assignments/nutrition-plan-assignment.helpers.js';
import User from '../users/user.model.js';
import { ApiError } from '../../utils/ApiError.js';
import { paginateCollection, countMatchingDocuments } from '../../utils/pagination.js';
import { DEFAULT_NUTRITION_PLAN_ICON } from './nutrition-plan.constants.js';
import { validateCreateNutritionPlan } from './nutrition-plan.validator.js';
import {
    normalizeNutritionPlanInput,
    processNutritionDaysFoodItems,
    processPlanInstructionEntries,
    collectInstructionEntryIds,
    applyPlanDenormalizedCounters,
    buildNutritionPlanListFilter,
    buildNutritionPlanOwnershipFilter,
    buildNutritionPlanSummaryFilters,
    buildNutritionPlanVisibilityFilter,
    canReadNutritionPlan,
    canModifyNutritionPlan,
    canCloneNutritionPlan,
    generateCloneName,
    deepCloneNutritionDays,
    deepClonePlanInstructionEntries,
    isSystemNutritionPlan,
    mapNutritionPlanToDetail,
    readNutritionDraftActivityLevel,
    mapNutritionPlanListItem,
    validateScheduleModeConstraints,
    resolveScheduleMode,
    isLegacySchedulePlan,
} from './nutrition-plan.helpers.js';

/**
 * Nutrition Plan Service — CRUD (Phase 4)
 */

const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

const emptyToNull = (value) => (value === '' || value === undefined ? null : value);

const DRAFT_REVISION_CONFLICT = 'DRAFT_REVISION_CONFLICT';

const assertDraftClientOwnership = async (clientId, trainerId, { session = null, requireActive = false } = {}) => {
    if (clientId == null) return null;
    if (!isValidObjectId(clientId)) throw new ApiError(400, 'Invalid client ID');
    let query = User.findOne({
        _id: clientId,
        role: 'client',
        trainer: trainerId,
    });
    if (session) query = query.session(session);
    const client = await query;
    if (!client) {
        throw new ApiError(400, 'Client is not accessible', [
            { field: 'draftMeta.clientId', message: 'Client not found or not assigned to you' },
        ]);
    }
    if (requireActive && !client.isActive) {
        throw new ApiError(403, 'Client is deactivated', [
            { field: 'draftMeta.clientId', message: 'Client is deactivated', code: NUTRITION_PLAN_ERROR_CODES.CLIENT_DEACTIVATED },
        ]);
    }
    return new mongoose.Types.ObjectId(String(client._id));
};

const buildDraftRevisionConflict = (message = 'Draft revision mismatch; reload before saving') =>
    new ApiError(409, message, [
        { field: 'draftMeta.revision', message, code: DRAFT_REVISION_CONFLICT },
    ]);

const resolveDraftMutationMiss = async (planId, trainerId, session = null) => {
    let query = NutritionPlan.findOne({ _id: planId, trainerId }).select('status');
    if (session) query = query.session(session);
    const current = await query;
    if (!current) throw new ApiError(404, 'Nutrition plan not found');
    if (current.status !== 'draft') {
        throw new ApiError(409, 'Only Draft nutrition plans can be changed through this endpoint', [
            { field: 'status', message: 'Nutrition plan is not a Draft', code: 'NOT_A_DRAFT' },
        ]);
    }
    throw buildDraftRevisionConflict();
};

const validateDraftSchedule = (plan) => {
    const scheduleCheck = validateScheduleModeConstraints(
        resolveScheduleMode(plan),
        plan.nutritionDays ?? [],
        { legacy: false }
    );
    if (!scheduleCheck.valid) throw new ApiError(400, scheduleCheck.message);
};

const draftRevisionCondition = (expectedRevision) => expectedRevision === 0
    ? { $or: [
        { 'draftMeta.revision': 0 },
        { 'draftMeta.revision': { $exists: false } },
    ] }
    : { 'draftMeta.revision': expectedRevision };

/**
 * @param {object} query
 * @param {string} trainerId
 */
const getNutritionPlanSummary = async (query, trainerId) => {
    const filters = buildNutritionPlanSummaryFilters(query, trainerId);

    const [myPlans, templates, archived] = await Promise.all([
        countMatchingDocuments(NutritionPlan, filters.myPlans),
        countMatchingDocuments(NutritionPlan, filters.templates),
        countMatchingDocuments(NutritionPlan, filters.archived),
    ]);

    return {
        'my-plans': myPlans,
        templates,
        archived,
    };
};

/**
 * @param {string} sort
 */
const buildSortSpec = (sort) => {
    switch (sort) {
        case 'name':
            return { name: 1 };
        case 'name-desc':
            return { name: -1 };
        case 'oldest':
            return { createdAt: 1 };
        case 'calories-high':
            return { avgDailyCalories: -1, createdAt: -1 };
        case 'calories-low':
            return { avgDailyCalories: 1, createdAt: -1 };
        case 'duration-high':
            return { duration: -1, createdAt: -1 };
        case 'duration-low':
            return { duration: 1, createdAt: -1 };
        case 'newest':
        default:
            return { createdAt: -1 };
    }
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const loadReadablePlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid nutrition plan ID');
    }

    const plan = await NutritionPlan.findOne({
        $and: [{ _id: planId }, buildNutritionPlanVisibilityFilter(trainerId)],
    });

    if (!plan || !canReadNutritionPlan(plan, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    return plan;
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const loadModifiablePlan = async (planId, trainerId) => {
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
 * @param {object[]} nutritionDays
 * @param {string} trainerId
 * @param {{ previousPlan?: object|null }} [options]
 */
const processNutritionDays = async (nutritionDays, trainerId, options = {}) => {
    try {
        return await processNutritionDaysFoodItems(nutritionDays, trainerId, options);
    } catch (err) {
        if (err.errors) {
            throw new ApiError(400, err.message || 'Food item validation failed', err.errors);
        }
        throw err;
    }
};

/**
 * Process supplements or vitamins for create/update.
 * When `plan` is null (create), any client-provided entry IDs are rejected.
 *
 * @param {object[]} entries
 * @param {'supplements'|'vitamins'} fieldName
 * @param {import('mongoose').Document|object|null} plan
 */
const processInstructionField = (entries, fieldName, plan = null) => {
    const sameCollection =
        fieldName === 'supplements' ? plan?.supplements : plan?.vitamins;
    const otherCollection =
        fieldName === 'supplements' ? plan?.vitamins : plan?.supplements;

    try {
        return processPlanInstructionEntries(entries ?? [], {
            fieldName,
            allowedIds: collectInstructionEntryIds(sameCollection),
            forbiddenIds: collectInstructionEntryIds(otherCollection),
        });
    } catch (err) {
        if (err.errors) {
            throw new ApiError(
                400,
                err.message || `${fieldName} validation failed`,
                err.errors
            );
        }
        throw err;
    }
};

const processDraftInstructionField = (entries, fieldName, plan = null) => {
    const sameCollection = fieldName === 'supplements' ? plan?.supplements : plan?.vitamins;
    const otherCollection = fieldName === 'supplements' ? plan?.vitamins : plan?.supplements;
    const allowedIds = collectInstructionEntryIds(sameCollection);
    const forbiddenIds = collectInstructionEntryIds(otherCollection);
    return (entries ?? []).map((entry, index) => {
        const rawId = entry._id ?? entry.id;
        let id;
        if (rawId == null || rawId === '') {
            id = new mongoose.Types.ObjectId();
        } else {
            if (!isValidObjectId(rawId)) {
                throw new ApiError(400, `${fieldName} validation failed`, [
                    { field: `${fieldName}[${index}]._id`, message: 'Must be a valid ObjectId' },
                ]);
            }
            const idString = String(rawId);
            if (forbiddenIds.has(idString) || !allowedIds.has(idString)) {
                throw new ApiError(400, `${fieldName} validation failed`, [
                    { field: `${fieldName}[${index}]._id`, message: 'Entry ID does not belong to this collection on this Draft' },
                ]);
            }
            id = new mongoose.Types.ObjectId(idString);
        }
        return {
            _id: id,
            ...(entry.instruction !== undefined ? { instruction: entry.instruction } : {}),
            ...(entry.order !== undefined ? { order: entry.order } : {}),
        };
    });
};

/**
 * @param {object} query
 * @param {string} trainerId
 */
const listNutritionPlans = async (query, trainerId) => {
    const { page, limit, sort = 'newest' } = query;
    const filter = buildNutritionPlanListFilter(query, trainerId);

    const { docs, pagination } = await paginateCollection({
        model: NutritionPlan,
        filter,
        sort: buildSortSpec(sort),
        page,
        limit,
    });

    return {
        nutritionPlans: docs.map((plan) => mapNutritionPlanListItem(plan)),
        pagination,
    };
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const getNutritionPlanById = async (planId, trainerId) => {
    const plan = await loadReadablePlan(planId, trainerId);
    if (plan.status === 'draft' && !canModifyNutritionPlan(plan, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }
    return mapNutritionPlanToDetail(plan);
};

const createNutritionPlanDraft = async (body, trainerId) => {
    const normalized = normalizeNutritionPlanInput(body);
    const clientId = await assertDraftClientOwnership(body.draftMeta?.clientId, trainerId);
    const nutritionDays = normalized.nutritionDays
        ? await processNutritionDays(normalized.nutritionDays, trainerId, { isDraft: true })
        : [];
    const plan = new NutritionPlan({
        trainerId,
        ownership: { type: 'trainer', trainerId },
        templateKey: null,
        icon: normalized.icon ?? DEFAULT_NUTRITION_PLAN_ICON,
        name: normalized.name ?? '',
        description: emptyToNull(normalized.description),
        goal: normalized.goal,
        duration: normalized.duration,
        daysCount: normalized.daysCount,
        scheduleMode: normalized.scheduleMode ?? 'daily',
        macroTargets: normalized.macroTargets,
        nutritionDays,
        supplements: normalized.supplements === undefined
            ? []
            : processDraftInstructionField(normalized.supplements, 'supplements', null),
        vitamins: normalized.vitamins === undefined
            ? []
            : processDraftInstructionField(normalized.vitamins, 'vitamins', null),
        isTemplate: normalized.isTemplate ?? false,
        status: 'draft',
        notes: emptyToNull(normalized.notes),
        draftMeta: {
            clientId,
            currentStep: body.draftMeta?.currentStep ?? 0,
            revision: 0,
            ...(readNutritionDraftActivityLevel(body.draftMeta?.activityLevel)
                ? { activityLevel: body.draftMeta.activityLevel }
                : {}),
        },
    });
    validateDraftSchedule(plan);
    applyPlanDenormalizedCounters(plan);
    const planData = plan.toObject({ virtuals: false });
    let savedPlan = plan;
    try {
        if (!clientId) {
            await plan.save();
        } else {
            savedPlan = await runInNutritionPlanTransaction(async (session) => {
                await assertDraftClientOwnership(clientId, trainerId, { session, requireActive: true });
                const states = await acquireNutritionClientGuards([{ trainerId, clientId }], session);
                const slot = states.get(`${trainerId}:${clientId}`);
                if (slot?.assignment) throw buildClientHasCurrentPlanError();
                if (slot?.draft) throw buildClientHasDraftError();
                const scopedPlan = new NutritionPlan(planData);
                await scopedPlan.save({ session });
                await setNutritionClientGuardState({
                    trainerId, clientId, state: 'draft', planId: scopedPlan._id, session,
                });
                return scopedPlan;
            });
        }
    } catch (error) {
        if (error?.code === 11000 && error?.keyPattern?.['draftMeta.clientId']) {
            throw buildClientHasDraftError();
        }
        throw error;
    }
    return mapNutritionPlanToDetail(savedPlan);
};

const listNutritionPlanDrafts = async ({ clientId, page, limit }, trainerId) => {
    const filter = {
        $and: [
            buildNutritionPlanOwnershipFilter(trainerId, 'trainer'),
            { status: 'draft' },
            ...(clientId != null ? [{ 'draftMeta.clientId': await assertDraftClientOwnership(clientId, trainerId) }] : []),
        ],
    };
    const { docs, pagination } = await paginateCollection({
        model: NutritionPlan,
        filter,
        sort: { updatedAt: -1, _id: -1 },
        page,
        limit,
    });
    return { nutritionPlans: docs.map(mapNutritionPlanListItem), pagination };
};

const updateNutritionPlanDraft = async (planId, body, trainerId) => {
    if (!isValidObjectId(planId)) throw new ApiError(400, 'Invalid nutrition plan ID');
    const expectedRevision = body.draftMeta.revision;
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw new ApiError(400, 'Expected draft revision must be a non-negative integer');
    }
    const existing = await NutritionPlan.findOne({ _id: planId, trainerId });
    if (!existing) throw new ApiError(404, 'Nutrition plan not found');
    if (!canModifyNutritionPlan(existing, trainerId)) throw new ApiError(404, 'Nutrition plan not found');
    if (existing.status !== 'draft') {
        throw new ApiError(409, 'Only Draft nutrition plans can be changed through this endpoint', [
            { field: 'status', message: 'Nutrition plan is not a Draft', code: 'NOT_A_DRAFT' },
        ]);
    }
    const currentRevision = existing.draftMeta?.revision ?? 0;
    if (currentRevision !== expectedRevision) throw buildDraftRevisionConflict();

    const normalized = normalizeNutritionPlanInput(body);
    const candidate = new NutritionPlan(existing.toObject({ virtuals: false }));
    if (!candidate.draftMeta) candidate.draftMeta = { clientId: null, currentStep: 0, revision: 0 };
    const setFields = {};
    const unsetFields = {};
    const assignField = (source, target = source, transform = (value) => value) => {
        if (normalized[source] !== undefined) {
            const value = transform(normalized[source]);
            candidate[target] = value;
            setFields[target] = value;
        }
    };
    assignField('name');
    assignField('description', 'description', emptyToNull);
    assignField('icon', 'icon', (value) => value ?? DEFAULT_NUTRITION_PLAN_ICON);
    assignField('goal');
    assignField('duration');
    assignField('daysCount');
    assignField('scheduleMode');
    if (normalized.macroTargets !== undefined) {
        const existingMacroTargets = candidate.macroTargets?.toObject?.() ?? candidate.macroTargets ?? {};
        const macroTargets = normalized.macroTargets === null
            ? null
            : { ...existingMacroTargets, ...normalized.macroTargets };
        candidate.macroTargets = macroTargets;
        setFields.macroTargets = macroTargets;
    }
    assignField('isTemplate');
    assignField('notes', 'notes', emptyToNull);

    if (normalized.nutritionDays !== undefined) {
        const processed = await processNutritionDays(normalized.nutritionDays, trainerId, {
            previousPlan: existing,
            isDraft: true,
        });
        candidate.nutritionDays = processed;
        candidate.markModified('nutritionDays');
        setFields.nutritionDays = processed;
    }
    for (const field of ['supplements', 'vitamins']) {
        if (normalized[field] !== undefined) {
            const processed = processDraftInstructionField(normalized[field], field, existing);
            candidate[field] = processed;
            candidate.markModified(field);
            setFields[field] = processed;
        }
    }

    if (body.draftMeta.clientId !== undefined) {
        const clientId = await assertDraftClientOwnership(body.draftMeta.clientId, trainerId);
        candidate.draftMeta.clientId = clientId;
        setFields['draftMeta.clientId'] = clientId;
    }
    if (body.draftMeta.currentStep !== undefined) {
        candidate.draftMeta.currentStep = body.draftMeta.currentStep;
        setFields['draftMeta.currentStep'] = body.draftMeta.currentStep;
    }
    if (body.draftMeta.activityLevel !== undefined) {
        const activityLevel = readNutritionDraftActivityLevel(body.draftMeta.activityLevel);
        if (activityLevel) {
            candidate.draftMeta.activityLevel = activityLevel;
            setFields['draftMeta.activityLevel'] = activityLevel;
        } else {
            candidate.draftMeta.activityLevel = undefined;
            unsetFields['draftMeta.activityLevel'] = 1;
        }
    }

    validateDraftSchedule(candidate);
    applyPlanDenormalizedCounters(candidate);
    setFields.totalMeals = candidate.totalMeals;
    setFields.totalFoodItems = candidate.totalFoodItems;
    setFields.avgDailyCalories = candidate.avgDailyCalories;
    try {
        await candidate.validate();
    } catch (error) {
        if (error.errors) {
            throw new ApiError(400, error.message || 'Draft validation failed',
                Object.entries(error.errors).map(([field, detail]) => ({ field, message: detail.message })));
        }
        throw error;
    }

    const oldClientId = existing.draftMeta?.clientId ?? null;
    const targetClientId = candidate.draftMeta?.clientId ?? null;
    const persistDraftUpdate = async (session = null) => {
        let liveOldClientId = oldClientId;
        if (session) {
            const fresh = await NutritionPlan.findOne({ _id: existing._id, trainerId }).session(session);
            if (!fresh) throw new ApiError(404, 'Nutrition plan not found');
            if (fresh.status !== 'draft') throw new ApiError(409, 'Only Draft nutrition plans can be changed through this endpoint');
            if ((fresh.draftMeta?.revision ?? 0) !== expectedRevision) throw buildDraftRevisionConflict();
            liveOldClientId = fresh.draftMeta?.clientId ?? null;
            const targets = [liveOldClientId, targetClientId].filter(Boolean)
                .map((clientId) => ({ trainerId, clientId }));
            const states = targets.length
                ? await acquireNutritionClientGuards(targets, session, { excludeDraftId: fresh._id })
                : new Map();
            if (targetClientId) {
                const verifiedClientId = await assertDraftClientOwnership(targetClientId, trainerId, { session, requireActive: true });
                const slot = states.get(`${trainerId}:${targetClientId}`);
                if (slot?.assignment) throw buildClientHasCurrentPlanError();
                if (slot?.draft) throw buildClientHasDraftError();
                candidate.draftMeta.clientId = verifiedClientId;
                setFields['draftMeta.clientId'] = verifiedClientId;
            }
        }
        const updated = await NutritionPlan.findOneAndUpdate(
            {
                _id: existing._id,
                trainerId: new mongoose.Types.ObjectId(String(trainerId)),
                status: 'draft',
                ...draftRevisionCondition(expectedRevision),
            },
            {
                $set: setFields,
                $inc: { 'draftMeta.revision': 1 },
                ...(Object.keys(unsetFields).length ? { $unset: unsetFields } : {}),
            },
            { returnDocument: 'after', timestamps: true, ...(session ? { session } : {}) }
        );
        if (!updated) await resolveDraftMutationMiss(existing._id, trainerId, session);
        if (session) {
            if (liveOldClientId && String(liveOldClientId) !== String(targetClientId ?? '')) {
                await syncNutritionClientGuardFromSources({ trainerId, clientId: liveOldClientId, session });
            }
            if (targetClientId) {
                await setNutritionClientGuardState({
                    trainerId, clientId: targetClientId, state: 'draft', planId: updated._id, session,
                });
            }
        }
        return updated;
    };
    const updated = oldClientId || targetClientId
        ? await runInNutritionPlanTransaction((session) => persistDraftUpdate(session))
        : await persistDraftUpdate();
    return mapNutritionPlanToDetail(updated);
};

const deleteNutritionPlanDraft = async (planId, expectedRevision, trainerId) => {
    if (!isValidObjectId(planId)) throw new ApiError(400, 'Invalid nutrition plan ID');
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw new ApiError(400, 'Expected draft revision must be a non-negative integer');
    }
    const existing = await NutritionPlan.findOne({ _id: planId, trainerId });
    if (!existing || !canModifyNutritionPlan(existing, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }
    if (existing.status !== 'draft') {
        throw new ApiError(409, 'Only Draft nutrition plans can be deleted through this endpoint', [
            { field: 'status', message: 'Nutrition plan is not a Draft', code: 'NOT_A_DRAFT' },
        ]);
    }
    const currentRevision = existing.draftMeta?.revision ?? 0;
    if (currentRevision !== expectedRevision) throw buildDraftRevisionConflict();
    const deleteDraft = async (session = null) => {
        let liveClientId = existing.draftMeta?.clientId ?? null;
        if (session) {
            const fresh = await NutritionPlan.findOne({ _id: existing._id, trainerId }).session(session);
            if (!fresh) throw new ApiError(404, 'Nutrition plan not found');
            if (fresh.status !== 'draft') throw new ApiError(409, 'Only Draft nutrition plans can be deleted through this endpoint');
            if ((fresh.draftMeta?.revision ?? 0) !== expectedRevision) throw buildDraftRevisionConflict();
            liveClientId = fresh.draftMeta?.clientId ?? null;
            if (liveClientId) await acquireNutritionClientGuards([{ trainerId, clientId: liveClientId }], session, { excludeDraftId: fresh._id });
        }
        let referenceQuery = NutritionPlanAssignment.exists({ planId: existing._id });
        if (session) referenceQuery = referenceQuery.session(session);
        if (await referenceQuery) {
            throw new ApiError(409, 'Draft nutrition plan has existing assignment references', [
                { field: 'planId', message: 'Cannot delete a referenced nutrition plan', code: NUTRITION_PLAN_ERROR_CODES.DRAFT_HAS_REFERENCES },
            ]);
        }
        const deleted = await NutritionPlan.findOneAndDelete({
            _id: existing._id,
            trainerId: new mongoose.Types.ObjectId(String(trainerId)),
            status: 'draft',
            ...draftRevisionCondition(expectedRevision),
        }, session ? { session } : undefined);
        if (!deleted) await resolveDraftMutationMiss(existing._id, trainerId, session);
        if (session && liveClientId) {
            await syncNutritionClientGuardFromSources({ trainerId, clientId: liveClientId, session });
        }
        return deleted;
    };
    if (existing.draftMeta?.clientId) {
        await runInNutritionPlanTransaction((session) => deleteDraft(session));
    } else {
        await deleteDraft();
    }
    return { id: String(existing._id), deleted: true };
};

const finalizeNutritionPlanDraft = async (planId, body, trainerId) => {
    if (!isValidObjectId(planId)) throw new ApiError(400, 'Invalid nutrition plan ID');
    const expectedRevision = body.draftMeta.revision;
    const finalized = await runInNutritionPlanTransaction(async (session) => {
        const draft = await NutritionPlan.findOne({ _id: planId, trainerId }).session(session);
        if (!draft || !canModifyNutritionPlan(draft, trainerId)) throw new ApiError(404, 'Nutrition plan not found');
        if (draft.status !== 'draft') {
            throw new ApiError(409, 'Only Draft nutrition plans can be finalized', [
                { field: 'status', message: 'Nutrition plan is not a Draft', code: NUTRITION_PLAN_ERROR_CODES.NOT_A_DRAFT },
            ]);
        }
        if ((draft.draftMeta?.revision ?? 0) !== expectedRevision) throw buildDraftRevisionConflict();
        const clientId = draft.draftMeta?.clientId;
        if (!clientId) throw new ApiError(400, 'A global Nutrition Draft cannot be finalized without a client');
        const client = await assertDraftClientOwnership(clientId, trainerId, { session, requireActive: true });
        const states = await acquireNutritionClientGuards([{ trainerId, clientId }], session, { excludeDraftId: draft._id });
        const slot = states.get(`${trainerId}:${clientId}`);
        if (slot?.assignment) throw buildClientHasCurrentPlanError();
        if (slot?.draft) throw buildClientHasDraftError();

        const candidate = new NutritionPlan(draft.toObject({ virtuals: false }));
        candidate.status = 'active';
        candidate.draftMeta = undefined;
        const candidateObject = candidate.toObject({ virtuals: false });
        const activePayload = {};
        for (const key of [
            'name', 'description', 'icon', 'goal', 'duration', 'daysCount', 'scheduleMode',
            'macroTargets', 'nutritionDays', 'supplements', 'vitamins', 'isTemplate', 'status', 'notes',
        ]) activePayload[key] = candidateObject[key];
        activePayload.nutritionDays = (candidateObject.nutritionDays ?? []).map((day) => ({
            ...day,
            meals: (day.meals ?? []).map((meal) => ({
                ...meal,
                foodItems: (meal.foodItems ?? []).map(({ foodSnapshot, ...foodItem }) => foodItem),
            })),
        }));
        applyPlanDenormalizedCounters(candidate);
        const validation = validateCreateNutritionPlan.validate(
            JSON.parse(JSON.stringify(activePayload)),
            { abortEarly: false, convert: true }
        );
        if (validation.error) {
            throw new ApiError(400, 'Nutrition Draft is incomplete or invalid and cannot be finalized',
                validation.error.details.map((detail) => ({ field: detail.path.join('.'), message: detail.message })));
        }
        candidate.scheduleMode = validation.value.scheduleMode;
        try {
            await candidate.validate();
        } catch (error) {
            if (error.errors) throw new ApiError(400, 'Nutrition Draft is incomplete or invalid and cannot be finalized',
                Object.entries(error.errors).map(([field, detail]) => ({ field, message: detail.message })));
            throw error;
        }
        const finalizedPlan = await NutritionPlan.findOneAndUpdate(
            {
                _id: draft._id, trainerId, status: 'draft', ...draftRevisionCondition(expectedRevision),
            },
            { $set: {
                status: 'active',
                scheduleMode: candidate.scheduleMode,
                totalMeals: candidate.totalMeals,
                totalFoodItems: candidate.totalFoodItems,
                avgDailyCalories: candidate.avgDailyCalories,
            }, $unset: { draftMeta: 1 } },
            { returnDocument: 'after', session, runValidators: true }
        );
        if (!finalizedPlan) await resolveDraftMutationMiss(draft._id, trainerId, session);
        const [assignment] = await NutritionPlanAssignment.create([{
            trainerId, planId: finalizedPlan._id, planVersionId: null, clientId,
            startDate: body.startDate, endDate: body.endDate ?? null, status: 'active',
            notes: emptyToNull(body.notes),
        }], { session });
        await setNutritionClientGuardState({
            trainerId, clientId, state: 'active', planId: finalizedPlan._id,
            assignmentId: assignment._id, session,
        });
        return { plan: finalizedPlan, assignment, client };
    });
    return {
        nutritionPlan: mapNutritionPlanToDetail(finalized.plan),
        assignment: mapNutritionAssignmentToPublic(finalized.assignment, finalized.client),
    };
};

/**
 * @param {object} body
 * @param {string} trainerId
 */
const createNutritionPlan = async (body, trainerId) => {
    const normalized = normalizeNutritionPlanInput(body);
    const nutritionDays = normalized.nutritionDays
        ? await processNutritionDays(normalized.nutritionDays, trainerId)
        : [];

    const scheduleMode = normalized.scheduleMode ?? 'daily';
    const scheduleCheck = validateScheduleModeConstraints(scheduleMode, nutritionDays, { legacy: false });
    if (!scheduleCheck.valid) {
        throw new ApiError(400, scheduleCheck.message);
    }

    const plan = new NutritionPlan({
        trainerId,
        ownership: {
            type: 'trainer',
            trainerId,
        },
        templateKey: null,
        icon: normalized.icon ?? DEFAULT_NUTRITION_PLAN_ICON,
        name: normalized.name,
        description: emptyToNull(normalized.description),
        goal: normalized.goal,
        duration: normalized.duration,
        daysCount: normalized.daysCount,
        scheduleMode,
        macroTargets: normalized.macroTargets,
        nutritionDays,
        supplements: processInstructionField(
            normalized.supplements ?? [],
            'supplements',
            null
        ),
        vitamins: processInstructionField(normalized.vitamins ?? [], 'vitamins', null),
        isTemplate: normalized.isTemplate ?? false,
        status: normalized.status ?? 'active',
        notes: emptyToNull(normalized.notes),
    });

    applyPlanDenormalizedCounters(plan);
    await plan.save();

    return mapNutritionPlanToDetail(plan);
};

/**
 * @param {string} planId
 * @param {object} body
 * @param {string} trainerId
 */
const updateNutritionPlan = async (planId, body, trainerId) => {
    const plan = await loadModifiablePlan(planId, trainerId);
    const normalized = normalizeNutritionPlanInput(body);

    if (plan.status === 'draft') {
        throw new ApiError(409, 'Use the Draft endpoint to update a Nutrition Draft', [
            { field: 'status', message: 'Draft updates require an expected revision', code: 'DRAFT_ENDPOINT_REQUIRED' },
        ]);
    }
    if (normalized.status === 'draft') {
        throw new ApiError(400, 'Use POST /nutrition-plans/drafts to create a Nutrition Draft', [
            { field: 'status', message: 'Active plans cannot be changed into Drafts through this endpoint', code: 'DRAFT_ENDPOINT_REQUIRED' },
        ]);
    }

    if (normalized.name !== undefined) plan.name = normalized.name;
    if (normalized.icon !== undefined) {
        plan.icon = normalized.icon ?? DEFAULT_NUTRITION_PLAN_ICON;
    }
    if (normalized.description !== undefined) {
        plan.description = emptyToNull(normalized.description);
    }
    if (normalized.goal !== undefined) plan.goal = normalized.goal;
    if (normalized.duration !== undefined) plan.duration = normalized.duration;
    if (normalized.daysCount !== undefined) plan.daysCount = normalized.daysCount;
    if (normalized.scheduleMode !== undefined) plan.scheduleMode = normalized.scheduleMode;
    if (normalized.macroTargets !== undefined) plan.macroTargets = normalized.macroTargets;
    if (normalized.isTemplate !== undefined) plan.isTemplate = normalized.isTemplate;
    if (normalized.status !== undefined) plan.status = normalized.status;
    if (normalized.notes !== undefined) plan.notes = emptyToNull(normalized.notes);

    if (normalized.supplements !== undefined) {
        plan.supplements = processInstructionField(
            normalized.supplements,
            'supplements',
            plan
        );
        plan.markModified('supplements');
    }

    if (normalized.vitamins !== undefined) {
        plan.vitamins = processInstructionField(normalized.vitamins, 'vitamins', plan);
        plan.markModified('vitamins');
    }

    if (normalized.nutritionDays !== undefined) {
        plan.nutritionDays = await processNutritionDays(normalized.nutritionDays, trainerId, {
            previousPlan: plan,
        });
        plan.markModified('nutritionDays');
    }

    const effectiveMode = resolveScheduleMode(plan);
    const legacy = isLegacySchedulePlan(plan) && normalized.scheduleMode === undefined;
    const scheduleCheck = validateScheduleModeConstraints(
        effectiveMode,
        plan.nutritionDays ?? [],
        { legacy }
    );
    if (!scheduleCheck.valid) {
        throw new ApiError(400, scheduleCheck.message);
    }

    applyPlanDenormalizedCounters(plan);
    await plan.save();

    return mapNutritionPlanToDetail(plan);
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const archiveNutritionPlan = async (planId, trainerId) => {
    const plan = await loadModifiablePlan(planId, trainerId);
    if (plan.status === 'draft') {
        throw new ApiError(409, 'Use the Draft endpoint to delete a Nutrition Draft', [
            { field: 'status', message: 'Draft deletion requires an expected revision', code: 'DRAFT_ENDPOINT_REQUIRED' },
        ]);
    }
    plan.status = 'archived';
    await plan.save();
    return mapNutritionPlanToDetail(plan);
};

/**
 * Clone an active plan into a new trainer-owned plan.
 *
 * @param {string} sourcePlanId
 * @param {string} trainerId
 * @param {{ name?: string }} payload
 */
const cloneNutritionPlan = async (sourcePlanId, trainerId, payload = {}) => {
    if (!isValidObjectId(sourcePlanId)) {
        throw new ApiError(400, 'Invalid nutrition plan ID');
    }

    const source = await NutritionPlan.findById(sourcePlanId);

    if (!source || !canReadNutritionPlan(source, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    if (source.status !== 'active') {
        throw new ApiError(400, 'Only active plans can be cloned');
    }

    if (!canCloneNutritionPlan(source, trainerId)) {
        throw new ApiError(404, 'Nutrition plan not found');
    }

    let name = payload.name?.trim();
    if (!name) {
        name = await generateCloneName(source.name, async (candidate) => {
            const existing = await NutritionPlan.exists({
                name: candidate,
                $or: [
                    { 'ownership.type': 'trainer', 'ownership.trainerId': trainerId },
                    { ownership: { $exists: false }, trainerId },
                ],
            });
            return Boolean(existing);
        });
    }

    const plan = new NutritionPlan({
        trainerId,
        ownership: {
            type: 'trainer',
            trainerId,
        },
        templateKey: null,
        icon: source.icon ?? DEFAULT_NUTRITION_PLAN_ICON,
        name,
        description: source.description ?? null,
        goal: source.goal,
        duration: source.duration,
        daysCount: source.daysCount,
        scheduleMode: resolveScheduleMode(source),
        macroTargets: source.macroTargets,
        nutritionDays: deepCloneNutritionDays(source.nutritionDays ?? []),
        supplements: deepClonePlanInstructionEntries(source.supplements ?? []),
        vitamins: deepClonePlanInstructionEntries(source.vitamins ?? []),
        isTemplate: false,
        status: 'active',
        notes: source.notes ?? null,
    });

    applyPlanDenormalizedCounters(plan);
    await plan.save();

    return mapNutritionPlanToDetail(plan);
};

export default {
    listNutritionPlans,
    listNutritionPlanDrafts,
    getNutritionPlanSummary,
    getNutritionPlanById,
    createNutritionPlanDraft,
    updateNutritionPlanDraft,
    deleteNutritionPlanDraft,
    finalizeNutritionPlanDraft,
    createNutritionPlan,
    updateNutritionPlan,
    archiveNutritionPlan,
    cloneNutritionPlan,
};
