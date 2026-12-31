import mongoose from 'mongoose';
import {
    CLIENT_ASSESSMENT_ACTIVITY,
    CLIENT_ASSESSMENT_ALLERGIES,
    CLIENT_ASSESSMENT_ALLERGIES_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_ALLERGY_NONE,
    CLIENT_ASSESSMENT_BREAKFAST,
    CLIENT_ASSESSMENT_CAFFEINE,
    CLIENT_ASSESSMENT_CONDITION_NONE,
    CLIENT_ASSESSMENT_CONDITIONS,
    CLIENT_ASSESSMENT_CONDITIONS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_DIET_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_DINNER,
    CLIENT_ASSESSMENT_EATING_BEHAVIOR_NONE,
    CLIENT_ASSESSMENT_EATING_BEHAVIORS,
    CLIENT_ASSESSMENT_FOLLOW_UP,
    CLIENT_ASSESSMENT_GOALS,
    CLIENT_ASSESSMENT_HYDRATION,
    CLIENT_ASSESSMENT_INJURIES,
    CLIENT_ASSESSMENT_INJURIES_OTHER_MAX_LENGTH,
    CLIENT_ASSESSMENT_INJURY_NONE,
    CLIENT_ASSESSMENT_LUNCH,
    CLIENT_ASSESSMENT_MACRO_FOCUS,
    CLIENT_ASSESSMENT_MEAL_FREQUENCY,
    CLIENT_ASSESSMENT_MEDICATIONS,
    CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE,
    CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_PHASES,
    CLIENT_ASSESSMENT_PRIMARY_GOAL_OTHER_MAX_LENGTH,
    CLIENT_ASSESSMENT_PRIMARY_GOALS,
    CLIENT_ASSESSMENT_SLEEP,
    CLIENT_ASSESSMENT_STATUSES,
    CLIENT_ASSESSMENT_STRESS,
    CLIENT_ASSESSMENT_SUPPLEMENT_NONE,
    CLIENT_ASSESSMENT_SUPPLEMENTS,
    CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_SYMPTOM_NONE,
    CLIENT_ASSESSMENT_SYMPTOMS,
    CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH,
    emptyClientAssessmentAnswers,
} from './client-assessment.constants.js';

const uniqueEnumList = (values, exclusiveValue) => ({
    type: [
        {
            type: String,
            enum: {
                values,
                message: 'Invalid assessment answer value',
            },
        },
    ],
    default: [],
    validate: {
        validator(list) {
            if (!Array.isArray(list)) return false;
            if (new Set(list).size !== list.length) return false;
            if (exclusiveValue && list.includes(exclusiveValue) && list.length > 1) {
                return false;
            }
            return true;
        },
        message: exclusiveValue
            ? `Answer list must be unique, and ${exclusiveValue} cannot be combined with other values`
            : 'Answer list must contain unique values',
    },
});

const optionalEnum = (values) => ({
    type: String,
    enum: {
        values,
        message: 'Invalid assessment answer value',
    },
    default: null,
});

const optionalString = (maxLength) => ({
    type: String,
    default: '',
    maxlength: maxLength,
});

const answersSchema = new mongoose.Schema(
    {
        primaryGoal: optionalEnum(CLIENT_ASSESSMENT_PRIMARY_GOALS),
        primaryGoalOther: optionalString(CLIENT_ASSESSMENT_PRIMARY_GOAL_OTHER_MAX_LENGTH),
        goals: uniqueEnumList(CLIENT_ASSESSMENT_GOALS),
        symptoms: uniqueEnumList(CLIENT_ASSESSMENT_SYMPTOMS, CLIENT_ASSESSMENT_SYMPTOM_NONE),
        symptomsOther: optionalString(CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH),
        injuries: uniqueEnumList(CLIENT_ASSESSMENT_INJURIES, CLIENT_ASSESSMENT_INJURY_NONE),
        injuriesOther: optionalString(CLIENT_ASSESSMENT_INJURIES_OTHER_MAX_LENGTH),
        nutritionExperience: optionalEnum(CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE),
        nutritionExperienceDetails: optionalString(
            CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE_DETAILS_MAX_LENGTH
        ),
        sleep: optionalEnum(CLIENT_ASSESSMENT_SLEEP),
        activity: optionalEnum(CLIENT_ASSESSMENT_ACTIVITY),
        stress: optionalEnum(CLIENT_ASSESSMENT_STRESS),
        conditions: uniqueEnumList(
            CLIENT_ASSESSMENT_CONDITIONS,
            CLIENT_ASSESSMENT_CONDITION_NONE
        ),
        conditionsDetails: optionalString(CLIENT_ASSESSMENT_CONDITIONS_DETAILS_MAX_LENGTH),
        allergies: uniqueEnumList(
            CLIENT_ASSESSMENT_ALLERGIES,
            CLIENT_ASSESSMENT_ALLERGY_NONE
        ),
        allergiesDetails: optionalString(CLIENT_ASSESSMENT_ALLERGIES_DETAILS_MAX_LENGTH),
        medications: optionalEnum(CLIENT_ASSESSMENT_MEDICATIONS),
        medicationsDetails: optionalString(CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH),
        supplements: uniqueEnumList(
            CLIENT_ASSESSMENT_SUPPLEMENTS,
            CLIENT_ASSESSMENT_SUPPLEMENT_NONE
        ),
        supplementsDetails: optionalString(CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH),
        mealFrequency: optionalEnum(CLIENT_ASSESSMENT_MEAL_FREQUENCY),
        hydration: optionalEnum(CLIENT_ASSESSMENT_HYDRATION),
        caffeine: optionalEnum(CLIENT_ASSESSMENT_CAFFEINE),
        breakfast: optionalEnum(CLIENT_ASSESSMENT_BREAKFAST),
        lunch: optionalEnum(CLIENT_ASSESSMENT_LUNCH),
        dinner: optionalEnum(CLIENT_ASSESSMENT_DINNER),
        eatingBehaviors: uniqueEnumList(
            CLIENT_ASSESSMENT_EATING_BEHAVIORS,
            CLIENT_ASSESSMENT_EATING_BEHAVIOR_NONE
        ),
        dietDetails: optionalString(CLIENT_ASSESSMENT_DIET_DETAILS_MAX_LENGTH),
        nutritionPhase: optionalEnum(CLIENT_ASSESSMENT_PHASES),
        macroFocus: optionalEnum(CLIENT_ASSESSMENT_MACRO_FOCUS),
        followUp: optionalEnum(CLIENT_ASSESSMENT_FOLLOW_UP),
    },
    { _id: false }
);

/**
 * Trainer-owned client assessment. Answers stay independent from User and
 * NutritionProfile and are never synchronized into those documents.
 */
const clientAssessmentSchema = new mongoose.Schema(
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
                values: CLIENT_ASSESSMENT_STATUSES,
                message: 'Status must be draft or completed',
            },
            default: 'draft',
        },
        answers: {
            type: answersSchema,
            default: emptyClientAssessmentAnswers,
        },
        completedAt: {
            type: Date,
            default: null,
        },
        correctsAssessmentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientAssessment',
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

clientAssessmentSchema.pre('validate', function validateAssessmentLifecycle() {
    if (this.status === 'completed' && this.completedAt == null) {
        this.invalidate('completedAt', 'Completed assessments require completedAt');
    }
    if (this.status === 'draft' && this.completedAt != null) {
        this.invalidate('completedAt', 'Draft assessments must have a null completedAt');
    }
});

clientAssessmentSchema.index({ clientId: 1, updatedAt: -1 });
clientAssessmentSchema.index({ trainerId: 1, clientId: 1, updatedAt: -1 });
clientAssessmentSchema.index({ correctsAssessmentId: 1 });
clientAssessmentSchema.index(
    { trainerId: 1, clientId: 1, idempotencyKey: 1 },
    {
        unique: true,
        name: 'client_assessment_create_idempotency_unique',
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    }
);

const ClientAssessment = mongoose.model('ClientAssessment', clientAssessmentSchema);

export default ClientAssessment;
