/**
 * Canonical allergy options. Client Assessment current values are the source of truth.
 * `none` and `other` are catalog selection values, not ordinary food-allergy records.
 */

export const CANONICAL_ALLERGY_NONE = 'none';
export const CANONICAL_ALLERGY_OTHER = 'other';

export const CANONICAL_ALLERGY_FOOD_CODES = Object.freeze([
    'peanuts',
    'tree_nuts',
    'milk',
    'eggs',
    'wheat',
    'soy',
    'fish',
    'shellfish',
    'sesame',
]);

export const CANONICAL_ALLERGY_VALUES = Object.freeze([
    CANONICAL_ALLERGY_NONE,
    ...CANONICAL_ALLERGY_FOOD_CODES,
    CANONICAL_ALLERGY_OTHER,
]);

export const CANONICAL_ALLERGY_FOOD_CODE_SET = new Set(CANONICAL_ALLERGY_FOOD_CODES);
export const CANONICAL_ALLERGY_SPECIAL_CODE_SET = new Set([
    CANONICAL_ALLERGY_NONE,
    CANONICAL_ALLERGY_OTHER,
]);
export const CANONICAL_ALLERGY_CODE_SET = new Set(CANONICAL_ALLERGY_VALUES);

export const CANONICAL_ALLERGY_CATALOG_OPTIONS = Object.freeze([
    Object.freeze({
        code: 'none',
        label: 'None',
        labelAr: 'لا توجد',
        sortOrder: 5,
    }),
    Object.freeze({
        code: 'peanuts',
        label: 'Peanuts',
        labelAr: 'فول سوداني',
        sortOrder: 10,
    }),
    Object.freeze({
        code: 'tree_nuts',
        label: 'Tree nuts',
        labelAr: 'مكسرات',
        sortOrder: 20,
    }),
    Object.freeze({
        code: 'milk',
        label: 'Milk',
        labelAr: 'حليب',
        sortOrder: 30,
    }),
    Object.freeze({
        code: 'eggs',
        label: 'Eggs',
        labelAr: 'بيض',
        sortOrder: 40,
    }),
    Object.freeze({
        code: 'wheat',
        label: 'Wheat',
        labelAr: 'قمح',
        sortOrder: 50,
    }),
    Object.freeze({
        code: 'soy',
        label: 'Soy',
        labelAr: 'صويا',
        sortOrder: 60,
    }),
    Object.freeze({
        code: 'fish',
        label: 'Fish',
        labelAr: 'سمك',
        sortOrder: 70,
    }),
    Object.freeze({
        code: 'shellfish',
        label: 'Shellfish',
        labelAr: 'محار',
        sortOrder: 80,
    }),
    Object.freeze({
        code: 'sesame',
        label: 'Sesame',
        labelAr: 'سمسم',
        sortOrder: 90,
    }),
    Object.freeze({
        code: 'other',
        label: 'Other',
        labelAr: 'أخرى',
        sortOrder: 100,
    }),
]);
