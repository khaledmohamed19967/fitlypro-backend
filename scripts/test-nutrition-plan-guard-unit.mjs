import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ClientNutritionPlanGuard from '../src/modules/nutrition-plan-assignments/client-nutrition-plan-guard.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import {
    acquireNutritionClientGuards,
    runInNutritionPlanTransaction,
} from '../src/modules/nutrition-plan-assignments/nutrition-plan-guard.helpers.js';

const originals = {
    guardLock: ClientNutritionPlanGuard.findOneAndUpdate,
    assignmentFind: NutritionPlanAssignment.findOne,
    draftFind: NutritionPlan.findOne,
    getClient: mongoose.connection.getClient,
    startSession: mongoose.startSession,
};

try {
    const observedLocks = [];
    ClientNutritionPlanGuard.findOneAndUpdate = async (filter) => {
        observedLocks.push(`${filter.trainerId}:${filter.clientId}`);
        return {};
    };
    const emptyQuery = () => ({
        select() { return this; },
        session() { return Promise.resolve(null); },
    });
    NutritionPlanAssignment.findOne = emptyQuery;
    NutritionPlan.findOne = emptyQuery;
    const trainerId = new mongoose.Types.ObjectId();
    const clientIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    const states = await acquireNutritionClientGuards(
        clientIds.slice().reverse().map((clientId) => ({ trainerId, clientId })),
        {},
    );
    assert.deepEqual(observedLocks, clientIds.map((clientId) => `${trainerId}:${clientId}`).sort());
    assert.equal(states.size, 3);
    console.log('PASS: Nutrition guard locks clients in deterministic trainer/client order');

    mongoose.connection.getClient = () => ({ topology: { description: { type: 'ReplicaSetWithPrimary' } } });
    let attempts = 0;
    mongoose.startSession = async () => ({
        async withTransaction(callback) { return callback(this); },
        async endSession() {},
    });
    const result = await runInNutritionPlanTransaction(async () => {
        attempts += 1;
        if (attempts === 1) {
            const error = new mongoose.mongo.MongoError('write conflict');
            error.addErrorLabel('TransientTransactionError');
            throw error;
        }
        return 'committed';
    }, { maxAttempts: 2 });
    assert.equal(result, 'committed');
    assert.equal(attempts, 2);
    console.log('PASS: transaction helper retries bounded transient write conflicts');
} finally {
    ClientNutritionPlanGuard.findOneAndUpdate = originals.guardLock;
    NutritionPlanAssignment.findOne = originals.assignmentFind;
    NutritionPlan.findOne = originals.draftFind;
    mongoose.connection.getClient = originals.getClient;
    mongoose.startSession = originals.startSession;
}
