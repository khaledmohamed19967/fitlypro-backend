/**
 * Assignment-list profile exposure and fail-closed mutation ownership checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-ownership-hardening.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import clientService from '../src/modules/clients/client.service.js';
import { loadClientForCoachMutation } from '../src/modules/clients/client.access.js';
import clientSubscriptionService from '../src/modules/client-subscriptions/client-subscription.service.js';
import NutritionPlan from '../src/modules/nutrition-plans/nutrition-plan.model.js';
import NutritionPlanAssignment from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import { mapNutritionAssignmentToPublic } from '../src/modules/nutrition-plan-assignments/nutrition-plan-assignment.helpers.js';
import WorkoutPlan from '../src/modules/workout-plans/workout-plan.model.js';
import PlanAssignment from '../src/modules/workout-plans/plan-assignment.model.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import { listClientFiles } from '../src/modules/client-files/client-file-list.service.js';
import { createFileDownloadUrl } from '../src/modules/client-files/client-file-download.service.js';
import { moveClientFile } from '../src/modules/client-files/client-file-move.service.js';
import { deleteClientFile } from '../src/modules/client-files/client-file-delete.service.js';

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

const store = new Map();
let writeCount = 0;
let otherModelReads = 0;

const table = (Model) => {
    if (!store.has(Model.modelName)) store.set(Model.modelName, new Map());
    return store.get(Model.modelName);
};

const put = (Model, data) => {
    const doc = data instanceof mongoose.Document ? data : new Model(data);
    const raw = doc.toObject({ virtuals: false, depopulate: true });
    raw.createdAt ??= new Date();
    raw.updatedAt ??= raw.createdAt;
    table(Model).set(String(raw._id), raw);
    return String(raw._id);
};

const snapshot = () =>
    JSON.stringify([...store].filter(([, rows]) => rows.size).map(([n, rows]) => [n, [...rows.values()]]));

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
    if (Model !== User) otherModelReads += 1;
    if (!['find', 'findOne', 'countDocuments'].includes(this.op)) {
        writeCount += 1;
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }
    const filter = this.cast(Model);
    const rows = [...table(Model).values()].filter((row) => matches(row, filter));
    if (this.op === 'countDocuments') return rows.length;

    const options = this.getOptions();
    if (options.sort) {
        const [[field, dir]] = Object.entries(options.sort);
        rows.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
    }
    const docs = rows.map((row) => (options.lean ? { ...row } : Model.hydrate({ ...row })));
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
    otherModelReads += 1;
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
// Helpers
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
    assert.equal(writeCount, writesBefore, 'denied call attempted a write');
    assert.equal(snapshot(), before, 'denied call modified records');
};

const isForbidden = (err) =>
    err.statusCode === 403 && err.message === 'You do not have access to this client';

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `hardening${seq}@example.com`,
        role,
        ...extra,
    });
};
const setUser = (id, patch) => Object.assign(table(User).get(id), patch);
const oid = (id) => new mongoose.Types.ObjectId(id);

const owner = addUser('trainer', { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa' });
const other = addUser('trainer');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

try {
    // -----------------------------------------------------------------------
    // Assignment lists
    // -----------------------------------------------------------------------

    const planBase = {
        trainerId: owner,
        ownership: { type: 'trainer', trainerId: owner },
        isTemplate: false,
        status: 'active',
    };
    const lists = [
        {
            kind: 'workout',
            Assignment: PlanAssignment,
            path: `/workout-plans/${put(WorkoutPlan, { ...planBase, name: 'Workout' })}/assignments`,
        },
        {
            kind: 'nutrition',
            Assignment: NutritionPlanAssignment,
            path: `/nutrition-plans/${put(NutritionPlan, {
                ...planBase,
                name: 'Nutrition',
                goal: 'maintenance',
                duration: 4,
                daysCount: 7,
                macroTargets: { calories: 2000, protein: 150, carbs: 200, fat: 60 },
            })}/assignments`,
        },
    ];

    for (const { kind, Assignment, path } of lists) {
        const planId = path.split('/')[2];
        const clinical = { medicalConditions: 'Private', currentWeight: 70 };
        const people = {
            active: addUser('client', { ...clinical, trainer: owner }),
            inactive: addUser('client', { ...clinical, trainer: owner, isActive: false }),
            reassigned: addUser('client', { ...clinical, trainer: owner }),
            unassigned: addUser('client', { ...clinical, trainer: null }),
            nonClient: addUser('trainer', { trainer: owner }),
        };
        const rows = {};
        const assign = (key, clientId, status) => {
            rows[key] = put(Assignment, {
                trainerId: owner,
                planId,
                clientId,
                startDate: new Date(),
                status,
                notes: `note-${key}`,
            });
        };
        assign('active', people.active, 'active');
        assign('inactive', people.inactive, 'cancelled');
        assign('unassigned', people.unassigned, 'completed');
        assign('nonClient', people.nonClient, 'paused');
        for (const status of ['active', 'completed', 'paused', 'cancelled']) {
            assign(`reassigned-${status}`, people.reassigned, status);
        }

        const load = async () => {
            const res = await request('GET', path, owner);
            assert.equal(res.status, 200, JSON.stringify(res.json));
            return new Map(res.json.data.assignments.map((a) => [a.id, a]));
        };

        await test(`${kind}: owned client profile visible before reassignment`, async () => {
            const list = await load();
            assert.equal(list.get(rows['reassigned-active']).client.id, people.reassigned);
        });

        setUser(people.reassigned, { trainer: oid(other) });
        const before = snapshot();
        const list = await load();

        await test(`${kind}: every assignment and status is retained`, () => {
            assert.equal(list.size, Object.keys(rows).length);
            for (const [key, id] of Object.entries(rows)) {
                const stored = table(Assignment).get(id);
                const row = list.get(id);
                assert.equal(row.status, stored.status);
                assert.equal(row.notes, `note-${key}`);
                assert.equal(row.clientId, String(stored.clientId));
                assert.equal(row.planId, planId);
            }
            assert.equal(snapshot(), before);
        });

        await test(`${kind}: active and inactive owned clients keep their profile`, () => {
            assert.equal(list.get(rows.active).client.id, people.active);
            assert.equal(list.get(rows.active).client.medicalConditions, 'Private');
            assert.equal(list.get(rows.inactive).client.id, people.inactive);
            assert.equal(list.get(rows.inactive).client.isActive, false);
        });

        await test(`${kind}: reassigned, unassigned, and non-client profiles are hidden`, () => {
            for (const [key, id] of Object.entries(rows)) {
                if (key === 'active' || key === 'inactive') continue;
                assert.equal(list.get(id).client, null, key);
            }
            const body = JSON.stringify([...list.values()]);
            for (const key of ['reassigned', 'unassigned', 'nonClient']) {
                assert.ok(!body.includes(table(User).get(people[key]).email), key);
            }
        });

        await test(`${kind}: another trainer cannot list the plan's assignments`, async () => {
            const res = await request('GET', path, other);
            assert.equal(res.status, 404);
        });
    }

    await test('nutrition mapper resolves every clientId form', async () => {
        const clientId = addUser('client', { trainer: owner });
        const base = {
            trainerId: oid(owner),
            planId: new mongoose.Types.ObjectId(),
            startDate: new Date(),
            status: 'active',
        };
        const doc = NutritionPlanAssignment.hydrate({
            ...base,
            _id: new mongoose.Types.ObjectId(),
            clientId: oid(clientId),
        });
        assert.equal(mapNutritionAssignmentToPublic(doc).clientId, clientId);
        await doc.populate('clientId');
        assert.ok(doc.clientId instanceof User);
        assert.equal(mapNutritionAssignmentToPublic(doc, doc.clientId).clientId, clientId);
        assert.equal(mapNutritionAssignmentToPublic(doc).clientId, clientId);
        for (const value of [clientId, oid(clientId), { _id: oid(clientId) }, { id: clientId }]) {
            assert.equal(mapNutritionAssignmentToPublic({ ...base, clientId: value }).clientId, clientId);
        }
    });

    // -----------------------------------------------------------------------
    // Mutation ownership
    // -----------------------------------------------------------------------

    const assigned = addUser('client', { trainer: owner });
    const unassigned = addUser('client', { trainer: null });
    const invalidIds = [
        undefined, null, '', ' ', 0, false, true, 123, 'not-an-id',
        owner.toUpperCase(), [owner], [], {}, { toString: () => owner },
        { _id: oid(owner) },
    ];
    const denials = [
        ...[assigned, unassigned].flatMap((c) => invalidIds.map((t) => [c, t])),
        [assigned, other],
        [unassigned, owner],
    ];

    const fileId = String(new mongoose.Types.ObjectId());
    const folderId = String(new mongoose.Types.ObjectId());
    const services = {
        loadClientForCoachMutation: (c, t) => loadClientForCoachMutation(c, t),
        'loadClientForCoachMutation with session': (c, t) =>
            loadClientForCoachMutation(c, t, { session: {} }),
        addProgressNote: (c, t) => clientService.addProgressNote(c, { weight: 70 }, t),
        updateClient: (c, t) => clientService.updateClient(c, { firstName: 'Changed' }, t),
        updateClientPlan: (c, t) => clientService.updateClientPlan(c, { currentWeight: 75 }, t),
        deleteClient: (c, t) => clientService.deleteClient(c, t),
        reactivateClient: (c, t) => clientService.reactivateClient(c, t),
        createSubscription: (clientId, trainerId) =>
            clientSubscriptionService.createSubscription({ trainerId, clientId, packageDuration: '1_month' }),
        getCurrentSubscription: (clientId, trainerId) =>
            clientSubscriptionService.getCurrentSubscription({ trainerId, clientId }),
        getSubscriptionHistory: (clientId, trainerId) =>
            clientSubscriptionService.getSubscriptionHistory({ trainerId, clientId }),
        cancelSubscription: (clientId, trainerId) =>
            clientSubscriptionService.cancelSubscription({ trainerId, clientId }),
        createUploadIntent: (clientId, trainerId) =>
            clientUploadService.createUploadIntent({ trainerId, clientId }),
        confirmUpload: (clientId, trainerId) =>
            clientUploadService.confirmUpload({ trainerId, clientId, fileId }),
        listClientFiles: (clientId, trainerId) => listClientFiles({ trainerId, clientId }),
        createFileDownloadUrl: (clientId, trainerId) => createFileDownloadUrl({ trainerId, clientId, fileId }),
        moveClientFile: (clientId, trainerId) => moveClientFile({ trainerId, clientId, fileId, folderId: null }),
        deleteClientFile: (clientId, trainerId) => deleteClientFile({ trainerId, clientId, fileId }),
        listFolders: (clientId, trainerId) => clientFolderService.listFolders({ trainerId, clientId }),
        createFolder: (clientId, trainerId) => clientFolderService.createFolder({ trainerId, clientId, name: 'x' }),
        updateFolder: (clientId, trainerId) =>
            clientFolderService.updateFolder({ trainerId, clientId, folderId, name: 'x' }),
        deleteFolder: (clientId, trainerId) => clientFolderService.deleteFolder({ trainerId, clientId, folderId }),
    };

    for (const [name, call] of Object.entries(services)) {
        await test(`${name} denies invalid, foreign, and unassigned access`, () =>
            assertUnchanged(async () => {
                const readsBefore = otherModelReads;
                for (const [clientId, trainerId] of denials) {
                    await assert.rejects(call(clientId, trainerId), isForbidden);
                }
                assert.equal(otherModelReads, readsBefore, 'service continued past ownership check');
            })
        );
    }

    await test('omitted trainerId arguments are denied', () =>
        assertUnchanged(async () => {
            for (const clientId of [assigned, unassigned]) {
                await assert.rejects(loadClientForCoachMutation(clientId), isForbidden);
                await assert.rejects(clientService.addProgressNote(clientId, { weight: 70 }), isForbidden);
                await assert.rejects(clientService.updateClient(clientId, { firstName: 'Changed' }), isForbidden);
                await assert.rejects(clientService.updateClientPlan(clientId, { currentWeight: 75 }), isForbidden);
                await assert.rejects(clientService.deleteClient(clientId), isForbidden);
                await assert.rejects(clientService.reactivateClient(clientId), isForbidden);
            }
        })
    );

    await test('default 403 keeps an empty errors list', async () => {
        await assert.rejects(loadClientForCoachMutation(assigned, null), (err) => {
            assert.deepEqual(err.errors, []);
            return isForbidden(err);
        });
    });

    await test('updateSubscription preserves CLIENT_NOT_OWNED_BY_TRAINER', () =>
        assertUnchanged(async () => {
            const expected = [{
                field: 'clientId',
                message: 'Client is not owned by the authenticated trainer',
                code: 'CLIENT_NOT_OWNED_BY_TRAINER',
            }];
            for (const [clientId, trainerId] of denials) {
                await assert.rejects(
                    clientSubscriptionService.updateSubscription({ trainerId, clientId, packageDuration: '1_month' }),
                    (err) => {
                        assert.deepEqual(err.errors, expected);
                        return isForbidden(err);
                    }
                );
            }
            const res = await request('PATCH', `/clients/${assigned}/subscription`, other, {
                packageDuration: '1_month',
            });
            assert.equal(res.status, 403, JSON.stringify(res.json));
            assert.deepEqual(res.json.errors, expected);
        })
    );

    await test('existing 400 and 404 behavior is preserved', async () => {
        const missing = String(new mongoose.Types.ObjectId());
        await assert.rejects(loadClientForCoachMutation('bad', owner), { statusCode: 400 });
        await assert.rejects(loadClientForCoachMutation(missing, owner), { statusCode: 404 });
        await assert.rejects(clientService.addProgressNote(missing, { weight: 70 }, owner), { statusCode: 404 });
    });

    await test('owner is accepted with string and ObjectId trainer IDs', async () => {
        for (const trainerId of [owner, oid(owner)]) {
            const doc = await loadClientForCoachMutation(assigned, trainerId);
            assert.equal(doc.id, assigned);
            await clientService.addProgressNote(assigned, { weight: 71 }, trainerId);
        }
        const notes = table(User).get(assigned).progressNotes;
        assert.equal(notes.length, 2);
        assert.ok(notes.every((n) => String(n.recordedBy) === owner));
    });

    await test('owner client routes still succeed', async () => {
        const progress = await request('POST', `/clients/${assigned}/progress`, owner, { weight: 72 });
        assert.equal(progress.status, 200, JSON.stringify(progress.json));
        assert.equal(progress.json.data.progressNotes.length, 3);

        const update = await request('PUT', `/clients/${assigned}`, owner, { firstName: 'Owner' });
        assert.equal(update.status, 200, JSON.stringify(update.json));
        assert.equal(update.json.data.firstName, 'Owner');

        const plan = await request('PUT', `/clients/${assigned}/plan`, owner, { currentWeight: 73 });
        assert.equal(plan.status, 200, JSON.stringify(plan.json));
        assert.equal(plan.json.data.currentWeight, 73);

        const reactivate = await request('POST', `/clients/${assigned}/reactivate`, owner);
        assert.equal(reactivate.status, 200, JSON.stringify(reactivate.json));

        for (const path of ['subscription', 'subscription/history']) {
            const res = await request('GET', `/clients/${assigned}/${path}`, owner);
            assert.equal(res.status, 200, JSON.stringify(res.json));
        }
    });

    await test('owner passes the ownership check on remaining services', async () => {
        for (const [name, call] of Object.entries(services)) {
            const clientId = addUser('client', { trainer: owner });
            const readsBefore = otherModelReads;
            const writesBefore = writeCount;
            const err = await call(clientId, owner).then(() => null, (e) => e);
            assert.ok(!err || !isForbidden(err), `${name} rejected the owner`);
            if (name.startsWith('loadClientForCoachMutation') || name === 'reactivateClient') {
                assert.equal(err, null, `${name}: ${err?.message}`);
            } else if (name === 'createUploadIntent') {
                assert.equal(err?.statusCode, 400, `${name}: ${err?.message}`);
            } else {
                assert.ok(
                    otherModelReads > readsBefore || writeCount > writesBefore,
                    `${name} did not continue past the ownership check: ${err?.message}`
                );
            }
        }
        const err = await clientSubscriptionService
            .updateSubscription({ trainerId: owner, clientId: assigned, packageDuration: '1_month' })
            .then(() => null, (e) => e);
        assert.ok(err && !isForbidden(err), 'updateSubscription rejected the owner');
    });

    assert.equal(mongoose.connection.readyState, 0);
} finally {
    server.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
