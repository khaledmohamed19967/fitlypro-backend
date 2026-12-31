import Joi from 'joi';
import {
    TRAINING_ASSESSMENT_APPROACH,
    TRAINING_ASSESSMENT_CONSISTENCY,
    TRAINING_ASSESSMENT_FOCUS,
    TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH,
    TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH,
    TRAINING_ASSESSMENT_LAST_REGULAR,
    TRAINING_ASSESSMENT_LEVELS,
    TRAINING_ASSESSMENT_MEDICAL_CLEARANCE,
    TRAINING_ASSESSMENT_NOTES_MAX_LENGTH,
    TRAINING_ASSESSMENT_PREFERRED_TIME,
    TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE,
    TRAINING_ASSESSMENT_RATINGS,
    TRAINING_ASSESSMENT_READINESS,
    TRAINING_ASSESSMENT_TEXT_MAX_LENGTH,
} from './training-assessment.constants.js';

const objectId = Joi.string()
    .hex()
    .length(24)
    .messages({
        'string.hex': 'Must be a valid ObjectId',
        'string.length': 'Must be a valid ObjectId',
    });

const optionalEnum = (values) => Joi.string().valid(...values).allow(null);

const optionalString = (maxLength) => Joi.string().max(maxLength).allow('');

const trainingBackgroundSchema = Joi.object({
    previousTrainingExperience: optionalEnum(TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE),
    trainingConsistency: optionalEnum(TRAINING_ASSESSMENT_CONSISTENCY),
    previousSports: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    lastRegularTraining: optionalEnum(TRAINING_ASSESSMENT_LAST_REGULAR),
    preferredTrainingTime: optionalEnum(TRAINING_ASSESSMENT_PREFERRED_TIME),
    trainingPreferences: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
}).unknown(false);

const physicalAssessmentSchema = Joi.object({
    mobilityFlexibility: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
    balanceStability: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
    cardiovascularFitness: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
    muscularEndurance: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
    movementQuality: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
    notes: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
}).unknown(false);

const trainingLimitationsSchema = Joi.object({
    currentLimitations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    exercisesToAvoidOrModify: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    medicalClearanceStatus: optionalEnum(TRAINING_ASSESSMENT_MEDICAL_CLEARANCE),
    medicalRestrictions: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    specialConsiderations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
}).unknown(false);

const trainingRecommendationsSchema = Joi.object({
    recommendedTrainingLevel: optionalEnum(TRAINING_ASSESSMENT_LEVELS),
    primaryTrainingFocus: optionalEnum(TRAINING_ASSESSMENT_FOCUS),
    recommendedTrainingApproach: optionalEnum(TRAINING_ASSESSMENT_APPROACH),
    initialTrainingConsiderations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
}).unknown(false);

const trainerEvaluationSchema = Joi.object({
    overallTrainingReadiness: optionalEnum(TRAINING_ASSESSMENT_READINESS),
    keyStrengths: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    areasForImprovement: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    finalNotes: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
}).unknown(false);

const answersSchema = Joi.object({
    trainingBackground: trainingBackgroundSchema,
    physicalAssessment: physicalAssessmentSchema,
    trainingLimitations: trainingLimitationsSchema,
    trainingRecommendations: trainingRecommendationsSchema,
    trainerEvaluation: trainerEvaluationSchema,
}).unknown(false);

const protectedFields = {
    clientId: Joi.forbidden(),
    trainerId: Joi.forbidden(),
    status: Joi.forbidden(),
    completedAt: Joi.forbidden(),
    correctsAssessmentId: Joi.forbidden(),
};

const idempotencyKey = Joi.string()
    .trim()
    .min(TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH)
    .max(TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH)
    .required();

const expectedRevision = Joi.number().integer().min(1).required();

export const validateTrainingAssessmentListParams = Joi.object({
    id: objectId.required(),
}).unknown(false);

export const validateTrainingAssessmentParams = Joi.object({
    id: objectId.required(),
    assessmentId: objectId.required(),
}).unknown(false);

export const validateCreateTrainingAssessment = Joi.object({
    answers: answersSchema.optional(),
    idempotencyKey,
    revision: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});

export const validateUpdateTrainingAssessment = Joi.object({
    answers: answersSchema.min(1).required(),
    revision: expectedRevision,
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
}).unknown(false);

export const validateCompleteTrainingAssessment = Joi.object({
    answers: answersSchema.optional(),
    revision: expectedRevision,
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});

export const validateCreateTrainingAssessmentCorrection = Joi.object({
    answers: answersSchema.optional(),
    revision: Joi.forbidden(),
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});
