import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Food from '../src/modules/foods/food.model.js';
import {
    validateCreateNutritionPlan,
    validateCreateNutritionPlanDraft,
    validateUpdateNutritionPlanDraft,
    validateFinalizeNutritionPlanDraft,
} from '../src/modules/nutrition-plans/nutrition-plan.validator.js';
import { processNutritionDaysFoodItems } from '../src/modules/nutrition-plans/nutrition-plan.helpers.js';
import { mapPlayerNutritionPlan } from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.helpers.js';

const trainerId = new mongoose.Types.ObjectId();
const foodId = new mongoose.Types.ObjectId();
const accepts = (schema, value) => schema.validate(value, { abortEarly: false }).error == null;
const rejects = (schema, value) => schema.validate(value, { abortEarly: false }).error != null;

assert.equal(accepts(validateCreateNutritionPlanDraft, { draftMeta: { currentStep: 0 } }), true);
assert.equal(accepts(validateCreateNutritionPlanDraft, { draftMeta: { clientId: foodId.toString() } }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, { status: 'active' }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, { status: 'archived' }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, { trainerId: trainerId.toString() }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, { ownership: { type: 'trainer' } }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, { draftMeta: { revision: 8 } }), true);
assert.equal(rejects(validateCreateNutritionPlanDraft, {
    nutritionDays: [{ meals: [{ foodItems: [{ foodId: foodId.toString(), foodSnapshot: { name: 'forged' } }] }] }],
}), true);
console.log('PASS: Draft validator permits partial data and rejects status, ownership, revision, and snapshot forgery');

assert.equal(rejects(validateUpdateNutritionPlanDraft, { name: 'partial' }), true);
assert.equal(accepts(validateUpdateNutritionPlanDraft, { name: 'partial', draftMeta: { revision: 0 } }), true);
assert.equal(rejects(validateUpdateNutritionPlanDraft, { status: 'active', draftMeta: { revision: 0 } }), true);
assert.equal(rejects(validateCreateNutritionPlan, { name: 'x' }), true);
console.log('PASS: expected update revision is mandatory and active-plan validation remains strict');

assert.equal(accepts(validateFinalizeNutritionPlanDraft, {
    draftMeta: { revision: 0 }, startDate: new Date().toISOString(),
}), true);
assert.equal(rejects(validateFinalizeNutritionPlanDraft, { startDate: new Date().toISOString() }), true);
assert.equal(rejects(validateFinalizeNutritionPlanDraft, { draftMeta: { revision: 0 } }), true);
console.log('PASS: finalization validator requires a revision and assignment start date');

const originalFind = Food.find;
Food.find = async () => [{
    _id: foodId,
    name: 'Server Catalog Food',
    brand: null,
    category: 'protein',
    nutritionPer100g: { calories: 100, protein: 10, carbs: 2, fat: 3 },
    defaultServing: { quantity: 100, unit: 'g', gramWeight: 100 },
}];
try {
    const processed = await processNutritionDaysFoodItems([{
        dayNumber: 1,
        meals: [{ order: 1, name: 'Meal', foodItems: [{ foodId, quantity: 100, unit: 'g' }] }],
    }], trainerId, { isDraft: true });
    assert.equal(processed[0].meals[0].foodItems[0].foodSnapshot.name, 'Server Catalog Food');
    const incomplete = await processNutritionDaysFoodItems([{
        dayNumber: 1, meals: [{ order: 1, name: '', foodItems: [{}] }],
    }], trainerId, { isDraft: true });
    assert.equal(incomplete[0].meals[0].foodItems[0].foodSnapshot, undefined);
} finally {
    Food.find = originalFind;
}
console.log('PASS: Draft food snapshots are generated from visible catalog data; incomplete rows remain saveable');

const playerPlan = mapPlayerNutritionPlan({
    _id: new mongoose.Types.ObjectId(),
    trainerId,
    ownership: { type: 'trainer', trainerId },
    status: 'active',
    draftMeta: { clientId: foodId, currentStep: 2, revision: 4 },
});
assert.equal(Object.hasOwn(playerPlan, 'draftMeta'), false);
console.log('PASS: player DTO omits draftMeta');
