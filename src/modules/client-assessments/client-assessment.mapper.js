import { emptyClientAssessmentAnswers } from './client-assessment.constants.js';

const toIdString = (id) => (id != null ? (id.toString?.() ?? String(id)) : null);

const toIso = (value) => {
    if (value == null || value === '') return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const toPlainObject = (doc) =>
    typeof doc?.toObject === 'function' ? doc.toObject({ virtuals: true }) : (doc ?? {});

const mapStringList = (value) =>
    Array.isArray(value) ? value.map((item) => String(item)) : [];

const mapOptionalString = (value, fallback = '') =>
    typeof value === 'string' ? value : fallback;

/**
 * @param {object|null|undefined} answers
 */
export const mapClientAssessmentAnswers = (answers) => {
    const source = answers && typeof answers === 'object' ? answers : {};
    const empty = emptyClientAssessmentAnswers();

    return {
        primaryGoal: source.primaryGoal ?? null,
        primaryGoalOther: mapOptionalString(source.primaryGoalOther, empty.primaryGoalOther),
        goals: mapStringList(source.goals ?? empty.goals),
        symptoms: mapStringList(source.symptoms ?? empty.symptoms),
        symptomsOther: mapOptionalString(source.symptomsOther, empty.symptomsOther),
        injuries: mapStringList(source.injuries ?? empty.injuries),
        injuriesOther: mapOptionalString(source.injuriesOther, empty.injuriesOther),
        nutritionExperience: source.nutritionExperience ?? null,
        nutritionExperienceDetails: mapOptionalString(
            source.nutritionExperienceDetails,
            empty.nutritionExperienceDetails
        ),
        sleep: source.sleep ?? null,
        activity: source.activity ?? null,
        stress: source.stress ?? null,
        conditions: mapStringList(source.conditions ?? empty.conditions),
        conditionsDetails: mapOptionalString(
            source.conditionsDetails,
            empty.conditionsDetails
        ),
        allergies: mapStringList(source.allergies ?? empty.allergies),
        allergiesDetails: mapOptionalString(
            source.allergiesDetails,
            empty.allergiesDetails
        ),
        medications: source.medications ?? null,
        medicationsDetails: mapOptionalString(
            source.medicationsDetails,
            empty.medicationsDetails
        ),
        supplements: mapStringList(source.supplements ?? empty.supplements),
        supplementsDetails: mapOptionalString(
            source.supplementsDetails,
            empty.supplementsDetails
        ),
        mealFrequency: source.mealFrequency ?? null,
        hydration: source.hydration ?? null,
        caffeine: source.caffeine ?? null,
        breakfast: source.breakfast ?? null,
        lunch: source.lunch ?? null,
        dinner: source.dinner ?? null,
        eatingBehaviors: mapStringList(source.eatingBehaviors ?? empty.eatingBehaviors),
        dietDetails: mapOptionalString(source.dietDetails, empty.dietDetails),
        nutritionPhase: source.nutritionPhase ?? null,
        macroFocus: source.macroFocus ?? null,
        followUp: source.followUp ?? null,
    };
};

const ANSWER_KEYS = Object.keys(emptyClientAssessmentAnswers());

/**
 * Keep only known answer keys from a validated payload.
 *
 * @param {object|null|undefined} answers
 */
export const pickClientAssessmentAnswers = (answers) => {
    if (!answers || typeof answers !== 'object') return {};

    const picked = {};
    for (const key of ANSWER_KEYS) {
        if (answers[key] !== undefined) {
            picked[key] = answers[key];
        }
    }
    return picked;
};

/**
 * Merge a partial answer payload onto a complete answers object.
 *
 * @param {object|null|undefined} base
 * @param {object|null|undefined} patch
 */
export const mergeClientAssessmentAnswers = (base, patch) => ({
    ...mapClientAssessmentAnswers(base),
    ...pickClientAssessmentAnswers(patch),
});

/**
 * Build dotted `$set` paths so a partial answers update preserves other fields.
 *
 * @param {object|null|undefined} answers
 */
export const buildClientAssessmentAnswerSet = (answers) => {
    const picked = pickClientAssessmentAnswers(answers);
    return Object.fromEntries(
        Object.entries(picked).map(([key, value]) => [`answers.${key}`, value])
    );
};

/**
 * @param {import('mongoose').Document|object|null} doc
 */
export const mapClientAssessmentToPublic = (doc) => {
    if (!doc) return null;

    const plain = toPlainObject(doc);
    const id = toIdString(plain._id ?? plain.id);
    if (!id) return null;

    return {
        id,
        clientId: toIdString(plain.clientId),
        trainerId: toIdString(plain.trainerId),
        status: plain.status,
        answers: mapClientAssessmentAnswers(plain.answers),
        createdAt: toIso(plain.createdAt),
        updatedAt: toIso(plain.updatedAt),
        completedAt: toIso(plain.completedAt),
        correctsAssessmentId: toIdString(plain.correctsAssessmentId),
        revision:
            Number.isInteger(plain.revision) && plain.revision >= 1 ? plain.revision : 1,
    };
};
