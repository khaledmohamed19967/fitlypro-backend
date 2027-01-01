import Joi from 'joi';
import {
    TRAINING_ASSESSMENT_APPROACH,
    TRAINING_ASSESSMENT_BODY_FAT_PERCENT_MAX,
    TRAINING_ASSESSMENT_CONSISTENCY,
    TRAINING_ASSESSMENT_FOCUS,
    TRAINING_ASSESSMENT_HEIGHT_CM_MAX,
    TRAINING_ASSESSMENT_HEIGHT_CM_MIN,
    TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH,
    TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH,
    TRAINING_ASSESSMENT_LAST_REGULAR,
    TRAINING_ASSESSMENT_LEVELS,
    TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    TRAINING_ASSESSMENT_MEDICAL_CLEARANCE,
    TRAINING_ASSESSMENT_NOTES_MAX_LENGTH,
    TRAINING_ASSESSMENT_PREFERRED_TIME,
    TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE,
    TRAINING_ASSESSMENT_RATINGS,
    TRAINING_ASSESSMENT_READINESS,
    TRAINING_ASSESSMENT_SKELETAL_MUSCLE_MASS_KG_MAX,
    TRAINING_ASSESSMENT_TEXT_MAX_LENGTH,
    TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX,
    TRAINING_ASSESSMENT_TOTAL_BODY_WATER_L_MAX,
    TRAINING_ASSESSMENT_WEIGHT_KG_MAX,
    TRAINING_ASSESSMENT_WEIGHT_KG_MIN,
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

const optionalNumber = ({ min, max, greaterThan } = {}) => {
    let schema = Joi.number().strict().allow(null);
    if (greaterThan != null) schema = schema.greater(greaterThan);
    if (min != null) schema = schema.min(min);
    if (max != null) schema = schema.max(max);
    return schema;
};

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

const bodyCompositionSchema = Joi.object({
    heightCm: optionalNumber({
        min: TRAINING_ASSESSMENT_HEIGHT_CM_MIN,
        max: TRAINING_ASSESSMENT_HEIGHT_CM_MAX,
    }),
    currentWeightKg: optionalNumber({
        min: TRAINING_ASSESSMENT_WEIGHT_KG_MIN,
        max: TRAINING_ASSESSMENT_WEIGHT_KG_MAX,
    }),
    bodyFatPercent: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_BODY_FAT_PERCENT_MAX,
    }),
    skeletalMuscleMassKg: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_SKELETAL_MUSCLE_MASS_KG_MAX,
    }),
    totalBodyWaterL: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_TOTAL_BODY_WATER_L_MAX,
    }),
    visceralFatLevel: optionalNumber({ greaterThan: 0 }),
    waistCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX,
    }),
    hipCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX,
    }),
    chestCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX,
    }),
    rightArmCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    leftArmCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    rightThighCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    leftThighCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    rightCalfCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    leftCalfCm: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX,
    }),
    targetWeightKg: optionalNumber({
        min: TRAINING_ASSESSMENT_WEIGHT_KG_MIN,
        max: TRAINING_ASSESSMENT_WEIGHT_KG_MAX,
    }),
    targetBodyFatPercent: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_BODY_FAT_PERCENT_MAX,
    }),
    targetSkeletalMuscleMassKg: optionalNumber({
        greaterThan: 0,
        max: TRAINING_ASSESSMENT_SKELETAL_MUSCLE_MASS_KG_MAX,
    }),
    bodyCompositionAssessment: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
    measurementNotes: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
}).unknown(false);

const answersSchema = Joi.object({
    trainingBackground: trainingBackgroundSchema,
    physicalAssessment: physicalAssessmentSchema,
    trainingLimitations: trainingLimitationsSchema,
    trainingRecommendations: trainingRecommendationsSchema,
    trainerEvaluation: trainerEvaluationSchema,
    bodyComposition: bodyCompositionSchema,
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
