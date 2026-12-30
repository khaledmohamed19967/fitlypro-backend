/**
 * Client ownership checks for trainer-scoped /clients routes.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-ownership-access.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import clientService from '../src/modules/clients/client.service.js';
import { assertClientOwnedByTrainer } from '../src/modules/clients/client.access.js';
import NutritionProfile from '../src/modules/nutrition-profiles/nutrition-profile.model.js';
import nutritionProfileService from '../src/modules/nutrition-profiles/nutrition-profile.service.js';
import { loadAccessibleClientDocument } from '../src/modules/nutrition-profiles/nutrition-profile.helpers.js';
import NutritionRecommendation from '../src/modules/nutrition-calculator/nutrition-recommendation.model.js';
import calculator from '../src/modules/nutrition-calculator/nutrition-calculator.orchestrator.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import nutritionAssignmentService from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.service.js';
import WorkoutPlan from '../src/modules/workout-plans/workout-plan.model.js';
import PlanAssignment from '../src/modules/workout-plans/plan-assignment.model.js';
import workoutPlanService from '../src/modules/workout-plans/workout-plan.service.js';

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

const store = new Map();
let writeCount = 0;

const table = (Model) => {
    if (!store.has(Model.modelName)) store.set(Model.modelName, new Map());
    return store.get(Model.modelName);
};

const plain = (doc) => doc.toObject({ virtuals: false, depopulate: true });

const put = (Model, data) => {
    const doc = data instanceof mongoose.Document ? data : new Model(data);
    const raw = plain(doc);
    raw.createdAt ??= new Date();
    raw.updatedAt ??= raw.createdAt;
    table(Model).set(String(raw._id), raw);
    return String(raw._id);
};

const snapshot = () =>
    JSON.stringify([...store].map(([name, rows]) => [name, [...rows.values()]]));

const matches = (row, filter) =>
    Object.entries(filter).every(([key, expected]) => {
        const actual = row[key];
        if (expected && typeof expected === 'object' && '$in' in expected) {
            return expected.$in.some((item) => String(item) === String(actual));
        }
        if (expected === null) return actual == null;
        if (typeof expected === 'object' && !(expected instanceof mongoose.Types.ObjectId)) {
            throw new Error(`Unsupported in-memory filter on ${key}`);
        }
        return actual != null && String(actual) === String(expected);
    });

mongoose.Query.prototype.exec = async function exec() {
    const Model = this.model;
    const filter = this.cast(Model);
    const rows = [...table(Model).values()].filter((row) => matches(row, filter));
    const options = this.getOptions();

    if (this.op === 'countDocuments') return rows.length;
    if (this.op !== 'find' && this.op !== 'findOne') {
        writeCount += 1;
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }

    if (options.sort) {
        const [[field, dir]] = Object.entries(options.sort);
        rows.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
    }
    const start = options.skip ?? 0;
    const page = rows.slice(start, options.limit ? start + options.limit : undefined);
    const docs = page.map((row) =>
        options.lean ? { ...row } : Model.hydrate({ ...row })
    );

    const populate = Object.values(this._mongooseOptions.populate ?? {});
    if (populate.length && docs.length) await Model.populate(docs, populate);

    return this.op === 'findOne' ? docs[0] ?? null : docs;
};

mongoose.Model.prototype.save = async function save() {
    await this.validate();
    writeCount += 1;
    put(this.constructor, this);
    return this;
};
mongoose.Model.prototype.$save = mongoose.Model.prototype.save;
mongoose.Aggregate.prototype.exec = async () => {
    throw new Error('Unexpected aggregate query');
};
mongoose.connection.getClient = () => ({
    topology: { description: { type: 'ReplicaSetWithPrimary' } },
});
mongoose.startSession = async () => ({
    withTransaction: async (fn) => fn(),
    endSession: async () => {},
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `ownership${seq}@example.com`,
        role,
        ...extra,
    });
};

const bodyMetrics = {
    gender: 'male',
    dateOfBirth: new Date('1995-05-05'),
    currentWeight: 80,
    height: 180,
    medicalConditions: 'Private note',
};

const owner = addUser('trainer');
const other = addUser('trainer');
const admin = addUser('admin');
const assigned = addUser('client', { ...bodyMetrics, trainer: owner });
const unassigned = addUser('client', { ...bodyMetrics, trainer: null });
const dangling = addUser('client', { ...bodyMetrics, trainer: new mongoose.Types.ObjectId() });

const calcBody = { goal: 'maintenance', activityLevel: 'moderately_active' };

/** Seed records owned by `trainerId` so a denial can only come from ownership. */
const seedClientRecords = async (clientId, trainerId) => {
    if (![...table(NutritionProfile).values()].some((p) => String(p.clientId) === clientId)) {
        put(NutritionProfile, {
            clientId,
            trainerId,
            activityLevel: 'moderately_active',
            allergies: ['peanut'],
        });
    }

    const { recommendation } = await calculator.calculateForClient(assigned, calcBody, owner);
    const { inputs, results } = recommendation;
    const recommendationId = put(NutritionRecommendation, {
        clientId,
        trainerId,
        calculatedAt: new Date(),
        status: 'approved',
        sex: inputs.sex,
        age: inputs.age,
        dateOfBirth: inputs.dateOfBirth,
        heightCm: inputs.heightCm,
        weightKg: inputs.weightKg,
        activityLevel: inputs.activityLevel,
        goal: inputs.goal,
        bmr: results.bmr,
        activityFactor: results.activityFactor,
        maintenanceCalories: results.maintenanceCalories,
        calorieAdjustment: results.calorieAdjustment,
        recommendedCalories: results.recommendedCalories,
        recommendedMacros: results.recommendedMacros,
        macroMethodology: results.macroMethodology,
    });

    const planBase = {
        trainerId,
        ownership: { type: 'trainer', trainerId },
        isTemplate: false,
        status: 'active',
    };
    const workoutPlanId = put(WorkoutPlan, { ...planBase, name: 'Workout' });
    const nutritionPlanId = put(NutritionPlan, {
        ...planBase,
        name: 'Nutrition',
        goal: 'maintenance',
        duration: 4,
        daysCount: 7,
        macroTargets: { calories: 2000, protein: 150, carbs: 200, fat: 60 },
    });
    const assignment = { trainerId, clientId, startDate: new Date(), status: 'active' };
    put(PlanAssignment, { ...assignment, planId: workoutPlanId });
    put(NutritionPlanAssignment, { ...assignment, planId: nutritionPlanId });

    return recommendationId;
};

// ---------------------------------------------------------------------------
// Routes under test
// ---------------------------------------------------------------------------

const routes = (clientId, recId) => {
    const base = `/clients/${clientId}`;
    const rec = `${base}/nutrition-recommendations/${recId}`;
    return [
        {
            name: 'GET /clients/:id',
            method: 'GET',
            path: base,
            check: (d) => {
                assert.equal(d.id, clientId);
                assert.ok(d.workoutPlanSummary);
                assert.ok(d.nutritionPlanSummary);
            },
            service: (t) => clientService.getClientById(clientId, t),
        },
        {
            name: 'GET /clients/:id/nutrition-profile',
            method: 'GET',
            path: `${base}/nutrition-profile`,
            check: (d) => assert.equal(d.nutritionProfile.clientId, clientId),
            service: (t) => nutritionProfileService.getNutritionProfile(clientId, t),
        },
        {
            name: 'PUT /clients/:id/nutrition-profile',
            method: 'PUT',
            path: `${base}/nutrition-profile`,
            body: { notes: 'updated' },
            writes: true,
            check: (d) => assert.equal(d.nutritionProfile.notes, 'updated'),
            service: (t) =>
                nutritionProfileService.upsertNutritionProfile(clientId, { notes: 'x' }, t),
        },
        {
            name: 'POST /clients/:id/nutrition-calculator/calculate',
            method: 'POST',
            path: `${base}/nutrition-calculator/calculate`,
            body: calcBody,
            check: (d) => assert.equal(d.recommendation.inputs.weightKg, 80),
            service: (t) => calculator.calculateForClient(clientId, calcBody, t),
        },
        {
            name: 'GET /clients/:id/nutrition-recommendations',
            method: 'GET',
            path: `${base}/nutrition-recommendations`,
            check: (d) => assert.ok(d.nutritionRecommendations.some((r) => r.id === recId)),
            service: (t) => calculator.listRecommendations(clientId, t),
        },
        {
            name: 'POST /clients/:id/nutrition-recommendations',
            method: 'POST',
            path: `${base}/nutrition-recommendations`,
            body: calcBody,
            status: 201,
            writes: true,
            check: (d) => assert.equal(d.nutritionRecommendation.clientId, clientId),
            service: (t) => calculator.createRecommendation(clientId, calcBody, t),
        },
        {
            name: 'GET /clients/:id/nutrition-recommendations/:recommendationId',
            method: 'GET',
            path: rec,
            check: (d) => assert.equal(d.nutritionRecommendation.id, recId),
            service: (t) => calculator.getRecommendationById(clientId, recId, t),
        },
        {
            name: 'GET /clients/:id/nutrition-recommendations/:recommendationId/plan-prefill',
            method: 'GET',
            path: `${rec}/plan-prefill`,
            check: (d) => assert.ok(d.planPrefill),
            service: (t) => calculator.getPlanPrefill(clientId, recId, t),
        },
        {
            name: 'PATCH /clients/:id/nutrition-recommendations/:recommendationId',
            method: 'PATCH',
            path: rec,
            body: { notes: 'patched' },
            writes: true,
            check: (d) => assert.equal(d.nutritionRecommendation.notes, 'patched'),
            service: (t) => calculator.updateRecommendation(clientId, recId, { notes: 'x' }, t),
        },
        {
            name: 'GET /clients/:id/nutrition-plan-assignment',
            method: 'GET',
            path: `${base}/nutrition-plan-assignment`,
            check: (d) => assert.equal(d.assignment.clientId, clientId),
            service: (t) => nutritionAssignmentService.getActiveAssignmentByClient(clientId, t),
        },
        {
            name: 'GET /clients/:id/workout-plan-assignment',
            method: 'GET',
            path: `${base}/workout-plan-assignment`,
            check: (d) => assert.ok(d.assignment),
            service: (t) => workoutPlanService.getClientActiveAssignment(clientId, t),
        },
    ];
};

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let apiBase;
let passed = 0;
const failures = [];

const test = async (name, fn) => {
    try {
        await fn();
        passed += 1;
        console.log(`PASS: ${name}`);
    } catch (err) {
        failures.push(name);
        console.error(`FAIL: ${name}\n  ${err.message}`);
    }
};

const request = async (method, path, userId, body) => {
    const token = jwt.sign({ id: userId }, config.jwt.secret, { expiresIn: '5m' });
    const res = await fetch(`${apiBase}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
};

const assertUnchanged = async (fn) => {
    const before = snapshot();
    const writesBefore = writeCount;
    await fn();
    assert.equal(writeCount, writesBefore, 'denied request attempted a write');
    assert.equal(snapshot(), before, 'denied request modified records');
};

const isForbidden = (err) =>
    err.statusCode === 403 && err.message === 'You do not have access to this client';

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

try {
    const ownerRec = await seedClientRecords(assigned, owner);

    for (const route of routes(assigned, ownerRec)) {
        await test(`owner allowed: ${route.name}`, async () => {
            const writesBefore = writeCount;
            const res = await request(route.method, route.path, owner, route.body);
            assert.equal(res.status, route.status ?? 200, JSON.stringify(res.json));
            route.check(res.json.data);
            if (route.writes) assert.ok(writeCount > writesBefore);
        });
    }

    await test('owner can still update nutrition restrictions via PUT /clients/:id', async () => {
        const res = await request('PUT', `/clients/${assigned}`, owner, { allergies: ['soy'] });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.unmappedAllergies, ['soy']);
    });

    const denied = [
        ['other trainer', other, assigned],
        ['admin on assigned client', admin, assigned],
        ['trainer on unassigned client', owner, unassigned],
        ['admin on unassigned client', admin, unassigned],
        ['trainer on client with missing trainer document', other, dangling],
    ];

    for (const [label, caller, clientId] of denied) {
        const recId = await seedClientRecords(clientId, caller);
        for (const route of routes(clientId, recId)) {
            await test(`${label} denied: ${route.name}`, () =>
                assertUnchanged(async () => {
                    const res = await request(route.method, route.path, caller, route.body);
                    assert.equal(res.status, 403, JSON.stringify(res.json));
                    assert.equal(res.json.message, 'You do not have access to this client');
                    assert.equal(res.json.data, undefined);
                })
            );
        }
    }

    const invalidIds = [undefined, null, '', ' ', 'not-an-id', [owner], { toString: () => owner }];
    const serviceChecks = [
        ...routes(assigned, ownerRec).map((r) => [r.name, r.service]),
        ['loadAccessibleClientDocument', (t) => loadAccessibleClientDocument(assigned, t)],
        ['workout summary', (t) => workoutPlanService.getClientDetailsWorkoutPlanSummary(assigned, t)],
        ['nutrition summary', (t) => nutritionAssignmentService.getClientDetailsNutritionPlanSummary(assigned, t)],
    ];
    for (const [name, call] of serviceChecks) {
        await test(`missing or invalid trainer ID denied: ${name}`, () =>
            assertUnchanged(async () => {
                for (const id of invalidIds) await assert.rejects(call(id), isForbidden);
            })
        );
    }

    await test('unassigned client with missing trainer ID denied', async () => {
        await assert.rejects(clientService.getClientById(unassigned), isForbidden);
        await assert.rejects(loadAccessibleClientDocument(unassigned, null), isForbidden);
        await assert.rejects(workoutPlanService.getClientActiveAssignment(unassigned, ''), isForbidden);
    });

    await test('owner accepted as ObjectId and with populated trainer', async () => {
        const doc = await loadAccessibleClientDocument(assigned, new mongoose.Types.ObjectId(owner));
        await doc.populate('trainer', 'firstName');
        assert.ok(doc.trainer instanceof mongoose.Document);
        assertClientOwnedByTrainer(doc, owner);
        assert.throws(() => assertClientOwnedByTrainer(doc, other), isForbidden);
    });

    await test('existing 404 behavior preserved', async () => {
        const missing = String(new mongoose.Types.ObjectId());
        for (const route of routes(missing, ownerRec)) {
            const res = await request(route.method, route.path, owner, route.body);
            assert.equal(res.status, 404, `${route.name}: ${JSON.stringify(res.json)}`);
        }
    });

    for (const [label, clientId] of [
        ['assigned', assigned],
        ['unassigned', unassigned],
    ]) {
        await test(`${label} client self-service still works`, async () => {
            // /me/nutrition-plan rejects multiple active assignments; keep one.
            for (const Model of [PlanAssignment, NutritionPlanAssignment]) {
                const rows = [...table(Model)].filter(([, r]) => String(r.clientId) === clientId);
                rows.slice(1).forEach(([id]) => table(Model).delete(id));
            }

            const me = await request('GET', '/auth/me', clientId);
            assert.equal(me.status, 200, JSON.stringify(me.json));
            assert.equal(me.json.data.id, clientId);

            const updated = await request('PUT', '/auth/me', clientId, { firstName: 'Self' });
            assert.equal(updated.status, 200, JSON.stringify(updated.json));
            assert.equal(updated.json.data.firstName, 'Self');

            for (const path of ['/me/workout-plan', '/me/nutrition-plan']) {
                const res = await request('GET', path, clientId);
                assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json)}`);
                assert.ok(res.json.data.assignment, `${path} returned no assignment`);
            }

            const sessions = await request('GET', '/me/workout-sessions', clientId);
            assert.equal(sessions.status, 200, JSON.stringify(sessions.json));

            const trainerRoute = await request('GET', `/clients/${clientId}`, clientId);
            assert.equal(trainerRoute.status, 403);
        });
    }

    assert.equal(mongoose.connection.readyState, 0);
} finally {
    server.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
