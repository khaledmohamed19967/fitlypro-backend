/**
 * Client Assessment draft create / update / delete checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-draft.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientAssessment from '../src/modules/client-assessments/client-assessment.model.js';
import { emptyClientAssessmentAnswers } from '../src/modules/client-assessments/client-assessment.constants.js';

const store = new Map();

const table = (Model) => {
    if (!store.has(Model.modelName)) store.set(Model.modelName, new Map());
    return store.get(Model.modelName);
};

const plain = (doc) => doc.toObject({ virtuals: false, depopulate: true });

const clone = (value) => JSON.parse(JSON.stringify(value));

const put = (Model, data) => {
    const doc = data instanceof mongoose.Document ? data : new Model(data);
    const raw = plain(doc);
    raw.createdAt ??= new Date();
    raw.updatedAt ??= raw.createdAt;
    table(Model).set(String(raw._id), raw);
    return String(raw._id);
};

const matches = (row, filter) =>
    Object.entries(filter).every(([key, expected]) => {
        if (key === '$or' && Array.isArray(expected)) {
            return expected.some((clause) => matches(row, clause));
        }
        const actual = row[key];
        if (expected && typeof expected === 'object' && '$in' in expected) {
            return expected.$in.some((item) => String(item) === String(actual));
        }
        if (expected && typeof expected === 'object' && '$exists' in expected) {
            const exists =
                Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined;
            return expected.$exists ? exists : !exists;
        }
        if (expected === null) return actual == null;
        if (typeof expected === 'object' && !(expected instanceof mongoose.Types.ObjectId)) {
            throw new Error(`Unsupported in-memory filter on ${key}`);
        }
        return actual != null && String(actual) === String(expected);
    });

const applySet = (row, set = {}) => {
    const next = clone(row);
    for (const [path, value] of Object.entries(set)) {
        if (!path.includes('.')) {
            next[path] = value;
            continue;
        }
        const [parent, child] = path.split('.');
        next[parent] = { ...(next[parent] ?? {}), [child]: value };
    }
    next.updatedAt = new Date();
    return next;
};

mongoose.Query.prototype.exec = async function exec() {
    const Model = this.model;
    const filter = this.cast(Model);
    const rows = [...table(Model).values()].filter((row) => matches(row, filter));
    const options = this.getOptions();

    if (this.op === 'countDocuments') return rows.length;

    if (this.op === 'findOneAndUpdate') {
        const row = rows[0];
        if (!row) return null;
        const next = applySet(row, this.getUpdate()?.$set);
        table(Model).set(String(row._id), next);
        return options.lean ? { ...next } : Model.hydrate({ ...next });
    }

    if (this.op === 'findOneAndDelete') {
        const row = rows[0];
        if (!row) return null;
        table(Model).delete(String(row._id));
        return options.lean ? { ...row } : Model.hydrate({ ...row });
    }

    if (this.op !== 'find' && this.op !== 'findOne') {
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }

    if (options.sort) {
        const [[field, dir]] = Object.entries(options.sort);
        rows.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
    }

    const docs = rows.map((row) => (options.lean ? { ...row } : Model.hydrate({ ...row })));
    return this.op === 'findOne' ? docs[0] ?? null : docs;
};

mongoose.Model.prototype.save = async function save() {
    await this.validate();
    put(this.constructor, this);
    return this;
};
mongoose.Model.prototype.$save = mongoose.Model.prototype.save;

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `assessment-draft${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const admin = addUser('admin');
const clientUser = addUser('client', { trainer: null });
const assigned = addUser('client', { trainer: owner });
const otherClient = addUser('client', { trainer: owner });
const deactivated = addUser('client', { trainer: owner, isActive: false });

const completedId = put(ClientAssessment, {
    clientId: assigned,
    trainerId: owner,
    status: 'completed',
    answers: {
        ...emptyClientAssessmentAnswers(),
        goals: ['weight_loss_fat_reduction'],
        sleep: 'fair',
    },
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
});
const otherClientDraftId = put(ClientAssessment, {
    clientId: otherClient,
    trainerId: owner,
    status: 'draft',
    answers: emptyClientAssessmentAnswers(),
});
const deactivatedDraftId = put(ClientAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'poor' },
});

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

let createKeySeq = 0;
const send = async (method, path, userId, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (userId) {
        headers.Authorization = `Bearer ${jwt.sign({ id: userId }, config.jwt.secret, {
            expiresIn: '5m',
        })}`;
    }
    const res = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
};

const request = async (method, path, userId, body) => {
    let payload = body;
    const isCreate = method === 'POST' && /\/clients\/[^/]+\/assessments$/.test(path);
    if (isCreate && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        payload = {
            idempotencyKey:
                payload.idempotencyKey ?? `draft-create-${++createKeySeq}-${Date.now()}`,
            ...payload,
        };
    }
    const needsRevision =
        payload &&
        typeof payload === 'object' &&
        payload.revision == null &&
        (method === 'PATCH' || (method === 'POST' && path.endsWith('/complete')));
    if (needsRevision && userId) {
        const assessmentPath = path.replace(/\/complete$/, '');
        const current = await send('GET', assessmentPath, userId);
        payload = {
            revision: current.json?.data?.assessment?.revision ?? 1,
            ...payload,
        };
    }
    return send(method, path, userId, payload);
};

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

let emptyDraftId;
let partialDraftId;

try {
    await test('create draft with no answers', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.clientId, assigned);
        assert.equal(res.json.data.assessment.trainerId, owner);
        assert.equal(res.json.data.assessment.completedAt, null);
        assert.equal(res.json.data.assessment.correctsAssessmentId, null);
        assert.deepEqual(res.json.data.assessment.answers.goals, []);
        assert.deepEqual(res.json.data.assessment.answers.symptoms, []);
        assert.equal(res.json.data.assessment.answers.symptomsOther, '');
        assert.equal(res.json.data.assessment.answers.medications, null);
        assert.equal(res.json.data.assessment.answers.medicationsDetails, '');
        assert.deepEqual(res.json.data.assessment.answers.supplements, []);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, '');
        emptyDraftId = res.json.data.assessment.id;
    });

    await test('create draft with partial answers', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                goals: ['body_recomposition_tone'],
                sleep: 'poor',
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.goals, ['body_recomposition_tone']);
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
        assert.equal(res.json.data.assessment.answers.hydration, null);
        partialDraftId = res.json.data.assessment.id;
    });

    await test('multiple drafts are allowed for one client', async () => {
        const res = await request('GET', `/clients/${assigned}/assessments`, owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const drafts = res.json.data.assessments.filter((item) => item.status === 'draft');
        assert.ok(drafts.length >= 2);
        assert.ok(drafts.some((item) => item.id === emptyDraftId));
        assert.ok(drafts.some((item) => item.id === partialDraftId));
    });

    await test('update one answer preserves other stored answers', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            owner,
            { answers: { hydration: 'moderate' } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.hydration, 'moderate');
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
        assert.deepEqual(res.json.data.assessment.answers.goals, ['body_recomposition_tone']);
    });

    await test('update multiple answer fields', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            owner,
            {
                answers: {
                    mealFrequency: 'three_structured_meals',
                    breakfast: 'high_protein',
                    eatingBehaviors: ['sugar_carb_cravings'],
                },
            }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.mealFrequency, 'three_structured_meals');
        assert.equal(res.json.data.assessment.answers.breakfast, 'high_protein');
        assert.deepEqual(res.json.data.assessment.answers.eatingBehaviors, [
            'sugar_carb_cravings',
        ]);
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
    });

    await test('reject invalid option values', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { sleep: 'excellent' },
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('reject duplicate multi-select values', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            owner,
            { answers: { goals: ['body_recomposition_tone', 'body_recomposition_tone'] } }
        );
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('reject none combined with other conditions or allergies', async () => {
        const conditions = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            owner,
            { answers: { conditions: ['none_healthy_baseline', 'pcos'] } }
        );
        assert.equal(conditions.status, 400, JSON.stringify(conditions.json));

        const allergies = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            owner,
            { answers: { allergies: ['none', 'gluten_wheat'] } }
        );
        assert.equal(allergies.status, 400, JSON.stringify(allergies.json));
    });

    await test('reject unknown and protected fields', async () => {
        const unknown = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { sleep: 'fair' },
            notes: 'nope',
        });
        assert.equal(unknown.status, 400, JSON.stringify(unknown.json));

        const protectedField = await request(
            'POST',
            `/clients/${assigned}/assessments`,
            owner,
            { status: 'completed', clientId: assigned }
        );
        assert.equal(protectedField.status, 400, JSON.stringify(protectedField.json));
    });

    await test('update completed assessment returns 409', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${completedId}`,
            owner,
            { answers: { sleep: 'optimal' } }
        );
        assert.equal(res.status, 409, JSON.stringify(res.json));
    });

    await test('delete draft succeeds', async () => {
        const res = await request(
            'DELETE',
            `/clients/${assigned}/assessments/${emptyDraftId}`,
            owner
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.deleted, true);
        assert.equal(res.json.data.id, emptyDraftId);

        const missing = await request(
            'GET',
            `/clients/${assigned}/assessments/${emptyDraftId}`,
            owner
        );
        assert.equal(missing.status, 404, JSON.stringify(missing.json));
    });

    await test('delete completed assessment returns 409', async () => {
        const res = await request(
            'DELETE',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(res.status, 409, JSON.stringify(res.json));
    });

    await test('other trainer and unauthorized roles are denied', async () => {
        const otherCreate = await request(
            'POST',
            `/clients/${assigned}/assessments`,
            other,
            {}
        );
        assert.equal(otherCreate.status, 403, JSON.stringify(otherCreate.json));

        const adminUpdate = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            admin,
            { answers: { sleep: 'fair' } }
        );
        assert.equal(adminUpdate.status, 403, JSON.stringify(adminUpdate.json));

        const clientDelete = await request(
            'DELETE',
            `/clients/${assigned}/assessments/${partialDraftId}`,
            clientUser
        );
        assert.equal(clientDelete.status, 403, JSON.stringify(clientDelete.json));
    });

    await test('deactivated client writes are blocked', async () => {
        const create = await request('POST', `/clients/${deactivated}/assessments`, owner, {});
        assert.equal(create.status, 403, JSON.stringify(create.json));
        assert.equal(create.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const update = await request(
            'PATCH',
            `/clients/${deactivated}/assessments/${deactivatedDraftId}`,
            owner,
            { answers: { sleep: 'fair' } }
        );
        assert.equal(update.status, 403, JSON.stringify(update.json));
        assert.equal(update.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const remove = await request(
            'DELETE',
            `/clients/${deactivated}/assessments/${deactivatedDraftId}`,
            owner
        );
        assert.equal(remove.status, 403, JSON.stringify(remove.json));
        assert.equal(remove.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const read = await request('GET', `/clients/${deactivated}/assessments`, owner);
        assert.equal(read.status, 200, JSON.stringify(read.json));
    });

    await test('cross-client assessment IDs cannot be updated or deleted', async () => {
        const update = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${otherClientDraftId}`,
            owner,
            { answers: { sleep: 'fair' } }
        );
        assert.equal(update.status, 404, JSON.stringify(update.json));

        const remove = await request(
            'DELETE',
            `/clients/${assigned}/assessments/${otherClientDraftId}`,
            owner
        );
        assert.equal(remove.status, 404, JSON.stringify(remove.json));

        const stillThere = await request(
            'GET',
            `/clients/${otherClient}/assessments/${otherClientDraftId}`,
            owner
        );
        assert.equal(stillThere.status, 200, JSON.stringify(stillThere.json));
    });
} finally {
    await new Promise((resolve) => server.close(resolve));
}

if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    process.exitCode = 1;
} else {
    console.log(`\n${passed} passed`);
}
