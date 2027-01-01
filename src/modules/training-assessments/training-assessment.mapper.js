import {
    BODY_COMPOSITION_NUMERIC_FIELDS,
    TRAINING_ASSESSMENT_SECTIONS,
    emptyTrainingAssessmentAnswers,
} from './training-assessment.constants.js';

const BODY_COMPOSITION_NUMERIC_FIELD_SET = new Set(BODY_COMPOSITION_NUMERIC_FIELDS);

const toIdString = (id) => (id != null ? (id.toString?.() ?? String(id)) : null);

const toIso = (value) => {
    if (value == null || value === '') return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const toPlainObject = (doc) =>
    typeof doc?.toObject === 'function' ? doc.toObject({ virtuals: true }) : (doc ?? {});

const mapOptionalString = (value, fallback = '') =>
    typeof value === 'string' ? value : fallback;

const mapOptionalNumber = (value) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

const mapSection = (source, emptySection) => {
    const input = source && typeof source === 'object' ? source : {};
    const mapped = {};
    for (const [key, fallback] of Object.entries(emptySection)) {
        if (BODY_COMPOSITION_NUMERIC_FIELD_SET.has(key)) {
            mapped[key] = mapOptionalNumber(input[key]);
        } else if (fallback === null) {
            mapped[key] = input[key] ?? null;
        } else {
            mapped[key] = mapOptionalString(input[key], fallback);
        }
    }
    return mapped;
};

/**
 * @param {object|null|undefined} answers
 */
export const mapTrainingAssessmentAnswers = (answers) => {
    const source = answers && typeof answers === 'object' ? answers : {};
    const empty = emptyTrainingAssessmentAnswers();
    const mapped = {};
    for (const section of TRAINING_ASSESSMENT_SECTIONS) {
        mapped[section] = mapSection(source[section], empty[section]);
    }
    return mapped;
};

/**
 * Keep only known nested answer keys from a validated payload.
 *
 * @param {object|null|undefined} answers
 */
export const pickTrainingAssessmentAnswers = (answers) => {
    if (!answers || typeof answers !== 'object') return {};

    const empty = emptyTrainingAssessmentAnswers();
    const picked = {};
    for (const section of TRAINING_ASSESSMENT_SECTIONS) {
        const sectionValue = answers[section];
        if (!sectionValue || typeof sectionValue !== 'object') continue;

        const sectionPicked = {};
        for (const key of Object.keys(empty[section])) {
            if (sectionValue[key] !== undefined) {
                sectionPicked[key] = sectionValue[key];
            }
        }
        if (Object.keys(sectionPicked).length > 0) {
            picked[section] = sectionPicked;
        }
    }
    return picked;
};

/**
 * Merge a partial nested answer payload onto a complete answers object.
 *
 * @param {object|null|undefined} base
 * @param {object|null|undefined} patch
 */
export const mergeTrainingAssessmentAnswers = (base, patch) => {
    const merged = mapTrainingAssessmentAnswers(base);
    const picked = pickTrainingAssessmentAnswers(patch);
    for (const [section, fields] of Object.entries(picked)) {
        merged[section] = {
            ...merged[section],
            ...fields,
        };
    }
    return merged;
};

/**
 * Build dotted `$set` paths so a partial nested update preserves other fields.
 *
 * @param {object|null|undefined} answers
 */
export const buildTrainingAssessmentAnswerSet = (answers) => {
    const picked = pickTrainingAssessmentAnswers(answers);
    const setFields = {};
    for (const [section, fields] of Object.entries(picked)) {
        for (const [key, value] of Object.entries(fields)) {
            setFields[`answers.${section}.${key}`] = value;
        }
    }
    return setFields;
};

/**
 * @param {import('mongoose').Document|object|null} doc
 */
export const mapTrainingAssessmentToPublic = (doc) => {
    if (!doc) return null;

    const plain = toPlainObject(doc);
    const id = toIdString(plain._id ?? plain.id);
    if (!id) return null;

    return {
        id,
        clientId: toIdString(plain.clientId),
        trainerId: toIdString(plain.trainerId),
        status: plain.status,
        answers: mapTrainingAssessmentAnswers(plain.answers),
        createdAt: toIso(plain.createdAt),
        updatedAt: toIso(plain.updatedAt),
        completedAt: toIso(plain.completedAt),
        correctsAssessmentId: toIdString(plain.correctsAssessmentId),
        revision:
            Number.isInteger(plain.revision) && plain.revision >= 1 ? plain.revision : 1,
    };
};
