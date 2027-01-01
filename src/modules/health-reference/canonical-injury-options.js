/**
 * Canonical injury options. Client Assessment values are the source of truth.
 * `none` and `other` are selection values, not catalog body-area rows.
 */

export const CANONICAL_INJURY_NONE = 'none';
export const CANONICAL_INJURY_OTHER = 'other';

export const CANONICAL_INJURY_VALUES = Object.freeze([
    'none',
    'neck',
    'shoulder',
    'upper_back',
    'lower_back',
    'elbow',
    'wrist',
    'hip',
    'knee',
    'ankle',
    'foot',
    'other',
]);

export const CANONICAL_INJURY_CATALOG_CODES = Object.freeze([
    'neck',
    'shoulder',
    'upper_back',
    'lower_back',
    'elbow',
    'wrist',
    'hip',
    'knee',
    'ankle',
    'foot',
]);

export const CANONICAL_INJURY_CATALOG_CODE_SET = new Set(CANONICAL_INJURY_CATALOG_CODES);

export const CANONICAL_INJURY_CATALOG_OPTIONS = Object.freeze([
    Object.freeze({
        code: 'neck',
        label: 'Neck',
        labelAr: 'الرقبة',
        sortOrder: 10,
    }),
    Object.freeze({
        code: 'shoulder',
        label: 'Shoulder',
        labelAr: 'الكتف',
        sortOrder: 20,
    }),
    Object.freeze({
        code: 'upper_back',
        label: 'Upper Back',
        labelAr: 'أعلى الظهر',
        sortOrder: 30,
    }),
    Object.freeze({
        code: 'lower_back',
        label: 'Lower Back',
        labelAr: 'أسفل الظهر',
        sortOrder: 40,
    }),
    Object.freeze({
        code: 'elbow',
        label: 'Elbow',
        labelAr: 'المرفق',
        sortOrder: 50,
    }),
    Object.freeze({
        code: 'wrist',
        label: 'Wrist',
        labelAr: 'الرسغ',
        sortOrder: 60,
    }),
    Object.freeze({
        code: 'hip',
        label: 'Hip',
        labelAr: 'الورك',
        sortOrder: 70,
    }),
    Object.freeze({
        code: 'knee',
        label: 'Knee',
        labelAr: 'الركبة',
        sortOrder: 80,
    }),
    Object.freeze({
        code: 'ankle',
        label: 'Ankle',
        labelAr: 'الكاحل',
        sortOrder: 90,
    }),
    Object.freeze({
        code: 'foot',
        label: 'Foot',
        labelAr: 'القدم',
        sortOrder: 100,
    }),
]);

/**
 * Legacy catalog body-area codes mapped onto canonical injury codes.
 * `abdomen` and `chest` have no canonical equivalent and stay unmapped.
 */
export const LEGACY_BODY_AREA_TO_CANONICAL = Object.freeze({
    left_shoulder: 'shoulder',
    right_shoulder: 'shoulder',
    left_elbow: 'elbow',
    right_elbow: 'elbow',
    left_wrist: 'wrist',
    right_wrist: 'wrist',
    left_hip: 'hip',
    right_hip: 'hip',
    left_knee: 'knee',
    right_knee: 'knee',
    left_ankle: 'ankle',
    right_ankle: 'ankle',
});

export const LEGACY_BODY_AREA_CODES = Object.freeze([
    ...Object.keys(LEGACY_BODY_AREA_TO_CANONICAL),
    'abdomen',
    'chest',
]);

export const mapLegacyBodyAreaCode = (code) => {
    const normalized = String(code ?? '').trim();
    if (!normalized) return null;
    if (CANONICAL_INJURY_CATALOG_CODE_SET.has(normalized)) return normalized;
    return LEGACY_BODY_AREA_TO_CANONICAL[normalized] ?? null;
};
