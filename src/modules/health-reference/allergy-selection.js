/**
 * Allergy catalog selection rules.
 * `none` and `other` are catalog options, not ordinary food-allergy profile records.
 */

import { ApiError } from '../../utils/ApiError.js';
import {
    CANONICAL_ALLERGY_NONE,
    CANONICAL_ALLERGY_SPECIAL_CODE_SET,
} from './canonical-allergy-options.js';
import {
    loadHealthOptionsMap,
    validateHealthOptionIdsForCategory,
} from './health-reference.helpers.js';

const trimCustomAllergies = (values) =>
    (Array.isArray(values) ? values : [])
        .map((value) => String(value ?? '').trim())
        .filter(Boolean);

const codesForIds = (ids, optionMap) =>
    ids.map((id) => optionMap.get(String(id))?.code).filter(Boolean);

export const allergyNoneConflictsWithSelection = ({
    codes = [],
    customAllergies = [],
} = {}) => {
    if (!codes.includes(CANONICAL_ALLERGY_NONE)) {
        return false;
    }
    return codes.length > 1 || trimCustomAllergies(customAllergies).length > 0;
};

export const assertAllergyNoneExclusive = ({
    codes = [],
    customAllergies = [],
    fieldName = 'allergyOptionIds',
} = {}) => {
    if (!allergyNoneConflictsWithSelection({ codes, customAllergies })) {
        return;
    }
    throw new ApiError(400, 'Validation failed', [
        {
            field: fieldName,
            message: 'none cannot be combined with other allergy options',
        },
    ]);
};

export const stripSpecialAllergyOptionIds = (ids, optionMap) =>
    (Array.isArray(ids) ? ids : []).filter((id) => {
        const code = optionMap.get(String(id))?.code;
        return !CANONICAL_ALLERGY_SPECIAL_CODE_SET.has(code);
    });

/**
 * Validate catalog allergy IDs and enforce `none` exclusivity.
 * Registration keeps `none`/`other` IDs so review can display the catalog labels.
 */
export const validateAllergyCatalogSelection = async ({
    requestedIds,
    customAllergies,
    existingIds = [],
    fieldName = 'allergyOptionIds',
    session,
} = {}) => {
    const validatedIds = await validateHealthOptionIdsForCategory({
        category: 'allergy',
        requestedIds,
        existingIds,
        fieldName,
        session,
    });

    if (validatedIds === undefined) {
        if (customAllergies !== undefined) {
            return { allergyOptionIds: undefined, allergies: customAllergies };
        }
        return { allergyOptionIds: undefined, allergies: undefined };
    }

    const optionMap = await loadHealthOptionsMap(validatedIds, session);
    const codes = codesForIds(validatedIds, optionMap);
    assertAllergyNoneExclusive({
        codes,
        customAllergies,
        fieldName,
    });

    return {
        allergyOptionIds: validatedIds,
        allergies: customAllergies,
        codes,
        optionMap,
    };
};

/**
 * Normalize allergy writes for Nutrition Profile persistence.
 * `none` clears catalog IDs and custom strings.
 * `other` is omitted from stored IDs; custom text stays in `allergies`.
 */
export const normalizeNutritionAllergySelection = async ({
    allergyOptionIds,
    allergies,
    existingIds = [],
    fieldName = 'allergyOptionIds',
    session,
} = {}) => {
    if (allergyOptionIds === undefined && allergies === undefined) {
        return { allergyOptionIds: undefined, allergies: undefined };
    }

    if (allergyOptionIds === undefined) {
        return { allergyOptionIds: undefined, allergies };
    }

    const selection = await validateAllergyCatalogSelection({
        requestedIds: allergyOptionIds,
        customAllergies: allergies,
        existingIds,
        fieldName,
        session,
    });

    if (selection.codes?.includes(CANONICAL_ALLERGY_NONE)) {
        return {
            allergyOptionIds: [],
            allergies: [],
        };
    }

    return {
        allergyOptionIds: stripSpecialAllergyOptionIds(
            selection.allergyOptionIds,
            selection.optionMap
        ),
        allergies,
    };
};

export { CANONICAL_ALLERGY_NONE };
