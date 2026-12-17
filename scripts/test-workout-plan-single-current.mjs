/**
 * Enforce One Current Workout Plan Per Client — Integration & Concurrency Suite (Testing DB)
 * Run: node scripts/test-workout-plan-single-current.mjs --target=testing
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
import { runReconciliation } from './reconcile-workout-plan-single-current.mjs';
import { runEnsureWorkoutPlanIndexes } from './ensure-workout-assignment-unique-index.mjs';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const mainTestDb = `ffwp-single-${suffix.replaceAll('-', '').slice(0, 12)}`;
const migTestDb = `ffwp-mig-${suffix.replaceAll('-', '').slice(0, 12)}`;
const results = [];

let server;
let apiBase = '';
let createdMainDb = false;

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

const verifyTestingUri = async (dbName) => {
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
        throw new Error(`Refusing unexpected host: ${uri.hostname}`);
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
    uri.pathname = `/${dbName}`;
    return uri.toString();
};

const request = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
};

const assertClientSlotInvariant = async (clientId) => {
    const [activeCount, draftCount] = await Promise.all([
        PlanAssignment.countDocuments({ clientId, status: 'active' }),
        WorkoutPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': clientId }),
    ]);
    assert.ok(
        activeCount + draftCount <= 1,
        `Slot invariant violated for client ${clientId}: active=${activeCount}, draft=${draftCount}`
    );
};

async function main() {
    const mainUri = await verifyTestingUri(mainTestDb);
    await mongoose.connect(mainUri);
    createdMainDb = true;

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
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;

    const password = 'Password123!';
    const [trainerA, trainerB] = await Promise.all([
        User.create({
            firstName: 'Single',
            lastName: 'TrainerA',
            email: `sc-ta-${suffix}@test.com`,
            password,
            role: 'trainer',
        }),
        User.create({
            firstName: 'Single',
            lastName: 'TrainerB',
            email: `sc-tb-${suffix}@test.com`,
            password,
            role: 'trainer',
        }),
    ]);

    const makeClient = async (tag, trainer = trainerA._id, isActive = true) =>
        User.create({
            firstName: 'Client',
            lastName: tag,
            email: `sc-${tag}-${suffix}@test.com`,
            password,
            role: 'client',
            trainer,
            isActive,
        });

    const [
        cDraft,
        cAssign,
        cBatchFree,
        cBatchBusy,
        cInactive,
        cForeign,
        cGlobalFin,
        cAtomicFin,
        cAtomicRollback,
        cCancel,
    ] = await Promise.all([
        makeClient('draft'),
        makeClient('assign'),
        makeClient('batchfree'),
        makeClient('batchbusy'),
        makeClient('inactive', trainerA._id, false),
        makeClient('foreign', trainerB._id, true),
        makeClient('globalfin'),
        makeClient('atomicfin'),
        makeClient('atomicrb'),
        makeClient('cancel'),
    ]);

    const sysExercise = await Exercise.create({
        name: `Single Rule Press ${suffix.slice(0, 8)}`,
        slug: `sc-press-${suffix.slice(0, 8)}`,
        muscles: { primary: 'chest', secondary: [] },
        equipment: ['barbell'],
        category: 'strength',
        difficulty: 'beginner',
        ownership: { type: 'system', trainerId: null },
        source: { type: 'seed' },
        status: 'active',
    });

    const loginA = await request('POST', '/auth/login', {
        body: { email: trainerA.email, password },
    });
    const loginB = await request('POST', '/auth/login', {
        body: { email: trainerB.email, password },
    });
    const loginClientAtomic = await request('POST', '/auth/login', {
        body: { email: cAtomicFin.email, password },
    });
    const loginClientCancel = await request('POST', '/auth/login', {
        body: { email: cCancel.email, password },
    });
    const tokenA = loginA.json?.data?.token;
    const tokenB = loginB.json?.data?.token;
    const tokenClientAtomic = loginClientAtomic.json?.data?.token;
    const tokenClientCancel = loginClientCancel.json?.data?.token;
    assert.ok(tokenA && tokenB && tokenClientAtomic && tokenClientCancel);

    const buildReadyDraftBody = (name, extra = {}) => ({
        status: 'draft',
        name,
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
                        sets: [{ setNumber: 1, reps: 10, weight: 40, weightUnit: 'kg' }],
                    },
                ],
            },
        ],
        ...extra,
    });

    const buildActivePlanBody = (name) => ({
        name,
        duration: 4,
        daysPerWeek: 1,
        goal: 'strength',
        level: 'beginner',
        workoutDays: buildReadyDraftBody(name).workoutDays,
    });

    const planOne = (await request('POST', '/workout-plans', { token: tokenA, body: buildActivePlanBody('Active One') })).json.data.workoutPlan;
    const planTwo = (await request('POST', '/workout-plans', { token: tokenA, body: buildActivePlanBody('Active Two') })).json.data.workoutPlan;

    // -------------------------------------------------------------------------
    // 1. Draft Creation Rules
    // -------------------------------------------------------------------------
    let cDraftPlanId;
    let cDraftRev;
    await check('Draft creation: free client succeeds, 2nd draft & active-plan client & inactive/foreign rejected', async () => {
        // Free client succeeds
        const d1 = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Client Draft 1', {
                draftMeta: { currentStep: 1, clientId: cDraft._id.toString() },
            }),
        });
        assert.equal(d1.status, 201);
        cDraftPlanId = d1.json.data.workoutPlan.id;
        cDraftRev = d1.json.data.workoutPlan.draftMeta.revision;

        // Second draft for same client rejected with 409 CLIENT_HAS_CURRENT_PLAN
        const d2 = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Client Draft 2', {
                draftMeta: { currentStep: 1, clientId: cDraft._id.toString() },
            }),
        });
        assert.equal(d2.status, 409);
        assert.equal(d2.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        // Client with active assignment rejected for Draft creation
        const assignRes = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cAssign._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(assignRes.status, 201);

        const draftOnActive = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Draft on Assigned Client', {
                draftMeta: { currentStep: 0, clientId: cAssign._id.toString() },
            }),
        });
        assert.equal(draftOnActive.status, 409);
        assert.equal(draftOnActive.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        // Another free client permitted
        const dOther = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Other Free Client Draft', {
                draftMeta: { currentStep: 0, clientId: cBatchFree._id.toString() },
            }),
        });
        assert.equal(dOther.status, 201);
        // Discard dOther cleanly so cBatchFree is free for batch test
        const delOther = await request('DELETE', `/workout-plans/${dOther.json.data.workoutPlan.id}`, {
            token: tokenA,
            body: { draftMeta: { revision: dOther.json.data.workoutPlan.draftMeta.revision } },
        });
        assert.equal(delOther.status, 200);

        // Multiple global drafts remain permitted
        const g1 = await request('POST', '/workout-plans', {
            token: tokenA,
            body: { status: 'draft', name: 'Global 1' },
        });
        const g2 = await request('POST', '/workout-plans', {
            token: tokenA,
            body: { status: 'draft', name: 'Global 2', draftMeta: { clientId: null } },
        });
        assert.equal(g1.status, 201);
        assert.equal(g2.status, 201);

        // Inactive client rejected with 403 CLIENT_DEACTIVATED
        const inactiveRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Inactive Client Draft',
                draftMeta: { clientId: cInactive._id.toString() },
            },
        });
        assert.equal(inactiveRes.status, 403);
        assert.equal(inactiveRes.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        // Foreign client rejected with 403
        const foreignRes = await request('POST', '/workout-plans', {
            token: tokenA,
            body: {
                status: 'draft',
                name: 'Foreign Client Draft',
                draftMeta: { clientId: cForeign._id.toString() },
            },
        });
        assert.equal(foreignRes.status, 403);

        await assertClientSlotInvariant(cDraft._id);
        await assertClientSlotInvariant(cAssign._id);
    });

    // -------------------------------------------------------------------------
    // 2. Assignment Creation Rules, Draft Replacement & Batch Atomicity
    // -------------------------------------------------------------------------
    await check('Assignment creation: blocks client w/ active plan, replaces eligible Draft, atomic batch & rollback, ref protection', async () => {
        // Reject same plan & different plan on cAssign
        const samePlan = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [cAssign._id.toString()], startDate: new Date().toISOString() },
        });
        assert.equal(samePlan.status, 409);
        assert.equal(samePlan.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        const otherPlan = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [cAssign._id.toString()], startDate: new Date().toISOString() },
        });
        assert.equal(otherPlan.status, 409);
        assert.equal(otherPlan.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        // Atomic batch: [cBatchFree, cAssign (has active assignment)] must reject ALL (cBatchFree stays unassigned)
        const atomicFail = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchFree._id.toString(), cAssign._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(atomicFail.status, 409);
        assert.equal(
            await PlanAssignment.countDocuments({ clientId: cBatchFree._id, status: 'active' }),
            0,
            'Partial assignment must not persist when batch fails'
        );

        // Assign free batch clients [cBatchFree, cBatchBusy] succeeds together
        const batchOk = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchFree._id.toString(), cBatchBusy._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(batchOk.status, 201);
        assert.equal(batchOk.json.data.assignments.length, 2);

        // Permit assignment after Draft is deleted
        const tempClient = await makeClient('del-draft-then-assign');
        const td = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Temp Draft', { draftMeta: { clientId: tempClient._id.toString() } }),
        });
        assert.equal(td.status, 201);
        const delTd = await request('DELETE', `/workout-plans/${td.json.data.workoutPlan.id}`, {
            token: tokenA,
            body: { draftMeta: { revision: td.json.data.workoutPlan.draftMeta.revision } },
        });
        assert.equal(delTd.status, 200);
        const assignAfterDel = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [tempClient._id.toString()], startDate: new Date().toISOString() },
        });
        assert.equal(assignAfterDel.status, 201);

        // Replace client-scoped Draft automatically when assigning a new plan
        const cReplace = await makeClient('replace-draft');
        const cOtherDraftOwner = await makeClient('other-draft-keep');
        const dRep = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Replaced Client Draft', {
                    draftMeta: { clientId: cReplace._id.toString() },
                }),
            })
        ).json.data.workoutPlan;
        const dOtherKeep = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Other Client Untouched Draft', {
                    draftMeta: { clientId: cOtherDraftOwner._id.toString() },
                }),
            })
        ).json.data.workoutPlan;
        const dGlobalKeep = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Global Untouched Draft'),
            })
        ).json.data.workoutPlan;

        // Failed assignment (validation or archived/bad date) must leave Draft intact
        const failedAssign = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cReplace._id.toString()],
                startDate: '2026-06-10T00:00:00.000Z',
                endDate: '2026-06-01T00:00:00.000Z',
            },
        });
        assert.equal(failedAssign.status, 400);
        assert.equal((await request('GET', `/workout-plans/${dRep.id}`, { token: tokenA })).status, 200);

        // Successful assignment permanently deletes cReplace's Draft and leaves global/other client drafts untouched
        const assignReplace = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cReplace._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(assignReplace.status, 201, JSON.stringify(assignReplace.json));
        assert.equal((await request('GET', `/workout-plans/${dRep.id}`, { token: tokenA })).status, 404);
        assert.deepEqual(
            (await request('GET', `/workout-plans?status=draft&clientId=${cReplace._id}`, { token: tokenA })).json.data.workoutPlans,
            []
        );
        assert.equal((await request('GET', `/workout-plans/${dOtherKeep.id}`, { token: tokenA })).status, 200);
        assert.equal((await request('GET', `/workout-plans/${dGlobalKeep.id}`, { token: tokenA })).status, 200);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cReplace._id, status: 'active' }), 1);

        // Batch replacement succeeds atomically & rolls back all Draft deletions if any client fails
        const cBatchD1 = await makeClient('batchd1');
        const cBatchD2 = await makeClient('batchd2');
        const dBatch1 = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Batch Draft 1', { draftMeta: { clientId: cBatchD1._id.toString() } }),
            })
        ).json.data.workoutPlan;
        const dBatch2 = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Batch Draft 2', { draftMeta: { clientId: cBatchD2._id.toString() } }),
            })
        ).json.data.workoutPlan;

        // Fail batch because cAssign already has active assignment -> BOTH dBatch1 and dBatch2 must remain intact
        const batchFailActive = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchD1._id.toString(), cAssign._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(batchFailActive.status, 409);
        assert.equal((await request('GET', `/workout-plans/${dBatch1.id}`, { token: tokenA })).status, 200);

        // Fail batch via deactivated client or referenced Draft -> restore dBatch1 too
        const cRefDraft = await makeClient('refdraft');
        const dRef = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('Referenced Client Draft', { draftMeta: { clientId: cRefDraft._id.toString() } }),
            })
        ).json.data.workoutPlan;
        await WorkoutPlanVersion.create({
            planId: dRef.id,
            trainerId: trainerA._id,
            versionNumber: 1,
            name: 'Ref V1',
            goal: 'strength',
            level: 'beginner',
            duration: 4,
            daysPerWeek: 1,
            createdBy: trainerA._id,
        });

        const singleRefFail = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [cRefDraft._id.toString()], startDate: new Date().toISOString() },
        });
        assert.equal(singleRefFail.status, 409);
        assert.equal(singleRefFail.json.errors?.[0]?.code, 'DRAFT_HAS_REFERENCES');
        assert.equal((await request('GET', `/workout-plans/${dRef.id}`, { token: tokenA })).status, 200);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cRefDraft._id, status: 'active' }), 0);

        const batchFailRef = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchD1._id.toString(), cRefDraft._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(batchFailRef.status, 409);
        assert.equal(batchFailRef.json.errors?.[0]?.code, 'DRAFT_HAS_REFERENCES');
        assert.equal((await request('GET', `/workout-plans/${dBatch1.id}`, { token: tokenA })).status, 200);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cBatchD1._id, status: 'active' }), 0);

        // Simulate mid-transaction assignment creation failure (existing active doc inserted outside guard or DB duplicate on 2nd client)
        const cBatchRbFail = await makeClient('batchrbfail');
        await PlanAssignment.collection.insertOne({
            trainerId: trainerA._id,
            planId: new mongoose.Types.ObjectId(planTwo.id),
            clientId: cBatchRbFail._id,
            startDate: new Date(),
            status: 'active',
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const batchMidFail = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchD1._id.toString(), cBatchRbFail._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(batchMidFail.status, 409);
        assert.equal((await request('GET', `/workout-plans/${dBatch1.id}`, { token: tokenA })).status, 200);

        // Eligible batch [cBatchD1, cBatchD2] deletes both Drafts and creates both assignments atomically
        const batchReplaceOk = await request('POST', `/workout-plans/${planTwo.id}/assignments`, {
            token: tokenA,
            body: {
                clientIds: [cBatchD1._id.toString(), cBatchD2._id.toString()],
                startDate: new Date().toISOString(),
            },
        });
        assert.equal(batchReplaceOk.status, 201);
        assert.equal(batchReplaceOk.json.data.assignments.length, 2);
        assert.equal((await request('GET', `/workout-plans/${dBatch1.id}`, { token: tokenA })).status, 404);
        assert.equal((await request('GET', `/workout-plans/${dBatch2.id}`, { token: tokenA })).status, 404);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cBatchD1._id, status: 'active' }), 1);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cBatchD2._id, status: 'active' }), 1);
    });

    // -------------------------------------------------------------------------
    // 3. Draft Updates & Reassignment
    // -------------------------------------------------------------------------
    await check('Draft updates: omit preserves clientId, failed reassign preserves old slot, stale CAS blocked', async () => {
        // Omit clientId preserves cDraft
        const p1 = await request('PATCH', `/workout-plans/${cDraftPlanId}`, {
            token: tokenA,
            body: { name: 'Updated Preserved Draft', draftMeta: { currentStep: 2, revision: cDraftRev } },
        });
        assert.equal(p1.status, 200);
        assert.equal(p1.json.data.workoutPlan.draftMeta.clientId, cDraft._id.toString());
        cDraftRev = p1.json.data.workoutPlan.draftMeta.revision;

        // Reassign to client with existing current plan fails 409 and preserves old slot
        const badReassign = await request('PATCH', `/workout-plans/${cDraftPlanId}`, {
            token: tokenA,
            body: {
                draftMeta: {
                    clientId: cAssign._id.toString(),
                    revision: cDraftRev,
                },
            },
        });
        assert.equal(badReassign.status, 409);
        assert.equal(badReassign.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

        // Verify old slot (cDraft) was NOT released
        const attemptNewOnOld = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Should Be Blocked', {
                draftMeta: { clientId: cDraft._id.toString() },
            }),
        });
        assert.equal(attemptNewOnOld.status, 409);

        // Stale CAS revision fails 409
        const stalePatch = await request('PATCH', `/workout-plans/${cDraftPlanId}`, {
            token: tokenA,
            body: { name: 'Stale', draftMeta: { revision: cDraftRev - 1 } },
        });
        assert.equal(stalePatch.status, 409);
        assert.equal(stalePatch.json.errors?.[0]?.code, 'DRAFT_REVISION_CONFLICT');

        // Valid reassignment to free client succeeds, releasing old slot and claiming new slot
        const newTargetClient = await makeClient('reassign-target');
        const goodReassign = await request('PATCH', `/workout-plans/${cDraftPlanId}`, {
            token: tokenA,
            body: {
                draftMeta: {
                    clientId: newTargetClient._id.toString(),
                    revision: cDraftRev,
                },
            },
        });
        assert.equal(goodReassign.status, 200);
        assert.equal(goodReassign.json.data.workoutPlan.draftMeta.clientId, newTargetClient._id.toString());

        // Old slot cDraft is now free
        const newDraftOnOld = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('New Draft on Old Slot', {
                draftMeta: { clientId: cDraft._id.toString() },
            }),
        });
        assert.equal(newDraftOnOld.status, 201);
        await assertClientSlotInvariant(cDraft._id);
        await assertClientSlotInvariant(newTargetClient._id);
    });

    // -------------------------------------------------------------------------
    // 4. Atomic Finalization + Assignment
    // -------------------------------------------------------------------------
    await check('Atomic finalization: client-scoped creates active assignment; global creates none; failures roll back', async () => {
        // Client-scoped finalize via POST /:id/finalize
        const dAtomic = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Atomic Finalize Plan', {
                draftMeta: { currentStep: 3, clientId: cAtomicFin._id.toString() },
            }),
        });
        assert.equal(dAtomic.status, 201);
        const atomicId = dAtomic.json.data.workoutPlan.id;
        const atomicRev = dAtomic.json.data.workoutPlan.draftMeta.revision;

        // Incomplete draft validation failure leaves no assignment
        const emptyDraft = await request('POST', '/workout-plans', {
            token: tokenA,
            body: { status: 'draft', name: '', draftMeta: { clientId: cGlobalFin._id.toString() } },
        });
        assert.equal(emptyDraft.status, 201);
        const failIncomplete = await request(
            'POST',
            `/workout-plans/${emptyDraft.json.data.workoutPlan.id}/finalize`,
            {
                token: tokenA,
                body: { draftMeta: { revision: emptyDraft.json.data.workoutPlan.draftMeta.revision } },
            }
        );
        assert.equal(failIncomplete.status, 400);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cGlobalFin._id }), 0);

        // Stale revision leaves no assignment
        const failStale = await request('POST', `/workout-plans/${atomicId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: 99 } },
        });
        assert.equal(failStale.status, 409);
        assert.equal(await PlanAssignment.countDocuments({ clientId: cAtomicFin._id }), 0);

        // Client-scoped finalize with custom schedule dates
        const customStart = new Date('2026-04-01T00:00:00.000Z').toISOString();
        const customEnd = new Date('2026-05-01T00:00:00.000Z').toISOString();
        const finOk = await request('POST', `/workout-plans/${atomicId}/finalize`, {
            token: tokenA,
            body: {
                draftMeta: { revision: atomicRev },
                startDate: customStart,
                endDate: customEnd,
            },
        });
        assert.equal(finOk.status, 200, JSON.stringify(finOk.json));
        assert.equal(finOk.json.data.workoutPlan.status, 'active');
        assert.equal(finOk.json.data.workoutPlan.draftMeta, undefined);
        assert.ok(finOk.json.data.assignment, 'Expected PlanAssignment created on finalize');
        assert.equal(finOk.json.data.assignment.status, 'active');
        assert.equal(finOk.json.data.assignment.clientId, cAtomicFin._id.toString());
        assert.equal(finOk.json.data.assignment.planId, atomicId);
        assert.equal(finOk.json.data.assignment.startDate, customStart);
        assert.equal(finOk.json.data.assignment.endDate, customEnd);

        // Player immediately sees the assigned plan
        const me = await request('GET', '/me/workout-plan', { token: tokenClientAtomic });
        assert.equal(me.status, 200);
        assert.equal(me.json.data.assignment.plan.id, atomicId);

        // Global draft finalize creates no assignment and strips draftMeta
        const gDraft = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Global Finalize Plan'),
        });
        assert.equal(gDraft.status, 201);
        const finGlobal = await request(
            'POST',
            `/workout-plans/${gDraft.json.data.workoutPlan.id}/finalize`,
            {
                token: tokenA,
                body: { draftMeta: { revision: gDraft.json.data.workoutPlan.draftMeta.revision } },
            }
        );
        assert.equal(finGlobal.status, 200);
        assert.equal(finGlobal.json.data.workoutPlan.status, 'active');
        assert.equal(finGlobal.json.data.workoutPlan.draftMeta, undefined);
        assert.equal(finGlobal.json.data.assignment, null);
        assert.equal(
            await PlanAssignment.countDocuments({ planId: gDraft.json.data.workoutPlan.id }),
            0
        );

        // PATCH /:id with status='active' also finalizes + assigns client-scoped draft atomically
        const cPatchFin = await makeClient('patchfin');
        const dPatchFin = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('PATCH Finalize Client Plan', {
                draftMeta: { clientId: cPatchFin._id.toString() },
            }),
        });
        const patchFinRes = await request(
            'PATCH',
            `/workout-plans/${dPatchFin.json.data.workoutPlan.id}`,
            {
                token: tokenA,
                body: {
                    status: 'active',
                    draftMeta: { revision: dPatchFin.json.data.workoutPlan.draftMeta.revision },
                },
            }
        );
        assert.equal(patchFinRes.status, 200, JSON.stringify(patchFinRes.json));
        assert.equal(patchFinRes.json.data.workoutPlan.status, 'active');
        assert.equal(patchFinRes.json.data.assignment.clientId, cPatchFin._id.toString());

        // Rollback test: if assignment fails during finalize (e.g. client deactivated before finalize), Draft stays Draft
        const rbDraft = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('Rollback Finalize Draft', {
                draftMeta: { clientId: cAtomicRollback._id.toString() },
            }),
        });
        assert.equal(rbDraft.status, 201);
        const rbId = rbDraft.json.data.workoutPlan.id;
        const rbRev = rbDraft.json.data.workoutPlan.draftMeta.revision;

        // Deactivate client directly -> assignment/finalize precheck or tx must reject & leave Draft untouched
        await User.updateOne({ _id: cAtomicRollback._id }, { $set: { isActive: false } });
        const failDeactivatedFin = await request('POST', `/workout-plans/${rbId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: rbRev } },
        });
        assert.equal(failDeactivatedFin.status, 403);
        const afterFailPlan = await WorkoutPlan.findById(rbId).lean();
        assert.equal(afterFailPlan.status, 'draft');
        assert.equal(String(afterFailPlan.draftMeta.clientId), cAtomicRollback._id.toString());
        assert.equal(await PlanAssignment.countDocuments({ planId: rbId }), 0);

        // Also test transactional rollback when an unexpected active PlanAssignment exists on another plan
        await User.updateOne({ _id: cAtomicRollback._id }, { $set: { isActive: true } });
        await PlanAssignment.collection.insertOne({
            trainerId: trainerA._id,
            planId: planOne.id ? new mongoose.Types.ObjectId(planOne.id) : new mongoose.Types.ObjectId(),
            clientId: cAtomicRollback._id,
            startDate: new Date(),
            status: 'active',
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const failConflictFin = await request('POST', `/workout-plans/${rbId}/finalize`, {
            token: tokenA,
            body: { draftMeta: { revision: rbRev } },
        });
        assert.equal(failConflictFin.status, 409);
        assert.equal(failConflictFin.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');
        const afterConflictPlan = await WorkoutPlan.findById(rbId).lean();
        assert.equal(afterConflictPlan.status, 'draft');
        assert.equal(afterConflictPlan.draftMeta.revision, rbRev);
        assert.equal(await PlanAssignment.countDocuments({ planId: rbId }), 0);
    });

    // -------------------------------------------------------------------------
    // 5. Cancellation, History Preservation, Draft Ref Protection, Archive
    // -------------------------------------------------------------------------
    await check('Cancellation & Deletion: release slot, preserve sessions/logs, block referenced draft, archive keeps assignment', async () => {
        const assignCancel = await request('POST', `/workout-plans/${planOne.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [cCancel._id.toString()], startDate: new Date().toISOString() },
        });
        assert.equal(assignCancel.status, 201);
        const cancelAssignId = assignCancel.json.data.assignments[0].id;

        // Start a session & log a set before cancelling
        const startSess = await request('POST', '/me/workout-sessions', {
            token: tokenClientCancel,
            body: { workoutDayNumber: 1 },
        });
        assert.equal(startSess.status, 201);
        const sessId = startSess.json.data.session.id;

        // Cancel assignment
        const cancelRes = await request(
            'PATCH',
            `/workout-plans/${planOne.id}/assignments/${cancelAssignId}`,
            { token: tokenA, body: { status: 'cancelled' } }
        );
        assert.equal(cancelRes.status, 200);
        assert.equal(cancelRes.json.data.assignment.status, 'cancelled');

        // Session & logs remain intact in DB
        assert.ok(await WorkoutSession.findById(sessId));

        // Slot is released: client can immediately get a new Draft or a new Assignment
        const newDraft = await request('POST', '/workout-plans', {
            token: tokenA,
            body: buildReadyDraftBody('After Cancel Draft', {
                draftMeta: { clientId: cCancel._id.toString() },
            }),
        });
        assert.equal(newDraft.status, 201);

        // Referenced draft cannot be deleted
        await WorkoutPlanVersion.create({
            planId: newDraft.json.data.workoutPlan.id,
            trainerId: trainerA._id,
            versionNumber: 1,
            name: 'V1 Ref',
            goal: 'strength',
            level: 'beginner',
            duration: 4,
            daysPerWeek: 1,
            createdBy: trainerA._id,
        });
        const delBlocked = await request(
            'DELETE',
            `/workout-plans/${newDraft.json.data.workoutPlan.id}`,
            {
                token: tokenA,
                body: { draftMeta: { revision: newDraft.json.data.workoutPlan.draftMeta.revision } },
            }
        );
        assert.equal(delBlocked.status, 409);

        // Archiving shared plan does NOT cancel client's active assignment
        const activeCountBeforeArchive = await PlanAssignment.countDocuments({
            planId: planOne.id,
            status: 'active',
        });
        assert.equal(activeCountBeforeArchive, 5);
        const archiveRes = await request('DELETE', `/workout-plans/${planOne.id}`, {
            token: tokenA,
        });
        assert.equal(archiveRes.status, 200);
        assert.equal(archiveRes.json.data.workoutPlan.status, 'archived');
        assert.equal(
            await PlanAssignment.countDocuments({ planId: planOne.id, status: 'active' }),
            activeCountBeforeArchive // cAssign, cBatchFree, cBatchBusy, cReplace, cAtomicRollback
        );
    });

    // -------------------------------------------------------------------------
    // 6. All 7 Concurrency Scenarios
    // -------------------------------------------------------------------------
    await check('Concurrency scenarios (1..7): zero duplicate current plans under parallel requests', async () => {
        const freshPlan = (await request('POST', '/workout-plans', { token: tokenA, body: buildActivePlanBody('Conc Plan A') })).json.data.workoutPlan;
        const freshPlan2 = (await request('POST', '/workout-plans', { token: tokenA, body: buildActivePlanBody('Conc Plan B') })).json.data.workoutPlan;

        // 6.1 Concurrent two Draft creations for same client
        const c1 = await makeClient('conc1');
        const [d1a, d1b] = await Promise.all([
            request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C1 Draft A', { draftMeta: { clientId: c1._id.toString() } }),
            }),
            request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C1 Draft B', { draftMeta: { clientId: c1._id.toString() } }),
            }),
        ]);
        const s1 = [d1a.status, d1b.status].sort();
        assert.deepEqual(s1, [201, 409], `Concurrent drafts: ${s1}`);
        await assertClientSlotInvariant(c1._id);

        // 6.2 Concurrent two Assignment creations from different WorkoutPlans for same client
        const c2 = await makeClient('conc2');
        const [a2a, a2b] = await Promise.all([
            request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c2._id.toString()], startDate: new Date().toISOString() },
            }),
            request('POST', `/workout-plans/${freshPlan2.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c2._id.toString()], startDate: new Date().toISOString() },
            }),
        ]);
        const s2 = [a2a.status, a2b.status].sort();
        assert.deepEqual(s2, [201, 409], `Concurrent assignments: ${s2}`);
        await assertClientSlotInvariant(c2._id);

        // 6.3 Draft creation vs Active Assignment creation
        // Assignment replaces Draft if Draft wins first ([201, 201]), or Assignment blocks Draft ([201, 409]).
        // Either way, client ends with 1 active assignment and 0 drafts.
        const c3 = await makeClient('conc3');
        const [r3a, r3b] = await Promise.all([
            request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C3 Draft', { draftMeta: { clientId: c3._id.toString() } }),
            }),
            request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c3._id.toString()], startDate: new Date().toISOString() },
            }),
        ]);
        assert.equal(r3b.status, 201, `Assignment status: ${r3b.status}`);
        assert.ok(r3a.status === 201 || r3a.status === 409, `Draft status: ${r3a.status}`);
        assert.equal(await PlanAssignment.countDocuments({ clientId: c3._id, status: 'active' }), 1);
        assert.equal(await WorkoutPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': c3._id }), 0);
        await assertClientSlotInvariant(c3._id);

        // 6.4 Active Assignment creation vs Draft creation (reverse call order)
        const c4 = await makeClient('conc4');
        const [r4a, r4b] = await Promise.all([
            request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c4._id.toString()], startDate: new Date().toISOString() },
            }),
            request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C4 Draft', { draftMeta: { clientId: c4._id.toString() } }),
            }),
        ]);
        assert.equal(r4a.status, 201, `Assignment status: ${r4a.status}`);
        assert.ok(r4b.status === 201 || r4b.status === 409, `Draft status: ${r4b.status}`);
        assert.equal(await PlanAssignment.countDocuments({ clientId: c4._id, status: 'active' }), 1);
        assert.equal(await WorkoutPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': c4._id }), 0);
        await assertClientSlotInvariant(c4._id);

        // 6.5 Draft reassignment vs Assignment creation on same target client
        const c5Source = await makeClient('conc5src');
        const c5Target = await makeClient('conc5tgt');
        const d5 = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C5 Draft', { draftMeta: { clientId: c5Source._id.toString() } }),
            })
        ).json.data.workoutPlan;
        const [r5a, r5b] = await Promise.all([
            request('PATCH', `/workout-plans/${d5.id}`, {
                token: tokenA,
                body: { draftMeta: { clientId: c5Target._id.toString(), revision: d5.draftMeta.revision } },
            }),
            request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c5Target._id.toString()], startDate: new Date().toISOString() },
            }),
        ]);
        assert.equal(r5b.status, 201, `Assign status: ${r5b.status}`);
        assert.ok(r5a.status === 200 || r5a.status === 409, `Reassign status: ${r5a.status}`);
        assert.equal(await PlanAssignment.countDocuments({ clientId: c5Target._id, status: 'active' }), 1);
        assert.equal(await WorkoutPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': c5Target._id }), 0);
        await assertClientSlotInvariant(c5Target._id);
        await assertClientSlotInvariant(c5Source._id);

        // 6.6 Concurrent two Finalize attempts on same client-scoped Draft
        const c6 = await makeClient('conc6');
        const d6 = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C6 Finalize', { draftMeta: { clientId: c6._id.toString() } }),
            })
        ).json.data.workoutPlan;
        const [f6a, f6b] = await Promise.all([
            request('POST', `/workout-plans/${d6.id}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: d6.draftMeta.revision } },
            }),
            request('POST', `/workout-plans/${d6.id}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: d6.draftMeta.revision } },
            }),
        ]);
        assert.deepEqual([f6a.status, f6b.status].sort(), [200, 409]);
        assert.equal(await PlanAssignment.countDocuments({ clientId: c6._id, status: 'active' }), 1);
        await assertClientSlotInvariant(c6._id);

        // 6.7a Draft finalization vs assignment creation on same client
        const c7FinAssign = await makeClient('conc7fa');
        const d7fa = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C7 Fin vs Assign', {
                    draftMeta: { clientId: c7FinAssign._id.toString() },
                }),
            })
        ).json.data.workoutPlan;
        const [faFin, faAssign] = await Promise.all([
            request('POST', `/workout-plans/${d7fa.id}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: d7fa.draftMeta.revision } },
            }),
            request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c7FinAssign._id.toString()], startDate: new Date().toISOString() },
            }),
        ]);
        // Either Finalize wins (200) & Assign sees active plan (409), OR Assign replaces Draft (201) & Finalize sees 404/409
        const faValidOutcome =
            (faFin.status === 200 && faAssign.status === 409) ||
            (faAssign.status === 201 && (faFin.status === 404 || faFin.status === 409));
        assert.ok(
            faValidOutcome,
            `Unexpected Fin vs Assign statuses: fin=${faFin.status}, assign=${faAssign.status}`
        );
        assert.equal(await PlanAssignment.countDocuments({ clientId: c7FinAssign._id, status: 'active' }), 1);
        assert.equal(await WorkoutPlan.countDocuments({ status: 'draft', 'draftMeta.clientId': c7FinAssign._id }), 0);
        await assertClientSlotInvariant(c7FinAssign._id);

        // 6.7b Draft finalization vs deletion on same client
        const c7 = await makeClient('conc7');
        const d7 = (
            await request('POST', '/workout-plans', {
                token: tokenA,
                body: buildReadyDraftBody('C7 Fin vs Del', { draftMeta: { clientId: c7._id.toString() } }),
            })
        ).json.data.workoutPlan;
        const [f7Fin, f7Del] = await Promise.all([
            request('POST', `/workout-plans/${d7.id}/finalize`, {
                token: tokenA,
                body: { draftMeta: { revision: d7.draftMeta.revision } },
            }),
            request('DELETE', `/workout-plans/${d7.id}`, {
                token: tokenA,
                body: { draftMeta: { revision: d7.draftMeta.revision } },
            }),
        ]);
        const s7 = [f7Fin.status, f7Del.status];
        assert.equal(s7.filter((s) => s === 200).length, 1, `Fin vs Del statuses: ${s7}`);
        assert.equal(s7.filter((s) => s === 400 || s === 404 || s === 409).length, 1, `Fin vs Del statuses: ${s7}`);
        await assertClientSlotInvariant(c7._id);

        // Also concurrent cancel vs new assignment
        const c8 = await makeClient('conc8');
        const a8Res = await request('POST', `/workout-plans/${freshPlan.id}/assignments`, {
            token: tokenA,
            body: { clientIds: [c8._id.toString()], startDate: new Date().toISOString() },
        });
        const a8Id = a8Res.json.data.assignments[0].id;
        await Promise.all([
            request('PATCH', `/workout-plans/${freshPlan.id}/assignments/${a8Id}`, {
                token: tokenA,
                body: { status: 'cancelled' },
            }),
            request('POST', `/workout-plans/${freshPlan2.id}/assignments`, {
                token: tokenA,
                body: { clientIds: [c8._id.toString()], startDate: new Date().toISOString() },
            }),
        ]);
        await assertClientSlotInvariant(c8._id);
    });

    // Disconnect main DB before running isolated migration / index verification DB test
    if (server) {
        await new Promise((resolve) => server.close(resolve));
        server = null;
    }
    await mongoose.connection.dropDatabase();
    createdMainDb = false;
    await mongoose.disconnect();

    // -------------------------------------------------------------------------
    // 7. Reconciliation Migration Dry-Run, Execute, Ref-Protection & Index Rollout
    // -------------------------------------------------------------------------
    await check('Migration script: dry-run read-only, newest (createdAt, _id) kept, referenced draft preserved, idempotent execute + index sync', async () => {
        const migUri = await verifyTestingUri(migTestDb);
        await mongoose.connect(migUri);

        try {
            const trainerId = new mongoose.Types.ObjectId();
            const cMultiAssign = new mongoose.Types.ObjectId();
            const cTieDrafts = new mongoose.Types.ObjectId();
            const cAssignVsNewerDraft = new mongoose.Types.ObjectId();
            const cRefBlockedDraft = new mongoose.Types.ObjectId();

            const t1 = new Date('2026-01-01T00:00:00.000Z');
            const t2 = new Date('2026-02-01T00:00:00.000Z');
            const sharedTime = new Date('2026-03-01T00:00:00.000Z');

            const olderActivePlanId = new mongoose.Types.ObjectId();
            const newerActivePlanId = new mongoose.Types.ObjectId();
            await WorkoutPlan.collection.insertMany([
                {
                    _id: olderActivePlanId,
                    trainerId,
                    ownership: { type: 'trainer', trainerId },
                    name: 'Mig Shared Plan 1',
                    duration: 4,
                    daysPerWeek: 1,
                    goal: 'strength',
                    level: 'beginner',
                    status: 'active',
                    isTemplate: false,
                    workoutDays: [],
                    createdAt: t1,
                    updatedAt: t1,
                },
                {
                    _id: newerActivePlanId,
                    trainerId,
                    ownership: { type: 'trainer', trainerId },
                    name: 'Mig Shared Plan 2',
                    duration: 4,
                    daysPerWeek: 1,
                    goal: 'strength',
                    level: 'beginner',
                    status: 'active',
                    isTemplate: false,
                    workoutDays: [],
                    createdAt: t2,
                    updatedAt: t2,
                },
            ]);

            // Client 1: 2 active assignments (keep newer t2)
            const aOldId = new mongoose.Types.ObjectId();
            const aKeepId = new mongoose.Types.ObjectId();
            await PlanAssignment.collection.insertMany([
                {
                    _id: aOldId,
                    trainerId,
                    planId: olderActivePlanId,
                    clientId: cMultiAssign,
                    startDate: t1,
                    status: 'active',
                    createdAt: t1,
                    updatedAt: t1,
                },
                {
                    _id: aKeepId,
                    trainerId,
                    planId: newerActivePlanId,
                    clientId: cMultiAssign,
                    startDate: t2,
                    status: 'active',
                    createdAt: t2,
                    updatedAt: t2,
                },
            ]);

            // Preserve session/log linked to old assignment
            const preservedSessId = new mongoose.Types.ObjectId();
            await WorkoutSession.collection.insertOne({
                _id: preservedSessId,
                assignmentId: aOldId,
                clientId: cMultiAssign,
                trainerId,
                planId: olderActivePlanId,
                workoutDayId: new mongoose.Types.ObjectId(),
                workoutDayNumber: 1,
                workoutDayName: 'Day 1',
                status: 'completed',
                startedAt: t1,
                createdAt: t1,
                updatedAt: t1,
            });

            // Client 2: 2 drafts with identical createdAt -> _id DESC tie-breaker
            const tieLowId = new mongoose.Types.ObjectId('640000000000000000000001');
            const tieHighId = new mongoose.Types.ObjectId('640000000000000000000002');
            await WorkoutPlan.collection.insertMany([
                {
                    _id: tieLowId,
                    trainerId,
                    ownership: { type: 'trainer', trainerId },
                    name: 'Tie Draft Lower ID',
                    status: 'draft',
                    isTemplate: false,
                    workoutDays: [],
                    draftMeta: { currentStep: 0, clientId: cTieDrafts, revision: 1 },
                    createdAt: sharedTime,
                    updatedAt: sharedTime,
                },
                {
                    _id: tieHighId,
                    trainerId,
                    ownership: { type: 'trainer', trainerId },
                    name: 'Tie Draft Higher ID',
                    status: 'draft',
                    isTemplate: false,
                    workoutDays: [],
                    draftMeta: { currentStep: 0, clientId: cTieDrafts, revision: 1 },
                    createdAt: sharedTime,
                    updatedAt: sharedTime,
                },
            ]);

            // Client 3: older active assignment + newer draft -> draft kept, assignment cancelled
            const c3AssignId = new mongoose.Types.ObjectId();
            const c3DraftId = new mongoose.Types.ObjectId();
            await PlanAssignment.collection.insertOne({
                _id: c3AssignId,
                trainerId,
                planId: olderActivePlanId,
                clientId: cAssignVsNewerDraft,
                startDate: t1,
                status: 'active',
                createdAt: t1,
                updatedAt: t1,
            });
            await WorkoutPlan.collection.insertOne({
                _id: c3DraftId,
                trainerId,
                ownership: { type: 'trainer', trainerId },
                name: 'Newer Draft',
                status: 'draft',
                isTemplate: false,
                workoutDays: [],
                draftMeta: { currentStep: 1, clientId: cAssignVsNewerDraft, revision: 1 },
                createdAt: t2,
                updatedAt: t2,
            });

            // Client 4: older referenced draft + newer assignment -> must report unresolved and preserve everything
            const c4BlockedDraftId = new mongoose.Types.ObjectId();
            const c4NewerAssignId = new mongoose.Types.ObjectId();
            await WorkoutPlan.collection.insertOne({
                _id: c4BlockedDraftId,
                trainerId,
                ownership: { type: 'trainer', trainerId },
                name: 'Referenced Blocked Draft',
                status: 'draft',
                isTemplate: false,
                workoutDays: [],
                draftMeta: { currentStep: 0, clientId: cRefBlockedDraft, revision: 1 },
                createdAt: t1,
                updatedAt: t1,
            });
            await WorkoutPlanVersion.collection.insertOne({
                planId: c4BlockedDraftId,
                trainerId,
                versionNumber: 1,
                name: 'Blocker Version',
                goal: 'strength',
                level: 'beginner',
                duration: 4,
                daysPerWeek: 1,
                createdBy: trainerId,
            });
            await PlanAssignment.collection.insertOne({
                _id: c4NewerAssignId,
                trainerId,
                planId: newerActivePlanId,
                clientId: cRefBlockedDraft,
                startDate: t2,
                status: 'active',
                createdAt: t2,
                updatedAt: t2,
            });

            await mongoose.disconnect();

            // 7a. Dry-run makes zero DB changes
            const drySummary = await runReconciliation([
                '--target=testing',
                `--db-name=${migTestDb}`,
                `--confirm-db-name=${migTestDb}`,
                '--dry-run',
            ]);
            assert.equal(drySummary.mode, 'dry-run');
            assert.equal(drySummary.conflictingClients, 4);
            assert.equal(drySummary.unresolvedClients, 1);

            await mongoose.connect(migUri);
            assert.equal(
                await PlanAssignment.countDocuments({ status: 'active' }),
                4,
                'Dry-run must make zero writes'
            );
            await mongoose.disconnect();

            // 7b. Execute leaves client 4 unresolved without touching it, reconciles clients 1-3
            const execSummary = await runReconciliation([
                '--target=testing',
                `--db-name=${migTestDb}`,
                `--confirm-db-name=${migTestDb}`,
                '--execute',
            ]);
            assert.equal(execSummary.mode, 'execute');
            assert.equal(execSummary.reconciledClients, 3, JSON.stringify(execSummary, null, 2));
            assert.equal(execSummary.unresolvedClients, 1, JSON.stringify(execSummary, null, 2));

            // Clean up client 4 blocker ref so we can finish clean reconciliation & verify index rollout
            await mongoose.connect(migUri);
            assert.equal((await PlanAssignment.findById(aOldId).lean()).status, 'cancelled');
            assert.equal((await PlanAssignment.findById(aKeepId).lean()).status, 'active');
            assert.ok(await WorkoutSession.findById(preservedSessId).lean());
            assert.equal(await WorkoutPlan.findById(tieLowId).lean(), null);
            assert.ok(await WorkoutPlan.findById(tieHighId).lean());
            assert.equal((await PlanAssignment.findById(c3AssignId).lean()).status, 'cancelled');
            assert.ok(await WorkoutPlan.findById(c3DraftId).lean());
            // Blocked client still intact:
            assert.ok(await WorkoutPlan.findById(c4BlockedDraftId).lean());
            assert.equal((await PlanAssignment.findById(c4NewerAssignId).lean()).status, 'active');

            // Remove the test version blocker & reconcile client 4 + verify idempotency
            await WorkoutPlanVersion.deleteMany({ planId: c4BlockedDraftId });
            await mongoose.disconnect();

            const exec2 = await runReconciliation([
                '--target=testing',
                `--db-name=${migTestDb}`,
                `--confirm-db-name=${migTestDb}`,
                '--execute',
            ]);
            assert.equal(exec2.conflictingClients, 1);
            assert.equal(exec2.reconciledClients, 1);
            assert.equal(exec2.unresolvedClients, 0);

            const idempotentRun = await runReconciliation([
                '--target=testing',
                `--db-name=${migTestDb}`,
                `--confirm-db-name=${migTestDb}`,
                '--execute',
            ]);
            assert.equal(idempotentRun.conflictingClients, 0);

            // Verify index rollout succeeds cleanly & installs unique partial indexes
            const idxReport = await runEnsureWorkoutPlanIndexes([
                '--target=testing',
                `--db-name=${migTestDb}`,
                `--confirm-db-name=${migTestDb}`,
            ]);
            assert.ok(
                idxReport.indexes.planassignments.some(
                    (i) => i.name === 'clientId_1_active_unique' && i.unique
                )
            );
            assert.ok(
                !idxReport.indexes.planassignments.some(
                    (i) => i.name === 'planId_1_clientId_1_active_unique'
                )
            );
            assert.ok(
                idxReport.indexes.workoutplans.some(
                    (i) => i.name === 'draftMeta_clientId_1_draft_unique' && i.unique
                )
            );
            assert.ok(
                idxReport.indexes.clientworkoutplanguards.some(
                    (i) => i.name === 'clientId_1_unique' && i.unique
                )
            );
        } finally {
            try {
                if (!mongoose.connection.readyState) {
                    await mongoose.connect(migUri);
                }
                await mongoose.connection.dropDatabase();
            } catch {
                // ignore cleanup failure
            } finally {
                if (mongoose.connection.readyState) {
                    await mongoose.disconnect();
                }
            }
        }
    });

    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    console.log(`\nSummary: ${passed}/${results.length} passed`);
    if (failed.length > 0) {
        console.log('Failed cases:', JSON.stringify(failed, null, 2));
        process.exitCode = 1;
    }
}

main()
    .catch((err) => {
        console.error('Test runner fatal error:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
        if (createdMainDb && mongoose.connection.readyState) {
            await mongoose.connection.dropDatabase().catch(() => {});
        }
        if (mongoose.connection.readyState) {
            await mongoose.disconnect().catch(() => {});
        }
    });
