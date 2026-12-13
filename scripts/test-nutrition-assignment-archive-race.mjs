import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import nutritionPlanAssignmentService from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.service.js';

const originals = {
    findById: NutritionPlan.findById,
    findOneAndUpdate: NutritionPlan.findOneAndUpdate,
    getClient: mongoose.connection.getClient,
    startSession: mongoose.startSession,
};

try {
    const trainerId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();
    const activePlan = {
        _id: planId,
        trainerId,
        ownership: { type: 'trainer', trainerId },
        status: 'active',
    };
    const observed = {};
    NutritionPlan.findById = async () => activePlan;
    NutritionPlan.findOneAndUpdate = async (filter, update, options) => {
        observed.filter = filter;
        observed.update = update;
        observed.options = options;
        // Simulate archival committing before assignment's conditional write.
        return null;
    };
    mongoose.connection.getClient = () => ({ topology: { description: { type: 'ReplicaSetWithPrimary' } } });
    mongoose.startSession = async () => ({
        async withTransaction(callback) { return callback(this); },
        async endSession() {},
    });

    await assert.rejects(
        nutritionPlanAssignmentService.createAssignments(
            planId.toString(), { clientIds: [new mongoose.Types.ObjectId().toString()] }, trainerId.toString()
        ),
        (error) => error.statusCode === 409
    );
    assert.equal(observed.filter.status, 'active');
    assert.equal(String(observed.filter._id), String(planId));
    assert.deepEqual(observed.update, { $inc: { __v: 1 } });
    assert.equal(observed.options.session != null, true);
    assert.equal(observed.options.timestamps, false);
    console.log('PASS: assignment conditional write rejects a plan archived before its transaction write');
} finally {
    NutritionPlan.findById = originals.findById;
    NutritionPlan.findOneAndUpdate = originals.findOneAndUpdate;
    mongoose.connection.getClient = originals.getClient;
    mongoose.startSession = originals.startSession;
}
