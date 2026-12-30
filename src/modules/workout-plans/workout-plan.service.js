import mongoose from 'mongoose';
import WorkoutPlan from './workout-plan.model.js';
import PlanAssignment from './plan-assignment.model.js';
import WorkoutPlanVersion from './workout-plan-version.model.js';
import WorkoutSession from './workout-session.model.js';
import WorkoutSetLog from './workout-set-log.model.js';
import User from '../users/user.model.js';
import Exercise from '../exercises/exercise.model.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    assertClientOwnedByTrainer,
    isClientOwnedByTrainer,
} from '../clients/client.access.js';
import { buildPaginationMeta, countMatchingDocuments, paginateCollection, resolvePagination } from '../../utils/pagination.js';
import { buildExerciseVisibilityFilter } from '../exercises/exercise.helpers.js';
import {
    normalizeWorkoutPlanInput,
    mapWorkoutPlanToDetail,
    mapWorkoutPlanListItem,
    mapAssignmentToPublic,
    mapPlayerWorkoutAssignment,
    mapTrainerClientWorkoutAssignment,
    mapClientDetailsWorkoutPlanSummary,
    buildWorkoutPlanListFilter,
    buildWorkoutPlanVisibilityFilter,
    canReadWorkoutPlan,
    canModifyWorkoutPlan,
    canCloneWorkoutPlan,
    generateCloneName,
    isSystemWorkoutPlan,
    isRestWorkoutDay,
    formatActivityTypeLabel,
} from './workout-plan.helpers.js';
import {
    DEFAULT_WORKOUT_PLAN_ICON,
    CANCELLABLE_ASSIGNMENT_STATUSES,
    WORKOUT_GOALS,
    WORKOUT_LEVELS,
    WEIGHT_UNITS,
    WARMUP_ACTIVITY_TYPES,
    CARDIO_ACTIVITY_TYPES,
    ACTIVITY_INTENSITIES,
    CARDIO_PROTOCOLS,
    ACTIVITY_DURATION_MINUTES_MIN,
    ACTIVITY_DURATION_MINUTES_MAX,
    MAX_DAY_ACTIVITIES,
} from './workout-plan.constants.js';
import {
    validateUpdateWorkoutPlan,
    validateUpdateDraftWorkoutPlan,
    validateFinalizeWorkoutPlan,
    validateDeleteDraftWorkoutPlan,
    validateDeleteActiveWorkoutPlan,
} from './workout-plan.validator.js';
import {
    WORKOUT_PLAN_ERROR_CODES,
    buildClientHasCurrentPlanError,
    runInClientPlanTransaction,
    acquireAndVerifyClientGuards,
    setClientGuardState,
    syncClientGuardFromSources,
} from './workout-plan-guard.helpers.js';

/**
 * Workout Plan Service — CRUD, assignments, templates/clone (Phase 2 + 4A)
 */

const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

const resolveObjectId = (id) =>
    isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : new mongoose.Types.ObjectId();

const emptyToNull = (value) => (value === '' || value === undefined ? null : value);

const validateBodyWithSchema = (schema, body) => {
    const { error, value } = schema.validate(body, {
        abortEarly: false,
        stripUnknown: true,
    });

    if (error) {
        const errors = error.details.map((detail) => ({
            field: detail.path.join('.'),
            message: detail.message,
        }));
        throw new ApiError(400, 'Validation failed', errors);
    }

    return value;
};

/**
 * Validate optional clientId context for Draft resumption without creating any assignment.
 *
 * @param {string|null|undefined} clientId
 * @param {string} trainerId
 * @returns {Promise<import('mongoose').Types.ObjectId|null>}
 */
const verifyDraftClientDocument = async (
    clientId,
    trainerId,
    field = 'draftMeta.clientId',
    { requireActive = true, session = null } = {}
) => {
    if (clientId == null || clientId === '') {
        return null;
    }

    if (!isValidObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID', [
            { field, message: 'Must be a valid ObjectId' },
        ]);
    }

    let query = User.findOne({
        _id: clientId,
        role: 'client',
    });
    if (session) {
        query = query.session(session);
    }
    const client = await query;

    if (!client) {
        throw new ApiError(404, 'Client not found', [
            { field, message: 'Client not found' },
        ]);
    }

    if (!client.trainer || client.trainer.toString() !== String(trainerId)) {
        throw new ApiError(403, 'You do not have access to this client', [
            {
                field,
                message: 'Client is not owned by the authenticated trainer',
            },
        ]);
    }

    if (requireActive && !client.isActive) {
        throw new ApiError(403, 'Client is deactivated', [
            {
                field,
                message: 'Client is deactivated',
                code: WORKOUT_PLAN_ERROR_CODES.CLIENT_DEACTIVATED,
            },
        ]);
    }

    return client;
};

const verifyDraftClientContext = async (
    clientId,
    trainerId,
    field = 'draftMeta.clientId',
    options = {}
) => {
    const client = await verifyDraftClientDocument(clientId, trainerId, field, options);
    return client ? client._id : null;
};

/**
 * Load a plan the trainer can read (own trainer plan OR system template).
 * Missing / foreign → 404 (no ownership leak).
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadReadablePlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid workout plan ID');
    }

    const plan = await WorkoutPlan.findOne({
        $and: [{ _id: planId }, buildWorkoutPlanVisibilityFilter(trainerId)],
    });

    if (!plan || !canReadWorkoutPlan(plan, trainerId)) {
        throw new ApiError(404, 'Workout plan not found');
    }

    return plan;
};

/**
 * Load a plan the trainer can modify (own trainer plan only).
 * System templates → 403. Missing / foreign → 404.
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadModifiablePlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid workout plan ID');
    }

    const plan = await WorkoutPlan.findById(planId);

    if (!plan) {
        throw new ApiError(404, 'Workout plan not found');
    }

    if (isSystemWorkoutPlan(plan)) {
        throw new ApiError(403, 'System workout templates cannot be modified');
    }

    if (!canModifyWorkoutPlan(plan, trainerId)) {
        throw new ApiError(404, 'Workout plan not found');
    }

    return plan;
};

/**
 * Load trainer-owned plan for assignment listing (not system templates).
 * System templates → 403. Missing / foreign → 404.
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadOwnedTrainerPlan = async (planId, trainerId) => {
    const plan = await loadModifiablePlan(planId, trainerId);
    return plan;
};

/**
 * Load plan eligible for new assignments.
 * System templates → 400. Draft/archived → 400. Foreign → 404.
 *
 * @param {string} planId
 * @param {string} trainerId
 */
const loadAssignablePlan = async (planId, trainerId) => {
    if (!isValidObjectId(planId)) {
        throw new ApiError(400, 'Invalid workout plan ID');
    }

    const plan = await WorkoutPlan.findById(planId);

    if (!plan) {
        throw new ApiError(404, 'Workout plan not found');
    }

    if (isSystemWorkoutPlan(plan)) {
        throw new ApiError(400, 'System workout templates cannot be assigned');
    }

    if (!canModifyWorkoutPlan(plan, trainerId)) {
        throw new ApiError(404, 'Workout plan not found');
    }

    if (plan.status === 'archived') {
        throw new ApiError(400, 'Cannot assign an archived workout plan');
    }

    if (plan.status === 'draft') {
        throw new ApiError(400, 'Cannot assign a draft workout plan');
    }

    return plan;
};

/**
 * Active assignment counts per plan for the current list page (single aggregation).
 *
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @param {Array<string|import('mongoose').Types.ObjectId>} planIds
 * @returns {Promise<Map<string, number>>}
 */
const attachAssignedClientsCounts = async (trainerId, planIds) => {
    const countByPlanId = new Map();
    const uniquePlanIds = [
        ...new Set(
            (Array.isArray(planIds) ? planIds : [])
                .map((id) => String(id ?? ''))
                .filter((id) => isValidObjectId(id))
        ),
    ];

    if (!isValidObjectId(String(trainerId)) || uniquePlanIds.length === 0) {
        return countByPlanId;
    }

    const trainerObjectId = new mongoose.Types.ObjectId(String(trainerId));
    const planObjectIds = uniquePlanIds.map((id) => new mongoose.Types.ObjectId(id));

    const rows = await PlanAssignment.aggregate([
        {
            $match: {
                trainerId: trainerObjectId,
                planId: { $in: planObjectIds },
                status: 'active',
            },
        },
        {
            $group: {
                _id: '$planId',
                assignedClientsCount: { $sum: 1 },
            },
        },
    ]);

    for (const row of rows) {
        countByPlanId.set(String(row._id), row.assignedClientsCount);
    }

    return countByPlanId;
};

/**
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @param {object[]} plans
 */
const mapWorkoutPlansListItemsWithCounts = async (trainerId, plans) => {
    const planIds = plans.map((plan) => String(plan._id ?? plan.id));
    const countByPlanId = await attachAssignedClientsCounts(trainerId, planIds);

    return plans.map((plan) => {
        const planId = String(plan._id ?? plan.id);
        return mapWorkoutPlanListItem(plan, {
            assignedClientsCount: countByPlanId.get(planId) ?? 0,
        });
    });
};

/**
 * @param {object} query
 * @param {string} trainerId
 */
const getWorkoutPlanSummary = async (query, trainerId) => {
    if (query.clientId) {
        await verifyDraftClientContext(query.clientId, trainerId, 'clientId', {
            requireActive: false,
        });
    }

    const filter = buildWorkoutPlanListFilter(query, trainerId);

    const grouped = await WorkoutPlan.aggregate([
        { $match: filter },
        { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);

    const counts = { draft: 0, active: 0, archived: 0 };
    for (const row of grouped) {
        if (row._id && Object.prototype.hasOwnProperty.call(counts, row._id)) {
            counts[row._id] = row.count;
        }
    }

    return {
        all: counts.draft + counts.active + counts.archived,
        ...counts,
    };
};

/**
 * @param {object} query
 * @param {string} trainerId
 */
const getWorkoutPlans = async (query, trainerId) => {
    if (query.clientId) {
        await verifyDraftClientContext(query.clientId, trainerId, 'clientId', {
            requireActive: false,
        });
    }

    const { page, limit } = query;
    const sort = query.sort ?? (query.status === 'draft' || query.clientId ? 'updated' : 'newest');
    const filter = buildWorkoutPlanListFilter(query, trainerId);

    if (usesExerciseCountSort(sort)) {
        const { page: safePage, limit: safeLimit, skip } = resolvePagination({ page, limit });

        const [results, total] = await Promise.all([
            WorkoutPlan.aggregate([
                { $match: filter },
                {
                    $addFields: {
                        totalExercises: {
                            $sum: {
                                $map: {
                                    input: { $ifNull: ['$workoutDays', []] },
                                    as: 'day',
                                    in: { $size: { $ifNull: ['$$day.exercises', []] } },
                                },
                            },
                        },
                    },
                },
                { $sort: buildSortSpec(sort) },
                { $skip: skip },
                { $limit: safeLimit },
            ]),
            countMatchingDocuments(WorkoutPlan, filter),
        ]);

        return {
            workoutPlans: await mapWorkoutPlansListItemsWithCounts(trainerId, results),
            pagination: buildPaginationMeta(safePage, safeLimit, total),
        };
    }

    const { docs, pagination } = await paginateCollection({
        model: WorkoutPlan,
        filter,
        sort: buildSortSpec(sort),
        page,
        limit,
    });

    return {
        workoutPlans: await mapWorkoutPlansListItemsWithCounts(trainerId, docs),
        pagination,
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
        case 'updated':
            return { updatedAt: -1, createdAt: -1 };
        case 'exercises-high':
            return { totalExercises: -1, createdAt: -1 };
        case 'exercises-low':
            return { totalExercises: 1, createdAt: -1 };
        case 'newest':
        default:
            return { createdAt: -1 };
    }
};

const usesExerciseCountSort = (sort) =>
    sort === 'exercises-high' || sort === 'exercises-low';

/**
 * @param {string} exerciseId
 * @param {string} trainerId
 * @param {string} fieldPath
 */
const validateAndLoadExercise = async (exerciseId, trainerId, fieldPath) => {
    if (!isValidObjectId(exerciseId)) {
        throw new ApiError(400, 'Invalid exercise ID', [
            { field: fieldPath, message: 'Must be a valid ObjectId' },
        ]);
    }

    const exercise = await Exercise.findOne({
        $and: [{ _id: exerciseId }, buildExerciseVisibilityFilter(trainerId)],
    });

    if (!exercise) {
        throw new ApiError(400, 'Exercise is not accessible', [
            {
                field: fieldPath,
                message: 'Exercise not found or not accessible to you',
            },
        ]);
    }

    return exercise;
};

/**
 * Resolve nested activity _id: create accepts client ids; update only allows ids on this plan.
 *
 * @param {string|undefined|null} submittedId
 * @param {Set<string>|null} allowedIds — null = create mode
 * @param {string} fieldPath
 */
const resolveActivityObjectId = (submittedId, allowedIds, fieldPath) => {
    if (!submittedId || !isValidObjectId(submittedId)) {
        return new mongoose.Types.ObjectId();
    }

    const idStr = String(submittedId);

    if (allowedIds === null) {
        return new mongoose.Types.ObjectId(idStr);
    }

    if (allowedIds.has(idStr)) {
        return new mongoose.Types.ObjectId(idStr);
    }

    throw new ApiError(400, 'Invalid activity ID', [
        {
            field: fieldPath,
            message: 'Activity ID must belong to the current workout plan',
        },
    ]);
};

/**
 * @param {object|null|undefined} day
 * @returns {object}
 */
const toPlainDay = (day) =>
    typeof day?.toObject === 'function' ? day.toObject({ virtuals: true }) : day ?? {};

/**
 * Copy existing activity docs without regenerating ids (omit-section preserve).
 *
 * @param {object[]|undefined|null} activities
 * @returns {object[]}
 */
const preserveExistingActivities = (activities) => {
    if (!Array.isArray(activities)) {
        return [];
    }

    return activities.map((activity) => {
        const plain =
            typeof activity?.toObject === 'function'
                ? activity.toObject({ virtuals: true })
                : { ...activity };

        return {
            ...plain,
            _id: plain._id,
            exerciseId: plain.exerciseId ?? null,
            activitySnapshot: plain.activitySnapshot
                ? {
                      name: plain.activitySnapshot.name,
                      thumbnailUrl: plain.activitySnapshot.thumbnailUrl ?? null,
                  }
                : null,
        };
    });
};

/**
 * Deep-clone a warm-up or cardio activity with a fresh nested ObjectId.
 *
 * @param {object} activity
 * @param {'warmup'|'cardio'} section
 * @returns {object}
 */
const deepCloneActivity = (activity, section) => {
    const base = {
        _id: new mongoose.Types.ObjectId(),
        activityType: activity.activityType,
        order: activity.order,
        durationMinutes: activity.durationMinutes,
        intensity: activity.intensity,
        notes: activity.notes ?? null,
        exerciseId: activity.exerciseId ?? null,
        activitySnapshot: activity.activitySnapshot
            ? {
                  name: activity.activitySnapshot.name,
                  thumbnailUrl: activity.activitySnapshot.thumbnailUrl ?? null,
              }
            : null,
    };

    if (section !== 'cardio') {
        return base;
    }

    return {
        ...base,
        protocol: activity.protocol || 'continuous',
        distanceKm: activity.distanceKm ?? null,
        targetHeartRate: activity.targetHeartRate ?? null,
        workSeconds: activity.workSeconds ?? null,
        recoverySeconds: activity.recoverySeconds ?? null,
        rounds: activity.rounds ?? null,
    };
};

/**
 * @param {object[]} existingDays
 * @param {object} day
 * @returns {object|null}
 */
const findExistingDayForUpdate = (existingDays, day) => {
    if (!Array.isArray(existingDays) || existingDays.length === 0) {
        return null;
    }

    if (day._id && isValidObjectId(day._id)) {
        const byId = existingDays.find((candidate) => String(candidate._id) === String(day._id));
        if (byId) {
            return toPlainDay(byId);
        }
    }

    return null;
};

/**
 * @param {object} activity
 * @param {import('mongoose').Document} catalogExercise
 * @returns {{ name: string, thumbnailUrl: string|null }}
 */
const buildActivitySnapshot = (activity, catalogExercise = null) => {
    if (catalogExercise) {
        return {
            name: catalogExercise.name,
            thumbnailUrl: catalogExercise.media?.thumbnailUrl ?? null,
        };
    }

    const snapshotName =
        (typeof activity.activitySnapshot?.name === 'string' &&
            activity.activitySnapshot.name.trim()) ||
        formatActivityTypeLabel(activity.activityType);

    const thumbnail =
        typeof activity.activitySnapshot?.thumbnailUrl === 'string' &&
        activity.activitySnapshot.thumbnailUrl.trim()
            ? activity.activitySnapshot.thumbnailUrl.trim()
            : null;

    return {
        name: snapshotName,
        thumbnailUrl: thumbnail,
    };
};

const buildDraftActivitySnapshot = (activity, catalogExercise = null) => {
    if (catalogExercise) {
        return {
            name: catalogExercise.name,
            thumbnailUrl: catalogExercise.media?.thumbnailUrl ?? null,
        };
    }

    const explicitName =
        typeof activity.activitySnapshot?.name === 'string'
            ? activity.activitySnapshot.name.trim()
            : '';
    const fallbackName = activity.activityType
        ? formatActivityTypeLabel(activity.activityType)
        : '';
    const name = explicitName || fallbackName;
    const thumbnailUrl =
        typeof activity.activitySnapshot?.thumbnailUrl === 'string' &&
        activity.activitySnapshot.thumbnailUrl.trim()
            ? activity.activitySnapshot.thumbnailUrl.trim()
            : null;

    if (!name && !thumbnailUrl) {
        return null;
    }

    return {
        name,
        thumbnailUrl,
    };
};

/**
 * Process warm-up or cardio activity arrays for a day.
 *
 * @param {object[]} activities
 * @param {string} trainerId
 * @param {string} dayFieldPath
 * @param {'warmup'|'cardio'} section
 * @param {Set<string>|null} allowedIds
 * @param {{ isDraft?: boolean }} [options]
 */
const processDayActivities = async (
    activities,
    trainerId,
    dayFieldPath,
    section,
    allowedIds,
    options = {}
) => {
    const isDraft = Boolean(options.isDraft);
    const sorted = [...(activities ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const processed = [];

    for (let index = 0; index < sorted.length; index += 1) {
        const activity = sorted[index];
        const fieldPath = `${dayFieldPath}.${index}`;
        const activityDocId = resolveActivityObjectId(
            activity._id,
            allowedIds,
            `${fieldPath}._id`
        );

        let catalogExercise = null;
        let exerciseObjectId = null;

        // Warm-up / Cardio may reference any visible catalog exercise (any category).
        // Main `exercises[]` keep their own required-id validation elsewhere.
        if (activity.exerciseId) {
            catalogExercise = await validateAndLoadExercise(
                activity.exerciseId,
                trainerId,
                `${fieldPath}.exerciseId`
            );

            exerciseObjectId = catalogExercise._id;
        }

        const base = {
            _id: activityDocId,
            activityType: emptyToNull(activity.activityType),
            order: index + 1,
            durationMinutes: activity.durationMinutes ?? null,
            intensity: emptyToNull(activity.intensity),
            notes: emptyToNull(activity.notes),
            exerciseId: exerciseObjectId,
            activitySnapshot: isDraft
                ? buildDraftActivitySnapshot(activity, catalogExercise)
                : buildActivitySnapshot(activity, catalogExercise),
        };

        if (section === 'cardio') {
            const protocol = isDraft
                ? emptyToNull(activity.protocol)
                : activity.protocol || 'continuous';
            processed.push({
                ...base,
                protocol,
                distanceKm: activity.distanceKm ?? null,
                targetHeartRate: activity.targetHeartRate ?? null,
                workSeconds:
                    isDraft || protocol === 'interval' ? activity.workSeconds ?? null : null,
                recoverySeconds:
                    isDraft || protocol === 'interval' ? activity.recoverySeconds ?? null : null,
                rounds: isDraft || protocol === 'interval' ? activity.rounds ?? null : null,
            });
        } else {
            processed.push(base);
        }
    }

    return processed;
};

/**
 * Validate, snapshot, renumber, and resolve subdocument ids for nested plan tree.
 *
 * @param {object[]} workoutDays
 * @param {string} trainerId
 * @param {{ existingDays?: object[]|null, isDraft?: boolean }} [options]
 */
const processWorkoutDays = async (workoutDays, trainerId, options = {}) => {
    const existingDays = options.existingDays ?? null;
    const isDraft = Boolean(options.isDraft);
    const isUpdate = Array.isArray(existingDays);
    const normalized = normalizeWorkoutPlanInput({ workoutDays }).workoutDays ?? [];
    const sortedDays = [...normalized].sort((a, b) => (a.dayNumber ?? 0) - (b.dayNumber ?? 0));

    const processedDays = [];

    for (let dayIndex = 0; dayIndex < sortedDays.length; dayIndex += 1) {
        const day = sortedDays[dayIndex];
        const dayId = resolveObjectId(day._id);
        const existingDay = isUpdate ? findExistingDayForUpdate(existingDays, day) : null;
        const dayFieldPath = `workoutDays.${dayIndex}`;

        const sortedExercises = [...(day.exercises ?? [])].sort(
            (a, b) => (a.order ?? 0) - (b.order ?? 0)
        );

        const processedExercises = [];
        const idMap = new Map();

        for (let exerciseIndex = 0; exerciseIndex < sortedExercises.length; exerciseIndex += 1) {
            const exercise = sortedExercises[exerciseIndex];
            const exerciseDocId = resolveObjectId(exercise._id);

            if (exercise._id && isValidObjectId(exercise._id)) {
                idMap.set(String(exercise._id), exerciseDocId);
            }

            let catalogExercise = null;
            if (exercise.exerciseId || !isDraft) {
                const fieldPath = `${dayFieldPath}.exercises.${exerciseIndex}.exerciseId`;
                catalogExercise = await validateAndLoadExercise(
                    exercise.exerciseId,
                    trainerId,
                    fieldPath
                );
            }

            const sortedSets = [...(exercise.sets ?? [])].sort(
                (a, b) => (a.setNumber ?? 0) - (b.setNumber ?? 0)
            );

            const exerciseSnapshot = catalogExercise
                ? {
                      name: catalogExercise.name,
                      thumbnailUrl: catalogExercise.media?.thumbnailUrl ?? null,
                  }
                : exercise.exerciseSnapshot && typeof exercise.exerciseSnapshot.name === 'string' && exercise.exerciseSnapshot.name.trim()
                  ? {
                        name: exercise.exerciseSnapshot.name.trim(),
                        thumbnailUrl: exercise.exerciseSnapshot.thumbnailUrl ?? null,
                    }
                  : null;

            processedExercises.push({
                _id: exerciseDocId,
                exerciseId: catalogExercise ? catalogExercise._id : null,
                order: exerciseIndex + 1,
                sets: sortedSets.map((set, setIndex) => ({
                    _id: resolveObjectId(set._id),
                    setNumber: setIndex + 1,
                    reps: set.reps ?? null,
                    weight: set.weight ?? null,
                    weightUnit: set.weightUnit || 'kg',
                    isWarmup: Boolean(set.isWarmup),
                    isDropset: Boolean(set.isDropset),
                })),
                restBetweenSets: exercise.restBetweenSets ?? null,
                notes: emptyToNull(exercise.notes),
                tempo: emptyToNull(exercise.tempo),
                supersetWith: null,
                exerciseSnapshot,
                _supersetWithRaw: exercise.supersetWith ?? null,
            });
        }

        const exerciseIdSet = new Set(processedExercises.map((ex) => ex._id.toString()));

        for (const exercise of processedExercises) {
            const rawSuperset = exercise._supersetWithRaw;
            delete exercise._supersetWithRaw;

            if (!rawSuperset) {
                continue;
            }

            if (!isValidObjectId(rawSuperset)) {
                throw new ApiError(400, 'Invalid superset reference', [
                    {
                        field: 'supersetWith',
                        message: 'Superset target must be a valid ObjectId',
                    },
                ]);
            }

            let targetId = String(rawSuperset);
            if (idMap.has(targetId)) {
                targetId = idMap.get(targetId).toString();
            }

            if (!exerciseIdSet.has(targetId)) {
                throw new ApiError(400, 'Invalid superset reference', [
                    {
                        field: 'supersetWith',
                        message: 'Superset target must exist in the same workout day',
                    },
                ]);
            }

            if (targetId === exercise._id.toString()) {
                throw new ApiError(400, 'Invalid superset reference', [
                    {
                        field: 'supersetWith',
                        message: 'Exercise cannot superset with itself',
                    },
                ]);
            }

            exercise.supersetWith = new mongoose.Types.ObjectId(targetId);
        }

        let warmupActivities;
        if (day.warmupActivities === undefined) {
            // Omitted section: preserve existing rows as-is (create → []).
            warmupActivities = isUpdate
                ? preserveExistingActivities(existingDay?.warmupActivities)
                : [];
        } else {
            const allowedWarmupIds = isUpdate
                ? new Set(
                      (existingDay?.warmupActivities ?? []).map((activity) =>
                          String(activity._id)
                      )
                  )
                : null;
            warmupActivities = await processDayActivities(
                day.warmupActivities,
                trainerId,
                `${dayFieldPath}.warmupActivities`,
                'warmup',
                allowedWarmupIds,
                { isDraft }
            );
        }

        let cardioActivities;
        if (day.cardioActivities === undefined) {
            cardioActivities = isUpdate
                ? preserveExistingActivities(existingDay?.cardioActivities)
                : [];
        } else {
            const allowedCardioIds = isUpdate
                ? new Set(
                      (existingDay?.cardioActivities ?? []).map((activity) =>
                          String(activity._id)
                      )
                  )
                : null;
            cardioActivities = await processDayActivities(
                day.cardioActivities,
                trainerId,
                `${dayFieldPath}.cardioActivities`,
                'cardio',
                allowedCardioIds,
                { isDraft }
            );
        }

        const resolvedDayKind =
            day.kind === 'training' || day.kind === 'rest'
                ? day.kind
                : existingDay?.kind === 'training' || existingDay?.kind === 'rest'
                  ? existingDay.kind
                  : undefined;

        processedDays.push({
            _id: dayId,
            dayNumber: dayIndex + 1,
            ...(resolvedDayKind ? { kind: resolvedDayKind } : {}),
            name: typeof day.name === 'string' ? day.name : '',
            description: emptyToNull(day.description),
            warmupActivities,
            exercises: processedExercises,
            cardioActivities,
        });
    }

    return processedDays;
};

/**
 * Deep-clone workoutDays with fresh nested ObjectIds.
 * Preserves exerciseId + exerciseSnapshot; remaps supersetWith within each day.
 *
 * @param {object[]} workoutDays
 * @returns {object[]}
 */
const deepCloneWorkoutDays = (workoutDays = []) => {
    const clonedDays = [];

    for (const day of workoutDays) {
        const idMap = new Map();
        const clonedExercises = [];

        for (const exercise of day.exercises ?? []) {
            const newExerciseId = new mongoose.Types.ObjectId();
            const oldId = exercise._id?.toString?.() ?? null;
            if (oldId) {
                idMap.set(oldId, newExerciseId);
            }

            clonedExercises.push({
                _id: newExerciseId,
                exerciseId: exercise.exerciseId,
                order: exercise.order,
                sets: (exercise.sets ?? []).map((set) => ({
                    _id: new mongoose.Types.ObjectId(),
                    setNumber: set.setNumber,
                    reps: set.reps ?? null,
                    weight: set.weight ?? null,
                    weightUnit: set.weightUnit || 'kg',
                    isWarmup: Boolean(set.isWarmup),
                    isDropset: Boolean(set.isDropset),
                })),
                restBetweenSets: exercise.restBetweenSets,
                notes: exercise.notes ?? null,
                tempo: exercise.tempo ?? null,
                supersetWith: null,
                exerciseSnapshot: exercise.exerciseSnapshot
                    ? {
                          name: exercise.exerciseSnapshot.name,
                          thumbnailUrl: exercise.exerciseSnapshot.thumbnailUrl ?? null,
                      }
                    : null,
                _supersetWithRaw: exercise.supersetWith?.toString?.() ?? null,
            });
        }

        for (const exercise of clonedExercises) {
            const raw = exercise._supersetWithRaw;
            delete exercise._supersetWithRaw;
            if (!raw) continue;
            const mapped = idMap.get(String(raw));
            if (mapped) {
                exercise.supersetWith = mapped;
            }
        }

        clonedDays.push({
            _id: new mongoose.Types.ObjectId(),
            dayNumber: day.dayNumber,
            ...(day.kind === 'training' || day.kind === 'rest' ? { kind: day.kind } : {}),
            name: day.name,
            description: day.description ?? null,
            warmupActivities: (day.warmupActivities ?? []).map((activity) =>
                deepCloneActivity(activity, 'warmup')
            ),
            exercises: clonedExercises,
            cardioActivities: (day.cardioActivities ?? []).map((activity) =>
                deepCloneActivity(activity, 'cardio')
            ),
        });
    }

    return clonedDays;
};

/**
 * @param {import('mongoose').Document} plan
 */
/**
 * Bulk-load catalog exercises referenced by strength + warm-up/cardio rows.
 * Uses visibility filter so inaccessible/private exercises fall back to snapshots.
 *
 * @param {import('mongoose').Document|object} plan
 * @param {string} trainerId
 */
const loadExercisesForPlan = async (plan, trainerId) => {
    const exerciseIds = new Set();

    for (const day of plan.workoutDays ?? []) {
        for (const exercise of day.exercises ?? []) {
            if (exercise.exerciseId) {
                exerciseIds.add(String(exercise.exerciseId));
            }
        }
        for (const activity of day.warmupActivities ?? []) {
            if (activity.exerciseId) {
                exerciseIds.add(String(activity.exerciseId));
            }
        }
        for (const activity of day.cardioActivities ?? []) {
            if (activity.exerciseId) {
                exerciseIds.add(String(activity.exerciseId));
            }
        }
    }

    if (exerciseIds.size === 0) {
        return new Map();
    }

    const filter = {
        $and: [{ _id: { $in: [...exerciseIds] } }],
    };

    if (trainerId && isValidObjectId(String(trainerId))) {
        filter.$and.push(buildExerciseVisibilityFilter(trainerId));
    }

    const exercises = await Exercise.find(filter);
    const exerciseMap = new Map();

    for (const exercise of exercises) {
        exerciseMap.set(exercise._id.toString(), {
            id: exercise._id.toString(),
            name: exercise.name,
            slug: typeof exercise.slug === 'string' ? exercise.slug : null,
            thumbnailUrl: exercise.media?.thumbnailUrl ?? null,
            status: exercise.status,
            ownershipType: exercise.ownership?.type ?? null,
            muscles: {
                primary: exercise.muscles?.primary ?? null,
                secondary: Array.isArray(exercise.muscles?.secondary)
                    ? [...exercise.muscles.secondary]
                    : [],
            },
        });
    }

    return exerciseMap;
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const getWorkoutPlanById = async (planId, trainerId) => {
    const plan = await loadReadablePlan(planId, trainerId);
    const exerciseMap = await loadExercisesForPlan(plan, trainerId);
    return mapWorkoutPlanToDetail(plan, exerciseMap);
};

/**
 * Validate that a plan snapshot satisfies all strict business rules for finalization (draft -> active).
 * Based strictly on active-plan domain invariants and wizard review rules.
 *
 * @param {object} planSnapshot
 * @returns {void}
 */
const assertPlanReadyForFinalization = (planSnapshot) => {
    const errors = [];

    const trimmedName =
        typeof planSnapshot.name === 'string' ? planSnapshot.name.trim() : '';
    if (!trimmedName) {
        errors.push({ field: 'name', message: 'Plan name is required' });
    } else if (trimmedName.length < 2) {
        errors.push({ field: 'name', message: 'Plan name must be at least 2 characters' });
    } else if (trimmedName.length > 120) {
        errors.push({ field: 'name', message: 'Plan name cannot exceed 120 characters' });
    }

    if (
        typeof planSnapshot.description === 'string' &&
        planSnapshot.description.trim().length > 2000
    ) {
        errors.push({
            field: 'description',
            message: 'Description cannot exceed 2000 characters',
        });
    }

    if (!planSnapshot.goal || !WORKOUT_GOALS.includes(planSnapshot.goal)) {
        errors.push({ field: 'goal', message: 'Goal must be a valid workout goal' });
    }

    if (!planSnapshot.level || !WORKOUT_LEVELS.includes(planSnapshot.level)) {
        errors.push({ field: 'level', message: 'Level must be a valid workout level' });
    }

    if (
        planSnapshot.duration == null ||
        !Number.isInteger(planSnapshot.duration) ||
        planSnapshot.duration < 0
    ) {
        errors.push({
            field: 'duration',
            message:
                planSnapshot.duration == null
                    ? 'Duration is required'
                    : 'Duration must be 0 (ongoing) or at least 1 week',
        });
    }

    if (
        planSnapshot.daysPerWeek == null ||
        !Number.isInteger(planSnapshot.daysPerWeek) ||
        planSnapshot.daysPerWeek < 1 ||
        planSnapshot.daysPerWeek > 7
    ) {
        errors.push({
            field: 'daysPerWeek',
            message: 'Days per week must be between 1 and 7',
        });
    }

    const days = Array.isArray(planSnapshot.workoutDays) ? planSnapshot.workoutDays : [];
    if (days.length < 1) {
        errors.push({
            field: 'workoutDays',
            message: 'At least one workout day is required to activate the plan',
        });
    } else if (days.length > 7) {
        errors.push({
            field: 'workoutDays',
            message: 'Workout days cannot exceed 7 items',
        });
    } else {
        const trainingDays = days.filter((day) => !isRestWorkoutDay(day));
        if (trainingDays.length < 1) {
            errors.push({
                field: 'workoutDays',
                message: 'At least one training day is required to activate the plan',
            });
        }

        const seenDayNumbers = new Set();

        days.forEach((day, dayIndex) => {
            const isRest = isRestWorkoutDay(day);
            const dayName = typeof day?.name === 'string' ? day.name.trim() : '';

            if (day?.dayNumber == null || !Number.isInteger(day.dayNumber) || day.dayNumber < 1 || day.dayNumber > 7) {
                errors.push({
                    field: `workoutDays.${dayIndex}.dayNumber`,
                    message: 'Day number must be between 1 and 7',
                });
            } else if (seenDayNumbers.has(day.dayNumber)) {
                errors.push({
                    field: `workoutDays.${dayIndex}.dayNumber`,
                    message: 'Day numbers must be unique within a plan',
                });
            } else {
                seenDayNumbers.add(day.dayNumber);
            }

            if (!dayName) {
                errors.push({
                    field: `workoutDays.${dayIndex}.name`,
                    message: 'Day name is required',
                });
            } else if (dayName.length > 120) {
                errors.push({
                    field: `workoutDays.${dayIndex}.name`,
                    message: 'Day name cannot exceed 120 characters',
                });
            }

            const warmups = Array.isArray(day?.warmupActivities) ? day.warmupActivities : [];
            if (warmups.length > MAX_DAY_ACTIVITIES) {
                errors.push({
                    field: `workoutDays.${dayIndex}.warmupActivities`,
                    message: `Warm-up activities cannot exceed ${MAX_DAY_ACTIVITIES} items per day`,
                });
            }
            warmups.forEach((activity, actIndex) => {
                if (!activity?.activityType || !WARMUP_ACTIVITY_TYPES.includes(activity.activityType)) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.warmupActivities.${actIndex}.activityType`,
                        message: 'Valid warm-up activity type is required',
                    });
                }
                if (
                    activity?.durationMinutes == null ||
                    !Number.isInteger(activity.durationMinutes) ||
                    activity.durationMinutes < ACTIVITY_DURATION_MINUTES_MIN ||
                    activity.durationMinutes > ACTIVITY_DURATION_MINUTES_MAX
                ) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.warmupActivities.${actIndex}.durationMinutes`,
                        message: `Warm-up duration must be between ${ACTIVITY_DURATION_MINUTES_MIN} and ${ACTIVITY_DURATION_MINUTES_MAX} minutes`,
                    });
                }
                if (!activity?.intensity || !ACTIVITY_INTENSITIES.includes(activity.intensity)) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.warmupActivities.${actIndex}.intensity`,
                        message: 'Warm-up intensity must be low, moderate, or high',
                    });
                }
            });

            const cardios = Array.isArray(day?.cardioActivities) ? day.cardioActivities : [];
            if (cardios.length > MAX_DAY_ACTIVITIES) {
                errors.push({
                    field: `workoutDays.${dayIndex}.cardioActivities`,
                    message: `Cardio activities cannot exceed ${MAX_DAY_ACTIVITIES} items per day`,
                });
            }
            cardios.forEach((activity, actIndex) => {
                if (!activity?.activityType || !CARDIO_ACTIVITY_TYPES.includes(activity.activityType)) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.activityType`,
                        message: 'Valid cardio activity type is required',
                    });
                }
                if (
                    activity?.durationMinutes == null ||
                    !Number.isInteger(activity.durationMinutes) ||
                    activity.durationMinutes < ACTIVITY_DURATION_MINUTES_MIN ||
                    activity.durationMinutes > ACTIVITY_DURATION_MINUTES_MAX
                ) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.durationMinutes`,
                        message: `Cardio duration must be between ${ACTIVITY_DURATION_MINUTES_MIN} and ${ACTIVITY_DURATION_MINUTES_MAX} minutes`,
                    });
                }
                if (!activity?.intensity || !ACTIVITY_INTENSITIES.includes(activity.intensity)) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.intensity`,
                        message: 'Cardio intensity must be low, moderate, or high',
                    });
                }
                const protocol = activity?.protocol ?? 'continuous';
                if (!CARDIO_PROTOCOLS.includes(protocol)) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.protocol`,
                        message: 'Cardio protocol must be continuous or interval',
                    });
                } else if (protocol === 'interval') {
                    if (
                        activity?.workSeconds == null ||
                        activity?.recoverySeconds == null ||
                        activity?.rounds == null
                    ) {
                        errors.push({
                            field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.protocol`,
                            message: 'Interval cardio requires workSeconds, recoverySeconds, and rounds',
                        });
                    } else {
                        if (
                            !Number.isInteger(activity.workSeconds) ||
                            activity.workSeconds < 1 ||
                            activity.workSeconds > 3600
                        ) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.workSeconds`,
                                message: 'Work seconds must be an integer between 1 and 3600',
                            });
                        }
                        if (
                            !Number.isInteger(activity.recoverySeconds) ||
                            activity.recoverySeconds < 1 ||
                            activity.recoverySeconds > 3600
                        ) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.recoverySeconds`,
                                message: 'Recovery seconds must be an integer between 1 and 3600',
                            });
                        }
                        if (
                            !Number.isInteger(activity.rounds) ||
                            activity.rounds < 1 ||
                            activity.rounds > 100
                        ) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.rounds`,
                                message: 'Rounds must be an integer between 1 and 100',
                            });
                        }
                    }
                } else if (
                    activity?.workSeconds != null ||
                    activity?.recoverySeconds != null ||
                    activity?.rounds != null
                ) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.cardioActivities.${actIndex}.protocol`,
                        message: 'Continuous cardio cannot include workSeconds, recoverySeconds, or rounds',
                    });
                }
            });

            if (isRest) {
                const restExercises = Array.isArray(day?.exercises) ? day.exercises : [];
                if (restExercises.length > 0) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.exercises`,
                        message: 'Rest days cannot contain exercises',
                    });
                }
                return;
            }

            const exercises = Array.isArray(day?.exercises) ? day.exercises : [];
            if (exercises.length < 1) {
                errors.push({
                    field: `workoutDays.${dayIndex}.exercises`,
                    message: 'Each training day must have at least one exercise',
                });
                return;
            }
            if (exercises.length > 50) {
                errors.push({
                    field: `workoutDays.${dayIndex}.exercises`,
                    message: 'Exercises cannot exceed 50 items per day',
                });
            }

            exercises.forEach((exercise, exIndex) => {
                if (!exercise?.exerciseId || !isValidObjectId(String(exercise.exerciseId))) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.exercises.${exIndex}.exerciseId`,
                        message: 'Valid exercise ID is required',
                    });
                }

                if (
                    exercise?.restBetweenSets == null ||
                    typeof exercise.restBetweenSets !== 'number' ||
                    exercise.restBetweenSets < 0
                ) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.exercises.${exIndex}.restBetweenSets`,
                        message: 'Rest between sets must be a non-negative number',
                    });
                }

                const sets = Array.isArray(exercise?.sets) ? exercise.sets : [];
                if (sets.length < 1) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.exercises.${exIndex}.sets`,
                        message: 'Each exercise must have at least one set',
                    });
                } else if (sets.length > 20) {
                    errors.push({
                        field: `workoutDays.${dayIndex}.exercises.${exIndex}.sets`,
                        message: 'Sets cannot exceed 20 items per exercise',
                    });
                } else {
                    sets.forEach((set, setIndex) => {
                        if (set?.reps == null || !Number.isInteger(set.reps) || set.reps < 1) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.exercises.${exIndex}.sets.${setIndex}.reps`,
                                message: 'Each set must specify reps of at least 1',
                            });
                        }
                        if (set?.weight != null && (typeof set.weight !== 'number' || set.weight < 0)) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.exercises.${exIndex}.sets.${setIndex}.weight`,
                                message: 'Weight cannot be negative',
                            });
                        }
                        if (set?.weightUnit && !WEIGHT_UNITS.includes(set.weightUnit)) {
                            errors.push({
                                field: `workoutDays.${dayIndex}.exercises.${exIndex}.sets.${setIndex}.weightUnit`,
                                message: 'Weight unit must be kg or lbs',
                            });
                        }
                    });
                }
            });
        });
    }

    if (errors.length > 0) {
        throw new ApiError(400, 'Workout plan is incomplete for activation', errors);
    }
};

const buildDraftRevisionFilter = (planId, expectedRevision) => {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: 'draftMeta.revision',
                message: 'Valid non-negative draftMeta.revision integer is required',
            },
        ]);
    }

    const filter = { _id: planId, status: 'draft' };

    if (expectedRevision === 0) {
        filter.$or = [
            { 'draftMeta.revision': 0 },
            { 'draftMeta.revision': { $exists: false } },
            { draftMeta: { $exists: false } },
        ];
    } else {
        filter['draftMeta.revision'] = expectedRevision;
    }

    return filter;
};

const resolveDraftWriteConflict = async (planId, session = null) => {
    let query = WorkoutPlan.findById(planId).select('status');
    if (session) {
        query = query.session(session);
    }
    const latest = await query;
    if (!latest) {
        throw new ApiError(404, 'Workout plan not found');
    }
    if (latest.status !== 'draft') {
        throw new ApiError(409, 'Workout plan is no longer a draft', [
            {
                field: 'status',
                message: 'Workout plan is no longer a draft',
                code: WORKOUT_PLAN_ERROR_CODES.NOT_A_DRAFT,
            },
        ]);
    }
    throw new ApiError(409, 'Draft was updated elsewhere; reload the latest draft', [
        {
            field: 'draftMeta.revision',
            message: 'Draft revision mismatch; reload before saving',
            code: WORKOUT_PLAN_ERROR_CODES.DRAFT_REVISION_CONFLICT,
        },
    ]);
};

const resolveFinalizeScheduleDates = (schedule, hasClient) => {
    const hasStart = schedule?.startDate !== undefined && schedule?.startDate !== null;
    const hasEnd = schedule?.endDate !== undefined && schedule?.endDate !== null;

    if (!hasClient) {
        if (hasStart || hasEnd) {
            throw new ApiError(
                400,
                'Schedule dates are only valid when finalizing a client-scoped draft',
                [
                    {
                        field: hasStart ? 'startDate' : 'endDate',
                        message:
                            'Schedule dates are only valid when finalizing a client-scoped draft',
                    },
                ]
            );
        }
        return null;
    }

    const startDate = hasStart ? new Date(schedule.startDate) : new Date();
    const endDate = hasEnd ? new Date(schedule.endDate) : null;

    if (Number.isNaN(startDate.getTime())) {
        throw new ApiError(400, 'Validation failed', [
            { field: 'startDate', message: 'Invalid start date' },
        ]);
    }
    if (endDate && Number.isNaN(endDate.getTime())) {
        throw new ApiError(400, 'Validation failed', [
            { field: 'endDate', message: 'Invalid end date' },
        ]);
    }
    if (endDate && endDate <= startDate) {
        throw new ApiError(400, 'Validation failed', [
            { field: 'endDate', message: 'End date must be after start date' },
        ]);
    }

    return { startDate, endDate };
};

const buildFinalizedCandidateData = async (plainPlan, rawUpdates, trainerId) => {
    const candidate = {
        icon:
            rawUpdates.icon !== undefined
                ? rawUpdates.icon ?? DEFAULT_WORKOUT_PLAN_ICON
                : plainPlan.icon ?? DEFAULT_WORKOUT_PLAN_ICON,
        name: rawUpdates.name !== undefined ? rawUpdates.name ?? '' : plainPlan.name ?? '',
        description:
            rawUpdates.description !== undefined
                ? emptyToNull(rawUpdates.description)
                : plainPlan.description ?? null,
        duration:
            rawUpdates.duration !== undefined ? rawUpdates.duration : plainPlan.duration ?? null,
        daysPerWeek:
            rawUpdates.daysPerWeek !== undefined
                ? rawUpdates.daysPerWeek
                : plainPlan.daysPerWeek ?? null,
        goal: rawUpdates.goal !== undefined ? rawUpdates.goal : plainPlan.goal ?? null,
        level: rawUpdates.level !== undefined ? rawUpdates.level : plainPlan.level ?? null,
        isTemplate:
            rawUpdates.isTemplate !== undefined
                ? rawUpdates.isTemplate
                : Boolean(plainPlan.isTemplate),
        notes:
            rawUpdates.notes !== undefined ? emptyToNull(rawUpdates.notes) : plainPlan.notes ?? null,
        workoutDays:
            rawUpdates.workoutDays !== undefined
                ? rawUpdates.workoutDays
                : plainPlan.workoutDays ?? [],
    };

    assertPlanReadyForFinalization(candidate);

    const processedDays = await processWorkoutDays(candidate.workoutDays, trainerId, {
        existingDays: plainPlan.workoutDays ?? [],
        isDraft: false,
    });

    const validationDoc = new WorkoutPlan({
        trainerId: plainPlan.trainerId ?? trainerId,
        ownership: plainPlan.ownership ?? { type: 'trainer', trainerId },
        templateKey: null,
        icon: candidate.icon,
        name: candidate.name.trim(),
        description: candidate.description,
        duration: candidate.duration,
        daysPerWeek: candidate.daysPerWeek,
        goal: candidate.goal,
        level: candidate.level,
        workoutDays: processedDays,
        isTemplate: candidate.isTemplate,
        status: 'active',
        notes: candidate.notes,
    });
    await validationDoc.validate();

    return {
        icon: validationDoc.icon,
        name: validationDoc.name,
        description: validationDoc.description,
        duration: validationDoc.duration,
        daysPerWeek: validationDoc.daysPerWeek,
        goal: validationDoc.goal,
        level: validationDoc.level,
        workoutDays: validationDoc.workoutDays,
        isTemplate: validationDoc.isTemplate,
        status: 'active',
        notes: validationDoc.notes,
    };
};

/**
 * Shared Draft -> Active finalization flow (used by POST /:id/finalize and PATCH /:id with status='active').
 * For client-scoped Drafts, atomically transitions the plan to active, removes draftMeta,
 * creates an active PlanAssignment, and updates the per-client guard inside one transaction.
 *
 * @param {import('mongoose').Document} plan
 * @param {string} trainerId
 * @param {{ updates?: object|null, expectedRevision?: number, schedule?: { startDate?: Date|string, endDate?: Date|string|null }|null }} [options]
 * @returns {Promise<{ workoutPlan: object, assignment: object|null }>}
 */
const finalizeDraftPlan = async (plan, trainerId, options = {}) => {
    if (plan.status !== 'draft') {
        throw new ApiError(409, `Only draft workout plans can be finalized (current status: ${plan.status})`, [
            {
                field: 'status',
                message: `Only draft workout plans can be finalized (current status: ${plan.status})`,
                code: WORKOUT_PLAN_ERROR_CODES.NOT_A_DRAFT,
            },
        ]);
    }

    const rawUpdates = options.updates ? normalizeWorkoutPlanInput(options.updates) : {};
    const expectedRevision =
        options.expectedRevision !== undefined
            ? options.expectedRevision
            : rawUpdates.draftMeta?.revision;
    const filter = buildDraftRevisionFilter(plan._id, expectedRevision);
    const currentRevision =
        Number.isInteger(plan.draftMeta?.revision) && plan.draftMeta.revision >= 0
            ? plan.draftMeta.revision
            : 0;
    if (currentRevision !== expectedRevision) {
        await resolveDraftWriteConflict(plan._id);
    }

    const hasExplicitClientId =
        rawUpdates.draftMeta &&
        Object.prototype.hasOwnProperty.call(rawUpdates.draftMeta, 'clientId');
    const requestedClientId = hasExplicitClientId
        ? await verifyDraftClientContext(rawUpdates.draftMeta.clientId, trainerId, 'draftMeta.clientId', {
              requireActive: Boolean(rawUpdates.draftMeta.clientId),
          })
        : undefined;
    const initialTargetClientId =
        requestedClientId !== undefined ? requestedClientId : plan.draftMeta?.clientId ?? null;

    if (!initialTargetClientId && !plan.draftMeta?.clientId) {
        resolveFinalizeScheduleDates(options.schedule, false);
        const plainPlan = plan.toObject({ virtuals: false });
        const finalSetFields = await buildFinalizedCandidateData(plainPlan, rawUpdates, trainerId);

        const finalized = await WorkoutPlan.findOneAndUpdate(
            filter,
            {
                $set: finalSetFields,
                $unset: { draftMeta: 1 },
            },
            { returnDocument: 'after' }
        );

        if (!finalized) {
            await resolveDraftWriteConflict(plan._id);
        }

        const exerciseMap = await loadExercisesForPlan(finalized, trainerId);
        return {
            workoutPlan: mapWorkoutPlanToDetail(finalized, exerciseMap),
            assignment: null,
        };
    }

    const txResult = await runInClientPlanTransaction(
        async (session) => {
            const freshPlan = await WorkoutPlan.findById(plan._id).session(session);
            if (!freshPlan) {
                throw new ApiError(404, 'Workout plan not found');
            }
            if (freshPlan.status !== 'draft') {
                throw new ApiError(
                    409,
                    `Only draft workout plans can be finalized (current status: ${freshPlan.status})`,
                    [
                        {
                            field: 'status',
                            message: `Only draft workout plans can be finalized (current status: ${freshPlan.status})`,
                            code: WORKOUT_PLAN_ERROR_CODES.NOT_A_DRAFT,
                        },
                    ]
                );
            }
            if (!canModifyWorkoutPlan(freshPlan, trainerId)) {
                throw new ApiError(404, 'Workout plan not found');
            }

            const oldClientId = freshPlan.draftMeta?.clientId ?? null;
            const targetClientId =
                requestedClientId !== undefined ? requestedClientId : oldClientId;

            const scheduleDates = resolveFinalizeScheduleDates(
                options.schedule,
                Boolean(targetClientId)
            );

            let targetClientDoc = null;
            if (targetClientId) {
                targetClientDoc = await verifyDraftClientDocument(
                    targetClientId,
                    trainerId,
                    'draftMeta.clientId',
                    { requireActive: true, session }
                );
            }

            const clientsToLock = [oldClientId, targetClientId].filter(Boolean);
            const stateMap =
                clientsToLock.length > 0
                    ? await acquireAndVerifyClientGuards(clientsToLock, session, {
                          excludeDraftId: freshPlan._id,
                      })
                    : new Map();

            const freshRevision =
                Number.isInteger(freshPlan.draftMeta?.revision) &&
                freshPlan.draftMeta.revision >= 0
                    ? freshPlan.draftMeta.revision
                    : 0;
            if (freshRevision !== expectedRevision) {
                await resolveDraftWriteConflict(freshPlan._id, session);
            }

            if (targetClientId) {
                const slot = stateMap.get(String(targetClientId));
                if (slot?.activeAssignment || slot?.activeDraft) {
                    throw buildClientHasCurrentPlanError('draftMeta.clientId');
                }
            }

            const plainPlan = freshPlan.toObject({ virtuals: false });
            const finalSetFields = await buildFinalizedCandidateData(
                plainPlan,
                rawUpdates,
                trainerId
            );

            const finalized = await WorkoutPlan.findOneAndUpdate(
                filter,
                {
                    $set: finalSetFields,
                    $unset: { draftMeta: 1 },
                },
                { returnDocument: 'after', session }
            );

            if (!finalized) {
                await resolveDraftWriteConflict(freshPlan._id, session);
            }

            let createdAssignment = null;
            if (targetClientId) {
                const [assignmentDoc] = await PlanAssignment.create(
                    [
                        {
                            trainerId,
                            planId: finalized._id,
                            planVersionId: null,
                            clientId: targetClientId,
                            startDate: scheduleDates.startDate,
                            endDate: scheduleDates.endDate,
                            status: 'active',
                            notes: null,
                        },
                    ],
                    { session }
                );
                createdAssignment = assignmentDoc;

                await setClientGuardState({
                    clientId: targetClientId,
                    trainerId,
                    state: 'active',
                    planId: finalized._id,
                    assignmentId: createdAssignment._id,
                    session,
                });
            }

            if (oldClientId && (!targetClientId || String(oldClientId) !== String(targetClientId))) {
                await syncClientGuardFromSources({ clientId: oldClientId, session });
            }

            return {
                finalized,
                createdAssignment,
                targetClientDoc,
            };
        },
        { duplicateField: 'draftMeta.clientId' }
    );

    const exerciseMap = await loadExercisesForPlan(txResult.finalized, trainerId);
    return {
        workoutPlan: mapWorkoutPlanToDetail(txResult.finalized, exerciseMap),
        assignment: txResult.createdAssignment
            ? mapAssignmentToPublic(txResult.createdAssignment, txResult.targetClientDoc)
            : null,
    };
};

/**
 * @param {object} body
 * @param {string} trainerId
 */
const createWorkoutPlan = async (body, trainerId) => {
    const normalized = normalizeWorkoutPlanInput(body);
    const targetStatus = normalized.status ?? 'active';
    const isDraft = targetStatus === 'draft';

    const workoutDays = normalized.workoutDays
        ? await processWorkoutDays(normalized.workoutDays, trainerId, { isDraft })
        : [];

    const verifiedClientId = isDraft
        ? await verifyDraftClientContext(normalized.draftMeta?.clientId, trainerId, 'draftMeta.clientId', {
              requireActive: Boolean(normalized.draftMeta?.clientId),
          })
        : null;

    const buildPlanPayload = (clientObjectId) => ({
        trainerId,
        ownership: {
            type: 'trainer',
            trainerId,
        },
        templateKey: null,
        icon: normalized.icon ?? DEFAULT_WORKOUT_PLAN_ICON,
        name: normalized.name ?? '',
        description: emptyToNull(normalized.description),
        duration: normalized.duration ?? null,
        daysPerWeek: normalized.daysPerWeek ?? null,
        goal: normalized.goal ?? null,
        level: normalized.level ?? null,
        workoutDays,
        isTemplate: normalized.isTemplate ?? false,
        status: targetStatus,
        notes: emptyToNull(normalized.notes),
        ...(isDraft
            ? {
                  draftMeta: {
                      currentStep: normalized.draftMeta?.currentStep ?? 0,
                      clientId: clientObjectId,
                      revision: 1,
                  },
              }
            : {}),
    });

    let savedPlan;
    if (isDraft && verifiedClientId) {
        savedPlan = await runInClientPlanTransaction(
            async (session) => {
                const liveClientId = await verifyDraftClientContext(
                    verifiedClientId,
                    trainerId,
                    'draftMeta.clientId',
                    { requireActive: true, session }
                );
                const stateMap = await acquireAndVerifyClientGuards([liveClientId], session);
                const slot = stateMap.get(String(liveClientId));

                if (slot?.activeAssignment || slot?.activeDraft) {
                    throw buildClientHasCurrentPlanError('draftMeta.clientId');
                }

                const [created] = await WorkoutPlan.create([buildPlanPayload(liveClientId)], {
                    session,
                });

                await setClientGuardState({
                    clientId: liveClientId,
                    trainerId,
                    state: 'draft',
                    planId: created._id,
                    assignmentId: null,
                    session,
                });

                return created;
            },
            { duplicateField: 'draftMeta.clientId' }
        );
    } else {
        const plan = new WorkoutPlan(buildPlanPayload(null));
        savedPlan = await plan.save();
    }

    const exerciseMap = await loadExercisesForPlan(savedPlan, trainerId);
    return mapWorkoutPlanToDetail(savedPlan, exerciseMap);
};

/**
 * @param {import('mongoose').Document} plan
 * @param {object} validatedBody
 * @param {string} trainerId
 */
const updateDraftWorkoutPlan = async (plan, validatedBody, trainerId) => {
    const normalized = normalizeWorkoutPlanInput(validatedBody);

    if (normalized.status === 'archived') {
        throw new ApiError(
            409,
            'Draft workout plans cannot be archived; discard or finalize the draft instead'
        );
    }

    const expectedRevision = normalized.draftMeta?.revision;

    if (normalized.status === 'active') {
        return finalizeDraftPlan(plan, trainerId, {
            updates: normalized,
            expectedRevision,
            schedule: {
                startDate: normalized.startDate,
                endDate: normalized.endDate,
            },
        });
    }

    const filter = buildDraftRevisionFilter(plan._id, expectedRevision);
    const currentRevision =
        Number.isInteger(plan.draftMeta?.revision) && plan.draftMeta.revision >= 0
            ? plan.draftMeta.revision
            : 0;
    if (currentRevision !== expectedRevision) {
        await resolveDraftWriteConflict(plan._id);
    }

    const plainPlan = plan.toObject({ virtuals: false });
    const planFieldsToSet = {};
    const draftMetaFieldsToSet = {};

    if (normalized.name !== undefined) planFieldsToSet.name = normalized.name ?? '';
    if (normalized.icon !== undefined) {
        planFieldsToSet.icon = normalized.icon ?? DEFAULT_WORKOUT_PLAN_ICON;
    }
    if (normalized.description !== undefined) {
        planFieldsToSet.description = emptyToNull(normalized.description);
    }
    if (normalized.duration !== undefined) planFieldsToSet.duration = normalized.duration;
    if (normalized.daysPerWeek !== undefined) planFieldsToSet.daysPerWeek = normalized.daysPerWeek;
    if (normalized.goal !== undefined) planFieldsToSet.goal = normalized.goal;
    if (normalized.level !== undefined) planFieldsToSet.level = normalized.level;
    if (normalized.isTemplate !== undefined) planFieldsToSet.isTemplate = normalized.isTemplate;
    if (normalized.notes !== undefined) planFieldsToSet.notes = emptyToNull(normalized.notes);

    if (normalized.draftMeta?.currentStep !== undefined) {
        draftMetaFieldsToSet['draftMeta.currentStep'] = normalized.draftMeta.currentStep;
    } else if (!plainPlan.draftMeta || plainPlan.draftMeta.currentStep === undefined) {
        draftMetaFieldsToSet['draftMeta.currentStep'] = 0;
    }

    const hasClientIdProp =
        normalized.draftMeta &&
        Object.prototype.hasOwnProperty.call(normalized.draftMeta, 'clientId');
    let verifiedTargetClientId;
    if (hasClientIdProp) {
        verifiedTargetClientId = await verifyDraftClientContext(
            normalized.draftMeta.clientId,
            trainerId,
            'draftMeta.clientId',
            { requireActive: Boolean(normalized.draftMeta.clientId) }
        );
        draftMetaFieldsToSet['draftMeta.clientId'] = verifiedTargetClientId;
    }

    if (normalized.workoutDays !== undefined) {
        planFieldsToSet.workoutDays = await processWorkoutDays(
            normalized.workoutDays,
            trainerId,
            {
                existingDays: plainPlan.workoutDays ?? [],
                isDraft: true,
            }
        );
    }

    const existingClientId = plainPlan.draftMeta?.clientId
        ? String(plainPlan.draftMeta.clientId)
        : null;
    const requestedClientId = hasClientIdProp
        ? verifiedTargetClientId
            ? String(verifiedTargetClientId)
            : null
        : existingClientId;
    const isReassignment = hasClientIdProp && requestedClientId !== existingClientId;

    const validateDraftCandidate = async (basePlain) => {
        const candidateDoc = new WorkoutPlan({
            ...basePlain,
            ...planFieldsToSet,
            status: 'draft',
            draftMeta: {
                currentStep:
                    draftMetaFieldsToSet['draftMeta.currentStep'] ??
                    basePlain.draftMeta?.currentStep ??
                    0,
                clientId:
                    'draftMeta.clientId' in draftMetaFieldsToSet
                        ? draftMetaFieldsToSet['draftMeta.clientId']
                        : basePlain.draftMeta?.clientId ?? null,
                revision: basePlain.draftMeta?.revision ?? 0,
            },
        });
        await candidateDoc.validate();
    };

    let updated;
    if (!isReassignment) {
        await validateDraftCandidate(plainPlan);
        updated = await WorkoutPlan.findOneAndUpdate(
            filter,
            {
                $set: {
                    ...planFieldsToSet,
                    ...draftMetaFieldsToSet,
                },
                $inc: { 'draftMeta.revision': 1 },
            },
            { returnDocument: 'after' }
        );

        if (!updated) {
            await resolveDraftWriteConflict(plan._id);
        }
    } else {
        updated = await runInClientPlanTransaction(
            async (session) => {
                const freshPlan = await WorkoutPlan.findById(plan._id).session(session);
                if (!freshPlan) {
                    throw new ApiError(404, 'Workout plan not found');
                }
                if (freshPlan.status !== 'draft') {
                    await resolveDraftWriteConflict(freshPlan._id, session);
                }

                if (verifiedTargetClientId) {
                    await verifyDraftClientContext(
                        verifiedTargetClientId,
                        trainerId,
                        'draftMeta.clientId',
                        { requireActive: true, session }
                    );
                }

                const liveOldClientId = freshPlan.draftMeta?.clientId ?? null;
                const lockTargets = [liveOldClientId, verifiedTargetClientId].filter(Boolean);
                const stateMap =
                    lockTargets.length > 0
                        ? await acquireAndVerifyClientGuards(lockTargets, session, {
                              excludeDraftId: freshPlan._id,
                          })
                        : new Map();

                const freshRevision =
                    Number.isInteger(freshPlan.draftMeta?.revision) &&
                    freshPlan.draftMeta.revision >= 0
                        ? freshPlan.draftMeta.revision
                        : 0;
                if (freshRevision !== expectedRevision) {
                    await resolveDraftWriteConflict(freshPlan._id, session);
                }

                if (verifiedTargetClientId) {
                    const targetSlot = stateMap.get(String(verifiedTargetClientId));
                    if (targetSlot?.activeAssignment || targetSlot?.activeDraft) {
                        throw buildClientHasCurrentPlanError('draftMeta.clientId');
                    }
                }

                await validateDraftCandidate(freshPlan.toObject({ virtuals: false }));

                const txUpdated = await WorkoutPlan.findOneAndUpdate(
                    filter,
                    {
                        $set: {
                            ...planFieldsToSet,
                            ...draftMetaFieldsToSet,
                        },
                        $inc: { 'draftMeta.revision': 1 },
                    },
                    { returnDocument: 'after', session }
                );

                if (!txUpdated) {
                    await resolveDraftWriteConflict(freshPlan._id, session);
                }

                if (
                    liveOldClientId &&
                    (!verifiedTargetClientId ||
                        String(liveOldClientId) !== String(verifiedTargetClientId))
                ) {
                    await syncClientGuardFromSources({
                        clientId: liveOldClientId,
                        session,
                    });
                }

                if (verifiedTargetClientId) {
                    await setClientGuardState({
                        clientId: verifiedTargetClientId,
                        trainerId,
                        state: 'draft',
                        planId: txUpdated._id,
                        assignmentId: null,
                        session,
                    });
                }

                return txUpdated;
            },
            { duplicateField: 'draftMeta.clientId' }
        );
    }

    const exerciseMap = await loadExercisesForPlan(updated, trainerId);
    return mapWorkoutPlanToDetail(updated, exerciseMap);
};

/**
 * @param {string} planId
 * @param {object} body
 * @param {string} trainerId
 */
const updateWorkoutPlan = async (planId, body, trainerId) => {
    const plan = await loadModifiablePlan(planId, trainerId);

    if (plan.status === 'draft') {
        const validated = validateBodyWithSchema(validateUpdateDraftWorkoutPlan, body);
        return updateDraftWorkoutPlan(plan, validated, trainerId);
    }

    const validated = validateBodyWithSchema(validateUpdateWorkoutPlan, body);
    const normalized = normalizeWorkoutPlanInput(validated);

    if (normalized.name !== undefined) plan.name = normalized.name;
    if (normalized.icon !== undefined) {
        plan.icon = normalized.icon ?? DEFAULT_WORKOUT_PLAN_ICON;
    }
    if (normalized.description !== undefined) {
        plan.description = emptyToNull(normalized.description);
    }
    if (normalized.duration !== undefined) plan.duration = normalized.duration;
    if (normalized.daysPerWeek !== undefined) plan.daysPerWeek = normalized.daysPerWeek;
    if (normalized.goal !== undefined) plan.goal = normalized.goal;
    if (normalized.level !== undefined) plan.level = normalized.level;
    if (normalized.isTemplate !== undefined) plan.isTemplate = normalized.isTemplate;
    if (normalized.status !== undefined) plan.status = normalized.status;
    if (normalized.notes !== undefined) plan.notes = emptyToNull(normalized.notes);

    if (normalized.workoutDays !== undefined) {
        plan.workoutDays = await processWorkoutDays(normalized.workoutDays, trainerId, {
            existingDays: plan.workoutDays ?? [],
        });
        plan.markModified('workoutDays');
    }

    await plan.save();

    const exerciseMap = await loadExercisesForPlan(plan, trainerId);
    return mapWorkoutPlanToDetail(plan, exerciseMap);
};

/**
 * Explicitly finalize a persisted Draft into an active WorkoutPlan.
 *
 * @param {string} planId
 * @param {object} body
 * @param {string} trainerId
 */
const finalizeWorkoutPlan = async (planId, body, trainerId) => {
    const plan = await loadModifiablePlan(planId, trainerId);
    if (plan.status !== 'draft') {
        throw new ApiError(
            409,
            `Only draft workout plans can be finalized (current status: ${plan.status})`,
            [
                {
                    field: 'status',
                    message: `Only draft workout plans can be finalized (current status: ${plan.status})`,
                    code: WORKOUT_PLAN_ERROR_CODES.NOT_A_DRAFT,
                },
            ]
        );
    }

    const validated = validateBodyWithSchema(validateFinalizeWorkoutPlan, body ?? {});
    return finalizeDraftPlan(plan, trainerId, {
        expectedRevision: validated.draftMeta.revision,
        schedule: {
            startDate: validated.startDate,
            endDate: validated.endDate,
        },
    });
};

/**
 * Discard (permanently delete) a trainer-owned Draft when unreferenced and revision matches,
 * or archive an active/archived WorkoutPlan.
 *
 * @param {string} planId
 * @param {string} trainerId
 * @param {object} [body]
 * @returns {Promise<{ workoutPlan: object, deleted: boolean }>}
 */
const checkWorkoutPlanReferences = async (
    planId,
    session = null,
    message = 'Cannot permanently delete a draft workout plan with existing assignments, sessions, or versions'
) => {
    const exists = (model, f) => (session ? model.exists(f).session(session) : model.exists(f));
    let hasAssignment;
    let hasSession;
    let hasSetLog;
    let hasVersion;

    if (session) {
        hasAssignment = await exists(PlanAssignment, { planId });
        hasSession = await exists(WorkoutSession, { planId });
        hasSetLog = await exists(WorkoutSetLog, { planId });
        hasVersion = await exists(WorkoutPlanVersion, { planId });
    } else {
        [hasAssignment, hasSession, hasSetLog, hasVersion] = await Promise.all([
            exists(PlanAssignment, { planId }),
            exists(WorkoutSession, { planId }),
            exists(WorkoutSetLog, { planId }),
            exists(WorkoutPlanVersion, { planId }),
        ]);
    }

    if (hasAssignment || hasSession || hasSetLog || hasVersion) {
        throw new ApiError(409, message, [
            {
                field: 'planId',
                message,
                code: WORKOUT_PLAN_ERROR_CODES.DRAFT_HAS_REFERENCES,
            },
        ]);
    }
};

const deleteOrArchiveWorkoutPlan = async (planId, trainerId, body = {}) => {
    const plan = await loadModifiablePlan(planId, trainerId);

    if (plan.status === 'draft') {
        const validated = validateBodyWithSchema(validateDeleteDraftWorkoutPlan, body ?? {});
        const expectedRevision = validated.draftMeta.revision;
        const filter = buildDraftRevisionFilter(plan._id, expectedRevision);
        const currentRevision =
            Number.isInteger(plan.draftMeta?.revision) && plan.draftMeta.revision >= 0
                ? plan.draftMeta.revision
                : 0;

        if (currentRevision !== expectedRevision) {
            await resolveDraftWriteConflict(plan._id);
        }

        if (!plan.draftMeta?.clientId) {
            await checkWorkoutPlanReferences(plan._id);
            const mapped = mapWorkoutPlanToDetail(plan, await loadExercisesForPlan(plan, trainerId));
            const deleted = await WorkoutPlan.findOneAndDelete({
                ...filter,
                $or: [{ 'draftMeta.clientId': null }, { 'draftMeta.clientId': { $exists: false } }, { draftMeta: { $exists: false } }],
            });

            if (!deleted) {
                await resolveDraftWriteConflict(plan._id);
            }

            return { workoutPlan: mapped, deleted: true };
        }

        const deletedPlan = await runInClientPlanTransaction(async (session) => {
            const freshPlan = await WorkoutPlan.findById(plan._id).session(session);
            if (!freshPlan) {
                throw new ApiError(404, 'Workout plan not found');
            }
            if (freshPlan.status !== 'draft') {
                await resolveDraftWriteConflict(freshPlan._id, session);
            }

            const clientId = freshPlan.draftMeta?.clientId ?? null;
            if (clientId) {
                await acquireAndVerifyClientGuards([clientId], session);
            }

            const freshRev =
                Number.isInteger(freshPlan.draftMeta?.revision) &&
                freshPlan.draftMeta.revision >= 0
                    ? freshPlan.draftMeta.revision
                    : 0;
            if (freshRev !== expectedRevision) {
                await resolveDraftWriteConflict(freshPlan._id, session);
            }

            await checkWorkoutPlanReferences(freshPlan._id, session);

            const deleted = await WorkoutPlan.findOneAndDelete(filter, { session });
            if (!deleted) {
                await resolveDraftWriteConflict(freshPlan._id, session);
            }

            if (clientId) {
                await syncClientGuardFromSources({ clientId, session });
            }

            return freshPlan;
        });

        const mapped = mapWorkoutPlanToDetail(
            deletedPlan,
            await loadExercisesForPlan(deletedPlan, trainerId)
        );
        return { workoutPlan: mapped, deleted: true };
    }

    validateBodyWithSchema(validateDeleteActiveWorkoutPlan, body ?? {});
    plan.status = 'archived';
    await plan.save();
    return {
        workoutPlan: mapWorkoutPlanToDetail(plan, await loadExercisesForPlan(plan, trainerId)),
        deleted: false,
    };
};

/**
 * @param {string} planId
 * @param {string} trainerId
 * @param {object} [body]
 */
const archiveWorkoutPlan = async (planId, trainerId, body = {}) => {
    const { workoutPlan } = await deleteOrArchiveWorkoutPlan(planId, trainerId, body);
    return workoutPlan;
};

/**
 * Clone an active plan into a new trainer-owned plan.
 *
 * @param {string} sourcePlanId
 * @param {string} trainerId
 * @param {{ name?: string }} payload
 */
const cloneWorkoutPlan = async (sourcePlanId, trainerId, payload = {}) => {
    if (!isValidObjectId(sourcePlanId)) {
        throw new ApiError(400, 'Invalid workout plan ID');
    }

    const source = await WorkoutPlan.findById(sourcePlanId);

    if (!source || !canReadWorkoutPlan(source, trainerId)) {
        throw new ApiError(404, 'Workout plan not found');
    }

    if (source.status !== 'active') {
        throw new ApiError(400, 'Only active plans can be cloned');
    }

    if (!canCloneWorkoutPlan(source, trainerId)) {
        throw new ApiError(404, 'Workout plan not found');
    }

    let name = payload.name?.trim();
    if (!name) {
        name = await generateCloneName(source.name, async (candidate) => {
            const existing = await WorkoutPlan.exists({
                name: candidate,
                $or: [
                    { 'ownership.type': 'trainer', 'ownership.trainerId': trainerId },
                    { ownership: { $exists: false }, trainerId },
                ],
            });
            return Boolean(existing);
        });
    }

    const plan = new WorkoutPlan({
        trainerId,
        ownership: {
            type: 'trainer',
            trainerId,
        },
        templateKey: null,
        icon: source.icon ?? DEFAULT_WORKOUT_PLAN_ICON,
        name,
        description: source.description ?? null,
        duration: source.duration,
        daysPerWeek: source.daysPerWeek,
        goal: source.goal,
        level: source.level,
        workoutDays: deepCloneWorkoutDays(source.workoutDays ?? []),
        isTemplate: false,
        status: 'active',
        notes: source.notes ?? null,
    });

    await plan.save();

    const exerciseMap = await loadExercisesForPlan(plan, trainerId);
    return mapWorkoutPlanToDetail(plan, exerciseMap);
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
    if (session) {
        query = query.session(session);
    }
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
                code: WORKOUT_PLAN_ERROR_CODES.CLIENT_DEACTIVATED,
            },
        ]);
    }

    return client;
};

/**
 * @param {string|null|undefined} planVersionId
 * @param {string} planId
 * @param {string} trainerId
 */
const validatePlanVersionReference = async (planVersionId, planId, trainerId) => {
    if (!planVersionId) {
        return null;
    }

    if (!isValidObjectId(planVersionId)) {
        throw new ApiError(400, 'Invalid plan version ID', [
            { field: 'planVersionId', message: 'Must be a valid ObjectId' },
        ]);
    }

    const version = await WorkoutPlanVersion.findOne({
        _id: planVersionId,
        planId,
        trainerId,
    });

    if (!version) {
        throw new ApiError(400, 'Plan version not found', [
            { field: 'planVersionId', message: 'Version does not belong to this plan' },
        ]);
    }

    return version;
};

/**
 * @param {string} planId
 * @param {object} body
 * @param {string} trainerId
 */
const createAssignments = async (planId, body, trainerId) => {
    await loadAssignablePlan(planId, trainerId);

    await validatePlanVersionReference(body.planVersionId, planId, trainerId);

    for (const clientId of body.clientIds) {
        await verifyTrainerClient(clientId, trainerId);
    }

    return runInClientPlanTransaction(
        async (session) => {
            const livePlan = await WorkoutPlan.findById(planId).session(session);
            if (
                !livePlan ||
                isSystemWorkoutPlan(livePlan) ||
                !canModifyWorkoutPlan(livePlan, trainerId) ||
                livePlan.status !== 'active'
            ) {
                throw new ApiError(409, 'Workout plan is no longer assignable');
            }

            const stateMap = await acquireAndVerifyClientGuards(body.clientIds, session);

            const clients = [];
            for (const clientId of body.clientIds) {
                clients.push(await verifyTrainerClient(clientId, trainerId, session));
            }

            const samePlanConflictIds = [];
            const activeAssignmentConflictIds = [];
            const draftsToReplace = [];

            for (const clientId of body.clientIds) {
                const slot = stateMap.get(String(clientId));
                if (slot?.activeAssignment) {
                    if (String(slot.activeAssignment.planId) === String(planId)) {
                        samePlanConflictIds.push(clientId);
                    } else {
                        activeAssignmentConflictIds.push(clientId);
                    }
                    continue;
                }

                if (slot?.activeDraft) {
                    if (
                        isSystemWorkoutPlan(slot.activeDraft) ||
                        !canModifyWorkoutPlan(slot.activeDraft, trainerId)
                    ) {
                        throw buildClientHasCurrentPlanError(
                            'clientIds',
                            `Client(s) have a conflicting draft workout plan that cannot be replaced: ${clientId}`
                        );
                    }

                    await checkWorkoutPlanReferences(
                        slot.activeDraft._id,
                        session,
                        `Cannot replace existing client draft for client ${clientId} because it has existing assignments, sessions, or versions`
                    );

                    draftsToReplace.push({ clientId, draft: slot.activeDraft });
                }
            }

            if (samePlanConflictIds.length > 0 && activeAssignmentConflictIds.length === 0) {
                throw new ApiError(
                    409,
                    'Active assignment already exists for one or more clients',
                    [
                        {
                            field: 'clientIds',
                            message: `Active assignment already exists for client(s): ${samePlanConflictIds.join(', ')}`,
                            code: WORKOUT_PLAN_ERROR_CODES.CLIENT_HAS_CURRENT_PLAN,
                        },
                    ]
                );
            }

            if (samePlanConflictIds.length > 0 || activeAssignmentConflictIds.length > 0) {
                const allConflicts = [...samePlanConflictIds, ...activeAssignmentConflictIds];
                throw buildClientHasCurrentPlanError(
                    'clientIds',
                    `Client(s) already have a current workout plan: ${allConflicts.join(', ')}`
                );
            }

            for (const { clientId, draft } of draftsToReplace) {
                const deleted = await WorkoutPlan.deleteOne(
                    {
                        _id: draft._id,
                        status: 'draft',
                        'draftMeta.clientId': resolveObjectId(clientId),
                    },
                    { session }
                );
                if (deleted.deletedCount !== 1) {
                    throw buildClientHasCurrentPlanError('clientIds');
                }
            }

            const assignments = [];
            for (let index = 0; index < body.clientIds.length; index += 1) {
                const clientId = body.clientIds[index];
                const client = clients[index];

                const [assignment] = await PlanAssignment.create(
                    [
                        {
                            trainerId,
                            planId,
                            planVersionId: body.planVersionId || null,
                            clientId,
                            startDate: body.startDate,
                            endDate: body.endDate || null,
                            status: 'active',
                            notes: emptyToNull(body.notes),
                        },
                    ],
                    { session }
                );

                await setClientGuardState({
                    clientId,
                    trainerId,
                    state: 'active',
                    planId,
                    assignmentId: assignment._id,
                    session,
                });

                assignments.push(mapAssignmentToPublic(assignment, client));
            }

            return assignments;
        },
        { duplicateField: 'clientIds' }
    );
};

/**
 * @param {string} planId
 * @param {string} trainerId
 */
const getAssignments = async (planId, trainerId) => {
    await loadOwnedTrainerPlan(planId, trainerId);

    const assignments = await PlanAssignment.find({ planId, trainerId })
        .sort({ startDate: -1 })
        .populate('clientId');

    return assignments.map((assignment) => {
        const client = assignment.clientId;
        const visible =
            client?.role === 'client' && isClientOwnedByTrainer(client, trainerId);
        return mapAssignmentToPublic(assignment, visible ? client : null);
    });
};

/**
 * Resolve the WorkoutPlan (or later: pinned version) for an assignment.
 * Currently always loads the live plan by planId — planVersionId is ignored until
 * version create/list APIs exist.
 *
 * @param {import('mongoose').Document} assignment
 * @returns {Promise<import('mongoose').Document|null>}
 */
const resolveAssignedPlan = async (assignment) => {
    // Future: if (assignment.planVersionId) { return WorkoutPlanVersion.findById(...) mapped to plan shape }
    const planId = assignment.planId;
    if (!planId || !isValidObjectId(String(planId))) {
        return null;
    }
    return WorkoutPlan.findById(planId);
};

/**
 * Active assignments for a client, newest first (startDate, then createdAt).
 * Shared by player `/me` and trainer Client Details so both surfaces agree.
 *
 * @param {object} filter
 * @returns {Promise<import('mongoose').Document[]>}
 */
const findNewestActiveAssignments = (filter) =>
    PlanAssignment.find({ ...filter, status: 'active' }).sort({
        startDate: -1,
        createdAt: -1,
    });

/** Fields required by mapTrainerClientWorkoutAssignment (list + Client Details summary). */
const TRAINER_CLIENT_WORKOUT_PLAN_SUMMARY_SELECT =
    'name description goal level status';

/**
 * Trainer-facing assignment DTO when the linked plan is visible (not missing/draft).
 * Matches Client Details behavior; archived plans remain visible while active.
 *
 * @returns {object|null}
 */
const mapTrainerClientWorkoutAssignmentIfVisible = (assignment, plan) => {
    if (!plan || plan.status === 'draft') {
        return null;
    }
    return mapTrainerClientWorkoutAssignment(assignment, plan);
};

/**
 * Trainer Client Details ownership: same 400/404/403 conventions as client CRUD.
 * Kept local so workout does not import nutrition modules.
 *
 * @param {string} clientId
 * @param {string} trainerId
 */
const assertTrainerAccessibleClient = async (clientId, trainerId) => {
    if (!isValidObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }

    const client = await User.findOne({
        _id: clientId,
        role: 'client',
    });

    if (!client) {
        throw new ApiError(404, 'Client not found');
    }

    assertClientOwnedByTrainer(client, trainerId);

    return client;
};

/**
 * Player `/me/workout-plan`: active assignment owned by the authenticated client,
 * with live plan executable content.
 *
 * Multiple actives (allowed across different plans today): pick newest by
 * startDate desc, then createdAt desc. Does not change uniqueness indexes.
 *
 * @param {string} clientId — must be req.user.id (never client-supplied)
 * @returns {Promise<object|null>}
 */
const getMyActiveAssignment = async (clientId) => {
    if (!isValidObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }

    const assignments = await findNewestActiveAssignments({ clientId });

    if (assignments.length === 0) {
        return null;
    }

    if (assignments.length > 1) {
        console.warn(
            `[workout-plan] Client ${clientId} has ${assignments.length} active workout assignments; returning newest by startDate/createdAt (${assignments[0]._id}).`
        );
    }

    const assignment = assignments[0];
    const plan = await resolveAssignedPlan(assignment);

    if (!plan) {
        throw new ApiError(404, 'Assigned workout plan not found');
    }

    // Draft plans cannot be newly assigned; archived plans may still have active
    // assignments (assignments survive archive). Player may continue the program.
    if (plan.status === 'draft') {
        throw new ApiError(404, 'Assigned workout plan not found');
    }

    const viewerId =
        assignment.trainerId != null ? String(assignment.trainerId) : clientId;
    const exerciseMap = await loadExercisesForPlan(plan, viewerId);
    const planDetail = mapWorkoutPlanToDetail(plan, exerciseMap);

    return mapPlayerWorkoutAssignment(assignment, planDetail);
};

/**
 * Shared active assignment + visible plan load for trainer Client Details surfaces.
 * Newest-active ordering; draft/missing plans are not visible; archived remain visible.
 *
 * @param {string} clientId
 * @param {string} trainerId
 * @returns {Promise<{ assignment: import('mongoose').Document, plan: import('mongoose').Document }|null>}
 */
const loadVisibleClientActiveAssignment = async (clientId, trainerId) => {
    await assertTrainerAccessibleClient(clientId, trainerId);

    const assignments = await findNewestActiveAssignments({
        clientId,
        trainerId,
    });

    if (assignments.length === 0) {
        return null;
    }

    if (assignments.length > 1) {
        console.warn(
            `[workout-plan] Trainer ${trainerId} client ${clientId} has ${assignments.length} active workout assignments; returning newest by startDate/createdAt (${assignments[0]._id}).`
        );
    }

    const assignment = assignments[0];
    const plan = await resolveAssignedPlan(assignment);

    if (!plan || plan.status === 'draft') {
        console.warn(
            `[workout-plan] Active assignment ${assignment._id} references missing/draft plan; returning null for Client Details.`
        );
        return null;
    }

    return { assignment, plan };
};

/**
 * Trainer Client Details → Workout tab: active assignment for an owned client.
 * Summary DTO only (no workoutDays). Same multi-active ordering as `/me/workout-plan`.
 *
 * @param {string} clientId
 * @param {string} trainerId — req.user.id
 * @returns {Promise<object|null>}
 */
const getClientActiveAssignment = async (clientId, trainerId) => {
    const loaded = await loadVisibleClientActiveAssignment(clientId, trainerId);
    if (!loaded) {
        return null;
    }

    // Archived plans remain visible in Client Details while the assignment is active
    // (consistent with player endpoint and "assignments survive archive").
    return mapTrainerClientWorkoutAssignment(loaded.assignment, loaded.plan);
};

/**
 * Allowlisted workout summary for GET /clients/:id (no progress / plan tree).
 *
 * @param {string} clientId
 * @param {string} trainerId
 * @returns {Promise<object|null>}
 */
const getClientDetailsWorkoutPlanSummary = async (clientId, trainerId) => {
    const loaded = await loadVisibleClientActiveAssignment(clientId, trainerId);
    if (!loaded) {
        return null;
    }

    return mapClientDetailsWorkoutPlanSummary(loaded.assignment, loaded.plan);
};

/**
 * Trainer client list: current workout assignment per client, same product rules as
 * GET /clients/:id/workout-plan-assignment (newest active by startDate/createdAt;
 * skip missing/draft plans; archived plans remain visible).
 *
 * Two queries for the page of ids (assignments + plans) — not one query per client.
 *
 * @param {string} trainerId
 * @param {Array<string|{toString(): string}>} clientIds
 * @returns {Promise<Map<string, object>>}
 */
const getActiveAssignmentsForClients = async (trainerId, clientIds) => {
    const result = new Map();
    const ids = [
        ...new Set(
            (Array.isArray(clientIds) ? clientIds : [])
                .map((id) => String(id ?? ''))
                .filter((id) => isValidObjectId(id))
        ),
    ];

    if (!isValidObjectId(String(trainerId)) || ids.length === 0) {
        return result;
    }

    const assignments = await findNewestActiveAssignments({
        trainerId,
        clientId: { $in: ids },
    });

    const newestByClient = new Map();
    for (const assignment of assignments) {
        const clientId = String(assignment.clientId);
        if (!newestByClient.has(clientId)) {
            newestByClient.set(clientId, assignment);
        }
    }

    const planIds = [
        ...new Set(
            [...newestByClient.values()]
                .map((assignment) => String(assignment.planId ?? ''))
                .filter((id) => isValidObjectId(id))
        ),
    ];

    const plans =
        planIds.length > 0
            ? await WorkoutPlan.find({ _id: { $in: planIds } }).select(
                  TRAINER_CLIENT_WORKOUT_PLAN_SUMMARY_SELECT
              )
            : [];
    const planById = new Map(plans.map((plan) => [String(plan._id), plan]));

    for (const [clientId, assignment] of newestByClient) {
        const plan = planById.get(String(assignment.planId));
        const mapped = mapTrainerClientWorkoutAssignmentIfVisible(assignment, plan);
        if (mapped) {
            result.set(clientId, mapped);
        }
    }

    return result;
};

/**
 * "Remove from Client" — cancel an active workout assignment.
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

    const cancelled = await runInClientPlanTransaction(async (session) => {
        const initialAssignment = await PlanAssignment.findOne({
            _id: assignmentId,
            planId,
            trainerId,
        }).session(session);

        if (!initialAssignment) {
            throw new ApiError(404, 'Workout plan assignment not found');
        }

        await acquireAndVerifyClientGuards([initialAssignment.clientId], session);

        const assignment = await PlanAssignment.findOne({
            _id: assignmentId,
            planId,
            trainerId,
        }).session(session);

        if (!assignment) {
            throw new ApiError(404, 'Workout plan assignment not found');
        }

        if (!CANCELLABLE_ASSIGNMENT_STATUSES.includes(assignment.status)) {
            throw new ApiError(
                409,
                `Only active assignments can be cancelled (current status: ${assignment.status})`
            );
        }

        assignment.status = 'cancelled';
        await assignment.save({ session });

        await syncClientGuardFromSources({
            clientId: assignment.clientId,
            session,
        });

        return assignment;
    });

    await cancelled.populate({ path: 'planId', select: 'name' });

    return mapAssignmentToPublic(cancelled);
};

export default {
    getWorkoutPlans,
    getWorkoutPlanSummary,
    getWorkoutPlanById,
    createWorkoutPlan,
    updateWorkoutPlan,
    finalizeWorkoutPlan,
    deleteOrArchiveWorkoutPlan,
    archiveWorkoutPlan,
    cloneWorkoutPlan,
    createAssignments,
    getAssignments,
    getMyActiveAssignment,
    getClientActiveAssignment,
    getClientDetailsWorkoutPlanSummary,
    getActiveAssignmentsForClients,
    cancelAssignment,
};
