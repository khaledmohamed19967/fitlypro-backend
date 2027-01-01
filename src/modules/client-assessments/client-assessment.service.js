import mongoose from 'mongoose';
import ClientAssessment from './client-assessment.model.js';
import {
    buildClientAssessmentAnswerSet,
    mapClientAssessmentToPublic,
    mergeClientAssessmentAnswers,
} from './client-assessment.mapper.js';
import {
    CLIENT_ASSESSMENT_INITIAL_REVISION,
    CLIENT_ASSESSMENT_STALE_REVISION,
} from './client-assessment.constants.js';
import {
    assertClientActiveForNewActivity,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    assessmentAllergiesRequireSync,
    assessmentInjuriesRequireSync,
    resolveAssessmentAllergyProfileUpdate,
    resolveAssessmentInjuryProfileUpdate,
    restoreClientProfileHealth,
    snapshotClientProfileHealth,
    syncClientProfileFromCompletedAssessment,
} from './client-assessment.profile-sync.js';

const isValidAssessmentObjectId = (assessmentId) =>
    mongoose.Types.ObjectId.isValid(assessmentId) &&
    new mongoose.Types.ObjectId(assessmentId).toString() === String(assessmentId);

/**
 * List a client's assessment history, newest update first.
 *
 * @param {string} clientId
 * @param {string} trainerId
 */
const listClientAssessments = async (clientId, trainerId) => {
    await loadClientForCoachMutation(clientId, trainerId);

    const rows = await ClientAssessment.find({ clientId })
        .sort({ updatedAt: -1 })
        .lean();

    return rows.map((row) => mapClientAssessmentToPublic(row)).filter(Boolean);
};

/**
 * Read one assessment that belongs to the requested client.
 *
 * @param {string} clientId
 * @param {string} assessmentId
 * @param {string} trainerId
 */
const getClientAssessmentById = async (clientId, assessmentId, trainerId) => {
    await loadClientForCoachMutation(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const assessment = await ClientAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!assessment) {
        throw new ApiError(404, 'Assessment not found');
    }

    return mapClientAssessmentToPublic(assessment);
};

const loadActiveOwnedClient = async (clientId, trainerId) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);
    assertClientActiveForNewActivity(client);
    return client;
};

const currentAssessmentRevision = (assessment) =>
    Number.isInteger(assessment?.revision) && assessment.revision >= 1
        ? assessment.revision
        : CLIENT_ASSESSMENT_INITIAL_REVISION;

const draftRevisionFilter = (expectedRevision) =>
    expectedRevision === CLIENT_ASSESSMENT_INITIAL_REVISION
        ? {
              $or: [{ revision: CLIENT_ASSESSMENT_INITIAL_REVISION }, { revision: { $exists: false } }],
          }
        : { revision: expectedRevision };

const staleRevisionError = () =>
    new ApiError(409, 'Assessment revision is stale; reload before saving', [
        {
            field: 'revision',
            message: 'Submitted revision does not match the current assessment revision',
            code: CLIENT_ASSESSMENT_STALE_REVISION,
        },
    ]);

const isDuplicateKeyError = (error) =>
    error?.code === 11000 || error?.cause?.code === 11000;

const findAssessmentByIdempotencyKey = (clientId, trainerId, idempotencyKey) =>
    ClientAssessment.findOne({
        clientId,
        trainerId,
        idempotencyKey,
    }).lean();

const draftMutationMiss = async (clientId, assessmentId, action, expectedRevision) => {
    const current = await ClientAssessment.findOne({
        _id: assessmentId,
        clientId,
    })
        .select('status revision')
        .lean();

    if (!current) {
        throw new ApiError(404, 'Assessment not found');
    }

    if (current.status !== 'draft') {
        throw new ApiError(409, `Only Draft assessments can be ${action}`, [
            {
                field: 'status',
                message: 'Assessment is not a Draft',
                code: 'NOT_A_DRAFT',
            },
        ]);
    }

    if (
        expectedRevision != null &&
        currentAssessmentRevision(current) !== expectedRevision
    ) {
        throw staleRevisionError();
    }

    throw new ApiError(409, `Only Draft assessments can be ${action}`, [
        {
            field: 'status',
            message: 'Assessment is not a Draft',
            code: 'NOT_A_DRAFT',
        },
    ]);
};

/**
 * Create a draft assessment for an active owned client.
 *
 * @param {string} clientId
 * @param {object} body
 * @param {string} trainerId
 */
const createClientAssessmentDraft = async (clientId, body, trainerId) => {
    await loadActiveOwnedClient(clientId, trainerId);

    const idempotencyKey = String(body?.idempotencyKey ?? '').trim();
    const existing = await findAssessmentByIdempotencyKey(
        clientId,
        trainerId,
        idempotencyKey
    );
    if (existing) {
        return mapClientAssessmentToPublic(existing);
    }

    try {
        const created = await ClientAssessment.create({
            clientId,
            trainerId,
            status: 'draft',
            answers: mergeClientAssessmentAnswers(null, body?.answers),
            completedAt: null,
            correctsAssessmentId: null,
            revision: CLIENT_ASSESSMENT_INITIAL_REVISION,
            idempotencyKey,
        });

        return mapClientAssessmentToPublic(created);
    } catch (error) {
        if (!isDuplicateKeyError(error)) {
            throw error;
        }

        const raced = await findAssessmentByIdempotencyKey(
            clientId,
            trainerId,
            idempotencyKey
        );
        if (raced) {
            return mapClientAssessmentToPublic(raced);
        }

        throw error;
    }
};

/**
 * Partially update a draft assessment. Completed records stay immutable.
 *
 * @param {string} clientId
 * @param {string} assessmentId
 * @param {object} body
 * @param {string} trainerId
 */
const updateClientAssessmentDraft = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const setFields = buildClientAssessmentAnswerSet(body?.answers);
    if (Object.keys(setFields).length === 0) {
        throw new ApiError(400, 'No valid assessment answers provided');
    }

    const expectedRevision = body.revision;
    const updated = await ClientAssessment.findOneAndUpdate(
        {
            _id: assessmentId,
            clientId,
            status: 'draft',
            ...draftRevisionFilter(expectedRevision),
        },
        {
            $set: {
                ...setFields,
                revision: expectedRevision + 1,
            },
        },
        { returnDocument: 'after', runValidators: true }
    );

    if (!updated) {
        await draftMutationMiss(clientId, assessmentId, 'updated', expectedRevision);
    }

    return mapClientAssessmentToPublic(updated);
};

/**
 * Delete a draft assessment. Completed records stay immutable.
 *
 * @param {string} clientId
 * @param {string} assessmentId
 * @param {string} trainerId
 */
const deleteClientAssessmentDraft = async (clientId, assessmentId, trainerId) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const deleted = await ClientAssessment.findOneAndDelete({
        _id: assessmentId,
        clientId,
        status: 'draft',
    });

    if (!deleted) {
        await draftMutationMiss(clientId, assessmentId, 'deleted');
    }

    return { id: String(deleted._id), deleted: true };
};

const completedMutationMiss = async (clientId, assessmentId, expectedRevision) => {
    const current = await ClientAssessment.findOne({
        _id: assessmentId,
        clientId,
    })
        .select('status revision')
        .lean();

    if (!current) {
        throw new ApiError(404, 'Assessment not found');
    }

    if (current.status !== 'draft') {
        throw new ApiError(409, 'Only Draft assessments can be completed', [
            {
                field: 'status',
                message: 'Assessment is not a Draft',
                code: 'NOT_A_DRAFT',
            },
        ]);
    }

    if (currentAssessmentRevision(current) !== expectedRevision) {
        throw staleRevisionError();
    }

    throw new ApiError(409, 'Only Draft assessments can be completed', [
        {
            field: 'status',
            message: 'Assessment is not a Draft',
            code: 'NOT_A_DRAFT',
        },
    ]);
};

/**
 * Atomically complete a draft assessment. Partial final answers are optional.
 *
 * @param {string} clientId
 * @param {string} assessmentId
 * @param {object} body
 * @param {string} trainerId
 */
const assessmentTransactionsSupported = () => {
    let topologyType;
    try {
        topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }
    return ['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType);
};

const completeDraftAssessment = async ({
    clientId,
    assessmentId,
    body,
    expectedRevision,
    session,
}) => {
    const completed = await ClientAssessment.findOneAndUpdate(
        {
            _id: assessmentId,
            clientId,
            status: 'draft',
            ...draftRevisionFilter(expectedRevision),
        },
        {
            $set: {
                ...buildClientAssessmentAnswerSet(body?.answers),
                status: 'completed',
                completedAt: new Date(),
                revision: expectedRevision + 1,
            },
        },
        {
            returnDocument: 'after',
            runValidators: true,
            ...(session ? { session } : {}),
        }
    );

    if (!completed) {
        await completedMutationMiss(clientId, assessmentId, expectedRevision);
    }

    return completed;
};

const revertCompletedAssessment = async ({
    clientId,
    assessmentId,
    expectedRevision,
}) => {
    await ClientAssessment.findOneAndUpdate(
        {
            _id: assessmentId,
            clientId,
            status: 'completed',
        },
        {
            $set: {
                status: 'draft',
                completedAt: null,
                revision: expectedRevision,
            },
        }
    );
};

const completeClientAssessment = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    const client = await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const expectedRevision = body.revision;
    const draft = await ClientAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!draft) {
        throw new ApiError(404, 'Assessment not found');
    }

    const mergedAnswers = mergeClientAssessmentAnswers(draft.answers, body?.answers);
    const needsProfileSync =
        assessmentInjuriesRequireSync(mergedAnswers) ||
        assessmentAllergiesRequireSync(mergedAnswers);

    if (needsProfileSync) {
        if (assessmentInjuriesRequireSync(mergedAnswers)) {
            await resolveAssessmentInjuryProfileUpdate(mergedAnswers);
        }
        if (assessmentAllergiesRequireSync(mergedAnswers)) {
            await resolveAssessmentAllergyProfileUpdate(mergedAnswers);
        }
    }

    let completedByThisRequest = false;
    const persistCompletion = async (session) => {
        const currentClient = session
            ? await loadClientForCoachMutation(clientId, trainerId, { session })
            : client;
        const completed = await completeDraftAssessment({
            clientId,
            assessmentId,
            body,
            expectedRevision,
            session,
        });
        completedByThisRequest = true;
        if (needsProfileSync) {
            await syncClientProfileFromCompletedAssessment({
                client: currentClient,
                trainerId,
                answers: mergeClientAssessmentAnswers(completed.answers, null),
                session,
            });
        }
        return completed;
    };

    if (assessmentTransactionsSupported()) {
        let session;
        try {
            session = await mongoose.startSession();
            let completed;
            await session.withTransaction(async () => {
                completed = await persistCompletion(session);
            });
            return mapClientAssessmentToPublic(completed);
        } finally {
            try {
                await session?.endSession();
            } catch {
                // Keep the completion result if session cleanup fails.
            }
        }
    }

    const snapshot = needsProfileSync ? await snapshotClientProfileHealth(client) : null;
    try {
        const completed = await persistCompletion();
        return mapClientAssessmentToPublic(completed);
    } catch (error) {
        if (needsProfileSync && completedByThisRequest) {
            try {
                await restoreClientProfileHealth(client, trainerId, snapshot);
                await revertCompletedAssessment({
                    clientId,
                    assessmentId,
                    expectedRevision,
                });
            } catch {
                // Keep the original completion/sync error.
            }
        }
        throw error;
    }
};

/**
 * Create a correction draft linked to a completed assessment.
 * The original completed record is left unchanged.
 *
 * @param {string} clientId
 * @param {string} assessmentId
 * @param {object} body
 * @param {string} trainerId
 */
const createClientAssessmentCorrection = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const source = await ClientAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!source) {
        throw new ApiError(404, 'Assessment not found');
    }

    if (source.status !== 'completed') {
        throw new ApiError(409, 'Only completed assessments can be corrected', [
            {
                field: 'status',
                message: 'Assessment is not completed',
                code: 'NOT_COMPLETED',
            },
        ]);
    }

    const created = await ClientAssessment.create({
        clientId,
        trainerId,
        status: 'draft',
        answers: mergeClientAssessmentAnswers(null, body?.answers),
        completedAt: null,
        correctsAssessmentId: source._id,
        revision: CLIENT_ASSESSMENT_INITIAL_REVISION,
    });

    return mapClientAssessmentToPublic(created);
};

export default {
    listClientAssessments,
    getClientAssessmentById,
    createClientAssessmentDraft,
    updateClientAssessmentDraft,
    deleteClientAssessmentDraft,
    completeClientAssessment,
    createClientAssessmentCorrection,
};
