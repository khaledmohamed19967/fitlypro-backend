import mongoose from 'mongoose';
import {
    ACTIVITY_LEVELS,
    NUTRITION_LIST_ITEM_MAX_LENGTH,
    NUTRITION_LIST_MAX_ITEMS,
} from './nutrition-profile.constants.js';
import { HEALTH_OPTION_SELECTION_MAX } from '../health-reference/health-reference.constants.js';

/** Legacy oversized lists stay readable and do not block updates to other fields. */
const isListFieldChanged = (doc, path) =>
    !(doc instanceof mongoose.Document) || doc.isNew || doc.isModified(path);

const listLengthValidator = (path, max) => ({
    validator(arr) {
        return !isListFieldChanged(this, path) || (Array.isArray(arr) && arr.length <= max);
    },
    message: `${path} cannot contain more than ${max} items`,
});

const stringListField = (path, label) => ({
    type: [String],
    default: [],
    validate: [
        {
            validator(arr) {
                return (
                    !isListFieldChanged(this, path) ||
                    (Array.isArray(arr) &&
                        arr.every(
                            (s) =>
                                typeof s === 'string' &&
                                s.trim().length <= NUTRITION_LIST_ITEM_MAX_LENGTH
                        ))
                );
            },
            message: `Each ${label} must be a string up to ${NUTRITION_LIST_ITEM_MAX_LENGTH} characters`,
        },
        listLengthValidator(path, NUTRITION_LIST_MAX_ITEMS),
    ],
});

const optionIdListField = (path) => ({
    type: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'HealthReferenceOption',
        },
    ],
    default: [],
    validate: listLengthValidator(path, HEALTH_OPTION_SELECTION_MAX),
});

/**
 * One Nutrition Profile per Client.
 * Does NOT store height, weight, DOB, sex/gender, or medicalConditions
 * (those live on User / Client).
 */
const nutritionProfileSchema = new mongoose.Schema(
    {
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Client ID is required'],
            unique: true,
            index: true,
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Trainer ID is required'],
            index: true,
        },
        activityLevel: {
            type: String,
            enum: {
                values: ACTIVITY_LEVELS,
                message: 'Invalid activity level',
            },
            default: null,
        },
        allergies: stringListField('allergies', 'allergy'),
        allergyOptionIds: optionIdListField('allergyOptionIds'),
        dietaryRestrictions: stringListField('dietaryRestrictions', 'dietary restriction'),
        dietaryRestrictionOptionIds: optionIdListField('dietaryRestrictionOptionIds'),
        foodPreferences: stringListField('foodPreferences', 'food preference'),
        notes: {
            type: String,
            trim: true,
            maxlength: [1000, 'Notes cannot exceed 1000 characters'],
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

nutritionProfileSchema.index({ trainerId: 1, clientId: 1 });

const NutritionProfile = mongoose.model('NutritionProfile', nutritionProfileSchema);

export default NutritionProfile;
