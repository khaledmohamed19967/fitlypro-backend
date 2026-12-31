import mongoose from 'mongoose';
import {
    TRAINING_ASSESSMENT_APPROACH,
    TRAINING_ASSESSMENT_CONSISTENCY,
    TRAINING_ASSESSMENT_FOCUS,
    TRAINING_ASSESSMENT_LAST_REGULAR,
    TRAINING_ASSESSMENT_LEVELS,
    TRAINING_ASSESSMENT_MEDICAL_CLEARANCE,
    TRAINING_ASSESSMENT_NOTES_MAX_LENGTH,
    TRAINING_ASSESSMENT_PREFERRED_TIME,
    TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE,
    TRAINING_ASSESSMENT_RATINGS,
    TRAINING_ASSESSMENT_READINESS,
    TRAINING_ASSESSMENT_STATUSES,
    TRAINING_ASSESSMENT_TEXT_MAX_LENGTH,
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
    },
    { _id: false }
);

/**
 * Trainer-owned physical Training Assessment. Independent from Client Assessment,
 * body composition, health/nutrition records, and workout programming.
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
