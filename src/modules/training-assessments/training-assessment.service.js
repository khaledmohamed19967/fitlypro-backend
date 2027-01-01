import mongoose from 'mongoose';
import TrainingAssessment from './training-assessment.model.js';
import User from '../users/user.model.js';
import {
    buildTrainingAssessmentAnswerSet,
    mapTrainingAssessmentAnswers,
    mapTrainingAssessmentToPublic,
    mergeTrainingAssessmentAnswers,
} from './training-assessment.mapper.js';
import {
    TRAINING_ASSESSMENT_INCOMPLETE,
    TRAINING_ASSESSMENT_INITIAL_REVISION,
    TRAINING_ASSESSMENT_STALE_REVISION,
    trainingAssessmentCompletionIssues,
} from './training-assessment.constants.js';
import {
    assertClientActiveForNewActivity,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import { ApiError } from '../../utils/ApiError.js';

const isValidAssessmentObjectId = (assessmentId) =>
    mongoose.Types.ObjectId.isValid(assessmentId) &&
    new mongoose.Types.ObjectId(assessmentId).toString() === String(assessmentId);

const listTrainingAssessments = async (clientId, trainerId) => {
    await loadClientForCoachMutation(clientId, trainerId);

    const rows = await TrainingAssessment.find({ clientId })
        .sort({ updatedAt: -1 })
        .lean();

    return rows.map((row) => mapTrainingAssessmentToPublic(row)).filter(Boolean);
};

const getTrainingAssessmentById = async (clientId, assessmentId, trainerId) => {
    await loadClientForCoachMutation(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const assessment = await TrainingAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!assessment) {
        throw new ApiError(404, 'Training assessment not found');
    }

    return mapTrainingAssessmentToPublic(assessment);
};

const loadActiveOwnedClient = async (clientId, trainerId) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);
    assertClientActiveForNewActivity(client);
    return client;
};

const currentAssessmentRevision = (assessment) =>
    Number.isInteger(assessment?.revision) && assessment.revision >= 1
        ? assessment.revision
        : TRAINING_ASSESSMENT_INITIAL_REVISION;

const draftRevisionFilter = (expectedRevision) =>
    expectedRevision === TRAINING_ASSESSMENT_INITIAL_REVISION
        ? {
              $or: [
                  { revision: TRAINING_ASSESSMENT_INITIAL_REVISION },
                  { revision: { $exists: false } },
              ],
          }
        : { revision: expectedRevision };

const staleRevisionError = () =>
    new ApiError(409, 'Training assessment revision is stale; reload before saving', [
        {
            field: 'revision',
            message: 'Submitted revision does not match the current assessment revision',
            code: TRAINING_ASSESSMENT_STALE_REVISION,
        },
    ]);

const isDuplicateKeyError = (error) =>
    error?.code === 11000 || error?.cause?.code === 11000;

const findAssessmentByIdempotencyKey = (clientId, trainerId, idempotencyKey) =>
    TrainingAssessment.findOne({
        clientId,
        trainerId,
        idempotencyKey,
    }).lean();

const draftMutationMiss = async (clientId, assessmentId, action, expectedRevision) => {
    const current = await TrainingAssessment.findOne({
        _id: assessmentId,
        clientId,
    })
        .select('status revision')
        .lean();

    if (!current) {
        throw new ApiError(404, 'Training assessment not found');
    }

    if (current.status !== 'draft') {
        throw new ApiError(409, `Only Draft training assessments can be ${action}`, [
            {
                field: 'status',
                message: 'Training assessment is not a Draft',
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

    throw new ApiError(409, `Only Draft training assessments can be ${action}`, [
        {
            field: 'status',
            message: 'Training assessment is not a Draft',
            code: 'NOT_A_DRAFT',
        },
    ]);
};

const assertCompletionReady = (answers) => {
    const issues = trainingAssessmentCompletionIssues(answers);
    if (issues.length === 0) return;

    throw new ApiError(400, 'Training assessment is incomplete', [
        ...issues.map((issue) => ({
            ...issue,
            code: TRAINING_ASSESSMENT_INCOMPLETE,
        })),
    ]);
};

const createTrainingAssessmentDraft = async (clientId, body, trainerId) => {
    await loadActiveOwnedClient(clientId, trainerId);

    const idempotencyKey = String(body?.idempotencyKey ?? '').trim();
    const existing = await findAssessmentByIdempotencyKey(
        clientId,
        trainerId,
        idempotencyKey
    );
    if (existing) {
        return mapTrainingAssessmentToPublic(existing);
    }

    try {
        const created = await TrainingAssessment.create({
            clientId,
            trainerId,
            status: 'draft',
            answers: mergeTrainingAssessmentAnswers(null, body?.answers),
            completedAt: null,
            correctsAssessmentId: null,
            revision: TRAINING_ASSESSMENT_INITIAL_REVISION,
            idempotencyKey,
        });

        return mapTrainingAssessmentToPublic(created);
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
            return mapTrainingAssessmentToPublic(raced);
        }

        throw error;
    }
};

const updateTrainingAssessmentDraft = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const setFields = buildTrainingAssessmentAnswerSet(body?.answers);
    if (Object.keys(setFields).length === 0) {
        throw new ApiError(400, 'No valid training assessment answers provided');
    }

    const expectedRevision = body.revision;
    const updated = await TrainingAssessment.findOneAndUpdate(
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

    return mapTrainingAssessmentToPublic(updated);
};

const deleteTrainingAssessmentDraft = async (clientId, assessmentId, trainerId) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const deleted = await TrainingAssessment.findOneAndDelete({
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
    const current = await TrainingAssessment.findOne({
        _id: assessmentId,
        clientId,
    })
        .select('status revision')
        .lean();

    if (!current) {
        throw new ApiError(404, 'Training assessment not found');
    }

    if (current.status !== 'draft') {
        throw new ApiError(409, 'Only Draft training assessments can be completed', [
            {
                field: 'status',
                message: 'Training assessment is not a Draft',
                code: 'NOT_A_DRAFT',
            },
        ]);
    }

    if (currentAssessmentRevision(current) !== expectedRevision) {
        throw staleRevisionError();
    }

    throw new ApiError(409, 'Only Draft training assessments can be completed', [
        {
            field: 'status',
            message: 'Training assessment is not a Draft',
            code: 'NOT_A_DRAFT',
        },
    ]);
};

const buildProfileSyncPatch = (answers) => {
    const patch = {};
    const heightCm = answers?.bodyComposition?.heightCm;
    if (heightCm !== null && heightCm !== undefined) {
        patch.height = heightCm;
    }
    const currentWeightKg = answers?.bodyComposition?.currentWeightKg;
    if (currentWeightKg !== null && currentWeightKg !== undefined) {
        patch.currentWeight = currentWeightKg;
    }
    const targetWeightKg = answers?.bodyComposition?.targetWeightKg;
    if (targetWeightKg !== null && targetWeightKg !== undefined) {
        patch.targetWeight = targetWeightKg;
    }
    const recommendedTrainingLevel =
        answers?.trainingRecommendations?.recommendedTrainingLevel;
    if (
        recommendedTrainingLevel !== null &&
        recommendedTrainingLevel !== undefined &&
        recommendedTrainingLevel !== ''
    ) {
        patch.experienceLevel = recommendedTrainingLevel;
    }
    return patch;
};

const syncClientProfileFromTrainingAssessment = async (
    clientId,
    answers,
    session
) => {
    const patch = buildProfileSyncPatch(answers);
    if (Object.keys(patch).length === 0) {
        return;
    }

    await User.updateOne(
        { _id: clientId, role: 'client' },
        { $set: patch },
        { session, runValidators: true }
    );
};

const completeTrainingAssessment = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const current = await TrainingAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!current) {
        throw new ApiError(404, 'Training assessment not found');
    }

    if (current.status !== 'draft') {
        throw new ApiError(409, 'Only Draft training assessments can be completed', [
            {
                field: 'status',
                message: 'Training assessment is not a Draft',
                code: 'NOT_A_DRAFT',
            },
        ]);
    }

    const expectedRevision = body.revision;
    if (currentAssessmentRevision(current) !== expectedRevision) {
        throw staleRevisionError();
    }

    const nextAnswers = mergeTrainingAssessmentAnswers(current.answers, body?.answers);
    assertCompletionReady(nextAnswers);

    const runCompletion = async (session = null) => {
        const updateOptions = { returnDocument: 'after', runValidators: true };
        if (session) {
            updateOptions.session = session;
        }

        const updated = await TrainingAssessment.findOneAndUpdate(
            {
                _id: assessmentId,
                clientId,
                status: 'draft',
                ...draftRevisionFilter(expectedRevision),
            },
            {
                $set: {
                    ...buildTrainingAssessmentAnswerSet(body?.answers),
                    status: 'completed',
                    completedAt: new Date(),
                    revision: expectedRevision + 1,
                },
            },
            updateOptions
        );

        if (!updated) {
            await completedMutationMiss(clientId, assessmentId, expectedRevision);
        }

        await syncClientProfileFromTrainingAssessment(
            clientId,
            nextAnswers,
            session
        );

        return updated;
    };

    let completed = null;
    if (mongoose.connection?.readyState === 1) {
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                completed = await runCompletion(session);
            });
        } finally {
            await session.endSession();
        }
    } else {
        completed = await runCompletion(null);
    }

    return mapTrainingAssessmentToPublic(completed);
};

const createTrainingAssessmentCorrection = async (
    clientId,
    assessmentId,
    body,
    trainerId
) => {
    await loadActiveOwnedClient(clientId, trainerId);

    if (!isValidAssessmentObjectId(assessmentId)) {
        throw new ApiError(400, 'Invalid assessment ID');
    }

    const source = await TrainingAssessment.findOne({
        _id: assessmentId,
        clientId,
    }).lean();

    if (!source) {
        throw new ApiError(404, 'Training assessment not found');
    }

    if (source.status !== 'completed') {
        throw new ApiError(409, 'Only completed training assessments can be corrected', [
            {
                field: 'status',
                message: 'Training assessment is not completed',
                code: 'NOT_COMPLETED',
            },
        ]);
    }

    const created = await TrainingAssessment.create({
        clientId,
        trainerId,
        status: 'draft',
        answers: mergeTrainingAssessmentAnswers(
            mapTrainingAssessmentAnswers(source.answers),
            body?.answers
        ),
        completedAt: null,
        correctsAssessmentId: source._id,
        revision: TRAINING_ASSESSMENT_INITIAL_REVISION,
    });

    return mapTrainingAssessmentToPublic(created);
};

export default {
    listTrainingAssessments,
    getTrainingAssessmentById,
    createTrainingAssessmentDraft,
    updateTrainingAssessmentDraft,
    deleteTrainingAssessmentDraft,
    completeTrainingAssessment,
    createTrainingAssessmentCorrection,
};
