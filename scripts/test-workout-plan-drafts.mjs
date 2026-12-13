/**
 * Workout Plan Draft Save, Resume, Discard & Finalize integration tests (Testing DB).
 * Run: node scripts/test-workout-plan-drafts.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import Exercise from '../src/modules/exercises/exercise.model.js';
import WorkoutPlan from '../src/modules/workout-plans/workout-plan.model.js';
import WorkoutPlanVersion from '../src/modules/workout-plans/workout-plan-version.model.js';
import PlanAssignment from '../src/modules/workout-plans/plan-assignment.model.js';
import WorkoutSession from '../src/modules/workout-plans/workout-session.model.js';
import WorkoutSetLog from '../src/modules/workout-plans/workout-set-log.model.js';
import ClientWorkoutPlanGuard from '../src/modules/workout-plans/client-workout-plan-guard.model.js';
import workoutPlanService from '../src/modules/workout-plans/workout-plan.service.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffwp-drafts-${suffix.replaceAll('-', '').slice(0, 14)}`;
const results = [];

let server;
let apiBase = '';
let testDatabaseCreated = false;

const pass = (name) => {
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
};

const check = async (name, fn) => {
    try {
        await fn();
        pass(name);
    } catch (error) {
        results.push({ name, ok: false, detail: error?.message ?? String(error) });
        console.log(`FAIL: ${name} — ${error?.message ?? error}`);
    }
};

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) {
        throw new Error('Refusing to run without --target=testing');
    }
    if (
        process.env.NODE_ENV === 'production' ||
        process.env.APP_NODE_ENV === 'production'
    ) {
        throw new Error('Refusing to run in production mode');
    }

    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) {
        throw new Error(`Refusing: unexpected DB host ${uri.hostname}`);
    }

    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((r) => r.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
    if (actual.some((h) => !expected.has(h.split(':')[0]))) {
        throw new Error('Refusing: URI hosts mismatch');
    }

    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const request = async (method, path, { token, body, sendRawUndefinedBody = false } = {}) => {
    const headers = {};
    if (body !== undefined && !sendRawUndefinedBody) {
        headers['Content-Type'] = 'application/json';
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: body !== undefined && !sendRawUndefinedBody ? JSON.stringify(body) : undefined,
    });

    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
};

async function main() {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri);
    testDatabaseCreated = true;

    await Promise.all([
        User.init(),
        Exercise.init(),
        WorkoutPlan.init(),
        WorkoutPlanVersion.init(),
        PlanAssignment.init(),
        WorkoutSession.init(),
        WorkoutSetLog.init(),
        ClientWorkoutPlanGuard.init(),
    ]);

    await Promise.all([
        User.createIndexes(),
        Exercise.createIndexes(),
        WorkoutPlan.createIndexes(),
        WorkoutPlanVersion.createIndexes(),
        PlanAssignment.createIndexes(),
        WorkoutSession.createIndexes(),
        WorkoutSetLog.createIndexes(),
        ClientWorkoutPlanGuard.createIndexes(),
    ]);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    apiBase = `http://127.0.0.1:${address.port}/api/v1`;

    const password = 'Password123!';
    const trainerA = await User.create({
        firstName: 'Draft',
        lastName: 'TrainerA',
        email: `draft-trainer-a-${suffix}@test.com`,
        password,
        role: 'trainer',
    });
    const trainerB = await User.create({
        firstName: 'Draft',
        lastName: 'TrainerB',
        email: `draft-trainer-b-${suffix}@test.com`,
        password,
        role: 'trainer',
    });
    const clientA = await User.create({
        firstName: 'Draft',
        lastName: 'ClientA',
        email: `draft-client-a-${suffix}@test.com`,
        password,
        role: 'client',
        trainer: trainerA._id,
    });
    const clientB = await User.create({
        firstName: 'Draft',
        lastName: 'ClientB',
        email: `draft-client-b-${suffix}@test.com`,
        password,
        role: 'client',
        trainer: trainerB._id,
    });

    const loginA = await request('POST', '/auth/login', {
        body: { email: trainerA.email, password },
    });
    const loginB = await request('POST', '/auth/login', {
        body: { email: trainerB.email, password },
    });
    const loginClientA = await request('POST', '/auth/login', {
        body: { email: clientA.email, password },
    });

    const tokenA = loginA.json?.data?.token;
    const tokenB = loginB.json?.data?.token;
    const tokenClientA = loginClientA.json?.data?.token;
    assert.ok(tokenA && tokenB && tokenClientA, 'Test logins must succeed');

    const sysExercise = await Exercise.create({
        name: `Bench Press ${suffix.slice(0, 6)}`,
        slug: `bench-press-${suffix.slice(0, 8)}`,
        muscles: { primary: 'chest', secondary: ['triceps'] },
        equipment: ['barbell'],
        category: 'strength',
        difficulty: 'intermediate',
        ownership: { type: 'system', trainerId: null },
        source: { type: 'manual' },
        status: 'active',
    });
    const trainerExercise = await Exercise.create({
        name: `Cable Fly ${suffix.slice(0, 6)}`,
        slug: `cable-fly-${suffix.slice(0, 8)}`,
        muscles: { primary: 'chest', secondary: [] },
        equipment: ['cable'],
        category: 'strength',
        difficulty: 'beginner',
        ownership: { type: 'trainer', trainerId: trainerA._id },
        source: { type: 'manual' },
        status: 'active',
    });
    const systemTemplate = await WorkoutPlan.create({
        trainerId: null,
        ownership: { type: 'system', trainerId: null },
        templateKey: `sys-tpl-${suffix.slice(0, 8)}`,
        name: 'System PPL Template',
        duration: 8,
        daysPerWeek: 3,
        goal: 'muscle_gain',
        level: 'intermediate',
        isTemplate: true,
        status: 'active',
        workoutDays: [
            {
                dayNumber: 1,
                kind: 'training',
                name: 'Push Day',
                exercises: [
                    {
                        exerciseId: sysExercise._id,
                        order: 1,
                        restBetweenSets: 90,
                        sets: [{ setNumber: 1, reps: 10, weight: 60, weightUnit: 'kg' }],
                        exerciseSnapshot: { name: sysExercise.name, thumbnailUrl: null },
                    },
                ],
            },
        ],
    });

    // =========================================================================
    // 1-9. Draft Creation & Isolation
    // =========================================================================
    await check('9. No automatic drafts or TTL indexes exist before explicit creation', async () => {
        const indexes = await WorkoutPlan.collection.indexes();
        assert.equal(
            indexes.some((idx) => idx.expireAfterSeconds !== undefined),
            false,
            'WorkoutPlan must have no TTL indexes'
        );
        const listRes = await request('GET', '/workout-plans?status=draft', { token: tokenA });
        assert.equal(listRes.status, 200);
        assert.equal(listRes.json?.data?.workoutPlans?.length, 0);
    });

    let minimalDraftId;
    await check('1-4,7-8. Create minimal incomplete Draft with empty name, no goal/level, no days, auth ownership', async () => {
        const res = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: '',
                goal: null,
                level: '',
                daysPerWeek: null,
                workoutDays: [],
                draftMeta: {
                    currentStep: 0,
                    clientId: clientA._id.toString(),
                },
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const wp = res.json?.data?.workoutPlan;
        minimalDraftId = wp.id;
        assert.equal(wp.status, 'draft');
        assert.equal(wp.name, '');
        assert.equal(wp.goal, null);
        assert.equal(wp.level, null);
        assert.equal(wp.duration, null);
        assert.equal(wp.daysPerWeek, null);
        assert.deepEqual(wp.workoutDays, []);
        assert.equal(wp.trainerId, trainerA._id.toString());
        assert.equal(wp.ownership?.trainerId, trainerA._id.toString());
        assert.equal(wp.draftMeta?.currentStep, 0);
        assert.equal(wp.draftMeta?.clientId, clientA._id.toString());
        assert.equal(wp.draftMeta?.revision, 1);

        // Must NOT auto-assign draft to clientA
        const assignmentsCount = await PlanAssignment.countDocuments({ planId: wp.id });
        assert.equal(assignmentsCount, 0);
    });

    await check('3b & 8b. Forged trainerId rejected & foreign/nonexistent client context rejected', async () => {
        const forged = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                trainerId: trainerB._id.toString(),
            },
        });
        assert.equal(forged.status, 400);

        const foreignClientRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                draftMeta: { clientId: clientB._id.toString() },
            },
        });
        assert.equal(foreignClientRes.status, 403);

        const missingClientRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                draftMeta: { clientId: new mongoose.Types.ObjectId().toString() },
            },
        });
        assert.equal(missingClientRes.status, 404);
    });

    let partialDraftId;
    await check('5-6. Create Draft with duration=0, partial days/exercises/warmup/cardio/sets/reps', async () => {
        const tempExIdA = new mongoose.Types.ObjectId().toString();
        const tempExIdB = new mongoose.Types.ObjectId().toString();
        const res = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Partial PPL Draft',
                duration: 0,
                daysPerWeek: 0,
                draftMeta: { currentStep: 2 },
                workoutDays: [
                    {
                        dayNumber: 1,
                        kind: 'training',
                        name: '',
                        warmupActivities: [
                            {
                                activityType: 'walking',
                                order: 1,
                                durationMinutes: null,
                                intensity: null,
                            },
                        ],
                        exercises: [
                            {
                                _id: tempExIdA,
                                exerciseId: sysExercise._id.toString(),
                                order: 1,
                                restBetweenSets: null,
                                sets: [],
                                notes: 'Keep elbows tucked',
                                tempo: '3-1-1-0',
                            },
                            {
                                _id: tempExIdB,
                                exerciseId: trainerExercise._id.toString(),
                                order: 2,
                                restBetweenSets: 60,
                                supersetWith: tempExIdA,
                                sets: [
                                    { setNumber: 1, reps: 0, weight: 0, weightUnit: 'kg' },
                                    { setNumber: 2, reps: null, weight: null, weightUnit: 'lbs' },
                                ],
                            },
                        ],
                        cardioActivities: [
                            {
                                activityType: 'hiit',
                                protocol: 'interval',
                                order: 1,
                                durationMinutes: 15,
                                intensity: 'high',
                                workSeconds: 30,
                                // recoverySeconds and rounds intentionally omitted in draft
                            },
                        ],
                    },
                    {
                        dayNumber: 2,
                        kind: 'rest',
                        name: 'Active Recovery Sunday',
                        exercises: [],
                    },
                ],
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const wp = res.json?.data?.workoutPlan;
        partialDraftId = wp.id;
        assert.equal(wp.duration, 0, 'duration=0 must be preserved without coercion');
        assert.equal(wp.daysPerWeek, 0);
        assert.equal(wp.draftMeta.currentStep, 2);
        assert.equal(wp.workoutDays[0].kind, 'training');
        assert.equal(wp.workoutDays[0].name, '');
        assert.equal(wp.workoutDays[0].warmupActivities[0].durationMinutes, null);
        assert.equal(wp.workoutDays[0].warmupActivities[0].intensity, null);
        assert.equal(wp.workoutDays[0].exercises[0].restBetweenSets, null);
        assert.deepEqual(wp.workoutDays[0].exercises[0].sets, []);
        assert.equal(wp.workoutDays[0].exercises[0].notes, 'Keep elbows tucked');
        assert.equal(wp.workoutDays[0].exercises[0].tempo, '3-1-1-0');
        assert.equal(wp.workoutDays[0].exercises[1].supersetWith, wp.workoutDays[0].exercises[0].id);
        assert.equal(wp.workoutDays[0].exercises[1].sets[0].reps, 0);
        assert.equal(wp.workoutDays[0].exercises[1].sets[1].reps, null);
        assert.equal(wp.workoutDays[0].exercises[1].sets[1].weightUnit, 'lbs');
        assert.equal(wp.workoutDays[0].cardioActivities[0].protocol, 'interval');
        assert.equal(wp.workoutDays[0].cardioActivities[0].workSeconds, 30);
        assert.equal(wp.workoutDays[0].cardioActivities[0].recoverySeconds, null);
        assert.equal(wp.workoutDays[1].kind, 'rest');
        assert.equal(wp.workoutDays[1].name, 'Active Recovery Sunday');
    });

    // =========================================================================
    // 10-18. Draft Updates, Preservation & Revision Concurrency
    // =========================================================================
    await check('10-16. Update Draft metadata, step, nested data, omitted fields, supersetWith, and no duplicates', async () => {
        const beforeCount = await WorkoutPlan.countDocuments({ trainerId: trainerA._id, status: 'draft' });

        // 12. Update only draftMeta.currentStep — preserves all nested days/exercises/clientId/supersetWith
        const stepPatch = await request('PATCH', `/workout-plans/${partialDraftId}`, {
            token: tokenA,
            body: {
                draftMeta: {
                    currentStep: 3,
                    revision: 1,
                },
            },
        });
        assert.equal(stepPatch.status, 200, JSON.stringify(stepPatch.json));
        const afterStep = stepPatch.json?.data?.workoutPlan;
        assert.equal(afterStep.draftMeta.currentStep, 3);
        assert.equal(afterStep.draftMeta.revision, 2);
        assert.equal(afterStep.name, 'Partial PPL Draft');
        assert.equal(afterStep.duration, 0);
        assert.equal(
            afterStep.workoutDays[0].exercises[1].supersetWith,
            afterStep.workoutDays[0].exercises[0].id
        );

        // 14. Metadata-only patch omits draftMeta and workoutDays -> keeps currentStep & exercises
        const metaPatch = await request('PATCH', `/workout-plans/${partialDraftId}`, {
            token: tokenA,
            body: {
                goal: 'hypertrophy'.replace('hypertrophy', 'muscle_gain'),
                level: 'intermediate',
                daysPerWeek: 1,
                draftMeta: { revision: 2 },
            },
        });
        assert.equal(metaPatch.status, 200, JSON.stringify(metaPatch.json));
        assert.equal(metaPatch.json.data.workoutPlan.draftMeta.currentStep, 3);
        assert.equal(metaPatch.json.data.workoutPlan.draftMeta.revision, 3);
        assert.equal(metaPatch.json.data.workoutPlan.workoutDays.length, 2);

        const afterCount = await WorkoutPlan.countDocuments({ trainerId: trainerA._id, status: 'draft' });
        assert.equal(afterCount, beforeCount, 'Must not create duplicate draft documents');
    });

    await check('17. Stale revision on Draft update returns 409 and preserves newer data', async () => {
        const staleRes = await request('PATCH', `/workout-plans/${partialDraftId}`, {
            token: tokenA,
            body: {
                name: 'Stale Overwrite Attempt',
                draftMeta: { revision: 1 },
            },
        });
        assert.equal(staleRes.status, 409, JSON.stringify(staleRes.json));
        const current = await request('GET', `/workout-plans/${partialDraftId}`, { token: tokenA });
        assert.equal(current.json.data.workoutPlan.name, 'Partial PPL Draft');
        assert.equal(current.json.data.workoutPlan.draftMeta.revision, 3);
    });

    await check('18. Active plan creation & update cannot use relaxed Draft validation', async () => {
        const badActiveCreate = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'active',
                name: '',
                goal: null,
            },
        });
        assert.equal(badActiveCreate.status, 400);

        const validActive = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                name: 'Strict Active Plan',
                duration: 6,
                daysPerWeek: 3,
                goal: 'strength',
                level: 'intermediate',
                status: 'active',
                workoutDays: [],
            },
        });
        assert.equal(validActive.status, 201, JSON.stringify(validActive.json));
        const activeId = validActive.json.data.workoutPlan.id;
        assert.equal(validActive.json.data.workoutPlan.draftMeta, undefined);

        const badActivePatch = await request('PATCH', `/workout-plans/${activeId}`, {
            token: tokenA,
            body: { name: '' },
        });
        assert.equal(badActivePatch.status, 400);

        const forbidDraftMeta = await request('PATCH', `/workout-plans/${activeId}`, {
            token: tokenA,
            body: { name: 'Renamed Active', draftMeta: { currentStep: 1 } },
        });
        assert.equal(forbidDraftMeta.status, 400);
    });

    // =========================================================================
    // 19-24. Retrieval, Legacy Draft Compatibility, Sorting, Pagination & Summary
    // =========================================================================
    let legacyDraftId;
    await check('19-21. Legacy Draft without draftMeta/kind remains readable & editable', async () => {
        const legacyDoc = await WorkoutPlan.collection.insertOne({
            trainerId: trainerA._id,
            ownership: { type: 'trainer', trainerId: trainerA._id },
            name: 'Legacy Draft Plan',
            duration: 4,
            daysPerWeek: 2,
            goal: 'general_fitness',
            level: 'beginner',
            status: 'draft',
            isTemplate: false,
            workoutDays: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    dayNumber: 1,
                    name: 'Rest day',
                    warmupActivities: [],
                    exercises: [],
                    cardioActivities: [],
                },
            ],
            createdAt: new Date(Date.now() - 60_000),
            updatedAt: new Date(Date.now() - 60_000),
        });
        legacyDraftId = legacyDoc.insertedId.toString();

        const got = await request('GET', `/workout-plans/${legacyDraftId}`, { token: tokenA });
        assert.equal(got.status, 200);
        assert.equal(got.json.data.workoutPlan.draftMeta.currentStep, 0);
        assert.equal(got.json.data.workoutPlan.draftMeta.clientId, null);
        assert.equal(got.json.data.workoutPlan.draftMeta.revision, 0);
        assert.equal(got.json.data.workoutPlan.workoutDays[0].kind, null);

        // Editable with revision: 0
        const patched = await request('PATCH', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
            body: {
                draftMeta: { currentStep: 1, revision: 0 },
            },
        });
        assert.equal(patched.status, 200, JSON.stringify(patched.json));
        assert.equal(patched.json.data.workoutPlan.draftMeta.currentStep, 1);
        assert.equal(patched.json.data.workoutPlan.draftMeta.revision, 1);
    });

    await check('22-24. Trainer isolation, updatedAt DESC listing, pagination & summary counts', async () => {
        // Touch minimalDraftId last so it must sort first even though created earlier
        await new Promise((r) => setTimeout(r, 25));
        const touchMinimal = await request('PATCH', `/workout-plans/${minimalDraftId}`, {
            token: tokenA,
            body: { name: 'Most Recently Saved Draft', draftMeta: { currentStep: 1, revision: 1 } },
        });
        assert.equal(touchMinimal.status, 200);

        const listA = await request('GET', '/workout-plans?status=draft&sort=updated&page=1&limit=2', {
            token: tokenA,
        });
        assert.equal(listA.status, 200);
        assert.equal(listA.json.data.pagination.total, 3);
        assert.equal(listA.json.data.pagination.pages, 2);
        assert.equal(listA.json.data.workoutPlans.length, 2);
        assert.equal(listA.json.data.workoutPlans[0].id, minimalDraftId);
        assert.equal(listA.json.data.workoutPlans[0].draftMeta?.currentStep, 1);

        // Trainer B sees 0 drafts & 404 on Trainer A's draft
        const listB = await request('GET', '/workout-plans?status=draft', { token: tokenB });
        assert.equal(listB.status, 200);
        assert.equal(listB.json.data.workoutPlans.length, 0);
        const foreignGet = await request('GET', `/workout-plans/${minimalDraftId}`, { token: tokenB });
        assert.equal(foreignGet.status, 404);

        const summaryA = await request('GET', '/workout-plans/summary', { token: tokenA });
        assert.equal(summaryA.status, 200);
        assert.equal(summaryA.json.data.draft, 3);
        assert.equal(summaryA.json.data.active, 1);
    });

    // =========================================================================
    // 25-31. Discard Draft vs Active Archive
    // =========================================================================
    await check('25-29. Permanent Draft discard, reference protection, foreign 404 & system template 403', async () => {
        // Foreign trainer cannot delete (even with or without revision -> 404)
        const foreignDel = await request('DELETE', `/workout-plans/${legacyDraftId}`, {
            token: tokenB,
            body: { draftMeta: { revision: 1 } },
        });
        assert.equal(foreignDel.status, 404);

        // System template cannot be deleted
        const sysDel = await request('DELETE', `/workout-plans/${systemTemplate._id}`, { token: tokenA });
        assert.equal(sysDel.status, 403);

        // PATCH / DELETE without revision are rejected (400) and preserve draft
        const patchMissingRev = await request('PATCH', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
            body: { name: 'Unguarded Patch' },
        });
        assert.equal(patchMissingRev.status, 400);

        const delMissingRev = await request('DELETE', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
        });
        assert.equal(delMissingRev.status, 400);
        assert.ok(await WorkoutPlan.findById(legacyDraftId), 'DELETE without revision must preserve draft');

        // DELETE with stale revision returns 409 and preserves draft
        const delStaleRev = await request('DELETE', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
            body: { draftMeta: { revision: 0 } },
        });
        assert.equal(delStaleRev.status, 409, JSON.stringify(delStaleRev.json));
        assert.equal(delStaleRev.json.errors?.[0]?.code, 'DRAFT_REVISION_CONFLICT');
        assert.ok(await WorkoutPlan.findById(legacyDraftId), 'DELETE with stale revision must preserve draft');

        // Protected reference prevents unsafe draft deletion even with current revision
        const refVersion = await WorkoutPlanVersion.create({
            planId: legacyDraftId,
            trainerId: trainerA._id,
            versionNumber: 1,
            name: 'Legacy Snapshot',
            duration: 4,
            daysPerWeek: 2,
            goal: 'general_fitness',
            level: 'beginner',
            workoutDays: [],
            createdBy: trainerA._id,
        });
        const blockedDel = await request('DELETE', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
            body: { draftMeta: { revision: 1 } },
        });
        assert.equal(blockedDel.status, 409, JSON.stringify(blockedDel.json));
        assert.ok(await WorkoutPlan.findById(legacyDraftId), 'Referenced draft must not be deleted');
        await WorkoutPlanVersion.deleteOne({ _id: refVersion._id });

        // Unreferenced draft with current revision is permanently deleted
        const delRes = await request('DELETE', `/workout-plans/${legacyDraftId}`, {
            token: tokenA,
            body: { draftMeta: { revision: 1 } },
        });
        assert.equal(delRes.status, 200, JSON.stringify(delRes.json));
        assert.equal(delRes.json.data.deleted, true);
        assert.equal(await WorkoutPlan.findById(legacyDraftId), null);

        // Legacy draft without draftMeta can also be discarded directly with normalized revision: 0
        const legacyDiscardInsert = await WorkoutPlan.collection.insertOne({
            trainerId: trainerA._id,
            ownership: { type: 'trainer', trainerId: trainerA._id },
            name: 'Legacy Direct Discard',
            duration: 4,
            daysPerWeek: 1,
            goal: 'general_fitness',
            level: 'beginner',
            status: 'draft',
            isTemplate: false,
            workoutDays: [],
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const legacyDiscardRes = await request(
            'DELETE',
            `/workout-plans/${legacyDiscardInsert.insertedId}`,
            { token: tokenA, body: { draftMeta: { revision: 0 } } }
        );
        assert.equal(legacyDiscardRes.status, 200, JSON.stringify(legacyDiscardRes.json));
        assert.equal(legacyDiscardRes.json.data.deleted, true);

        // Cannot retrieve or finalize discarded draft
        const afterGet = await request('GET', `/workout-plans/${legacyDraftId}`, { token: tokenA });
        assert.equal(afterGet.status, 404);
        const afterFinalize = await request('POST', `/workout-plans/${legacyDraftId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: 1 } },
        });
        assert.equal(afterFinalize.status, 404);
    });

    await check('30-31. Deleting an active plan still archives it; archived plan stays archived', async () => {
        const listActive = await request('GET', '/workout-plans?status=active', { token: tokenA });
        const activeId = listActive.json.data.workoutPlans[0].id;
        const archRes = await request('DELETE', `/workout-plans/${activeId}`, { token: tokenA });
        assert.equal(archRes.status, 200);
        assert.equal(archRes.json.data.deleted, undefined);
        assert.equal(archRes.json.data.workoutPlan.status, 'archived');
        assert.ok(await WorkoutPlan.findById(activeId), 'Archived plan doc must still exist');
    });

    // =========================================================================
    // 32-39. Finalization Rules & Concurrency
    // =========================================================================
    await check('32-35 & 38. Reject finalizing incomplete Draft, missing/stale revision, bad interval cardio & exercises on rest day', async () => {
        const minCur = (await request('GET', `/workout-plans/${minimalDraftId}`, { token: tokenA })).json.data.workoutPlan;
        const minRev = minCur.draftMeta.revision;

        // Finalize without revision -> 400
        const finalizeNoRev = await request('POST', `/workout-plans/${minimalDraftId}/finalize`, {
            token: tokenA,
            sendRawUndefinedBody: true,
        });
        assert.equal(finalizeNoRev.status, 400);

        // Finalize with stale revision -> 409
        const finalizeStaleRev = await request('POST', `/workout-plans/${minimalDraftId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: minRev - 1 } },
        });
        assert.equal(finalizeStaleRev.status, 409);

        // minimalDraftId with current revision still fails completeness (400)
        const failEmptyFinalize = await request('POST', `/workout-plans/${minimalDraftId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: minRev } },
        });
        assert.equal(failEmptyFinalize.status, 400);
        const fields = new Set((failEmptyFinalize.json.errors || []).map((e) => e.field));
        assert.ok(fields.has('goal') && fields.has('level') && fields.has('workoutDays'));

        // Direct PATCH bypass without revision -> 400; with current revision still blocked (400)
        const patchBypassNoRev = await request('PATCH', `/workout-plans/${minimalDraftId}`, {
            token: tokenA,
            body: { status: 'active' },
        });
        assert.equal(patchBypassNoRev.status, 400);

        const failPatchBypass = await request('PATCH', `/workout-plans/${minimalDraftId}`, {
            token: tokenA,
            body: { status: 'active', draftMeta: { revision: minRev } },
        });
        assert.equal(failPatchBypass.status, 400);

        // Rest-only plan cannot activate
        const restOnlyPatch = await request('PATCH', `/workout-plans/${minimalDraftId}`, {
            token: tokenA,
            body: {
                name: 'Rest Only Plan',
                goal: 'endurance',
                level: 'beginner',
                duration: 4,
                daysPerWeek: 1,
                workoutDays: [{ dayNumber: 1, kind: 'rest', name: 'Rest', exercises: [] }],
                draftMeta: { revision: minRev },
                status: 'active',
            },
        });
        assert.equal(restOnlyPatch.status, 400);

        // Rest day containing exercises is rejected explicitly on finalization
        const restWithExDraft = await WorkoutPlan.collection.insertOne({
            trainerId: trainerA._id,
            ownership: { type: 'trainer', trainerId: trainerA._id },
            name: 'Rest With Exercises Draft',
            duration: 4,
            daysPerWeek: 1,
            goal: 'strength',
            level: 'beginner',
            status: 'draft',
            isTemplate: false,
            draftMeta: { currentStep: 2, clientId: null, revision: 1 },
            workoutDays: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    dayNumber: 1,
                    kind: 'training',
                    name: 'Push',
                    exercises: [
                        {
                            _id: new mongoose.Types.ObjectId(),
                            exerciseId: sysExercise._id,
                            order: 1,
                            restBetweenSets: 60,
                            sets: [{ _id: new mongoose.Types.ObjectId(), setNumber: 1, reps: 10, weight: 20, weightUnit: 'kg' }],
                        },
                    ],
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    dayNumber: 2,
                    kind: 'rest',
                    name: 'Sunday Rest',
                    exercises: [
                        {
                            _id: new mongoose.Types.ObjectId(),
                            exerciseId: null,
                            order: 1,
                            restBetweenSets: null,
                            sets: [],
                        },
                    ],
                },
            ],
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const restWithExFinalize = await request(
            'POST',
            `/workout-plans/${restWithExDraft.insertedId}/finalize`,
            { token: tokenA, body: { draftMeta: { revision: 1 } } }
        );
        assert.equal(restWithExFinalize.status, 400);
        const restErr = (restWithExFinalize.json.errors || []).find(
            (e) => e.field === 'workoutDays.1.exercises'
        );
        assert.equal(restErr?.message, 'Rest days cannot contain exercises');

        // Interval cardio validation: zero & decimal values rejected on finalization
        for (const [badField, badVal] of [
            ['workSeconds', 0],
            ['recoverySeconds', 0],
            ['rounds', 0],
            ['workSeconds', 12.5],
        ]) {
            const badIntervalDraft = await WorkoutPlan.collection.insertOne({
                trainerId: trainerA._id,
                ownership: { type: 'trainer', trainerId: trainerA._id },
                name: 'Bad Interval Cardio',
                duration: 4,
                daysPerWeek: 1,
                goal: 'endurance',
                level: 'beginner',
                status: 'draft',
                isTemplate: false,
                draftMeta: { currentStep: 2, clientId: null, revision: 1 },
                workoutDays: [
                    {
                        _id: new mongoose.Types.ObjectId(),
                        dayNumber: 1,
                        kind: 'training',
                        name: 'Cardio + Lift',
                        exercises: [
                            {
                                _id: new mongoose.Types.ObjectId(),
                                exerciseId: sysExercise._id,
                                order: 1,
                                restBetweenSets: 60,
                                sets: [{ _id: new mongoose.Types.ObjectId(), setNumber: 1, reps: 10, weight: 20, weightUnit: 'kg' }],
                            },
                        ],
                        cardioActivities: [
                            {
                                _id: new mongoose.Types.ObjectId(),
                                activityType: 'hiit',
                                protocol: 'interval',
                                order: 1,
                                durationMinutes: 10,
                                intensity: 'high',
                                workSeconds: 30,
                                recoverySeconds: 30,
                                rounds: 4,
                                [badField]: badVal,
                            },
                        ],
                    },
                ],
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            const badIntervalFinalize = await request(
                'POST',
                `/workout-plans/${badIntervalDraft.insertedId}/finalize`,
                { token: tokenA, body: { draftMeta: { revision: 1 } } }
            );
            assert.equal(badIntervalFinalize.status, 400, `Expected 400 for ${badField}=${badVal}`);
            assert.ok(
                (badIntervalFinalize.json.errors || []).some(
                    (e) => e.field === `workoutDays.0.cardioActivities.0.${badField}`
                ),
                JSON.stringify(badIntervalFinalize.json)
            );
        }

        // partialDraftId still has incomplete warmup/cardio/sets/reps -> reject finalize with current revision
        const partialCur = (await request('GET', `/workout-plans/${partialDraftId}`, { token: tokenA })).json.data.workoutPlan;
        const failPartialFinalize = await request('POST', `/workout-plans/${partialDraftId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: partialCur.draftMeta.revision } },
        });
        assert.equal(failPartialFinalize.status, 400, JSON.stringify(failPartialFinalize.json));
        const partialFields = new Set((failPartialFinalize.json.errors || []).map((e) => e.field));
        assert.ok(
            [...partialFields].some((f) => f.includes('sets') || f.includes('warmupActivities'))
        );

        // Ensure partialDraftId remained status=draft
        const stillDraft = await WorkoutPlan.findById(partialDraftId);
        assert.equal(stillDraft.status, 'draft');
    });

    await check('36-37,39,43-44. Complete & finalize Draft (with duration=0, rest day, supersetWith) + concurrency & client isolation', async () => {
        // Before finalization: draft cannot be assigned & hidden from player /me/workout-plan
        const draftAssign = await request('POST', `/workout-plans/${partialDraftId}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [clientA._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(draftAssign.status, 400);

        const meBefore = await request('GET', '/me/workout-plan', { token: tokenClientA });
        assert.equal(meBefore.status, 200);
        assert.equal(meBefore.json.data.assignment, null);

        // Complete missing fields on partialDraftId explicitly (keep duration=0 & rest day renamed!)
        const current = (await request('GET', `/workout-plans/${partialDraftId}`, { token: tokenA })).json.data.workoutPlan;
        const ex1 = current.workoutDays[0].exercises[0];
        const ex2 = current.workoutDays[0].exercises[1];

        const updatedDraft = await request('PATCH', `/workout-plans/${partialDraftId}`, {
            token: tokenA,
            body: {
                name: 'Complete Ongoing Split',
                duration: 0,
                daysPerWeek: 1,
                goal: 'muscle_gain',
                level: 'intermediate',
                draftMeta: { currentStep: 3, revision: current.draftMeta.revision },
                workoutDays: [
                    {
                        _id: current.workoutDays[0].id,
                        dayNumber: 1,
                        kind: 'training',
                        name: 'Rest & Mobility Heavy', // intentionally contains "Rest" while kind='training'
                        warmupActivities: [
                            {
                                _id: current.workoutDays[0].warmupActivities[0].id,
                                activityType: 'walking',
                                order: 1,
                                durationMinutes: 5,
                                intensity: 'low',
                            },
                        ],
                        exercises: [
                            {
                                _id: ex1.id,
                                exerciseId: ex1.exerciseId,
                                order: 1,
                                restBetweenSets: 90,
                                sets: [{ setNumber: 1, reps: 10, weight: 60, weightUnit: 'kg' }],
                                notes: 'Keep elbows tucked',
                                tempo: '3-1-1-0',
                            },
                            {
                                _id: ex2.id,
                                exerciseId: ex2.exerciseId,
                                order: 2,
                                restBetweenSets: 60,
                                supersetWith: ex1.id,
                                sets: [{ setNumber: 1, reps: 12, weight: 15, weightUnit: 'kg' }],
                            },
                        ],
                        cardioActivities: [
                            {
                                _id: current.workoutDays[0].cardioActivities[0].id,
                                activityType: 'hiit',
                                protocol: 'interval',
                                order: 1,
                                durationMinutes: 15,
                                intensity: 'high',
                                workSeconds: 30,
                                recoverySeconds: 30,
                                rounds: 6,
                            },
                        ],
                    },
                    {
                        _id: current.workoutDays[1].id,
                        dayNumber: 2,
                        kind: 'rest',
                        name: 'Active Recovery Sunday',
                        exercises: [],
                    },
                ],
            },
        });
        assert.equal(updatedDraft.status, 200, JSON.stringify(updatedDraft.json));

        // 39. Concurrent double-finalize -> strictly one 200 and one 409; subsequent patch returns 400/409
        const curRev = updatedDraft.json.data.workoutPlan.draftMeta.revision;
        const [resFinalizeA, resFinalizeB] = await Promise.all([
            request('POST', `/workout-plans/${partialDraftId}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: curRev } },
            }),
            request('POST', `/workout-plans/${partialDraftId}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: curRev } },
            }),
        ]);

        const statuses = [resFinalizeA.status, resFinalizeB.status];
        assert.equal(statuses.filter((s) => s === 200).length, 1, `Expected single 200 finalize: ${statuses}`);
        assert.equal(statuses.filter((s) => s === 409).length, 1, `Expected 409 on competing finalize: ${statuses}`);

        const postFinalizePatch = await request('PATCH', `/workout-plans/${partialDraftId}`, {
            token: tokenA,
            body: {
                name: 'Late Stale Draft Patch',
                draftMeta: { revision: updatedDraft.json.data.workoutPlan.draftMeta.revision },
            },
        });
        assert.equal(postFinalizePatch.status, 400); // Active plan forbids draftMeta (strict validator)

        const finalizedPlan = resFinalizeA.status === 200 ? resFinalizeA.json.data.workoutPlan : resFinalizeB.json.data.workoutPlan;
        assert.equal(finalizedPlan.status, 'active');
        assert.equal(finalizedPlan.duration, 0);
        assert.equal(finalizedPlan.draftMeta, undefined);
        assert.equal(finalizedPlan.workoutDays[0].kind, 'training');
        assert.equal(finalizedPlan.workoutDays[1].kind, 'rest');
        assert.equal(finalizedPlan.workoutDays[0].exercises[1].supersetWith, finalizedPlan.workoutDays[0].exercises[0].id);

        // Concurrent finalize + draft patch sharing the exact same revision -> strictly one 200 and one 409
        const raceDraft = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Concurrent Race Plan',
                duration: 4,
                daysPerWeek: 1,
                goal: 'strength',
                level: 'beginner',
                workoutDays: [
                    {
                        dayNumber: 1,
                        kind: 'training',
                        name: 'Day 1',
                        exercises: [
                            {
                                exerciseId: sysExercise._id.toString(),
                                order: 1,
                                restBetweenSets: 60,
                                sets: [{ setNumber: 1, reps: 8, weight: 40, weightUnit: 'kg' }],
                            },
                        ],
                    },
                ],
            },
        });
        assert.equal(raceDraft.status, 201);
        const raceId = raceDraft.json.data.workoutPlan.id;
        const raceRev = raceDraft.json.data.workoutPlan.draftMeta.revision;

        const [raceFinalize, racePatch] = await Promise.all([
            request('POST', `/workout-plans/${raceId}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: raceRev } },
            }),
            request('PATCH', `/workout-plans/${raceId}`, {
                token: tokenA,
                body: { name: 'Concurrent Updated Name', draftMeta: { revision: raceRev } },
            }),
        ]);
        const raceStatuses = [raceFinalize.status, racePatch.status];
        assert.equal(raceStatuses.filter((s) => s === 200).length, 1, `Race statuses: ${raceStatuses}`);
        assert.equal(raceStatuses.filter((s) => s === 409).length, 1, `Race statuses: ${raceStatuses}`);

        // Must disappear from draft listing & appear in active listing
        const draftListAfter = await request('GET', '/workout-plans?status=draft', { token: tokenA });
        assert.equal(
            draftListAfter.json.data.workoutPlans.some((p) => p.id === partialDraftId),
            false
        );

        // Discard minimalDraftId so clientA is free under the 1-current-plan-per-client rule
        const minLatest = await request('GET', `/workout-plans/${minimalDraftId}`, { token: tokenA });
        const delMin = await request('DELETE', `/workout-plans/${minimalDraftId}`, {
            token: tokenA,
            body: { draftMeta: { revision: minLatest.json.data.workoutPlan.draftMeta.revision } },
        });
        assert.equal(delMin.status, 200);

        // Finalized ongoing (duration=0) plan can now be assigned (endDate: null) and read by player without draftMeta
        const assignOk = await request('POST', `/workout-plans/${partialDraftId}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [clientA._id.toString()],
                startDate: new Date().toISOString(),
                endDate: null,
            },
        });
        assert.equal(assignOk.status, 201, JSON.stringify(assignOk.json));

        const meAfter = await request('GET', '/me/workout-plan', { token: tokenClientA });
        assert.equal(meAfter.status, 200);
        assert.equal(meAfter.json.data.assignment.plan.id, partialDraftId);
        assert.equal(meAfter.json.data.assignment.plan.draftMeta, undefined);
        assert.equal(meAfter.json.data.assignment.plan.workoutDays[0].kind, 'training');
        assert.equal(meAfter.json.data.assignment.plan.workoutDays[1].kind, 'rest');

        const clientDetailsSummary = await workoutPlanService.getClientDetailsWorkoutPlanSummary(
            clientA._id.toString(),
            trainerA._id.toString()
        );
        assert.equal(clientDetailsSummary.totalWeeks, null);

        // Cancel assignOk so clientA is free for subsequent client-scoped draft retrieval test
        const cancelPartial = await request(
            'PATCH',
            `/workout-plans/${partialDraftId}/assignments/${assignOk.json.data.assignments[0].id}`,
            { token: tokenA, body: { status: 'cancelled' } }
        );
        assert.equal(cancelPartial.status, 200);

        // Direct PATCH -> { status: 'active' } succeeds when draft is valid (legacy draft without draftMeta/kind too!)
        const legacyValidInsert = await WorkoutPlan.collection.insertOne({
            trainerId: trainerA._id,
            ownership: { type: 'trainer', trainerId: trainerA._id },
            name: 'Legacy Finalizable Plan',
            duration: 4,
            daysPerWeek: 1,
            goal: 'general_fitness',
            level: 'beginner',
            status: 'draft',
            isTemplate: false,
            workoutDays: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    dayNumber: 1,
                    name: 'Full Body',
                    warmupActivities: [],
                    exercises: [
                        {
                            _id: new mongoose.Types.ObjectId(),
                            exerciseId: sysExercise._id,
                            order: 1,
                            restBetweenSets: 60,
                            sets: [{ _id: new mongoose.Types.ObjectId(), setNumber: 1, reps: 10, weight: 20, weightUnit: 'kg' }],
                            exerciseSnapshot: { name: sysExercise.name, thumbnailUrl: null },
                        },
                    ],
                    cardioActivities: [],
                },
            ],
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const legacyDirectActivate = await request('PATCH', `/workout-plans/${legacyValidInsert.insertedId}`, {
            token: tokenA,
            body: { status: 'active', draftMeta: { revision: 0 } },
        });
        assert.equal(legacyDirectActivate.status, 200, JSON.stringify(legacyDirectActivate.json));
        assert.equal(legacyDirectActivate.json.data.workoutPlan.status, 'active');
        assert.equal(legacyDirectActivate.json.data.workoutPlan.draftMeta, undefined);
    });

    // =========================================================================
    // Client-Scoped Draft Retrieval (GET /workout-plans?status=draft&clientId=...)
    // =========================================================================
    await check('Client-scoped Draft retrieval: sorting, isolation, omission preservation & finalization', async () => {
        const clientA2 = await User.create({
            firstName: 'Draft',
            lastName: 'ClientA2',
            email: `draft-client-a2-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainerA._id,
        });

        // Trainer B also creates a draft for clientB
        const trainerBDraft = await request('POST', '/workout-plans', {
            token: tokenB,
            body: {
                status: 'draft',
                name: 'Trainer B Client Draft',
                draftMeta: { currentStep: 1, clientId: clientB._id.toString() },
            },
        });
        assert.equal(trainerBDraft.status, 201);

        // Trainer A creates: Draft 1 for clientA, Draft for clientA2, Global Draft (no clientId); 2nd Draft for clientA blocked (409)
        const d1Res = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Client A Draft One',
                duration: 4,
                daysPerWeek: 1,
                goal: 'strength',
                level: 'beginner',
                draftMeta: { currentStep: 1, clientId: clientA._id.toString() },
                workoutDays: [
                    {
                        dayNumber: 1,
                        kind: 'training',
                        name: 'Day 1',
                        exercises: [
                            {
                                exerciseId: sysExercise._id.toString(),
                                order: 1,
                                restBetweenSets: 60,
                                sets: [{ setNumber: 1, reps: 10, weight: 40, weightUnit: 'kg' }],
                            },
                        ],
                    },
                ],
            },
        });
        assert.equal(d1Res.status, 201);
        const d1Id = d1Res.json.data.workoutPlan.id;

        const d2BlockedRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Client A Duplicate Draft Blocked',
                draftMeta: { currentStep: 2, clientId: clientA._id.toString() },
            },
        });
        assert.equal(d2BlockedRes.status, 409);
        assert.equal(d2BlockedRes.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        const dOtherClientRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Client A2 Draft',
                draftMeta: { currentStep: 1, clientId: clientA2._id.toString() },
            },
        });
        assert.equal(dOtherClientRes.status, 201);
        const dOtherClientId = dOtherClientRes.json.data.workoutPlan.id;

        const dGlobalRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Global No-Client Draft',
                draftMeta: { currentStep: 1 },
            },
        });
        assert.equal(dGlobalRes.status, 201);
        const dGlobalId = dGlobalRes.json.data.workoutPlan.id;

        // Touch d1 (omitting clientId) -> preserves clientId & updates revision
        const d1Patch = await request('PATCH', `/workout-plans/${d1Id}`, {
            token: tokenA,
            body: {
                name: 'Client A Draft One Updated',
                draftMeta: { currentStep: 3, revision: d1Res.json.data.workoutPlan.draftMeta.revision },
            },
        });
        assert.equal(d1Patch.status, 200);
        assert.equal(d1Patch.json.data.workoutPlan.draftMeta.clientId, clientA._id.toString());
        const d1RevAfterPatch = d1Patch.json.data.workoutPlan.draftMeta.revision;

        // 1-3,5-7. Retrieve clientA drafts -> only d1 returned
        const listClientA = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(listClientA.status, 200, JSON.stringify(listClientA.json));
        const itemsA = listClientA.json.data.workoutPlans;
        assert.deepEqual(
            itemsA.map((p) => p.id),
            [d1Id],
            `Expected [d1Id] for clientA, got ${JSON.stringify(itemsA)}`
        );
        assert.equal(itemsA[0].draftMeta.currentStep, 3);
        assert.equal(itemsA[0].draftMeta.clientId, clientA._id.toString());
        assert.equal(itemsA[0].draftMeta.revision, d1RevAfterPatch);
        assert.equal(itemsA.some((p) => p.id === dOtherClientId || p.id === dGlobalId), false);
        assert.equal(itemsA.every((p) => p.status === 'draft'), true);

        // Pagination with clientId preserves count and ordering
        const page1 = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${clientA._id.toString()}&page=1&limit=1`,
            { token: tokenA }
        );
        assert.equal(page1.status, 200);
        assert.equal(page1.json.data.pagination.total, 1);
        assert.equal(page1.json.data.workoutPlans[0].id, d1Id);

        // clientA2 query only returns dOtherClientId
        const listClientA2 = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${clientA2._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(listClientA2.status, 200);
        assert.deepEqual(
            listClientA2.json.data.workoutPlans.map((p) => p.id),
            [dOtherClientId]
        );

        // Passing status=active or ownership=system with clientId never leaks active/archived/system plans
        const activeWithClient = await request(
            'GET',
            `/workout-plans?status=active&clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(activeWithClient.status, 200);
        assert.equal(activeWithClient.json.data.workoutPlans.length, 0);

        const systemWithClient = await request(
            'GET',
            `/workout-plans?ownership=system&clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(systemWithClient.status, 200);
        assert.equal(systemWithClient.json.data.workoutPlans.length, 0);

        const ownershipAllWithClient = await request(
            'GET',
            `/workout-plans?ownership=all&clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(ownershipAllWithClient.status, 200);
        assert.equal(ownershipAllWithClient.json.data.workoutPlans.length, 1);
        assert.equal(ownershipAllWithClient.json.data.workoutPlans[0].status, 'draft');

        // Summary with clientId counts only clientA's draft
        const summaryClientA = await request(
            'GET',
            `/workout-plans/summary?clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(summaryClientA.status, 200);
        assert.equal(summaryClientA.json.data.draft, 1);
        assert.equal(summaryClientA.json.data.active, 0);
        assert.equal(summaryClientA.json.data.all, 1);

        // 4. Trainer A cannot retrieve Trainer B's client's drafts -> 403
        const foreignClientQuery = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${clientB._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(foreignClientQuery.status, 403);

        // 8. Invalid & nonexistent clientId -> 400 / 404
        const badClientQuery = await request(
            'GET',
            '/workout-plans?status=draft&clientId=not-an-object-id',
            { token: tokenA }
        );
        assert.equal(badClientQuery.status, 400);

        const missingClientQuery = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${new mongoose.Types.ObjectId().toString()}`,
            { token: tokenA }
        );
        assert.equal(missingClientQuery.status, 404);

        // Explicit PATCH changing clientId rejects foreign client (403) & busy client (409)
        const badReassign = await request('PATCH', `/workout-plans/${dOtherClientId}`, {
            token: tokenA,
            body: {
                draftMeta: {
                    clientId: clientB._id.toString(),
                    revision: dOtherClientRes.json.data.workoutPlan.draftMeta.revision,
                },
            },
        });
        assert.equal(badReassign.status, 403);

        const conflictReassign = await request('PATCH', `/workout-plans/${dOtherClientId}`, {
            token: tokenA,
            body: {
                draftMeta: {
                    clientId: clientA._id.toString(),
                    revision: dOtherClientRes.json.data.workoutPlan.draftMeta.revision,
                },
            },
        });
        assert.equal(conflictReassign.status, 409);

        // 11. Finalizing d1 removes it from clientA draft listing & creates its active PlanAssignment
        const finD1 = await request('POST', `/workout-plans/${d1Id}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: d1RevAfterPatch } },
        });
        assert.equal(finD1.status, 200);
        assert.equal(finD1.json.data.assignment?.planId, d1Id);
        assert.equal(finD1.json.data.assignment?.clientId, clientA._id.toString());

        const listAfterFinalize = await request(
            'GET',
            `/workout-plans?status=draft&clientId=${clientA._id.toString()}`,
            { token: tokenA }
        );
        assert.equal(listAfterFinalize.status, 200);
        assert.deepEqual(listAfterFinalize.json.data.workoutPlans, []);

        // Client-facing /me/workout-plan returns finalized plan d1 and never exposes drafts or draftMeta
        const clientMeAfter = await request('GET', '/me/workout-plan', { token: tokenClientA });
        assert.equal(clientMeAfter.status, 200);
        assert.equal(clientMeAfter.json?.data?.assignment?.plan?.id, d1Id);
        assert.equal(clientMeAfter.json?.data?.assignment?.plan?.draftMeta, undefined);

        // 9. Existing unfiltered trainer draft list includes remaining drafts (dOtherClientId, dGlobalId)
        const unfilteredDrafts = await request('GET', '/workout-plans?status=draft', { token: tokenA });
        assert.equal(unfilteredDrafts.status, 200);
        const idsAll = new Set(unfilteredDrafts.json.data.workoutPlans.map((p) => p.id));
        assert.ok(idsAll.has(dOtherClientId) && idsAll.has(dGlobalId));
        assert.equal(idsAll.has(d1Id), false);
    });

    // =========================================================================
    // Summary
    // =========================================================================
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    console.log(`\nSummary: ${passed}/${results.length} passed`);
    if (failed.length > 0) {
        console.error('Failed cases:', failed);
        process.exitCode = 1;
    }
}

try {
    await main();
} catch (error) {
    console.error('FATAL:', error);
    process.exitCode = 1;
} finally {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    if (testDatabaseCreated && mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
    }
    await mongoose.disconnect().catch(() => {});
}
