/**
 * Focused service + controller/HTTP tests for client-scoped Nutrition Plan Drafts
 * using mocked Mongoose dependencies (no live MongoDB connection required).
 *
 * Run: node scripts/test-nutrition-client-scoped-drafts-unit.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import ClientNutritionPlanGuard from '../src/modules/nutrition-plan-assignments/client-nutrition-plan-guard.model.js';
import nutritionPlanService from '../src/modules/nutrition-plans/nutrition-plan.service.js';
import {
    mapNutritionPlanListItem,
    mapNutritionPlanToDetail,
} from '../src/modules/nutrition-plans/nutrition-plan.helpers.js';

const getByPath = (obj, dottedPath) => {
    const parts = dottedPath.split('.');
    let current = obj;
    for (const part of parts) {
        if (current == null || typeof current !== 'object') {
            return { exists: false, value: undefined };
        }
        if (!Object.prototype.hasOwnProperty.call(current, part)) {
            return { exists: false, value: undefined };
        }
        current = current[part];
    }
    return { exists: current !== undefined, value: current };
};

const setByPath = (obj, dottedPath, value) => {
    const parts = dottedPath.split('.');
    let current = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const part = parts[i];
        if (current[part] == null || typeof current[part] !== 'object') {
            current[part] = {};
        }
        current = current[part];
    }
    current[parts[parts.length - 1]] = value;
};

const isObjectIdLike = (val) =>
    val instanceof mongoose.Types.ObjectId ||
    (typeof val === 'string' &&
        mongoose.Types.ObjectId.isValid(val) &&
        new mongoose.Types.ObjectId(val).toString() === val);

const valuesEqual = (actual, expected) => {
    if (actual === expected) return true;
    if (actual == null || expected == null) return false;
    if (isObjectIdLike(actual) && isObjectIdLike(expected)) {
        return String(actual) === String(expected);
    }
    if (actual instanceof Date && expected instanceof Date) {
        return actual.getTime() === expected.getTime();
    }
    return false;
};

const matchesCondition = (doc, filter) => {
    if (!filter || Object.keys(filter).length === 0) return true;

    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and') {
            if (!expected.every((sub) => matchesCondition(doc, sub))) return false;
            continue;
        }
        if (key === '$or') {
            if (!expected.some((sub) => matchesCondition(doc, sub))) return false;
            continue;
        }

        const { exists, value } = getByPath(doc, key);

        if (
            expected !== null &&
            typeof expected === 'object' &&
            !(expected instanceof mongoose.Types.ObjectId) &&
            !(expected instanceof Date) &&
            !(expected instanceof RegExp)
        ) {
            if (Object.prototype.hasOwnProperty.call(expected, '$exists')) {
                if (Boolean(exists) !== Boolean(expected.$exists)) return false;
            }
            if (Object.prototype.hasOwnProperty.call(expected, '$ne')) {
                if (valuesEqual(value, expected.$ne)) return false;
            }
            if (Object.prototype.hasOwnProperty.call(expected, '$in')) {
                if (!expected.$in.some((item) => valuesEqual(value, item))) return false;
            }
            continue;
        }

        if (expected instanceof RegExp) {
            if (typeof value !== 'string' || !expected.test(value)) return false;
            continue;
        }

        if (!valuesEqual(value, expected)) return false;
    }

    return true;
};

const clonePlain = (obj) => {
    if (obj === null || obj === undefined) return obj;
    if (obj instanceof mongoose.Types.ObjectId) {
        return new mongoose.Types.ObjectId(obj.toString());
    }
    if (obj instanceof Date) return new Date(obj.getTime());
    if (Array.isArray(obj)) return obj.map(clonePlain);
    if (typeof obj === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
            if (v !== undefined) out[k] = clonePlain(v);
        }
        return out;
    }
    return obj;
};

const compareDocsBySort = (a, b, sortSpec = {}) => {
    for (const [field, dir] of Object.entries(sortSpec)) {
        const av = getByPath(a, field).value;
        const bv = getByPath(b, field).value;
        const aNorm = av instanceof Date ? av.getTime() : String(av ?? '');
        const bNorm = bv instanceof Date ? bv.getTime() : String(bv ?? '');
        if (aNorm < bNorm) return dir === -1 ? 1 : -1;
        if (aNorm > bNorm) return dir === -1 ? -1 : 1;
    }
    return 0;
};

const makeChainableSingleQuery = (resolver) => {
    const query = {
        select() {
            return query;
        },
        session() {
            return query;
        },
        lean() {
            query._lean = true;
            return query;
        },
        then(onFulfilled, onRejected) {
            return Promise.resolve().then(() => resolver(Boolean(query._lean))).then(onFulfilled, onRejected);
        },
    };
    return query;
};

const makeChainableListQuery = (getMatchingDocs) => {
    const state = { sortSpec: null, skipCount: 0, limitCount: null, isLean: false };
    const query = {
        sort(spec) {
            state.sortSpec = spec;
            return query;
        },
        skip(n) {
            state.skipCount = n;
            return query;
        },
        limit(n) {
            state.limitCount = n;
            return query;
        },
        select() {
            return query;
        },
        session() {
            return query;
        },
        lean() {
            state.isLean = true;
            return query;
        },
        then(onFulfilled, onRejected) {
            return Promise.resolve()
                .then(() => {
                    let docs = getMatchingDocs();
                    if (state.sortSpec) {
                        docs = [...docs].sort((a, b) => compareDocsBySort(a, b, state.sortSpec));
                    }
                    if (state.skipCount > 0) {
                        docs = docs.slice(state.skipCount);
                    }
                    if (state.limitCount != null) {
                        docs = docs.slice(0, state.limitCount);
                    }
                    return docs.map((raw) =>
                        state.isLean ? clonePlain(raw) : new NutritionPlan(clonePlain(raw))
                    );
                })
                .then(onFulfilled, onRejected);
        },
    };
    return query;
};

const originals = {
    getClient: mongoose.connection.getClient,
    startSession: mongoose.startSession,
    userFindById: User.findById,
    userFindOne: User.findOne,
    planSave: NutritionPlan.prototype.save,
    planFind: NutritionPlan.find,
    planFindOne: NutritionPlan.findOne,
    planFindById: NutritionPlan.findById,
    planFindOneAndUpdate: NutritionPlan.findOneAndUpdate,
    planCountDocuments: NutritionPlan.countDocuments,
    assignmentFindOne: NutritionPlanAssignment.findOne,
    assignmentExists: NutritionPlanAssignment.exists,
    guardFindOneAndUpdate: ClientNutritionPlanGuard.findOneAndUpdate,
    guardUpdateOne: ClientNutritionPlanGuard.updateOne,
};

let usersStore = new Map();
let plansStore = new Map();
let assignmentsStore = new Map();
let guardsStore = new Map();
let returnStringIdFromUserFindOne = false;
let clockMs = Date.parse('2026-12-14T10:00:00.000Z');
const nextDate = () => {
    clockMs += 1000;
    return new Date(clockMs);
};

mongoose.connection.getClient = () => ({
    topology: { description: { type: 'ReplicaSetWithPrimary' } },
});

mongoose.startSession = async () => ({
    async withTransaction(callback) {
        const snapshotPlans = new Map([...plansStore.entries()].map(([k, v]) => [k, clonePlain(v)]));
        const snapshotGuards = new Map([...guardsStore.entries()].map(([k, v]) => [k, clonePlain(v)]));
        const snapshotAssignments = new Map(
            [...assignmentsStore.entries()].map(([k, v]) => [k, clonePlain(v)])
        );
        try {
            return await callback(this);
        } catch (err) {
            plansStore = snapshotPlans;
            guardsStore = snapshotGuards;
            assignmentsStore = snapshotAssignments;
            throw err;
        }
    },
    async endSession() {},
});

User.findById = (id) =>
    makeChainableSingleQuery(() => {
        const user = usersStore.get(String(id));
        return user ? { ...user, id: String(user._id) } : null;
    });

User.findOne = (filter) =>
    makeChainableSingleQuery(() => {
        const found = [...usersStore.values()].find((u) => matchesCondition(u, filter));
        if (!found) return null;
        if (returnStringIdFromUserFindOne) {
            return { ...found, _id: String(found._id), id: String(found._id) };
        }
        return { ...found, id: String(found._id) };
    });

NutritionPlan.prototype.save = async function mockSave() {
    await this.validate();
    const now = nextDate();
    if (!this.createdAt) this.createdAt = now;
    this.updatedAt = now;

    if (this.status === 'draft' && this.draftMeta?.clientId) {
        const conflict = [...plansStore.values()].find(
            (p) =>
                String(p._id) !== String(this._id) &&
                p.status === 'draft' &&
                p.draftMeta?.clientId != null &&
                String(p.draftMeta.clientId) === String(this.draftMeta.clientId)
        );
        if (conflict) {
            const err = new Error('E11000 duplicate key error index: draftMeta_clientId_1_draft_unique');
            err.code = 11000;
            err.keyPattern = { 'draftMeta.clientId': 1 };
            throw err;
        }
    }

    const raw = clonePlain(this.toObject({ virtuals: false }));
    raw.createdAt = this.createdAt;
    raw.updatedAt = this.updatedAt;
    plansStore.set(String(raw._id), raw);
    return this;
};

NutritionPlan.find = (filter = {}) =>
    makeChainableListQuery(() => [...plansStore.values()].filter((p) => matchesCondition(p, filter)));

NutritionPlan.countDocuments = async (filter = {}) =>
    [...plansStore.values()].filter((p) => matchesCondition(p, filter)).length;

NutritionPlan.findOne = (filter = {}) =>
    makeChainableSingleQuery((isLean) => {
        const raw = [...plansStore.values()].find((p) => matchesCondition(p, filter));
        if (!raw) return null;
        return isLean ? clonePlain(raw) : new NutritionPlan(clonePlain(raw));
    });

NutritionPlan.findById = (id) => NutritionPlan.findOne({ _id: id });

NutritionPlan.findOneAndUpdate = async (filter, update) => {
    const raw = [...plansStore.values()].find((p) => matchesCondition(p, filter));
    if (!raw) return null;
    const next = clonePlain(raw);
    for (const [path, val] of Object.entries(update.$set ?? {})) {
        setByPath(next, path, clonePlain(val));
    }
    for (const [path, delta] of Object.entries(update.$inc ?? {})) {
        const current = getByPath(next, path).value ?? 0;
        setByPath(next, path, current + delta);
    }
    next.updatedAt = nextDate();
    plansStore.set(String(next._id), next);
    return new NutritionPlan(clonePlain(next));
};

NutritionPlanAssignment.findOne = (filter = {}) =>
    makeChainableSingleQuery(() => {
        const raw = [...assignmentsStore.values()].find((a) => matchesCondition(a, filter));
        return raw ? clonePlain(raw) : null;
    });

NutritionPlanAssignment.exists = (filter = {}) =>
    makeChainableSingleQuery(() => {
        const raw = [...assignmentsStore.values()].find((a) => matchesCondition(a, filter));
        return raw ? { _id: raw._id } : null;
    });

ClientNutritionPlanGuard.findOneAndUpdate = async (filter, update) => {
    const key = `${filter.trainerId}:${filter.clientId}`;
    let guard = guardsStore.get(key);
    if (!guard) {
        guard = {
            _id: new mongoose.Types.ObjectId(),
            ...(update.$setOnInsert ?? {}),
            version: 0,
        };
    }
    guard.version += update.$inc?.version ?? 0;
    guardsStore.set(key, guard);
    return clonePlain(guard);
};

ClientNutritionPlanGuard.updateOne = async (filter, update) => {
    const key = `${filter.trainerId}:${filter.clientId}`;
    const guard = guardsStore.get(key) ?? {
        _id: new mongoose.Types.ObjectId(),
        trainerId: filter.trainerId,
        clientId: filter.clientId,
        version: 1,
    };
    Object.assign(guard, clonePlain(update.$set ?? {}));
    guardsStore.set(key, guard);
    return { acknowledged: true, modifiedCount: 1 };
};

let server;
let apiBase;

const request = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => ({})) };
};

const signToken = (userId) => jwt.sign({ id: String(userId) }, config.jwt.secret, { expiresIn: '1h' });

const addUser = ({ role, trainer = null, isActive = true }) => {
    const _id = new mongoose.Types.ObjectId();
    const user = { _id, role, trainer, isActive };
    usersStore.set(String(_id), user);
    return user;
};

try {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;

    const trainerA = addUser({ role: 'trainer' });
    const trainerB = addUser({ role: 'trainer' });
    const clientA = addUser({ role: 'client', trainer: trainerA._id });
    const clientB = addUser({ role: 'client', trainer: trainerA._id });
    const clientInactive = addUser({ role: 'client', trainer: trainerA._id, isActive: false });
    const clientWithActivePlan = addUser({ role: 'client', trainer: trainerA._id });
    const foreignClient = addUser({ role: 'client', trainer: trainerB._id });

    assignmentsStore.set('active-1', {
        _id: new mongoose.Types.ObjectId(),
        trainerId: trainerA._id,
        clientId: clientWithActivePlan._id,
        planId: new mongoose.Types.ObjectId(),
        status: 'active',
    });

    const tokenA = signToken(trainerA._id);
    const tokenB = signToken(trainerB._id);
    const clientToken = signToken(clientA._id);

    // 1. Client-scoped Draft creation & ObjectId persistence
    const createdScoped = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: {
            name: 'Client A Nutrition Draft',
            draftMeta: { clientId: String(clientA._id), currentStep: 1 },
        },
    });
    assert.equal(createdScoped.status, 201, JSON.stringify(createdScoped.json));
    const scopedDto = createdScoped.json.data.nutritionPlan;
    assert.ok(scopedDto.id);
    assert.equal(scopedDto.status, 'draft');
    assert.equal(scopedDto.trainerId, String(trainerA._id));
    assert.deepEqual(scopedDto.draftMeta, {
        clientId: String(clientA._id),
        currentStep: 1,
        revision: 0,
    });
    const storedScoped = plansStore.get(scopedDto.id);
    assert.ok(storedScoped.draftMeta.clientId instanceof mongoose.Types.ObjectId);
    assert.equal(String(storedScoped.draftMeta.clientId), String(clientA._id));
    assert.equal(guardsStore.get(`${trainerA._id}:${clientA._id}`)?.state, 'draft');
    console.log('PASS: 1. Client-scoped Draft creation persists ObjectId clientId and returns complete DTO');

    // 2. Global Drafts remain unrestricted when clientId is omitted or null
    const globalOmitted = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { name: 'Global Draft 1', draftMeta: { currentStep: 0 } },
    });
    assert.equal(globalOmitted.status, 201);
    assert.equal(globalOmitted.json.data.nutritionPlan.draftMeta.clientId, null);

    const globalNull = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { name: 'Global Draft 2', draftMeta: { clientId: null, currentStep: 2 } },
    });
    assert.equal(globalNull.status, 201);
    assert.equal(globalNull.json.data.nutritionPlan.draftMeta.clientId, null);
    assert.equal(guardsStore.size, 1, 'Global Drafts must not create client guard entries');
    console.log('PASS: 2. Global Drafts remain supported without clientId');

    // 3. Invalid, empty, top-level, missing, deactivated, conflicting, or foreign client rejections
    const countBeforeRejections = plansStore.size;
    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: tokenA,
            body: { draftMeta: { clientId: 'not-an-object-id' } },
        })).status,
        400
    );
    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: tokenA,
            body: { draftMeta: { clientId: '' } },
        })).status,
        400,
        'Empty clientId string must not silently create a global Draft'
    );
    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: tokenA,
            body: { clientId: String(clientB._id) },
        })).status,
        400,
        'Top-level clientId must be rejected rather than ignored'
    );
    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: tokenA,
            body: { draftMeta: { clientId: String(new mongoose.Types.ObjectId()) } },
        })).status,
        400
    );
    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: tokenA,
            body: { draftMeta: { clientId: String(foreignClient._id) } },
        })).status,
        400
    );
    const inactiveCreate = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { draftMeta: { clientId: String(clientInactive._id) } },
    });
    assert.equal(inactiveCreate.status, 403);
    assert.equal(inactiveCreate.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

    const dupScoped = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { draftMeta: { clientId: String(clientA._id) } },
    });
    assert.equal(dupScoped.status, 409);
    assert.equal(dupScoped.json.errors?.[0]?.code, 'CLIENT_HAS_DRAFT');

    const activeConflict = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { draftMeta: { clientId: String(clientWithActivePlan._id) } },
    });
    assert.equal(activeConflict.status, 409);
    assert.equal(activeConflict.json.errors?.[0]?.code, 'CLIENT_HAS_CURRENT_PLAN');

    assert.equal(
        (await request('POST', '/nutrition-plans/drafts', {
            token: clientToken,
            body: {},
        })).status,
        403
    );
    assert.equal(plansStore.size, countBeforeRejections, 'Rejected requests must not persist any Draft');
    console.log('PASS: 3. Invalid, empty, foreign, deactivated, unauthorized, and conflicting requests fail closed');

    // 4. Seed Client B Draft, Trainer B Draft, legacy no-draftMeta Draft, and Active Plan to test retrieval isolation
    const createdClientB = await request('POST', '/nutrition-plans/drafts', {
        token: tokenA,
        body: { name: 'Client B Draft', draftMeta: { clientId: String(clientB._id), currentStep: 3 } },
    });
    assert.equal(createdClientB.status, 201);
    const clientBDraftId = createdClientB.json.data.nutritionPlan.id;

    const createdForeignTrainerDraft = await request('POST', '/nutrition-plans/drafts', {
        token: tokenB,
        body: {
            name: 'Trainer B Draft',
            draftMeta: { clientId: String(foreignClient._id), currentStep: 1 },
        },
    });
    assert.equal(createdForeignTrainerDraft.status, 201);
    const foreignDraftId = createdForeignTrainerDraft.json.data.nutritionPlan.id;

    const legacyDraftId = new mongoose.Types.ObjectId();
    plansStore.set(String(legacyDraftId), {
        _id: legacyDraftId,
        trainerId: trainerA._id,
        ownership: { type: 'trainer', trainerId: trainerA._id },
        name: 'Legacy Draft Without draftMeta',
        status: 'draft',
        isTemplate: false,
        nutritionDays: [],
        createdAt: nextDate(),
        updatedAt: nextDate(),
    });

    const activePlanId = new mongoose.Types.ObjectId();
    plansStore.set(String(activePlanId), {
        _id: activePlanId,
        trainerId: trainerA._id,
        ownership: { type: 'trainer', trainerId: trainerA._id },
        name: 'Active Plan',
        goal: 'maintenance',
        duration: 4,
        daysCount: 7,
        macroTargets: { calories: 2000, protein: 120, carbs: 200, fat: 60 },
        status: 'active',
        isTemplate: false,
        nutritionDays: [],
        createdAt: nextDate(),
        updatedAt: nextDate(),
    });

    // Client-scoped query for Client A
    const listClientA = await request(
        'GET',
        `/nutrition-plans/drafts?clientId=${clientA._id}`,
        { token: tokenA }
    );
    assert.equal(listClientA.status, 200, JSON.stringify(listClientA.json));
    assert.deepEqual(
        listClientA.json.data.nutritionPlans.map((p) => p.id),
        [scopedDto.id],
        'Client-scoped query must exclude global drafts, other clients, active plans, and foreign trainers'
    );
    assert.deepEqual(listClientA.json.data.pagination, {
        page: 1,
        limit: 24,
        total: 1,
        pages: 1,
    });
    assert.deepEqual(listClientA.json.data.nutritionPlans[0].draftMeta, {
        clientId: String(clientA._id),
        currentStep: 1,
        revision: 0,
    });
    console.log('PASS: 4. Client-scoped retrieval isolates exact client Draft and excludes global/other-client/active records');

    // 5. Trainer ownership isolation & query validation on retrieval
    assert.equal(
        (await request('GET', `/nutrition-plans/drafts?clientId=${foreignClient._id}`, { token: tokenA })).status,
        400
    );
    assert.equal(
        (await request('GET', `/nutrition-plans/drafts?clientId=${clientA._id}`, { token: tokenB })).status,
        400
    );
    assert.equal(
        (await request('GET', '/nutrition-plans/drafts?clientId=bad-id', { token: tokenA })).status,
        400
    );
    assert.equal(
        (await request('GET', '/nutrition-plans/drafts?clientId=', { token: tokenA })).status,
        400
    );
    await assert.rejects(
        () => nutritionPlanService.listNutritionPlanDrafts({ clientId: '', page: 1, limit: 24 }, String(trainerA._id)),
        (err) => err.statusCode === 400
    );
    const listTrainerB = await request('GET', '/nutrition-plans/drafts', { token: tokenB });
    assert.equal(listTrainerB.status, 200);
    assert.deepEqual(
        listTrainerB.json.data.nutritionPlans.map((p) => p.id),
        [foreignDraftId]
    );
    assert.equal(
        (await request('GET', `/nutrition-plans/${scopedDto.id}`, { token: tokenB })).status,
        404
    );
    console.log('PASS: 5. Trainer ownership isolation enforced across list, client-filtered list, and detail endpoints');

    // 6. Draft update preserving client scope (omitted clientId, undefined clientId, and string-id User mock) + revision conflict
    const missingRevUpdate = await request('PATCH', `/nutrition-plans/${scopedDto.id}/draft`, {
        token: tokenA,
        body: { name: 'Missing Revision' },
    });
    assert.equal(missingRevUpdate.status, 400);

    const updatedStep = await request('PATCH', `/nutrition-plans/${scopedDto.id}/draft`, {
        token: tokenA,
        body: {
            name: 'Client A Step 2',
            draftMeta: { currentStep: 2, revision: 0 },
        },
    });
    assert.equal(updatedStep.status, 200, JSON.stringify(updatedStep.json));
    assert.deepEqual(updatedStep.json.data.nutritionPlan.draftMeta, {
        clientId: String(clientA._id),
        currentStep: 2,
        revision: 1,
    });

    // Stale revision conflict
    const staleUpdate = await request('PATCH', `/nutrition-plans/${scopedDto.id}/draft`, {
        token: tokenA,
        body: {
            name: 'Stale Write',
            draftMeta: { currentStep: 3, revision: 0 },
        },
    });
    assert.equal(staleUpdate.status, 409);
    assert.equal(staleUpdate.json.errors?.[0]?.code, 'DRAFT_REVISION_CONFLICT');

    // Service-level regression: explicit `{ clientId: undefined }` and string `_id` from mocked User.findOne
    returnStringIdFromUserFindOne = true;
    try {
        const directUpdated = await nutritionPlanService.updateNutritionPlanDraft(
            scopedDto.id,
            {
                name: 'Client A Step 3',
                draftMeta: { revision: 1, currentStep: 3, clientId: undefined },
            },
            String(trainerA._id)
        );
        assert.deepEqual(directUpdated.draftMeta, {
            clientId: String(clientA._id),
            currentStep: 3,
            revision: 2,
        });
    } finally {
        returnStringIdFromUserFindOne = false;
    }

    // Re-verify client-scoped retrieval after updates
    const listClientAAfterUpdate = await request(
        'GET',
        `/nutrition-plans/drafts?clientId=${clientA._id}`,
        { token: tokenA }
    );
    assert.equal(listClientAAfterUpdate.status, 200);
    assert.equal(listClientAAfterUpdate.json.data.nutritionPlans.length, 1);
    assert.deepEqual(listClientAAfterUpdate.json.data.nutritionPlans[0].draftMeta, {
        clientId: String(clientA._id),
        currentStep: 3,
        revision: 2,
    });
    console.log('PASS: 6. Draft updates preserve client scope (omitted & undefined clientId) and enforce revision conflicts');

    // 7. Explicit scope change validation (reject foreign client, allow detach to global)
    const illegalScopeChange = await request('PATCH', `/nutrition-plans/${clientBDraftId}/draft`, {
        token: tokenA,
        body: { draftMeta: { revision: 0, clientId: String(foreignClient._id) } },
    });
    assert.equal(illegalScopeChange.status, 400);
    assert.equal(String(plansStore.get(clientBDraftId).draftMeta.clientId), String(clientB._id));

    const detachToGlobal = await request('PATCH', `/nutrition-plans/${clientBDraftId}/draft`, {
        token: tokenA,
        body: { draftMeta: { revision: 0, clientId: null } },
    });
    assert.equal(detachToGlobal.status, 200);
    assert.equal(detachToGlobal.json.data.nutritionPlan.draftMeta.clientId, null);
    assert.equal(guardsStore.get(`${trainerA._id}:${clientB._id}`)?.state, 'idle');
    console.log('PASS: 7. Explicit scope changes validate client ownership and synchronize guard state');

    // 8. Pagination and updatedAt DESC sorting across Trainer A's 5 drafts
    const page1 = await request('GET', '/nutrition-plans/drafts?page=1&limit=2', { token: tokenA });
    const page2 = await request('GET', '/nutrition-plans/drafts?page=2&limit=2', { token: tokenA });
    const page3 = await request('GET', '/nutrition-plans/drafts?page=3&limit=2', { token: tokenA });
    assert.equal(page1.status, 200);
    assert.deepEqual(page1.json.data.pagination, { page: 1, limit: 2, total: 5, pages: 3 });
    assert.deepEqual(page2.json.data.pagination, { page: 2, limit: 2, total: 5, pages: 3 });
    assert.deepEqual(page3.json.data.pagination, { page: 3, limit: 2, total: 5, pages: 3 });
    const combinedOrder = [
        ...page1.json.data.nutritionPlans,
        ...page2.json.data.nutritionPlans,
        ...page3.json.data.nutritionPlans,
    ];
    assert.equal(combinedOrder.length, 5);
    assert.equal(combinedOrder[0].id, clientBDraftId, 'Most recently updated Draft appears first');
    assert.equal(combinedOrder[1].id, scopedDto.id, 'Second most recently updated Draft appears second');
    for (let i = 1; i < combinedOrder.length; i += 1) {
        assert.ok(
            new Date(combinedOrder[i - 1].updatedAt).getTime() >=
                new Date(combinedOrder[i].updatedAt).getTime(),
            'Draft listing must sort by updatedAt DESC'
        );
    }
    console.log('PASS: 8. Pagination totals and updatedAt DESC sorting are consistent');

    // 9. DTO serialization regression (computed macros fallback when macroTargets is null on a Draft)
    const partialDraftWithMeals = {
        _id: new mongoose.Types.ObjectId(),
        trainerId: trainerA._id,
        ownership: { type: 'trainer', trainerId: trainerA._id },
        name: 'Meal-First Draft',
        status: 'draft',
        macroTargets: null,
        draftMeta: { clientId: clientA._id, currentStep: 2, revision: 3 },
        nutritionDays: [
            {
                dayNumber: 1,
                name: 'Day 1',
                meals: [
                    {
                        order: 1,
                        name: 'Breakfast',
                        foodItems: [
                            {
                                _id: new mongoose.Types.ObjectId(),
                                foodId: new mongoose.Types.ObjectId(),
                                order: 1,
                                quantity: 100,
                                unit: 'g',
                                foodSnapshot: {
                                    name: 'Chicken Breast',
                                    brand: null,
                                    category: 'protein',
                                    nutritionPer100g: {
                                        calories: 165,
                                        protein: 31,
                                        carbs: 0,
                                        fat: 3.6,
                                    },
                                    defaultServing: { quantity: 100, unit: 'g', gramWeight: 100 },
                                },
                            },
                        ],
                    },
                ],
            },
        ],
    };
    const mappedList = mapNutritionPlanListItem(partialDraftWithMeals);
    const mappedDetail = mapNutritionPlanToDetail(partialDraftWithMeals);
    assert.deepEqual(mappedList.draftMeta, {
        clientId: String(clientA._id),
        currentStep: 2,
        revision: 3,
    });
    assert.deepEqual(mappedDetail.draftMeta, {
        clientId: String(clientA._id),
        currentStep: 2,
        revision: 3,
    });
    assert.deepEqual(mappedList.macros, { protein: 31, carbs: 0, fat: 3.6 });
    const mappedActive = mapNutritionPlanListItem({ ...partialDraftWithMeals, status: 'active' });
    assert.equal(Object.hasOwn(mappedActive, 'draftMeta'), false);
    console.log('PASS: 9. List and detail DTOs serialize draftMeta and meal-derived macros fallback accurately');

    console.log('PASS: All 9 client-scoped Nutrition Draft unit/controller checks passed');
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    mongoose.connection.getClient = originals.getClient;
    mongoose.startSession = originals.startSession;
    User.findById = originals.userFindById;
    User.findOne = originals.userFindOne;
    NutritionPlan.prototype.save = originals.planSave;
    NutritionPlan.find = originals.planFind;
    NutritionPlan.findOne = originals.planFindOne;
    NutritionPlan.findById = originals.planFindById;
    NutritionPlan.findOneAndUpdate = originals.planFindOneAndUpdate;
    NutritionPlan.countDocuments = originals.planCountDocuments;
    NutritionPlanAssignment.findOne = originals.assignmentFindOne;
    NutritionPlanAssignment.exists = originals.assignmentExists;
    ClientNutritionPlanGuard.findOneAndUpdate = originals.guardFindOneAndUpdate;
    ClientNutritionPlanGuard.updateOne = originals.guardUpdateOne;
}
