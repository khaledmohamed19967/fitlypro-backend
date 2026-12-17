import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import nutritionPlanService from '../src/modules/nutrition-plans/nutrition-plan.service.js';

const trainerId = new mongoose.Types.ObjectId();
const planId = new mongoose.Types.ObjectId();
const initialTargets = { calories: 2200, protein: 160, carbs: 250, fat: 65 };

const makeDraft = (revision = 0) => new NutritionPlan({
    _id: planId,
    trainerId,
    ownership: { type: 'trainer', trainerId },
    status: 'draft',
    name: 'Partial draft',
    macroTargets: initialTargets,
    draftMeta: { clientId: null, currentStep: 0, revision },
});

const originalFindOne = NutritionPlan.findOne;
const originalFindById = NutritionPlan.findById;
const originalFindOneAndUpdate = NutritionPlan.findOneAndUpdate;
let currentDraft = makeDraft();
let capturedUpdate;
NutritionPlan.findOne = async () => currentDraft;
NutritionPlan.findOneAndUpdate = async (filter, update) => {
    capturedUpdate = { filter, update };
    const updated = new NutritionPlan(currentDraft.toObject());
    for (const [path, value] of Object.entries(update.$set)) updated.set(path, value);
    updated.draftMeta.revision += update.$inc['draftMeta.revision'];
    currentDraft = updated;
    return updated;
};

const update = (revision, macroTargets) => nutritionPlanService.updateNutritionPlanDraft(
    planId.toString(),
    { ...(macroTargets === undefined ? {} : { macroTargets }), draftMeta: { revision } },
    trainerId.toString(),
);

try {
    let result = await update(0, { protein: 180 });
    assert.deepEqual(result.macroTargets, { ...initialTargets, protein: 180 });
    assert.equal(result.draftMeta.revision, 1);
    assert.deepEqual(capturedUpdate.update.$inc, { 'draftMeta.revision': 1 });
    assert.equal(capturedUpdate.filter.status, 'draft');
    assert.equal(String(capturedUpdate.filter._id), planId.toString());
    assert.equal(String(capturedUpdate.filter.trainerId), trainerId.toString());
    console.log('PASS: protein-only update preserves other macro targets and atomically increments revision once');

    result = await update(1, { calories: 2300, fat: 70 });
    assert.deepEqual(result.macroTargets, { calories: 2300, protein: 180, carbs: 250, fat: 70 });
    assert.equal(result.draftMeta.revision, 2);
    console.log('PASS: multiple supplied fields replace values while omitted fields are preserved');

    result = await update(2, { calories: 2400, protein: 190, carbs: 260, fat: 75 });
    assert.deepEqual(result.macroTargets, { calories: 2400, protein: 190, carbs: 260, fat: 75 });
    assert.equal(result.draftMeta.revision, 3);
    console.log('PASS: all supplied macro fields replace existing values');

    result = await update(3);
    assert.deepEqual(result.macroTargets, { calories: 2400, protein: 190, carbs: 260, fat: 75 });
    assert.equal(result.draftMeta.revision, 4);
    assert.equal(Object.hasOwn(capturedUpdate.update.$set, 'macroTargets'), false);
    console.log('PASS: omitted macroTargets leaves the object unchanged');

    await assert.rejects(
        () => update(4, { protein: -1 }),
        (error) => error.statusCode === 400,
    );
    assert.equal(currentDraft.draftMeta.revision, 4);
    console.log('PASS: invalid supplied macro values are rejected without incrementing revision');

    await assert.rejects(
        () => update(3, { protein: 200 }),
        (error) => error.statusCode === 409 && error.errors?.[0]?.code === 'DRAFT_REVISION_CONFLICT',
    );
    console.log('PASS: stale revision returns DRAFT_REVISION_CONFLICT');

    const activePlan = new NutritionPlan({
        _id: planId,
        trainerId,
        ownership: { type: 'trainer', trainerId },
        status: 'active',
        name: 'Active plan',
        goal: 'muscle_gain',
        duration: 8,
        daysCount: 7,
        scheduleMode: 'daily',
        macroTargets: initialTargets,
        nutritionDays: [],
    });
    activePlan.save = async () => activePlan;
    NutritionPlan.findById = async () => activePlan;
    await nutritionPlanService.updateNutritionPlan(
        planId.toString(),
        { macroTargets: { protein: 175 } },
        trainerId.toString(),
    );
    assert.equal(activePlan.macroTargets.protein, 175);
    assert.equal(activePlan.macroTargets.calories, undefined);
    console.log('PASS: generic Active plan updates retain their existing macro replacement behavior');
} finally {
    NutritionPlan.findOne = originalFindOne;
    NutritionPlan.findById = originalFindById;
    NutritionPlan.findOneAndUpdate = originalFindOneAndUpdate;
}
