/**
 * System health reference options.
 * Allergy labels match the current Client Assessment allergy options.
 * Body-area labels are presentation-ready for Client Details.
 * Dietary restriction labels are left as product preference names.
 * `label` is the stored English display value. `labelAr` is response-only.
 */

import { CANONICAL_ALLERGY_CATALOG_OPTIONS } from './canonical-allergy-options.js';
import { CANONICAL_INJURY_CATALOG_OPTIONS } from './canonical-injury-options.js';

export const HEALTH_REFERENCE_SEED_OPTIONS = Object.freeze([
    // --- Allergies: canonical Client Assessment current codes ---
    ...CANONICAL_ALLERGY_CATALOG_OPTIONS.map((item) => ({
        category: 'allergy',
        code: item.code,
        label: item.label,
        labelAr: item.labelAr,
        sortOrder: item.sortOrder,
    })),

    // --- Dietary restrictions (unchanged) ---
    { category: 'dietary_restriction', code: 'halal', label: 'Halal', labelAr: 'حلال', sortOrder: 10 },
    { category: 'dietary_restriction', code: 'kosher', label: 'Kosher', labelAr: 'كوشير', sortOrder: 20 },
    { category: 'dietary_restriction', code: 'vegetarian', label: 'Vegetarian', labelAr: 'نباتي', sortOrder: 30 },
    { category: 'dietary_restriction', code: 'vegan', label: 'Vegan', labelAr: 'نباتي صرف', sortOrder: 40 },
    { category: 'dietary_restriction', code: 'gluten_free', label: 'Gluten-free', labelAr: 'خالٍ من الغلوتين', sortOrder: 50 },
    { category: 'dietary_restriction', code: 'dairy_free', label: 'Dairy-free', labelAr: 'خالٍ من منتجات الألبان', sortOrder: 60 },
    { category: 'dietary_restriction', code: 'pescatarian', label: 'Pescatarian', labelAr: 'نباتي سمكي', sortOrder: 70 },
    { category: 'dietary_restriction', code: 'low_sodium', label: 'Low sodium', labelAr: 'قليل الصوديوم', sortOrder: 80 },

    // --- Body areas: canonical Client Assessment injury codes ---
    ...CANONICAL_INJURY_CATALOG_OPTIONS.map((item) => ({
        category: 'body_area',
        code: item.code,
        label: item.label,
        labelAr: item.labelAr,
        sortOrder: item.sortOrder,
    })),

    // --- Medical conditions: canonical Client Assessment codes ---
    { category: 'medical_condition', code: 'none_healthy_baseline', label: 'None reported', labelAr: 'لا توجد حالات مبلغ عنها', sortOrder: 10 },
    { category: 'medical_condition', code: 'pcos', label: 'PCOS', labelAr: 'متلازمة تكيس المبايض', sortOrder: 20 },
    { category: 'medical_condition', code: 'gastric_issues_ibs_gerd', label: 'Diagnosed Digestive Condition (e.g. IBS or GERD)', labelAr: 'حالة هضمية مشخصة (مثل القولون العصبي أو الارتجاع)', sortOrder: 30 },
    { category: 'medical_condition', code: 'insulin_resistance_prediabetes', label: 'Insulin Resistance / Prediabetes', labelAr: 'مقاومة الإنسولين / مقدمات السكري', sortOrder: 40 },
    { category: 'medical_condition', code: 'thyroid_disorder', label: 'Thyroid Condition', labelAr: 'حالة في الغدة الدرقية', sortOrder: 50 },
    { category: 'medical_condition', code: 'chronic_fatigue', label: 'Diagnosed Chronic Fatigue', labelAr: 'إرهاق مزمن مشخص', sortOrder: 60 },
    { category: 'medical_condition', code: 'hypertension', label: 'High Blood Pressure', labelAr: 'ارتفاع ضغط الدم', sortOrder: 70 },
    { category: 'medical_condition', code: 'dyslipidemia', label: 'High Cholesterol / Lipid Disorder', labelAr: 'ارتفاع الكوليسترول / اضطراب دهون الدم', sortOrder: 80 },
    { category: 'medical_condition', code: 'diabetes', label: 'Diabetes', labelAr: 'السكري', sortOrder: 90 },
    { category: 'medical_condition', code: 'other', label: 'Other Diagnosed Condition', labelAr: 'حالة مشخصة أخرى', sortOrder: 100 },
]);

/** Label-only patch set for scoped catalog updates (excludes dietary). */
export const HEALTH_REFERENCE_LABEL_UPDATES = Object.freeze(
    HEALTH_REFERENCE_SEED_OPTIONS.filter(
        (item) =>
            item.category === 'allergy' || item.category === 'body_area'
    ).map((item) =>
        Object.freeze({
            category: item.category,
            code: item.code,
            label: item.label,
        })
    )
);
