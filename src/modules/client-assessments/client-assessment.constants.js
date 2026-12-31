/** Closed answer values shared with the frontend assessment form. */

export const CLIENT_ASSESSMENT_STATUSES = Object.freeze(['draft', 'completed']);

export const CLIENT_ASSESSMENT_INITIAL_REVISION = 1;
export const CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const CLIENT_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const CLIENT_ASSESSMENT_STALE_REVISION = 'STALE_REVISION';

export const CLIENT_ASSESSMENT_PRIMARY_GOALS = Object.freeze([
    'weight_loss',
    'muscle_gain',
    'body_recomposition',
    'general_health',
    'strength_performance',
    'energy_fitness',
    'digestive_health',
    'other',
]);

export const CLIENT_ASSESSMENT_ADDITIONAL_GOALS = Object.freeze([
    'muscle_definition',
    'strength',
    'cardiovascular_endurance',
    'mobility_flexibility',
    'energy_levels',
    'sleep_quality',
    'sustainable_eating_habits',
    'digestive_health',
    'sports_performance',
]);

/** Historical multi-select goals. Preserved on existing records; still accepted on writes. */
export const CLIENT_ASSESSMENT_LEGACY_GOALS = Object.freeze([
    'weight_loss_fat_reduction',
    'lean_muscle_gain_hypertrophy',
    'body_recomposition_tone',
    'metabolic_health_insulin_sensitivity',
    'gut_health_digestion',
    'athletic_performance_endurance',
]);

export const CLIENT_ASSESSMENT_GOALS = Object.freeze([
    ...CLIENT_ASSESSMENT_ADDITIONAL_GOALS,
    ...CLIENT_ASSESSMENT_LEGACY_GOALS,
]);

export const CLIENT_ASSESSMENT_CURRENT_SYMPTOMS = Object.freeze([
    'none',
    'low_energy',
    'poor_concentration',
    'headaches',
    'dizziness',
    'shortness_of_breath',
    'bloating',
    'heartburn',
    'irregular_bowel_habits',
    'poor_appetite',
    'nausea',
    'other',
]);

/** Historical symptom values. Preserved on existing records; still accepted on writes. */
export const CLIENT_ASSESSMENT_LEGACY_SYMPTOMS = Object.freeze([
    'chronic_low_energy',
    'muscle_weakness_poor_stability',
    'constant_bloating_gi_distress',
    'brain_fog_poor_clarity',
    'joint_pain_resistance_training',
    'chronic_soreness_poor_recovery',
]);

export const CLIENT_ASSESSMENT_SYMPTOMS = Object.freeze([
    ...CLIENT_ASSESSMENT_CURRENT_SYMPTOMS,
    ...CLIENT_ASSESSMENT_LEGACY_SYMPTOMS,
]);

export const CLIENT_ASSESSMENT_INJURIES = Object.freeze([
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

export const CLIENT_ASSESSMENT_PRIMARY_GOAL_OTHER_MAX_LENGTH = 200;
export const CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH = 200;
export const CLIENT_ASSESSMENT_INJURIES_OTHER_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE = Object.freeze([
    'never_tried_structured_plan',
    'followed_plan_maintained_results',
    'struggled_long_term_adherence',
    'experienced_metabolic_rebound',
    'other',
]);

export const CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE_DETAILS_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_SLEEP = Object.freeze(['poor', 'fair', 'optimal']);

export const CLIENT_ASSESSMENT_ACTIVITY = Object.freeze([
    'sedentary',
    'lightly_active',
    'moderately_active',
    'highly_active',
]);

export const CLIENT_ASSESSMENT_STRESS = Object.freeze(['low', 'moderate', 'high']);

export const CLIENT_ASSESSMENT_CONDITIONS = Object.freeze([
    'none_healthy_baseline',
    'pcos',
    'gastric_issues_ibs_gerd',
    'insulin_resistance_prediabetes',
    'thyroid_disorder',
    'chronic_fatigue',
    'hypertension',
    'dyslipidemia',
    'diabetes',
    'other',
]);

export const CLIENT_ASSESSMENT_CONDITIONS_DETAILS_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_CURRENT_ALLERGIES = Object.freeze([
    'none',
    'peanuts',
    'tree_nuts',
    'milk',
    'eggs',
    'wheat',
    'soy',
    'fish',
    'shellfish',
    'sesame',
    'other',
]);

/** Historical allergy values. Preserved on existing records; still accepted on writes. */
export const CLIENT_ASSESSMENT_LEGACY_ALLERGIES = Object.freeze([
    'dairy_lactose_whey',
    'gluten_wheat',
    'nuts_soy_eggs',
]);

export const CLIENT_ASSESSMENT_ALLERGIES = Object.freeze([
    ...CLIENT_ASSESSMENT_CURRENT_ALLERGIES,
    ...CLIENT_ASSESSMENT_LEGACY_ALLERGIES,
]);

export const CLIENT_ASSESSMENT_ALLERGIES_DETAILS_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_MEDICATIONS = Object.freeze(['none', 'reported']);

export const CLIENT_ASSESSMENT_SUPPLEMENTS = Object.freeze([
    'none',
    'protein',
    'creatine',
    'vitamins_minerals',
    'pre_workout',
    'other',
]);

export const CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH = 500;
export const CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_MEAL_FREQUENCY = Object.freeze([
    'one_to_two_large_meals',
    'three_structured_meals',
    'four_plus_meals_snacking',
]);

export const CLIENT_ASSESSMENT_HYDRATION = Object.freeze([
    'inadequate',
    'moderate',
    'excellent',
]);

export const CLIENT_ASSESSMENT_CAFFEINE = Object.freeze([
    'none_minimal',
    'one_to_two_cups',
    'three_plus_cups',
]);

export const CLIENT_ASSESSMENT_BREAKFAST = Object.freeze([
    'fasted_black_coffee',
    'high_protein',
    'carb_focused',
]);

export const CLIENT_ASSESSMENT_LUNCH = Object.freeze([
    'protein_greens_salad',
    'complex_carbs_protein',
    'fast_food_quick_sandwich',
]);

export const CLIENT_ASSESSMENT_DINNER = Object.freeze([
    'balanced_whole_foods',
    'light_option',
    'heavy_restaurant_late_delivery',
]);

export const CLIENT_ASSESSMENT_EATING_BEHAVIORS = Object.freeze([
    'none',
    'skips_breakfast_fasts_early',
    'stress_emotional_eating',
    'sugar_carb_cravings',
    'convenience_foods_takeout',
    'post_meal_bloating',
    'late_night_snacking',
]);

export const CLIENT_ASSESSMENT_DIET_DETAILS_MAX_LENGTH = 500;

export const CLIENT_ASSESSMENT_PHASES = Object.freeze([
    'caloric_deficit',
    'caloric_surplus',
    'maintenance_reverse',
]);

export const CLIENT_ASSESSMENT_MACRO_FOCUS = Object.freeze([
    'high_protein_low_carb_med_fat',
    'balanced_macros',
    'high_protein_mod_carb_low_fat',
]);

export const CLIENT_ASSESSMENT_FOLLOW_UP = Object.freeze([
    'one_week',
    'two_weeks',
    'four_weeks',
]);

export const CLIENT_ASSESSMENT_CONDITION_NONE = 'none_healthy_baseline';
export const CLIENT_ASSESSMENT_ALLERGY_NONE = 'none';
export const CLIENT_ASSESSMENT_SYMPTOM_NONE = 'none';
export const CLIENT_ASSESSMENT_SUPPLEMENT_NONE = 'none';
export const CLIENT_ASSESSMENT_INJURY_NONE = 'none';
export const CLIENT_ASSESSMENT_EATING_BEHAVIOR_NONE = 'none';

export const emptyClientAssessmentAnswers = () => ({
    primaryGoal: null,
    primaryGoalOther: '',
    goals: [],
    symptoms: [],
    symptomsOther: '',
    injuries: [],
    injuriesOther: '',
    nutritionExperience: null,
    nutritionExperienceDetails: '',
    sleep: null,
    activity: null,
    stress: null,
    conditions: [],
    conditionsDetails: '',
    allergies: [],
    allergiesDetails: '',
    medications: null,
    medicationsDetails: '',
    supplements: [],
    supplementsDetails: '',
    mealFrequency: null,
    hydration: null,
    caffeine: null,
    breakfast: null,
    lunch: null,
    dinner: null,
    eatingBehaviors: [],
    dietDetails: '',
    nutritionPhase: null,
    macroFocus: null,
    followUp: null,
});
