/**
 * System health reference options.
 * Allergy and body-area labels are presentation-ready for Client Details.
 * Dietary restriction labels are left as product preference names.
 * `label` is the stored English display value. `labelAr` is response-only.
 */

export const HEALTH_REFERENCE_SEED_OPTIONS = Object.freeze([
    // --- Allergies ---
    { category: 'allergy', code: 'peanuts', label: 'Peanut Allergy', labelAr: 'حساسية الفول السوداني', sortOrder: 10 },
    { category: 'allergy', code: 'tree_nuts', label: 'Tree Nut Allergy', labelAr: 'حساسية المكسرات', sortOrder: 20 },
    { category: 'allergy', code: 'milk', label: 'Milk Allergy', labelAr: 'حساسية الحليب', sortOrder: 30 },
    { category: 'allergy', code: 'eggs', label: 'Egg Allergy', labelAr: 'حساسية البيض', sortOrder: 40 },
    { category: 'allergy', code: 'wheat', label: 'Wheat / Gluten Allergy', labelAr: 'حساسية القمح / الغلوتين', sortOrder: 50 },
    { category: 'allergy', code: 'soy', label: 'Soy Allergy', labelAr: 'حساسية الصويا', sortOrder: 60 },
    { category: 'allergy', code: 'fish', label: 'Fish Allergy', labelAr: 'حساسية السمك', sortOrder: 70 },
    { category: 'allergy', code: 'shellfish', label: 'Shellfish Allergy', labelAr: 'حساسية المحار', sortOrder: 80 },
    { category: 'allergy', code: 'sesame', label: 'Sesame Allergy', labelAr: 'حساسية السمسم', sortOrder: 90 },

    // --- Dietary restrictions (unchanged) ---
    { category: 'dietary_restriction', code: 'halal', label: 'Halal', labelAr: 'حلال', sortOrder: 10 },
    { category: 'dietary_restriction', code: 'kosher', label: 'Kosher', labelAr: 'كوشير', sortOrder: 20 },
    { category: 'dietary_restriction', code: 'vegetarian', label: 'Vegetarian', labelAr: 'نباتي', sortOrder: 30 },
    { category: 'dietary_restriction', code: 'vegan', label: 'Vegan', labelAr: 'نباتي صرف', sortOrder: 40 },
    { category: 'dietary_restriction', code: 'gluten_free', label: 'Gluten-free', labelAr: 'خالٍ من الغلوتين', sortOrder: 50 },
    { category: 'dietary_restriction', code: 'dairy_free', label: 'Dairy-free', labelAr: 'خالٍ من منتجات الألبان', sortOrder: 60 },
    { category: 'dietary_restriction', code: 'pescatarian', label: 'Pescatarian', labelAr: 'نباتي سمكي', sortOrder: 70 },
    { category: 'dietary_restriction', code: 'low_sodium', label: 'Low sodium', labelAr: 'قليل الصوديوم', sortOrder: 80 },

    // --- Body areas ---
    { category: 'body_area', code: 'lower_back', label: 'Lower Back Pain', labelAr: 'ألم أسفل الظهر', sortOrder: 10 },
    { category: 'body_area', code: 'upper_back', label: 'Upper Back Pain', labelAr: 'ألم أعلى الظهر', sortOrder: 20 },
    { category: 'body_area', code: 'neck', label: 'Neck Pain', labelAr: 'ألم الرقبة', sortOrder: 30 },
    { category: 'body_area', code: 'left_shoulder', label: 'Left Shoulder Pain', labelAr: 'ألم الكتف الأيسر', sortOrder: 40 },
    { category: 'body_area', code: 'right_shoulder', label: 'Right Shoulder Pain', labelAr: 'ألم الكتف الأيمن', sortOrder: 50 },
    { category: 'body_area', code: 'left_knee', label: 'Left Knee Pain', labelAr: 'ألم الركبة اليسرى', sortOrder: 60 },
    { category: 'body_area', code: 'right_knee', label: 'Right Knee Pain', labelAr: 'ألم الركبة اليمنى', sortOrder: 70 },
    { category: 'body_area', code: 'left_hip', label: 'Left Hip Pain', labelAr: 'ألم الورك الأيسر', sortOrder: 80 },
    { category: 'body_area', code: 'right_hip', label: 'Right Hip Pain', labelAr: 'ألم الورك الأيمن', sortOrder: 90 },
    { category: 'body_area', code: 'left_ankle', label: 'Left Ankle Pain', labelAr: 'ألم الكاحل الأيسر', sortOrder: 100 },
    { category: 'body_area', code: 'right_ankle', label: 'Right Ankle Pain', labelAr: 'ألم الكاحل الأيمن', sortOrder: 110 },
    { category: 'body_area', code: 'left_wrist', label: 'Left Wrist Pain', labelAr: 'ألم الرسغ الأيسر', sortOrder: 120 },
    { category: 'body_area', code: 'right_wrist', label: 'Right Wrist Pain', labelAr: 'ألم الرسغ الأيمن', sortOrder: 130 },
    { category: 'body_area', code: 'left_elbow', label: 'Left Elbow Pain', labelAr: 'ألم المرفق الأيسر', sortOrder: 140 },
    { category: 'body_area', code: 'right_elbow', label: 'Right Elbow Pain', labelAr: 'ألم المرفق الأيمن', sortOrder: 150 },
    { category: 'body_area', code: 'abdomen', label: 'Abdominal Pain', labelAr: 'ألم البطن', sortOrder: 160 },
    { category: 'body_area', code: 'chest', label: 'Chest Pain', labelAr: 'ألم الصدر', sortOrder: 170 },

    // --- Medical conditions ---
    { category: 'medical_condition', code: 'type_1_diabetes', label: 'Type 1 Diabetes', labelAr: 'السكري من النوع الأول', sortOrder: 10 },
    { category: 'medical_condition', code: 'type_2_diabetes', label: 'Type 2 Diabetes', labelAr: 'السكري من النوع الثاني', sortOrder: 20 },
    { category: 'medical_condition', code: 'thyroid_disorder', label: 'Thyroid Disorder', labelAr: 'اضطراب الغدة الدرقية', sortOrder: 30 },
    { category: 'medical_condition', code: 'hypertension', label: 'Hypertension (High Blood Pressure)', labelAr: 'ارتفاع ضغط الدم', sortOrder: 40 },
    { category: 'medical_condition', code: 'heart_condition', label: 'Heart Condition', labelAr: 'حالة قلبية', sortOrder: 50 },
    { category: 'medical_condition', code: 'asthma', label: 'Asthma', labelAr: 'الربو', sortOrder: 60 },
    { category: 'medical_condition', code: 'chronic_respiratory_condition', label: 'Chronic Respiratory Condition', labelAr: 'حالة تنفسية مزمنة', sortOrder: 70 },
    { category: 'medical_condition', code: 'epilepsy', label: 'Epilepsy', labelAr: 'الصرع', sortOrder: 80 },
    { category: 'medical_condition', code: 'multiple_sclerosis', label: 'Multiple Sclerosis', labelAr: 'التصلب المتعدد', sortOrder: 90 },
    { category: 'medical_condition', code: 'gerd', label: 'GERD (Acid Reflux)', labelAr: 'الارتجاع المعدي المريئي', sortOrder: 100 },
    { category: 'medical_condition', code: 'ibs', label: 'Irritable Bowel Syndrome (IBS)', labelAr: 'متلازمة القولون العصبي', sortOrder: 110 },
    { category: 'medical_condition', code: 'ibd', label: 'Inflammatory Bowel Disease (IBD)', labelAr: 'مرض الأمعاء الالتهابي', sortOrder: 120 },
    { category: 'medical_condition', code: 'kidney_disease', label: 'Kidney Disease', labelAr: 'مرض الكلى', sortOrder: 130 },
    { category: 'medical_condition', code: 'liver_disease', label: 'Liver Disease', labelAr: 'مرض الكبد', sortOrder: 140 },
    { category: 'medical_condition', code: 'anemia', label: 'Anemia', labelAr: 'فقر الدم', sortOrder: 150 },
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
