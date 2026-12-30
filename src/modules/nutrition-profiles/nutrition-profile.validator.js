import Joi from 'joi';
import {
    ACTIVITY_LEVELS,
    NUTRITION_LIST_ITEM_MAX_LENGTH,
    NUTRITION_LIST_MAX_ITEMS,
} from './nutrition-profile.constants.js';
import { healthOptionIdList } from '../health-reference/health-reference.validator.js';

/** Shared by every endpoint that writes nutrition profile text lists. */
export const nutritionStringList = Joi.array()
    .items(Joi.string().trim().min(1).max(NUTRITION_LIST_ITEM_MAX_LENGTH))
    .max(NUTRITION_LIST_MAX_ITEMS)
    .optional();

/**
 * Upsert nutrition profile — nutrition-specific fields only.
 * Forbidden: height, weight, DOB, gender/sex, medicalConditions (owned elsewhere).
 */
export const validateUpsertNutritionProfile = Joi.object({
    activityLevel: Joi.string()
        .valid(...ACTIVITY_LEVELS)
        .allow(null)
        .optional(),
    allergies: nutritionStringList,
    allergyOptionIds: healthOptionIdList,
    dietaryRestrictions: nutritionStringList,
    dietaryRestrictionOptionIds: healthOptionIdList,
    foodPreferences: nutritionStringList,
    notes: Joi.string().trim().max(1000).allow('', null).optional(),
    height: Joi.forbidden(),
    heightCm: Joi.forbidden(),
    weight: Joi.forbidden(),
    weightKg: Joi.forbidden(),
    currentWeight: Joi.forbidden(),
    dateOfBirth: Joi.forbidden(),
    gender: Joi.forbidden(),
    sex: Joi.forbidden(),
    medicalConditions: Joi.forbidden(),
    clientId: Joi.forbidden(),
    trainerId: Joi.forbidden(),
})
    .unknown(false)
    .min(1)
    .required();
