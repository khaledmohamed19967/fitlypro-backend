import Joi from 'joi';
import {
    CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH,
    CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH,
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
    CLIENT_ASSESSMENT_STRESS,
    CLIENT_ASSESSMENT_SUPPLEMENT_NONE,
    CLIENT_ASSESSMENT_SUPPLEMENTS,
    CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_SYMPTOM_NONE,
    CLIENT_ASSESSMENT_SYMPTOMS,
    CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH,
} from './client-assessment.constants.js';

const objectId = Joi.string()
    .hex()
    .length(24)
    .messages({
        'string.hex': 'Must be a valid ObjectId',
        'string.length': 'Must be a valid ObjectId',
    });

const uniqueEnumList = (values, exclusiveValue) =>
    Joi.array()
        .items(Joi.string().valid(...values))
        .unique()
        .custom((list, helpers) => {
            if (exclusiveValue && list.includes(exclusiveValue) && list.length > 1) {
                return helpers.message(
                    `${exclusiveValue} cannot be combined with other values`
                );
            }
            return list;
        });

const optionalEnum = (values) => Joi.string().valid(...values).allow(null);

const optionalString = (maxLength) => Joi.string().max(maxLength).allow('');

const answersSchema = Joi.object({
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
    allergies: uniqueEnumList(CLIENT_ASSESSMENT_ALLERGIES, CLIENT_ASSESSMENT_ALLERGY_NONE),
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
    .min(CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH)
    .max(CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH)
    .required();

const expectedRevision = Joi.number().integer().min(1).required();

export const validateClientAssessmentListParams = Joi.object({
    id: objectId.required(),
}).unknown(false);

export const validateClientAssessmentParams = Joi.object({
    id: objectId.required(),
    assessmentId: objectId.required(),
}).unknown(false);

export const validateCreateClientAssessment = Joi.object({
    answers: answersSchema.optional(),
    idempotencyKey,
    revision: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});

export const validateUpdateClientAssessment = Joi.object({
    answers: answersSchema.min(1).required(),
    revision: expectedRevision,
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
}).unknown(false);

export const validateCompleteClientAssessment = Joi.object({
    answers: answersSchema.optional(),
    revision: expectedRevision,
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});

export const validateCreateClientAssessmentCorrection = Joi.object({
    answers: answersSchema.optional(),
    revision: Joi.forbidden(),
    idempotencyKey: Joi.forbidden(),
    ...protectedFields,
})
    .unknown(false)
    .default({});
