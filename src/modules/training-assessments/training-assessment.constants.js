/** Closed answer values for the trainer-only Training Assessment. */

export const TRAINING_ASSESSMENT_STATUSES = Object.freeze(['draft', 'completed']);

export const TRAINING_ASSESSMENT_INITIAL_REVISION = 1;
export const TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const TRAINING_ASSESSMENT_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const TRAINING_ASSESSMENT_STALE_REVISION = 'STALE_REVISION';
export const TRAINING_ASSESSMENT_INCOMPLETE = 'INCOMPLETE_TRAINING_ASSESSMENT';

export const TRAINING_ASSESSMENT_TEXT_MAX_LENGTH = 500;
export const TRAINING_ASSESSMENT_NOTES_MAX_LENGTH = 1000;

export const TRAINING_ASSESSMENT_HEIGHT_CM_MIN = 50;
export const TRAINING_ASSESSMENT_HEIGHT_CM_MAX = 250;
export const TRAINING_ASSESSMENT_WEIGHT_KG_MIN = 20;
export const TRAINING_ASSESSMENT_WEIGHT_KG_MAX = 300;
export const TRAINING_ASSESSMENT_BODY_FAT_PERCENT_MAX = 70;
export const TRAINING_ASSESSMENT_SKELETAL_MUSCLE_MASS_KG_MAX = 150;
export const TRAINING_ASSESSMENT_TOTAL_BODY_WATER_L_MAX = 100;
export const TRAINING_ASSESSMENT_TORSO_CIRCUMFERENCE_CM_MAX = 250;
export const TRAINING_ASSESSMENT_LIMB_CIRCUMFERENCE_CM_MAX = 150;

export const TRAINING_ASSESSMENT_PREVIOUS_EXPERIENCE = Object.freeze([
    'none',
    'beginner',
    'intermediate',
    'advanced',
]);

export const TRAINING_ASSESSMENT_CONSISTENCY = Object.freeze([
    'none',
    'occasional',
    'regular',
    'highly_consistent',
]);

export const TRAINING_ASSESSMENT_LAST_REGULAR = Object.freeze([
    'currently_training',
    'within_3_months',
    'within_6_months',
    'within_1_year',
    'more_than_1_year',
    'never',
]);

export const TRAINING_ASSESSMENT_PREFERRED_TIME = Object.freeze([
    'morning',
    'afternoon',
    'evening',
    'flexible',
]);

export const TRAINING_ASSESSMENT_RATINGS = Object.freeze([
    'poor',
    'fair',
    'good',
    'excellent',
]);

export const TRAINING_ASSESSMENT_MEDICAL_CLEARANCE = Object.freeze([
    'not_required',
    'pending',
    'cleared',
    'not_cleared',
]);

export const TRAINING_ASSESSMENT_LEVELS = Object.freeze([
    'beginner',
    'intermediate',
    'advanced',
]);

export const TRAINING_ASSESSMENT_FOCUS = Object.freeze([
    'strength',
    'hypertrophy',
    'endurance',
    'fat_loss',
    'mobility',
    'general_fitness',
    'sport_performance',
    'other',
]);

export const TRAINING_ASSESSMENT_APPROACH = Object.freeze([
    'machine_based',
    'free_weights',
    'bodyweight',
    'mixed',
    'low_impact',
    'sport_specific',
]);

export const TRAINING_ASSESSMENT_READINESS = Object.freeze([
    'not_ready',
    'ready_with_modifications',
    'ready',
]);

export const TRAINING_ASSESSMENT_SECTIONS = Object.freeze([
    'trainingBackground',
    'physicalAssessment',
    'trainingLimitations',
    'trainingRecommendations',
    'trainerEvaluation',
    'bodyComposition',
]);

export const BODY_COMPOSITION_NUMERIC_FIELDS = Object.freeze([
    'heightCm',
    'currentWeightKg',
    'bodyFatPercent',
    'skeletalMuscleMassKg',
    'totalBodyWaterL',
    'visceralFatLevel',
    'waistCm',
    'hipCm',
    'chestCm',
    'rightArmCm',
    'leftArmCm',
    'rightThighCm',
    'leftThighCm',
    'rightCalfCm',
    'leftCalfCm',
    'targetWeightKg',
    'targetBodyFatPercent',
    'targetSkeletalMuscleMassKg',
]);

export const BODY_COMPOSITION_TEXT_FIELDS = Object.freeze([
    'bodyCompositionAssessment',
    'measurementNotes',
]);

export const TRAINING_BACKGROUND_FIELDS = Object.freeze([
    'previousTrainingExperience',
    'trainingConsistency',
    'previousSports',
    'lastRegularTraining',
    'preferredTrainingTime',
    'trainingPreferences',
]);

export const PHYSICAL_ASSESSMENT_RATING_FIELDS = Object.freeze([
    'mobilityFlexibility',
    'balanceStability',
    'cardiovascularFitness',
    'muscularEndurance',
    'movementQuality',
]);

export const emptyTrainingAssessmentAnswers = () => ({
    trainingBackground: {
        previousTrainingExperience: null,
        trainingConsistency: null,
        previousSports: '',
        lastRegularTraining: null,
        preferredTrainingTime: null,
        trainingPreferences: '',
    },
    physicalAssessment: {
        mobilityFlexibility: null,
        balanceStability: null,
        cardiovascularFitness: null,
        muscularEndurance: null,
        movementQuality: null,
        notes: '',
    },
    trainingLimitations: {
        currentLimitations: '',
        exercisesToAvoidOrModify: '',
        medicalClearanceStatus: null,
        medicalRestrictions: '',
        specialConsiderations: '',
    },
    trainingRecommendations: {
        recommendedTrainingLevel: null,
        primaryTrainingFocus: null,
        recommendedTrainingApproach: null,
        initialTrainingConsiderations: '',
    },
    trainerEvaluation: {
        overallTrainingReadiness: null,
        keyStrengths: '',
        areasForImprovement: '',
        finalNotes: '',
    },
    bodyComposition: {
        heightCm: null,
        currentWeightKg: null,
        bodyFatPercent: null,
        skeletalMuscleMassKg: null,
        totalBodyWaterL: null,
        visceralFatLevel: null,
        waistCm: null,
        hipCm: null,
        chestCm: null,
        rightArmCm: null,
        leftArmCm: null,
        rightThighCm: null,
        leftThighCm: null,
        rightCalfCm: null,
        leftCalfCm: null,
        targetWeightKg: null,
        targetBodyFatPercent: null,
        targetSkeletalMuscleMassKg: null,
        bodyCompositionAssessment: '',
        measurementNotes: '',
    },
});

const isMeaningfulText = (value) => typeof value === 'string' && value.trim() !== '';

const isMeaningfulEnum = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * Completion requires at least one Training Background answer and one
 * Physical Assessment rating. Other sections stay optional.
 *
 * @param {object|null|undefined} answers
 * @returns {{ field: string, message: string }[]}
 */
export const trainingAssessmentCompletionIssues = (answers) => {
    const source = answers && typeof answers === 'object' ? answers : {};
    const background = source.trainingBackground ?? {};
    const physical = source.physicalAssessment ?? {};
    const issues = [];

    const hasBackground = TRAINING_BACKGROUND_FIELDS.some((field) => {
        const value = background[field];
        return isMeaningfulEnum(value) || isMeaningfulText(value);
    });
    if (!hasBackground) {
        issues.push({
            field: 'answers.trainingBackground',
            message: 'At least one Training Background answer is required to complete',
        });
    }

    const hasRating = PHYSICAL_ASSESSMENT_RATING_FIELDS.some((field) =>
        isMeaningfulEnum(physical[field])
    );
    if (!hasRating) {
        issues.push({
            field: 'answers.physicalAssessment',
            message: 'At least one Physical Assessment rating is required to complete',
        });
    }

    return issues;
};
