import mongoose from 'mongoose';
import {
    TRAINING_ASSESSMENT_APPROACH,
    TRAINING_ASSESSMENT_BODY_FAT_PERCENT_MAX,
    TRAINING_ASSESSMENT_CONSISTENCY,
    TRAINING_ASSESSMENT_FOCUS,
    TRAINING_ASSESSMENT_HEIGHT_CM_MAX,
    TRAINING_ASSESSMENT_HEIGHT_CM_MIN,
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
    TRAINING_ASSESSMENT_STATUSES,
    TRAINING_ASSESSMENT_TEXT_MAX_LENGTH,
    TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX,
    TRAINING_ASSESSMENT_TOTAL_BODY_WATER_L_MAX,
    TRAINING_ASSESSMENT_WEIGHT_KG_MAX,
    TRAINING_ASSESSMENT_WEIGHT_KG_MIN,
    emptyTrainingAssessmentAnswers,
} from './training-assessment.constants.js';

const optionalEnum = (values) => ({
    type: String,
    enum: {
        values,
        message: 'Invalid training assessment answer value',
    },
    default: null,
});

const optionalString = (maxLength) => ({
    type: String,
    default: '',
    maxlength: maxLength,
});

const optionalNumber = ({ min, max, greaterThan } = {}) => ({
    type: Number,
    default: null,
    validate: {
        validator(value) {
            if (value == null) return true;
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            if (greaterThan != null && !(value > greaterThan)) return false;
            if (min != null && value < min) return false;
            if (max != null && value > max) return false;
            return true;
        },
        message: 'Invalid training assessment measurement value',
    },
});

const trainingBackgroundSchema = new mongoose.Schema(
    {
        previousTrainingExperience: optionalEnum(TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE),
        trainingConsistency: optionalEnum(TRAINING_ASSESSMENT_CONSISTENCY),
        previousSports: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        lastRegularTraining: optionalEnum(TRAINING_ASSESSMENT_LAST_REGULAR),
        preferredTrainingTime: optionalEnum(TRAINING_ASSESSMENT_PREFERRED_TIME),
        trainingPreferences: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    },
    { _id: false }
);

const physicalAssessmentSchema = new mongoose.Schema(
    {
        mobilityFlexibility: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
        balanceStability: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
        cardiovascularFitness: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
        muscularEndurance: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
        movementQuality: optionalEnum(TRAINING_ASSESSMENT_RATINGS),
        notes: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
    },
    { _id: false }
);

const trainingLimitationsSchema = new mongoose.Schema(
    {
        currentLimitations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        exercisesToAvoidOrModify: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        medicalClearanceStatus: optionalEnum(TRAINING_ASSESSMENT_MEDICAL_CLEARANCE),
        medicalRestrictions: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        specialConsiderations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    },
    { _id: false }
);

const trainingRecommendationsSchema = new mongoose.Schema(
    {
        recommendedTrainingLevel: optionalEnum(TRAINING_ASSESSMENT_LEVELS),
        primaryTrainingFocus: optionalEnum(TRAINING_ASSESSMENT_FOCUS),
        recommendedTrainingApproach: optionalEnum(TRAINING_ASSESSMENT_APPROACH),
        initialTrainingConsiderations: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
    },
    { _id: false }
);

const trainerEvaluationSchema = new mongoose.Schema(
    {
        overallTrainingReadiness: optionalEnum(TRAINING_ASSESSMENT_READINESS),
        keyStrengths: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        areasForImprovement: optionalString(TRAINING_ASSESSMENT_TEXT_MAX_LENGTH),
        finalNotes: optionalString(TRAINING_ASSESSMENT_NOTES_MAX_LENGTH),
    },
    { _id: false }
);

const bodyCompositionSchema = new mongoose.Schema(
    {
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
    },
    { _id: false }
);

const answersSchema = new mongoose.Schema(
    {
        trainingBackground: {
            type: trainingBackgroundSchema,
            default: () => emptyTrainingAssessmentAnswers().trainingBackground,
        },
        physicalAssessment: {
            type: physicalAssessmentSchema,
            default: () => emptyTrainingAssessmentAnswers().physicalAssessment,
        },
        trainingLimitations: {
            type: trainingLimitationsSchema,
            default: () => emptyTrainingAssessmentAnswers().trainingLimitations,
        },
        trainingRecommendations: {
            type: trainingRecommendationsSchema,
            default: () => emptyTrainingAssessmentAnswers().trainingRecommendations,
        },
        trainerEvaluation: {
            type: trainerEvaluationSchema,
            default: () => emptyTrainingAssessmentAnswers().trainerEvaluation,
        },
        bodyComposition: {
            type: bodyCompositionSchema,
            default: () => emptyTrainingAssessmentAnswers().bodyComposition,
        },
    },
    { _id: false }
);

/**
 * Trainer-owned physical Training Assessment. Independent from Client Assessment,
 * Client Profile measurements, health/nutrition records, and workout programming.
 * Body composition values are an assessment-time snapshot stored on this record.
 */
const trainingAssessmentSchema = new mongoose.Schema(
    {
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Client ID is required'],
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Trainer ID is required'],
        },
        status: {
            type: String,
            required: [true, 'Status is required'],
            enum: {
                values: TRAINING_ASSESSMENT_STATUSES,
                message: 'Status must be draft or completed',
            },
            default: 'draft',
        },
        answers: {
            type: answersSchema,
            default: emptyTrainingAssessmentAnswers,
        },
        completedAt: {
            type: Date,
            default: null,
        },
        correctsAssessmentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'TrainingAssessment',
            default: null,
        },
        revision: {
            type: Number,
            default: 1,
            min: [1, 'Revision must be a positive integer'],
            validate: {
                validator: Number.isInteger,
                message: 'Revision must be an integer',
            },
        },
        idempotencyKey: {
            type: String,
            trim: true,
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

trainingAssessmentSchema.pre('validate', function validateAssessmentLifecycle() {
    if (this.status === 'completed' && this.completedAt == null) {
        this.invalidate('completedAt', 'Completed assessments require completedAt');
    }
    if (this.status === 'draft' && this.completedAt != null) {
        this.invalidate('completedAt', 'Draft assessments must have a null completedAt');
    }
});

trainingAssessmentSchema.index({ clientId: 1, updatedAt: -1 });
trainingAssessmentSchema.index({ trainerId: 1, clientId: 1, updatedAt: -1 });
trainingAssessmentSchema.index({ correctsAssessmentId: 1 });
trainingAssessmentSchema.index(
    { trainerId: 1, clientId: 1, idempotencyKey: 1 },
    {
        unique: true,
        name: 'training_assessment_create_idempotency_unique',
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    }
);

const TrainingAssessment = mongoose.model('TrainingAssessment', trainingAssessmentSchema);

export default TrainingAssessment;
