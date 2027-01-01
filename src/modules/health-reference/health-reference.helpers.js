import mongoose from 'mongoose';
import HealthReferenceOption from './health-reference.model.js';
import { ApiError } from '../../utils/ApiError.js';
import { HEALTH_REFERENCE_CATEGORIES } from './health-reference.constants.js';
import {
    CANONICAL_ALLERGY_NONE,
    CANONICAL_ALLERGY_OTHER,
    CANONICAL_ALLERGY_SPECIAL_CODE_SET,
} from './canonical-allergy-options.js';
import {
    HEALTH_REFERENCE_DEFAULT_LOCALE,
    localizeHealthReferenceLabel,
} from './health-reference.locale.js';
import { HEALTH_REFERENCE_SEED_OPTIONS } from './health-reference.seed-data.js';

export const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

/**
 * Return the canonical lowercase form of a health-reference ObjectId, or null.
 * @param {string|import('mongoose').Types.ObjectId} id
 * @returns {string|null}
 */
export const normalizeObjectIdString = (id) => {
    if (typeof id !== 'string' && !(id instanceof mongoose.Types.ObjectId)) {
        return null;
    }
    const normalized = String(id).toLowerCase();
    return isValidObjectId(normalized) ? normalized : null;
};

/**
 * Dedupe ObjectId strings preserving first occurrence order.
 * @param {string[]|undefined} ids
 * @returns {string[]}
 */
export const dedupeObjectIdStrings = (ids) => {
    if (!Array.isArray(ids)) {
        return [];
    }
    const seen = new Set();
    const out = [];
    for (const raw of ids) {
        const id = normalizeObjectIdString(String(raw));
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        out.push(id);
    }
    return out;
};

/**
 * @param {import('mongoose').Document|object|null|undefined} option
 * @param {string} [locale]
 */
export const mapHealthReferenceOptionToPublic = (
    option,
    locale = HEALTH_REFERENCE_DEFAULT_LOCALE
) => {
    if (!option) {
        return null;
    }
    const plain =
        typeof option.toObject === 'function'
            ? option.toObject({ virtuals: true })
            : option;

    return {
        id: String(plain._id ?? plain.id),
        code: plain.code,
        label: localizeHealthReferenceLabel(plain, locale),
        category: plain.category,
    };
};

/**
 * Map ordered option ids to public option objects (missing ids omitted).
 * @param {string[]} orderedIds
 * @param {Map<string, object>} byId
 * @param {string} [locale]
 */
export const mapOrderedHealthOptions = (
    orderedIds,
    byId,
    locale = HEALTH_REFERENCE_DEFAULT_LOCALE
) => {
    if (!Array.isArray(orderedIds)) {
        return [];
    }
    const options = [];
    for (const id of orderedIds) {
        const key = normalizeObjectIdString(id) ?? String(id);
        const doc = byId.get(key);
        if (doc) {
            options.push(mapHealthReferenceOptionToPublic(doc, locale));
        }
    }
    return options;
};

/**
 * Load options by id into a Map keyed by id string.
 * @param {string[]} ids
 * @param {import('mongoose').ClientSession} [session]
 */
export const loadHealthOptionsMap = async (ids, session) => {
    const unique = dedupeObjectIdStrings(ids);
    if (unique.length === 0) {
        return new Map();
    }

    let query = HealthReferenceOption.find({ _id: { $in: unique } });
    if (session) {
        query = query.session(session);
    }
    const docs = await query;
    const map = new Map();
    for (const doc of docs) {
        map.set(doc._id.toString(), doc);
    }
    return map;
};

/**
 * Validate selections for one category.
 *
 * @param {object} params
 * @param {string} params.category
 * @param {string[]|undefined} params.requestedIds
 * @param {string[]|undefined} params.existingIds — retained inactive allowed
 * @param {string} params.fieldName — API error field path
 * @param {import('mongoose').ClientSession} [params.session]
 * @returns {Promise<string[]>} validated lowercase id strings
 */
export const validateHealthOptionIdsForCategory = async ({
    category,
    requestedIds,
    existingIds = [],
    fieldName,
    session,
}) => {
    if (requestedIds === undefined) {
        return undefined;
    }

    const errors = [];
    for (const id of requestedIds) {
        if (!normalizeObjectIdString(id)) {
            errors.push({
                field: fieldName,
                message: 'Must be a valid ObjectId',
            });
        }
    }
    if (errors.length) {
        throw new ApiError(400, 'Validation failed', errors);
    }

    const normalized = dedupeObjectIdStrings(requestedIds);
    const existingSet = new Set(
        dedupeObjectIdStrings(existingIds).map(String)
    );

    if (normalized.length === 0) {
        return [];
    }

    const dupCount = Array.isArray(requestedIds) ? requestedIds.length : 0;
    if (dupCount !== normalized.length) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: fieldName,
                message: 'IDs must be unique',
            },
        ]);
    }

    let query = HealthReferenceOption.find({
        _id: { $in: normalized },
    });
    if (session) {
        query = query.session(session);
    }
    const docs = await query;

    const byId = new Map(docs.map((d) => [d._id.toString(), d]));

    for (const id of normalized) {
        const doc = byId.get(id);
        if (!doc) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: fieldName,
                    message: `Unknown health reference option: ${id}`,
                },
            ]);
        }
        if (doc.category !== category) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: fieldName,
                    message: `Option ${id} is not a ${category} reference`,
                },
            ]);
        }
        if (doc.status === 'inactive' && !existingSet.has(id)) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: fieldName,
                    message: `Option ${doc.code} is inactive and cannot be newly selected`,
                },
            ]);
        }
    }

    return normalized;
};

/**
 * Legacy string labels with no catalog match (for display of custom / unmigrated values).
 * @param {string[]} legacyStrings
 * @param {Array<{ code: string, label: string }>} selectedOptions
 */
export const computeUnmappedLegacyStrings = (legacyStrings, selectedOptions) => {
    if (!Array.isArray(legacyStrings) || legacyStrings.length === 0) {
        return [];
    }

    const known = new Set();
    for (const opt of selectedOptions ?? []) {
        known.add(String(opt.code).toLowerCase());
        known.add(String(opt.label).toLowerCase());
    }

    return legacyStrings.filter((raw) => {
        const trimmed = String(raw).trim();
        if (!trimmed) {
            return false;
        }
        const lower = trimmed.toLowerCase();
        const asCode = lower.replace(/\s+/g, '_').replace(/-/g, '_');
        return !known.has(lower) && !known.has(asCode);
    });
};

/**
 * @param {object} publicProfile — from getPublicProfile()
 * @param {string} [locale]
 */
export const enrichClientPublicProfileWithInjuryAreas = async (
    publicProfile,
    locale = HEALTH_REFERENCE_DEFAULT_LOCALE
) => {
    if (!publicProfile) {
        return publicProfile;
    }

    const ids = publicProfile.injuryAreaOptionIds ?? [];
    const medicalConditionIds = publicProfile.medicalConditionOptionIds ?? [];
    const map = await loadHealthOptionsMap([...ids, ...medicalConditionIds]);
    const injuryAreaOptions = mapOrderedHealthOptions(ids, map, locale);
    const medicalConditionOptions = mapOrderedHealthOptions(
        medicalConditionIds,
        map,
        locale
    );

    return {
        ...publicProfile,
        injuryAreaOptions,
        medicalConditionOptions,
    };
};

export const validateMedicalConditionRules = async ({
    optionIds = [],
    otherText = null,
    fieldName = 'medicalConditionOptionIds',
    otherFieldName = 'medicalConditionOther',
    session,
}) => {
    const normalizedOther =
        otherText === '' || otherText == null ? '' : String(otherText).trim();

    if (normalizedOther) {
        const canonicalLabels = new Set();
        for (const item of HEALTH_REFERENCE_SEED_OPTIONS) {
            if (item.category !== 'medical_condition') continue;
            if (item.label) canonicalLabels.add(item.label.trim().toLowerCase());
            if (item.labelAr) canonicalLabels.add(item.labelAr.trim().toLowerCase());
        }
        if (canonicalLabels.has(normalizedOther.toLowerCase())) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: otherFieldName,
                    message:
                        'Known medical condition labels cannot be stored in medicalConditionOther',
                },
            ]);
        }
    }

    const ids = dedupeObjectIdStrings(optionIds);
    if (ids.length === 0) {
        return;
    }

    const optionsById = await loadHealthOptionsMap(ids, session);
    const hasNoneBaseline = ids.some(
        (id) => optionsById.get(id)?.code === 'none_healthy_baseline'
    );

    if (!hasNoneBaseline) {
        return;
    }

    if (ids.length > 1) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: fieldName,
                message:
                    'None reported cannot be combined with other medical conditions',
            },
        ]);
    }

    if (normalizedOther) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: otherFieldName,
                message:
                    'None reported cannot be combined with custom medical condition text',
            },
        ]);
    }
};

export { HEALTH_REFERENCE_CATEGORIES };
