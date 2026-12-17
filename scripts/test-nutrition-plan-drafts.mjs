/** Nutrition Draft CRUD integration checks; requires the guarded testing target. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import Food from '../src/modules/foods/food.model.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import ClientNutritionPlanGuard from '../src/modules/nutrition-plan-assignments/client-nutrition-plan-guard.model.js';
import { mapPlayerNutritionPlan } from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.helpers.js';
import {
    validateCreateNutritionPlanDraft,
    validateUpdateNutritionPlanDraft,
} from '../src/modules/nutrition-plans/nutrition-plan.validator.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const testDatabaseName = `ffnp-drafts-${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`;
let server;
let apiBase;
let connected = false;

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error(`Refusing unexpected database host: ${uri.hostname}`);
    const srv = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const hosts = new Set(srv.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().split(':')[0].toLowerCase()).filter(Boolean);
    if (actual.some((host) => !hosts.has(host))) throw new Error('Refusing testing URI host mismatch');
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const request = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${apiBase}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => ({})) };
};

const login = async (email, password) => {
    const result = await request('POST', '/auth/login', { body: { email, password } });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json.data.token;
};

try {
    await mongoose.connect(await verifyTarget(), { autoIndex: false, autoCreate: false });
    connected = true;
    await Promise.all([User.createIndexes(), Food.createIndexes(), NutritionPlan.createIndexes(), NutritionPlanAssignment.createIndexes(), ClientNutritionPlanGuard.createIndexes()]);

    const password = 'NutritionDraftTest123!';
    const trainer = await User.create({ firstName: 'Draft', lastName: 'Trainer', email: `draft-trainer-${crypto.randomUUID()}@example.test`, password, role: 'trainer' });
    const otherTrainer = await User.create({ firstName: 'Other', lastName: 'Trainer', email: `other-trainer-${crypto.randomUUID()}@example.test`, password, role: 'trainer' });
    const client = await User.create({ firstName: 'Draft', lastName: 'Client', email: `draft-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const referenceClient = await User.create({ firstName: 'Reference', lastName: 'Client', email: `reference-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const foreignClient = await User.create({ firstName: 'Foreign', lastName: 'Client', email: `foreign-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: otherTrainer._id });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;
    const trainerToken = await login(trainer.email, password);
    const otherToken = await login(otherTrainer.email, password);
    const clientToken = await login(client.email, password);

    const global = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: { name: '', draftMeta: { currentStep: 2 }, nutritionDays: [{ meals: [{ name: '', foodItems: [{}] }] }] },
    });
    assert.equal(global.status, 201, JSON.stringify(global.json));
    const globalPlan = global.json.data.nutritionPlan;
    assert.equal(globalPlan.status, 'draft');
    assert.equal(globalPlan.trainerId, trainer.id);
    assert.equal(globalPlan.draftMeta.revision, 0);
    assert.equal(globalPlan.draftMeta.currentStep, 2);
    assert.equal(globalPlan.draftMeta.clientId, null);
    assert.equal(await ClientNutritionPlanGuard.countDocuments(), 0, 'global Draft must not acquire a client guard');
    assert.equal((await request('PATCH', `/nutrition-plans/${globalPlan.id}`, { token: trainerToken, body: { name: 'revision bypass' } })).status, 409);
    assert.equal((await request('DELETE', `/nutrition-plans/${globalPlan.id}`, { token: trainerToken })).status, 409);
    console.log('PASS: global Draft creation, server ownership, incomplete fields, and revision defaults');

    const scoped = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: { draftMeta: { clientId: client.id } },
    });
    assert.equal(scoped.status, 201, JSON.stringify(scoped.json));
    const scopedId = scoped.json.data.nutritionPlan.id;
    assert.equal(scoped.json.data.nutritionPlan.draftMeta.clientId, client.id);
    assert.equal((await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: client.id } },
    })).status, 409);
    console.log('PASS: client-scoped Draft creation');

    const scopeA = await User.create({ firstName: 'Scope', lastName: 'A', email: `scope-a-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const scopeB = await User.create({ firstName: 'Scope', lastName: 'B', email: `scope-b-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const movableDraft = await request('POST', '/nutrition-plans/drafts', { token: trainerToken, body: { draftMeta: { clientId: scopeA.id } } });
    const movedDraft = await request('PATCH', `/nutrition-plans/${movableDraft.json.data.nutritionPlan.id}/draft`, {
        token: trainerToken, body: { draftMeta: { revision: 0, clientId: scopeB.id } },
    });
    assert.equal(movedDraft.status, 200, JSON.stringify(movedDraft.json));
    assert.equal(movedDraft.json.data.nutritionPlan.draftMeta.clientId, scopeB.id);
    assert.equal(await NutritionPlan.exists({ status: 'draft', 'draftMeta.clientId': scopeA._id }), null);
    console.log('PASS: Draft client scope changes release the old slot and acquire the new slot');

    const concurrentClient = await User.create({ firstName: 'Concurrent', lastName: 'Client', email: `concurrent-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const concurrentCreates = await Promise.all([1, 2].map(() => request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: concurrentClient.id } },
    })));
    assert.equal(concurrentCreates.filter((item) => item.status === 201).length, 1);
    assert.equal(concurrentCreates.filter((item) => item.status === 409).length, 1);
    console.log('PASS: concurrent client Draft creation admits only one request');

    const foreignScope = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: foreignClient.id } },
    });
    assert.equal(foreignScope.status, 400);
    const forgedOwner = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { trainerId: otherTrainer.id, ownership: { type: 'trainer', trainerId: otherTrainer.id } },
    });
    assert.equal(forgedOwner.status, 400);
    for (const status of ['active', 'archived']) {
        assert.equal((await request('POST', '/nutrition-plans/drafts', { token: trainerToken, body: { status } })).status, 400);
    }
    console.log('PASS: foreign clients, forged ownership, and non-Draft statuses are rejected');

    const ownList = await request('GET', '/nutrition-plans/drafts', { token: trainerToken });
    assert.equal(ownList.status, 200);
    assert.ok(ownList.json.data.nutritionPlans.some((plan) => plan.id === scopedId));
    assert.deepEqual(ownList.json.data.nutritionPlans.slice(0, 2).map((plan) => plan.status), ['draft', 'draft']);
    const scopedList = await request('GET', `/nutrition-plans/drafts?clientId=${client.id}`, { token: trainerToken });
    assert.deepEqual(scopedList.json.data.nutritionPlans.map((plan) => plan.id), [scopedId]);
    assert.equal((await request('GET', `/nutrition-plans/drafts?clientId=${foreignClient.id}`, { token: trainerToken })).status, 400);
    assert.equal((await request('GET', '/nutrition-plans/drafts', { token: otherToken })).json.data.nutritionPlans.some((plan) => plan.id === scopedId), false);
    console.log('PASS: Draft listing, client filter, sort, and trainer isolation');

    const getDraft = await request('GET', `/nutrition-plans/${scopedId}`, { token: trainerToken });
    assert.equal(getDraft.status, 200);
    assert.equal(getDraft.json.data.nutritionPlan.draftMeta.clientId, client.id);
    assert.equal((await request('GET', `/nutrition-plans/${scopedId}`, { token: otherToken })).status, 404);
    console.log('PASS: Draft retrieval returns metadata only to its trainer');

    const missingRevision = await request('PATCH', `/nutrition-plans/${scopedId}/draft`, { token: trainerToken, body: { name: 'partial' } });
    assert.equal(missingRevision.status, 400);
    const update = await request('PATCH', `/nutrition-plans/${scopedId}/draft`, {
        token: trainerToken, body: { name: 'partial', draftMeta: { currentStep: 3, revision: 0 } },
    });
    assert.equal(update.status, 200, JSON.stringify(update.json));
    assert.equal(update.json.data.nutritionPlan.draftMeta.revision, 1);
    assert.equal(update.json.data.nutritionPlan.draftMeta.clientId, client.id);
    assert.equal((await request('PATCH', `/nutrition-plans/${scopedId}/draft`, {
        token: trainerToken, body: { notes: 'stale', draftMeta: { revision: 0 } },
    })).json.errors?.[0]?.code, 'DRAFT_REVISION_CONFLICT');
    console.log('PASS: partial update, client scope preservation, revision increment, and stale conflict');

    const race = await Promise.all(['first', 'second'].map((name) => request('PATCH', `/nutrition-plans/${scopedId}/draft`, {
        token: trainerToken, body: { name, draftMeta: { revision: 1 } },
    })));
    assert.equal(race.filter((result) => result.status === 200).length, 1);
    assert.equal(race.filter((result) => result.status === 409 && result.json.errors?.[0]?.code === 'DRAFT_REVISION_CONFLICT').length, 1);
    console.log('PASS: concurrent same-revision updates allow exactly one write');

    const activePlan = await request('POST', '/nutrition-plans', {
        token: trainerToken,
        body: {
            name: 'Active Archive Regression', goal: 'maintenance', duration: 4, daysCount: 7,
            macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 }, nutritionDays: [],
        },
    });
    assert.equal(activePlan.status, 201, JSON.stringify(activePlan.json));
    const activeId = activePlan.json.data.nutritionPlan.id;
    const foreignDraftClients = await Promise.all(['Single', 'Bulk'].map((suffix) => User.create({
        firstName: 'Foreign Draft', lastName: suffix,
        email: `foreign-draft-${suffix.toLowerCase()}-${crypto.randomUUID()}@example.test`,
        password, role: 'client', trainer: trainer._id,
    })));
    const foreignDrafts = await Promise.all(foreignDraftClients.map((targetClient) => NutritionPlan.collection.insertOne({
        trainerId: otherTrainer._id,
        ownership: { type: 'trainer', trainerId: otherTrainer._id },
        status: 'draft', name: 'Preserve foreign trainer Draft',
        draftMeta: { clientId: targetClient._id, currentStep: 2, revision: 4 },
        nutritionDays: [], createdAt: new Date(), updatedAt: new Date(),
    })));
    const singleDraftAssignment = await request('POST', `/nutrition-plans/${activeId}/assignments`, {
        token: trainerToken,
        body: { clientIds: [foreignDraftClients[0].id], startDate: new Date().toISOString() },
    });
    assert.equal(singleDraftAssignment.status, 409, JSON.stringify(singleDraftAssignment.json));
    assert.equal(singleDraftAssignment.json.errors?.[0]?.code, 'CLIENT_HAS_DRAFT');
    const bulkDraftAssignment = await request('POST', `/nutrition-plans/${activeId}/assignments`, {
        token: trainerToken,
        body: { clientIds: foreignDraftClients.map((targetClient) => targetClient.id), startDate: new Date().toISOString() },
    });
    assert.equal(bulkDraftAssignment.status, 409, JSON.stringify(bulkDraftAssignment.json));
    assert.equal(bulkDraftAssignment.json.errors?.[0]?.code, 'CLIENT_HAS_DRAFT');
    for (const [index, targetClient] of foreignDraftClients.entries()) {
        const draftStillPresent = await NutritionPlan.collection.findOne({ _id: foreignDrafts[index].insertedId });
        assert.equal(draftStillPresent.name, 'Preserve foreign trainer Draft');
        assert.equal(draftStillPresent.draftMeta.revision, 4);
        assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: targetClient._id, status: 'active' }), 0);
    }
    console.log('PASS: single and bulk assignment replacement preserve foreign-trainer Drafts');
    assert.equal((await request('PATCH', `/nutrition-plans/${activeId}`, {
        token: trainerToken, body: { status: 'draft' },
    })).status, 400);
    assert.equal((await request('PATCH', `/nutrition-plans/${activeId}/draft`, { token: trainerToken, body: { draftMeta: { revision: 0 } } })).status, 409);
    assert.equal((await request('DELETE', `/nutrition-plans/${activeId}/draft`, { token: trainerToken, body: { draftMeta: { revision: 0 } } })).status, 409);
    const archived = await request('DELETE', `/nutrition-plans/${activeId}`, { token: trainerToken });
    assert.equal(archived.status, 200);
    assert.equal(archived.json.data.nutritionPlan.status, 'archived');
    console.log('PASS: Active/Archived plans reject Draft mutations; existing archive route remains unchanged');

    assert.equal((await request('DELETE', `/nutrition-plans/${globalPlan.id}/draft`, { token: trainerToken })).status, 400);
    assert.equal((await request('DELETE', `/nutrition-plans/${globalPlan.id}/draft`, { token: trainerToken, body: { draftMeta: { revision: 1 } } })).status, 409);
    const deleted = await request('DELETE', `/nutrition-plans/${globalPlan.id}/draft`, { token: trainerToken, body: { draftMeta: { revision: 0 } } });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.equal(deleted.json.data.deleted, true);
    assert.equal(await NutritionPlan.exists({ _id: globalPlan.id }), null);
    console.log('PASS: Draft deletion enforces revision and physically removes unreferenced Draft');

    const referencedDraft = await request('POST', '/nutrition-plans/drafts', { token: trainerToken, body: {} });
    assert.equal(referencedDraft.status, 201);
    await NutritionPlanAssignment.create({
        trainerId: trainer._id,
        clientId: referenceClient._id,
        planId: referencedDraft.json.data.nutritionPlan.id,
        startDate: new Date(),
        status: 'cancelled',
    });
    const protectedDelete = await request('DELETE', `/nutrition-plans/${referencedDraft.json.data.nutritionPlan.id}/draft`, {
        token: trainerToken, body: { draftMeta: { revision: 0 } },
    });
    assert.equal(protectedDelete.status, 409);
    assert.equal(protectedDelete.json.errors?.[0]?.code, 'DRAFT_HAS_REFERENCES');
    console.log('PASS: Draft deletion preserves existing assignment references');

    const food = await Food.create({
        name: 'Draft Food', category: 'protein',
        nutritionPer100g: { calories: 100, protein: 10, carbs: 2, fat: 3 },
        defaultServing: { quantity: 100, unit: 'g', gramWeight: 100 },
        ownership: { type: 'trainer', trainerId: trainer._id }, source: { type: 'manual' }, status: 'active',
    });
    const snapDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: { nutritionDays: [{ dayNumber: 1, meals: [{ order: 1, name: 'Meal', foodItems: [{ foodId: food.id, quantity: 100, unit: 'g' }] }] }] },
    });
    assert.equal(snapDraft.status, 201, JSON.stringify(snapDraft.json));
    assert.equal(snapDraft.json.data.nutritionPlan.nutritionDays[0].meals[0].foodItems[0].foodSnapshot.name, food.name);
    const spoof = await request('PATCH', `/nutrition-plans/${snapDraft.json.data.nutritionPlan.id}/draft`, {
        token: trainerToken,
        body: { nutritionDays: [{ dayNumber: 1, meals: [{ order: 1, name: 'Meal', foodItems: [{ foodId: food.id, quantity: 100, unit: 'g', foodSnapshot: { name: 'forged' } }] }] }], draftMeta: { revision: 0 } },
    });
    assert.equal(spoof.status, 400);
    console.log('PASS: food snapshots are server-generated; supplied snapshots are rejected');

    const playerPlan = await request('POST', '/nutrition-plans', {
        token: trainerToken,
        body: {
            name: 'Player DTO Regression', goal: 'maintenance', duration: 4, daysCount: 7,
            macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 }, nutritionDays: [],
        },
    });
    assert.equal(playerPlan.status, 201, JSON.stringify(playerPlan.json));
    const assigned = await request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
        token: trainerToken, body: { clientIds: [client.id], startDate: new Date().toISOString() },
    });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.json));
    const playerResponse = await request('GET', '/me/nutrition-plan', { token: clientToken });
    assert.equal(playerResponse.status, 200);
    assert.equal(Object.hasOwn(playerResponse.json.data.plan, 'draftMeta'), false);
    assert.equal(await NutritionPlan.exists({ _id: scopedId }), null, 'assignment replaces the client-scoped Draft');
    const existingAssignmentConflict = await request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
        token: trainerToken, body: { clientIds: [client.id], startDate: new Date().toISOString() },
    });
    assert.equal(existingAssignmentConflict.status, 409);
    assert.equal(existingAssignmentConflict.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');
    const draftBesideActive = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: client.id } },
    });
    assert.equal(draftBesideActive.status, 409);
    assert.equal(draftBesideActive.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');
    const conflictingFixture = await NutritionPlan.create({
        trainerId: trainer._id,
        ownership: { type: 'trainer', trainerId: trainer._id },
        status: 'draft',
        draftMeta: { clientId: client._id, revision: 0 },
    });
    const finalizeConflict = await request('POST', `/nutrition-plans/${conflictingFixture.id}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
    });
    assert.equal(finalizeConflict.status, 409);
    assert.equal(finalizeConflict.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');
    assert.equal((await NutritionPlan.findById(conflictingFixture.id)).status, 'draft');
    await NutritionPlan.deleteOne({ _id: conflictingFixture._id });
    console.log('PASS: assignment atomically replaces the client Draft and rejects a second active assignment');

    const bulkClient = await User.create({ firstName: 'Bulk', lastName: 'Client', email: `bulk-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const bulkDraftResponse = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: bulkClient.id } },
    });
    assert.equal(bulkDraftResponse.status, 201, JSON.stringify(bulkDraftResponse.json));
    const bulkDraftId = bulkDraftResponse.json.data.nutritionPlan.id;
    const allOrNothing = await request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
        token: trainerToken, body: { clientIds: [bulkClient.id, client.id], startDate: new Date().toISOString() },
    });
    assert.equal(allOrNothing.status, 409);
    assert.ok(await NutritionPlan.exists({ _id: bulkDraftId }), 'failed bulk assignment must restore Draft');
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: bulkClient._id, status: 'active' }), 0);
    console.log('PASS: bulk assignment is all-or-nothing when a later client has an active plan');

    const cancelled = await request('PATCH', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments/${assigned.json.data.assignments[0].id}`, {
        token: trainerToken, body: { status: 'cancelled' },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    const clientGuard = await ClientNutritionPlanGuard.findOne({ trainerId: trainer._id, clientId: client._id });
    assert.equal(clientGuard.state, 'idle');
    console.log('PASS: assignment cancellation updates Nutrition guard state');

    const replaceFailureClient = await User.create({ firstName: 'ReplaceFailure', lastName: 'Client', email: `replace-failure-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const replaceFailureDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: replaceFailureClient.id } },
    });
    const replaceFailureDraftId = replaceFailureDraft.json.data.nutritionPlan.id;
    const originalReplaceCreate = NutritionPlanAssignment.create;
    NutritionPlanAssignment.create = async () => { throw new Error('injected assignment failure'); };
    try {
        const failedReplacement = await request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
            token: trainerToken, body: { clientIds: [replaceFailureClient.id], startDate: new Date().toISOString() },
        });
        assert.equal(failedReplacement.status, 503);
    } finally {
        NutritionPlanAssignment.create = originalReplaceCreate;
    }
    assert.ok(await NutritionPlan.exists({ _id: replaceFailureDraftId }));
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: replaceFailureClient._id, status: 'active' }), 0);
    console.log('PASS: failed assignment creation rolls Draft replacement back');

    const finalizationRaceClient = await User.create({ firstName: 'FinalizeRace', lastName: 'Client', email: `finalize-race-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const finalizationRaceDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: {
            name: 'Race Finalize Plan', goal: 'maintenance', duration: 4, daysCount: 7,
            macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 }, nutritionDays: [],
            draftMeta: { clientId: finalizationRaceClient.id },
        },
    });
    const finalizationRaceId = finalizationRaceDraft.json.data.nutritionPlan.id;
    const finalizationRace = await Promise.all([
        request('POST', `/nutrition-plans/${finalizationRaceId}/finalize`, {
            token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
        }),
        request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
            token: trainerToken, body: { clientIds: [finalizationRaceClient.id], startDate: new Date().toISOString() },
        }),
    ]);
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: finalizationRaceClient._id, status: 'active' }), 1);
    assert.equal(await NutritionPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': finalizationRaceClient._id }), 0);
    assert.ok(finalizationRace.some((item) => item.status === 201 || item.status === 200));
    console.log('PASS: concurrent finalization and assignment leave exactly one active Nutrition plan');

    const deleteRaceClient = await User.create({ firstName: 'DeleteRace', lastName: 'Client', email: `delete-race-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const deleteRaceDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: deleteRaceClient.id } },
    });
    const deleteRaceId = deleteRaceDraft.json.data.nutritionPlan.id;
    const deleteAndAssign = await Promise.all([
        request('DELETE', `/nutrition-plans/${deleteRaceId}/draft`, {
            token: trainerToken, body: { draftMeta: { revision: 0 } },
        }),
        request('POST', `/nutrition-plans/${playerPlan.json.data.nutritionPlan.id}/assignments`, {
            token: trainerToken, body: { clientIds: [deleteRaceClient.id], startDate: new Date().toISOString() },
        }),
    ]);
    assert.equal(deleteAndAssign[1].status, 201);
    assert.equal(await NutritionPlan.exists({ _id: deleteRaceId }), null);
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: deleteRaceClient._id, status: 'active' }), 1);
    console.log('PASS: concurrent Draft deletion and assignment leave no conflicting Draft/Assignment state');

    const finalizeClient = await User.create({ firstName: 'Finalize', lastName: 'Client', email: `finalize-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const completeDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: {
            name: 'Ready to Finalize', goal: 'maintenance', duration: 4, daysCount: 7,
            macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 }, nutritionDays: [],
            draftMeta: { clientId: finalizeClient.id },
        },
    });
    assert.equal(completeDraft.status, 201, JSON.stringify(completeDraft.json));
    const finalizeId = completeDraft.json.data.nutritionPlan.id;
    const finalized = await request('POST', `/nutrition-plans/${finalizeId}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
    });
    assert.equal(finalized.status, 200, JSON.stringify(finalized.json));
    assert.equal(finalized.json.data.nutritionPlan.status, 'active');
    assert.equal(Object.hasOwn(finalized.json.data.nutritionPlan, 'draftMeta'), false);
    assert.equal(finalized.json.data.assignment.clientId, finalizeClient.id);
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: finalizeClient._id, status: 'active' }), 1);
    console.log('PASS: finalization activates and assigns atomically');

    const globalFinalizeDraft = await request('POST', '/nutrition-plans/drafts', { token: trainerToken, body: {} });
    const globalFinalize = await request('POST', `/nutrition-plans/${globalFinalizeDraft.json.data.nutritionPlan.id}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
    });
    assert.equal(globalFinalize.status, 400);
    assert.equal((await NutritionPlan.findById(globalFinalizeDraft.json.data.nutritionPlan.id)).status, 'draft');

    const deactivatedFinalizeClient = await User.create({ firstName: 'Inactive', lastName: 'Client', email: `inactive-finalize-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const deactivatedDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken,
        body: {
            name: 'Inactive Client Plan', goal: 'maintenance', duration: 4, daysCount: 7,
            macroTargets: { calories: 2000, protein: 100, carbs: 200, fat: 60 }, nutritionDays: [],
            draftMeta: { clientId: deactivatedFinalizeClient.id },
        },
    });
    await User.updateOne({ _id: deactivatedFinalizeClient._id }, { $set: { isActive: false } });
    const deactivatedFinalize = await request('POST', `/nutrition-plans/${deactivatedDraft.json.data.nutritionPlan.id}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
    });
    assert.equal(deactivatedFinalize.status, 403);
    assert.equal(deactivatedFinalize.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');
    assert.equal((await NutritionPlan.findById(deactivatedDraft.json.data.nutritionPlan.id)).status, 'draft');
    console.log('PASS: global and deactivated-client Drafts cannot be finalized');

    const incompleteClient = await User.create({ firstName: 'Incomplete', lastName: 'Client', email: `incomplete-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const incomplete = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: incompleteClient.id } },
    });
    const incompleteId = incomplete.json.data.nutritionPlan.id;
    const incompleteFinalize = await request('POST', `/nutrition-plans/${incompleteId}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
    });
    assert.equal(incompleteFinalize.status, 400);
    assert.equal((await NutritionPlan.findById(incompleteId)).status, 'draft');
    const staleFinalize = await request('POST', `/nutrition-plans/${incompleteId}/finalize`, {
        token: trainerToken, body: { draftMeta: { revision: 1 }, startDate: new Date().toISOString() },
    });
    assert.equal(staleFinalize.status, 409);
    assert.equal(staleFinalize.json.errors?.[0]?.code, 'DRAFT_REVISION_CONFLICT');
    console.log('PASS: incomplete and stale finalization leave the Draft unchanged');

    const rollbackClient = await User.create({ firstName: 'Rollback', lastName: 'Client', email: `rollback-client-${crypto.randomUUID()}@example.test`, password, role: 'client', trainer: trainer._id });
    const rollbackDraft = await request('POST', '/nutrition-plans/drafts', {
        token: trainerToken, body: { draftMeta: { clientId: rollbackClient.id } },
    });
    const rollbackId = rollbackDraft.json.data.nutritionPlan.id;
    const originalAssignmentCreate = NutritionPlanAssignment.create;
    NutritionPlanAssignment.create = async () => { throw new Error('injected assignment failure'); };
    try {
        const failedFinalize = await request('POST', `/nutrition-plans/${rollbackId}/finalize`, {
            token: trainerToken, body: { draftMeta: { revision: 0 }, startDate: new Date().toISOString() },
        });
        assert.equal(failedFinalize.status, 503);
    } finally {
        NutritionPlanAssignment.create = originalAssignmentCreate;
    }
    assert.equal((await NutritionPlan.findById(rollbackId)).status, 'draft');
    assert.equal(await NutritionPlanAssignment.countDocuments({ clientId: rollbackClient._id, status: 'active' }), 0);
    console.log('PASS: assignment failure rolls finalization back');
    const playerDto = mapPlayerNutritionPlan({
        _id: new mongoose.Types.ObjectId(), status: 'active', name: 'Player Plan',
        trainerId: trainer._id, ownership: { type: 'trainer', trainerId: trainer._id },
        draftMeta: { clientId: client._id, currentStep: 2, revision: 5 },
    });
    assert.equal(Object.hasOwn(playerDto, 'draftMeta'), false);
    console.log('PASS: client/player plan DTO never exposes draftMeta');

    console.log('PASS: all Nutrition Draft CRUD integration checks completed');
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (connected && mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
}
