import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import User from '../src/modules/users/user.model.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import ClientNutritionPlanGuard from '../src/modules/nutrition-plan-assignments/client-nutrition-plan-guard.model.js';
import { ensureNutritionDraftIndexes, nutritionDraftIndexes } from './ensure-nutrition-draft-indexes.mjs';

const trainerId = new mongoose.Types.ObjectId();
const clientId = new mongoose.Types.ObjectId();
const draft = (overrides = {}) => new NutritionPlan({
    trainerId,
    ownership: { type: 'trainer', trainerId },
    status: 'draft',
    ...overrides,
});

const globalDraft = draft({ draftMeta: { currentStep: 2 } });
await globalDraft.validate();
assert.equal(globalDraft.draftMeta.revision, 0);
assert.equal(globalDraft.draftMeta.clientId, null);
console.log('PASS: valid global draft metadata and default revision');

const clientDraft = draft({ draftMeta: { clientId, currentStep: 0, revision: 4 } });
await clientDraft.validate();
assert.equal(String(clientDraft.draftMeta.clientId), String(clientId));
assert.equal(clientDraft.draftMeta.revision, 4);
console.log('PASS: valid client-scoped draft metadata');

for (const invalid of [{ currentStep: -1 }, { currentStep: 1.5 }, { revision: -1 }, { revision: 2.2 }]) {
    await assert.rejects(draft({ draftMeta: invalid }).validate());
}
console.log('PASS: currentStep and revision enforce non-negative integers');

await draft({
    name: '',
    nutritionDays: [{ meals: [{ name: '', foodItems: [{}] }] }],
    supplements: [{ instruction: '' }],
}).validate();
console.log('PASS: draft may omit incomplete top-level and nested fields');

const completeActive = new NutritionPlan({
    trainerId,
    ownership: { type: 'trainer', trainerId },
    name: 'Complete Plan',
    goal: 'maintenance',
    duration: 4,
    daysCount: 7,
    macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 },
    status: 'active',
});
await completeActive.validate();
await assert.rejects(new NutritionPlan({
    trainerId,
    ownership: { type: 'trainer', trainerId },
    status: 'active',
}).validate());
console.log('PASS: active plans retain required field validation');

const indexSpecs = NutritionPlan.schema.indexes();
const draftUnique = indexSpecs.find(([, options]) => options.name === 'draftMeta_clientId_1_draft_unique');
assert.ok(draftUnique?.[1].unique);
assert.deepEqual(draftUnique?.[1].partialFilterExpression, {
    status: 'draft', 'draftMeta.clientId': { $type: 'objectId' },
});
assert.equal(NutritionPlanAssignment.schema.indexes().some(([keys, options]) =>
    options.name === 'trainerId_1_clientId_1_active_unique' &&
    JSON.stringify(keys) === JSON.stringify({ trainerId: 1, clientId: 1 }) && options.unique), true);
assert.ok(nutritionDraftIndexes.some((index) => index.options.name === 'trainerId_1_clientId_1_active_unique'));
assert.equal(ClientNutritionPlanGuard.schema.indexes().some(([keys, options]) =>
    options.name === 'trainerId_1_clientId_1_unique' && options.unique &&
    JSON.stringify(keys) === JSON.stringify({ trainerId: 1, clientId: 1 })), true);
assert.ok(nutritionDraftIndexes.some((index) => index.options.name === 'trainerId_1_clientId_1_unique'));
console.log('PASS: draft and active assignment unique index definitions');

const calls = { aggregate: 0, indexes: 0, createIndex: 0 };
const collections = Object.fromEntries(['nutritionplans', 'nutritionplanassignments', 'clientnutritionplanguards'].map((name) => [name, {
    aggregate() { calls.aggregate += 1; return { toArray: async () => [] }; },
    async indexes() { calls.indexes += 1; return [{ name: '_id_', key: { _id: 1 } }]; },
    async createIndex() { calls.createIndex += 1; },
}]));
const dryRun = await ensureNutritionDraftIndexes({ collection: (name) => collections[name] });
assert.equal(dryRun.executed, false);
assert.equal(calls.createIndex, 0);
assert.equal(calls.aggregate, 4);
assert.equal(calls.indexes, 3);
console.log('PASS: migration dry-run reads conflicts/indexes and performs no writes');

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
if (!process.argv.includes('--target=testing')) {
    console.log('SKIP: isolated MongoDB checks require --target=testing');
    await mongoose.disconnect();
    process.exit(0);
}
if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
    throw new Error('Refusing to run in production mode');
}
const testingUri = new URL(config.database.url ?? '');
if (testingUri.hostname.toLowerCase() !== TESTING_HOST) {
    throw new Error(`Refusing: unexpected DB host ${testingUri.hostname}`);
}
const srv = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
const srvHosts = new Set(srv.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
if ((testingUri.searchParams.get('hosts') || '').split(',').filter(Boolean).some((host) => !srvHosts.has(host.trim().split(':')[0].toLowerCase()))) {
    throw new Error('Refusing: URI hosts mismatch');
}
const testDatabaseName = `ff-nutrition-draft-${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`;
testingUri.pathname = `/${testDatabaseName}`;
let testDatabaseCreated = false;
try {
    await mongoose.connect(testingUri.toString(), { autoIndex: false, autoCreate: false });
    testDatabaseCreated = true;
    await Promise.all([User.createIndexes(), NutritionPlan.createIndexes(), NutritionPlanAssignment.createIndexes(), ClientNutritionPlanGuard.createIndexes()]);
    const isolatedTrainer = await User.create({
        firstName: 'Nutrition', lastName: 'DraftTest',
        email: `nutrition-draft-${crypto.randomUUID()}@test.invalid`,
        password: 'testpass123', role: 'trainer',
    });
    const scopedDoc = (client) => ({
        trainerId: isolatedTrainer._id,
        ownership: { type: 'trainer', trainerId: isolatedTrainer._id },
        status: 'draft', draftMeta: { clientId: client },
    });
    const uniqueClient = new mongoose.Types.ObjectId();
    await NutritionPlan.create(scopedDoc(uniqueClient));
    await assert.rejects(NutritionPlan.create(scopedDoc(uniqueClient)), (error) => error?.code === 11000);
    await NutritionPlan.create([
        { trainerId: isolatedTrainer._id, ownership: { type: 'trainer', trainerId: isolatedTrainer._id }, status: 'draft' },
        { trainerId: isolatedTrainer._id, ownership: { type: 'trainer', trainerId: isolatedTrainer._id }, status: 'draft' },
    ]);
    console.log('PASS: one client-scoped draft per client; multiple global drafts allowed');

    const activeAssignment = {
        trainerId: isolatedTrainer._id,
        clientId: new mongoose.Types.ObjectId(),
        planId: new mongoose.Types.ObjectId(),
        startDate: new Date(), status: 'active',
    };
    await NutritionPlanAssignment.create(activeAssignment);
    await assert.rejects(NutritionPlanAssignment.create({
        ...activeAssignment, planId: new mongoose.Types.ObjectId(),
    }), (error) => error?.code === 11000);
    console.log('PASS: active assignment index enforces one assignment per trainer/client');

    const plansCollection = mongoose.connection.db.collection('nutritionplans');
    const assignmentsCollection = mongoose.connection.db.collection('nutritionplanassignments');
    const beforePlans = await plansCollection.countDocuments();
    const beforeAssignments = await assignmentsCollection.countDocuments();
    const beforePlanIndexes = await plansCollection.indexes();
    const beforeAssignmentIndexes = await assignmentsCollection.indexes();
    const guardsCollection = mongoose.connection.db.collection('clientnutritionplanguards');
    const beforeGuards = await guardsCollection.countDocuments();
    const beforeGuardIndexes = await guardsCollection.indexes();
    const liveDryRun = await ensureNutritionDraftIndexes(mongoose.connection.db);
    assert.equal(liveDryRun.executed, false);
    assert.equal(await plansCollection.countDocuments(), beforePlans);
    assert.equal(await assignmentsCollection.countDocuments(), beforeAssignments);
    assert.equal(await guardsCollection.countDocuments(), beforeGuards);
    assert.deepEqual(await plansCollection.indexes(), beforePlanIndexes);
    assert.deepEqual(await assignmentsCollection.indexes(), beforeAssignmentIndexes);
    assert.deepEqual(await guardsCollection.indexes(), beforeGuardIndexes);
    console.log('PASS: live migration dry-run leaves records and indexes unchanged');
} finally {
    if (testDatabaseCreated) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
}

await mongoose.disconnect();
