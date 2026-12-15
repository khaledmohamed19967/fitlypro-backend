import mongoose from 'mongoose';
import { SERVING_UNITS } from '../foods/food.constants.js';
import {
    NUTRITION_GOALS,
    NUTRITION_PLAN_STATUSES,
    MEAL_TYPES,
    OWNERSHIP_TYPES,
    DEFAULT_NUTRITION_PLAN_ICON,
    NUTRITION_DRAFT_ACTIVITY_LEVELS,
    MAX_NUTRITION_DAYS,
    MAX_WEEKLY_NUTRITION_DAYS,
    MAX_MEALS_PER_DAY,
    MAX_FOOD_ITEMS_PER_MEAL,
    MAX_SUPPLEMENTS,
    MAX_VITAMINS,
    MAX_INSTRUCTION_LENGTH,
    SCHEDULE_MODES,
    DEFAULT_SCHEDULE_MODE,
} from './nutrition-plan.constants.js';

const ownershipSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            required: [true, 'Ownership type is required'],
            enum: {
                values: OWNERSHIP_TYPES,
                message: 'Ownership type must be system or trainer',
            },
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
    },
    { _id: false }
);

const isOwnerDraft = (doc) => {
    const owner = typeof doc?.ownerDocument === 'function' ? doc.ownerDocument() : doc;
    return owner?.status === 'draft';
};

const draftMetaSchema = new mongoose.Schema(
    {
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        currentStep: {
            type: Number,
            min: 0,
            default: 0,
            validate: { validator: Number.isInteger, message: 'Draft currentStep must be an integer' },
        },
        revision: {
            type: Number,
            min: 0,
            default: 0,
            validate: { validator: Number.isInteger, message: 'Draft revision must be an integer' },
        },
        activityLevel: {
            type: String,
            enum: {
                values: NUTRITION_DRAFT_ACTIVITY_LEVELS,
                message: 'Invalid nutrition draft activity level',
            },
            default: undefined,
        },
    },
    { _id: false }
);

const macroTargetsSchema = new mongoose.Schema(
    {
        calories: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Target calories is required'],
            min: [1, 'Target calories must be greater than 0'],
        },
        protein: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Target protein is required'],
            min: [0, 'Target protein cannot be negative'],
        },
        carbs: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Target carbs is required'],
            min: [0, 'Target carbs cannot be negative'],
        },
        fat: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Target fat is required'],
            min: [0, 'Target fat cannot be negative'],
        },
    },
    { _id: false }
);

const nutritionPer100gSnapshotSchema = new mongoose.Schema(
    {
        calories: { type: Number, min: 0, required: true },
        protein: { type: Number, min: 0, required: true },
        carbs: { type: Number, min: 0, required: true },
        fat: { type: Number, min: 0, required: true },
        fiber: { type: Number, min: 0, default: null },
        sugar: { type: Number, min: 0, default: null },
        sodium: { type: Number, min: 0, default: null },
    },
    { _id: false }
);

const defaultServingSnapshotSchema = new mongoose.Schema(
    {
        quantity: { type: Number, required: true, min: [0, 'Quantity must be positive'] },
        unit: {
            type: String,
            required: true,
            enum: { values: SERVING_UNITS, message: 'Invalid serving unit' },
        },
        gramWeight: { type: Number, required: true, min: [0, 'Gram weight must be positive'] },
    },
    { _id: false }
);

const servingOptionSnapshotSchema = new mongoose.Schema(
    {
        id: {
            type: String,
            required: true,
            trim: true,
            maxlength: [64, 'Serving option id cannot exceed 64 characters'],
        },
        label: {
            type: String,
            required: true,
            trim: true,
            maxlength: [120, 'Serving option label cannot exceed 120 characters'],
        },
        quantity: { type: Number, required: true, min: [0, 'Quantity must be positive'] },
        unit: {
            type: String,
            required: true,
            enum: { values: SERVING_UNITS, message: 'Invalid serving unit' },
        },
        gramWeight: { type: Number, required: true, min: [0, 'Gram weight must be positive'] },
    },
    { _id: false }
);

const foodSnapshotImageSchema = new mongoose.Schema(
    {
        url: {
            type: String,
            trim: true,
            maxlength: [2048, 'Image URL cannot exceed 2048 characters'],
            default: null,
        },
        thumbnailUrl: {
            type: String,
            trim: true,
            maxlength: [2048, 'Thumbnail URL cannot exceed 2048 characters'],
            default: null,
        },
    },
    { _id: false }
);

export const foodSnapshotSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Food snapshot name is required'],
            trim: true,
            maxlength: [120, 'Food snapshot name cannot exceed 120 characters'],
        },
        brand: {
            type: String,
            trim: true,
            maxlength: [120, 'Food snapshot brand cannot exceed 120 characters'],
            default: null,
        },
        category: {
            type: String,
            required: [true, 'Food snapshot category is required'],
            trim: true,
        },
        nutritionPer100g: {
            type: nutritionPer100gSnapshotSchema,
            required: [true, 'Food snapshot nutrition is required'],
        },
        defaultServing: {
            type: defaultServingSnapshotSchema,
            required: [true, 'Food snapshot default serving is required'],
        },
        servings: {
            type: [servingOptionSnapshotSchema],
            default: undefined,
        },
        /** Optional FatSecret/catalog image frozen at plan save time. */
        image: {
            type: foodSnapshotImageSchema,
            default: undefined,
        },
    },
    { _id: false }
);

export const planFoodItemSchema = new mongoose.Schema(
    {
        foodId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Food',
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Food ID is required'],
        },
        order: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Food item order is required'],
            min: [1, 'Food item order must be at least 1'],
        },
        quantity: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Quantity is required'],
            min: [0, 'Quantity must be greater than 0'],
        },
        unit: {
            type: String,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Unit is required'],
            enum: {
                values: SERVING_UNITS,
                message: 'Unit must be g, kg, ml, l, piece, or serving',
            },
        },
        /** FatSecret (or catalog) serving option id chosen in the wizard. */
        selectedServingId: {
            type: String,
            trim: true,
            maxlength: [64, 'Selected serving id cannot exceed 64 characters'],
            default: null,
        },
        notes: {
            type: String,
            trim: true,
            maxlength: [200, 'Food item notes cannot exceed 200 characters'],
            default: null,
        },
        foodSnapshot: {
            type: foodSnapshotSchema,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Food snapshot is required'],
        },
    },
    { _id: true }
);

export const mealSchema = new mongoose.Schema(
    {
        order: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Meal order is required'],
            min: [1, 'Meal order must be at least 1'],
        },
        name: {
            type: String,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Meal name is required'],
            trim: true,
            validate: {
                validator(value) { return isOwnerDraft(this) || (typeof value === 'string' && value.trim().length >= 1); },
                message: 'Meal name is required',
            },
            maxlength: [120, 'Meal name cannot exceed 120 characters'],
        },
        mealType: {
            type: String,
            enum: {
                values: MEAL_TYPES,
                message: 'Invalid meal type',
            },
            default: null,
        },
        suggestedTime: {
            type: String,
            trim: true,
            maxlength: [5, 'Suggested time cannot exceed 5 characters'],
            default: null,
        },
        notes: {
            type: String,
            trim: true,
            maxlength: [500, 'Meal notes cannot exceed 500 characters'],
            default: null,
        },
        foodItems: {
            type: [planFoodItemSchema],
            default: [],
            validate: {
                validator(value) {
                    return !value || value.length <= MAX_FOOD_ITEMS_PER_MEAL;
                },
                message: `Food items cannot exceed ${MAX_FOOD_ITEMS_PER_MEAL} items per meal`,
            },
        },
    },
    { _id: true }
);

export const nutritionDaySchema = new mongoose.Schema(
    {
        dayNumber: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Day number is required'],
            min: [1, `Day number must be between 1 and ${MAX_NUTRITION_DAYS}`],
            max: [MAX_NUTRITION_DAYS, `Day number must be between 1 and ${MAX_NUTRITION_DAYS}`],
        },
        name: {
            type: String,
            trim: true,
            maxlength: [120, 'Day name cannot exceed 120 characters'],
            default: null,
        },
        notes: {
            type: String,
            trim: true,
            maxlength: [500, 'Day notes cannot exceed 500 characters'],
            default: null,
        },
        meals: {
            type: [mealSchema],
            default: [],
            validate: {
                validator(value) {
                    return !value || value.length <= MAX_MEALS_PER_DAY;
                },
                message: `Meals cannot exceed ${MAX_MEALS_PER_DAY} items per day`,
            },
        },
    },
    { _id: true }
);

/**
 * Trainer-defined free-form supplement/vitamin instruction on a nutrition plan.
 * Embedded only — not a separate collection or product catalog.
 */
export const planInstructionEntrySchema = new mongoose.Schema(
    {
        instruction: {
            type: String,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Instruction is required'],
            trim: true,
            maxlength: [
                MAX_INSTRUCTION_LENGTH,
                `Instruction cannot exceed ${MAX_INSTRUCTION_LENGTH} characters`,
            ],
        },
        order: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Instruction order is required'],
            min: [1, 'Instruction order must be at least 1'],
        },
    },
    { _id: true }
);

const nutritionPlanSchema = new mongoose.Schema(
    {
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
            index: true,
        },
        ownership: {
            type: ownershipSchema,
            required: [true, 'Ownership is required'],
        },
        templateKey: {
            type: String,
            trim: true,
            lowercase: true,
            maxlength: [64, 'Template key cannot exceed 64 characters'],
            default: null,
        },
        icon: {
            type: String,
            trim: true,
            default: DEFAULT_NUTRITION_PLAN_ICON,
        },
        name: {
            type: String,
            default: '',
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Plan name is required'],
            trim: true,
            validate: {
                validator(value) { return isOwnerDraft(this) || (typeof value === 'string' && value.trim().length >= 2); },
                message: 'Plan name must be at least 2 characters',
            },
            maxlength: [120, 'Plan name cannot exceed 120 characters'],
        },
        description: {
            type: String,
            trim: true,
            maxlength: [2000, 'Description cannot exceed 2000 characters'],
            default: null,
        },
        goal: {
            type: String,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Goal is required'],
            enum: {
                values: NUTRITION_GOALS,
                message: 'Invalid nutrition goal',
            },
        },
        duration: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Duration is required'],
            min: [1, 'Duration must be at least 1 week'],
        },
        daysCount: {
            type: Number,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Days count is required'],
            min: [1, `Days count must be between 1 and ${MAX_NUTRITION_DAYS}`],
            max: [MAX_NUTRITION_DAYS, `Days count must be between 1 and ${MAX_NUTRITION_DAYS}`],
        },
        scheduleMode: {
            type: String,
            enum: {
                values: SCHEDULE_MODES,
                message: 'Schedule mode must be daily or weekly',
            },
            default: DEFAULT_SCHEDULE_MODE,
        },
        macroTargets: {
            type: macroTargetsSchema,
            required: [function requiredForActivePlan() { return !isOwnerDraft(this); }, 'Macro targets are required'],
        },
        nutritionDays: {
            type: [nutritionDaySchema],
            default: [],
            validate: {
                validator(value) {
                    return !value || value.length <= MAX_NUTRITION_DAYS;
                },
                message: `Nutrition days cannot exceed ${MAX_NUTRITION_DAYS} items`,
            },
        },
        supplements: {
            type: [planInstructionEntrySchema],
            default: [],
            validate: {
                validator(value) {
                    return !value || value.length <= MAX_SUPPLEMENTS;
                },
                message: `Supplements cannot exceed ${MAX_SUPPLEMENTS} items`,
            },
        },
        vitamins: {
            type: [planInstructionEntrySchema],
            default: [],
            validate: {
                validator(value) {
                    return !value || value.length <= MAX_VITAMINS;
                },
                message: `Vitamins cannot exceed ${MAX_VITAMINS} items`,
            },
        },
        isTemplate: {
            type: Boolean,
            required: [true, 'isTemplate is required'],
            default: false,
        },
        status: {
            type: String,
            required: [true, 'Status is required'],
            enum: {
                values: NUTRITION_PLAN_STATUSES,
                message: 'Status must be draft, active, or archived',
            },
            default: 'active',
        },
        draftMeta: {
            type: draftMetaSchema,
            default: undefined,
        },
        notes: {
            type: String,
            trim: true,
            maxlength: [500, 'Plan notes cannot exceed 500 characters'],
            default: null,
        },
        totalMeals: {
            type: Number,
            min: [0, 'Total meals cannot be negative'],
            default: 0,
        },
        totalFoodItems: {
            type: Number,
            min: [0, 'Total food items cannot be negative'],
            default: 0,
        },
        avgDailyCalories: {
            type: Number,
            min: [0, 'Average daily calories cannot be negative'],
            default: 0,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

nutritionPlanSchema.pre('validate', function syncOwnershipFields() {
    if ((!this.ownership || !this.ownership.type) && this.trainerId) {
        this.ownership = {
            type: 'trainer',
            trainerId: this.trainerId,
        };
        return;
    }

    const ownership = this.ownership;
    if (!ownership || !ownership.type) {
        this.invalidate('ownership.type', 'Ownership type is required');
        return;
    }

    if (ownership.type === 'system') {
        if (ownership.trainerId != null) {
            this.invalidate('ownership.trainerId', 'System plans must have null ownership.trainerId');
            return;
        }
        this.trainerId = null;
        return;
    }

    if (ownership.type === 'trainer') {
        if (ownership.trainerId == null && this.trainerId != null) {
            ownership.trainerId = this.trainerId;
        }
        if (ownership.trainerId == null) {
            this.invalidate('ownership.trainerId', 'Trainer plans require ownership.trainerId');
            return;
        }
        this.trainerId = ownership.trainerId;
        if (this.templateKey) {
            this.invalidate('templateKey', 'Trainer plans cannot have a templateKey');
        }
    }
});

nutritionPlanSchema.pre('validate', function validateUniqueDayNumbers() {
    const days = this.nutritionDays;
    if (!Array.isArray(days) || days.length === 0) {
        return;
    }

    const seen = new Set();
    for (const day of days) {
        if (day?.dayNumber == null) continue;
        if (seen.has(day.dayNumber)) {
            this.invalidate('nutritionDays', 'Day numbers must be unique within a plan');
            return;
        }
        seen.add(day.dayNumber);
    }
});

nutritionPlanSchema.pre('validate', function validateMealOrders() {
    const days = this.nutritionDays;
    if (!Array.isArray(days)) {
        return;
    }

    for (const day of days) {
        const meals = day?.meals;
        if (!Array.isArray(meals) || meals.length === 0) {
            continue;
        }

        const seen = new Set();
        for (const meal of meals) {
            if (meal?.order == null) continue;
            if (seen.has(meal.order)) {
                this.invalidate('nutritionDays', 'Meal order values must be unique within each day');
                return;
            }
            seen.add(meal.order);
        }
    }
});

nutritionPlanSchema.pre('validate', function validateFoodItemOrders() {
    const days = this.nutritionDays;
    if (!Array.isArray(days)) {
        return;
    }

    for (const day of days) {
        const meals = day?.meals;
        if (!Array.isArray(meals)) {
            continue;
        }

        for (const meal of meals) {
            const foodItems = meal?.foodItems;
            if (!Array.isArray(foodItems) || foodItems.length === 0) {
                continue;
            }

            const seen = new Set();
            for (const item of foodItems) {
                if (item?.order == null) continue;
                if (seen.has(item.order)) {
                    this.invalidate(
                        'nutritionDays',
                        'Food item order values must be unique within each meal'
                    );
                    return;
                }
                seen.add(item.order);
            }
        }
    }
});

nutritionPlanSchema.index({ trainerId: 1, status: 1, createdAt: -1 });
nutritionPlanSchema.index({ 'ownership.type': 1, 'ownership.trainerId': 1, status: 1, createdAt: -1 });
nutritionPlanSchema.index(
    { 'ownership.type': 1, 'ownership.trainerId': 1, status: 1, updatedAt: -1 },
    { name: 'trainer_drafts_updated_idx', partialFilterExpression: { status: 'draft' } }
);
nutritionPlanSchema.index(
    { 'ownership.type': 1, 'ownership.trainerId': 1, 'draftMeta.clientId': 1, updatedAt: -1 },
    {
        name: 'trainer_client_drafts_updated_idx',
        partialFilterExpression: {
            status: 'draft',
            'draftMeta.clientId': { $type: 'objectId' },
        },
    }
);
nutritionPlanSchema.index(
    { 'draftMeta.clientId': 1 },
    {
        unique: true,
        name: 'draftMeta_clientId_1_draft_unique',
        partialFilterExpression: {
            status: 'draft',
            'draftMeta.clientId': { $type: 'objectId' },
        },
    }
);
nutritionPlanSchema.index({ 'ownership.type': 1, isTemplate: 1, status: 1 });

nutritionPlanSchema.index(
    { templateKey: 1 },
    {
        unique: true,
        partialFilterExpression: {
            'ownership.type': 'system',
            isTemplate: true,
            templateKey: { $type: 'string' },
        },
    }
);

const NutritionPlan = mongoose.model('NutritionPlan', nutritionPlanSchema);

export default NutritionPlan;
