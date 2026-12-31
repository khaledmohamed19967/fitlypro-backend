/**
 * Client Assessment complete / correction workflow checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-complete.mjs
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
        email: `assessment-complete${seq}@example.com`,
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

const otherClientDraftId = put(ClientAssessment, {
    clientId: otherClient,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'poor' },
});
const otherClientCompletedId = put(ClientAssessment, {
    clientId: otherClient,
    trainerId: owner,
    status: 'completed',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'fair' },
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
});
const deactivatedDraftId = put(ClientAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'poor' },
});
const deactivatedCompletedId = put(ClientAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'completed',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'fair' },
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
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
                payload.idempotencyKey ?? `complete-create-${++createKeySeq}-${Date.now()}`,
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

let mergeDraftId;
let completedId;
let concurrentDraftId;
let correctionDraftId;

try {
    await test('successful completion with partial answers', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                goals: ['weight_loss_fat_reduction'],
                sleep: 'poor',
            },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        mergeDraftId = created.json.data.assessment.id;

        const before = Date.now();
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${mergeDraftId}/complete`,
            owner,
            { answers: { hydration: 'moderate', followUp: 'one_week' } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.equal(res.json.data.assessment.answers.hydration, 'moderate');
        assert.equal(res.json.data.assessment.answers.followUp, 'one_week');
        assert.ok(res.json.data.assessment.completedAt);
        assert.ok(Date.parse(res.json.data.assessment.completedAt) >= before - 1000);
        completedId = res.json.data.assessment.id;
    });

    await test('final answers are merged without losing previously saved answers', async () => {
        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${mergeDraftId}`,
            owner
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.goals, [
            'weight_loss_fat_reduction',
        ]);
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
        assert.equal(res.json.data.assessment.answers.hydration, 'moderate');
        assert.equal(res.json.data.assessment.answers.followUp, 'one_week');
    });

    await test('completedAt is set by the server', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { sleep: 'fair' },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const draftId = created.json.data.assessment.id;

        const before = Date.now();
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            {}
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.equal(res.json.data.assessment.answers.sleep, 'fair');
        const completedAt = Date.parse(res.json.data.assessment.completedAt);
        assert.ok(Number.isFinite(completedAt));
        assert.ok(completedAt >= before - 1000);
        assert.ok(completedAt <= Date.now() + 1000);
    });

    await test('completing twice returns 409', async () => {
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/complete`,
            owner,
            {}
        );
        assert.equal(res.status, 409, JSON.stringify(res.json));
        assert.equal(res.json.errors?.[0]?.code, 'NOT_A_DRAFT');
    });

    await test('concurrent completion attempts allow only one successful request', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { sleep: 'optimal' },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        concurrentDraftId = created.json.data.assessment.id;

        const [first, second] = await Promise.all([
            request(
                'POST',
                `/clients/${assigned}/assessments/${concurrentDraftId}/complete`,
                owner,
                { answers: { hydration: 'excellent' } }
            ),
            request(
                'POST',
                `/clients/${assigned}/assessments/${concurrentDraftId}/complete`,
                owner,
                { answers: { hydration: 'inadequate' } }
            ),
        ]);

        const statuses = [first.status, second.status].sort();
        assert.deepEqual(statuses, [200, 409], JSON.stringify({ first, second }));

        const winner = first.status === 200 ? first : second;
        const stored = await request(
            'GET',
            `/clients/${assigned}/assessments/${concurrentDraftId}`,
            owner
        );
        assert.equal(stored.status, 200, JSON.stringify(stored.json));
        assert.equal(stored.json.data.assessment.status, 'completed');
        assert.equal(
            stored.json.data.assessment.completedAt,
            winner.json.data.assessment.completedAt
        );
        assert.equal(
            stored.json.data.assessment.answers.hydration,
            winner.json.data.assessment.answers.hydration
        );
    });

    await test('PATCH and DELETE against completed assessments still return 409', async () => {
        const patch = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${completedId}`,
            owner,
            { answers: { sleep: 'optimal' } }
        );
        assert.equal(patch.status, 409, JSON.stringify(patch.json));

        const remove = await request(
            'DELETE',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(remove.status, 409, JSON.stringify(remove.json));
    });

    await test('completion rejects invalid input and protected fields', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const draftId = created.json.data.assessment.id;

        const invalid = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            { answers: { sleep: 'excellent' } }
        );
        assert.equal(invalid.status, 400, JSON.stringify(invalid.json));

        const protectedField = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            {
                answers: { sleep: 'fair' },
                status: 'completed',
                completedAt: '2026-01-01T00:00:00.000Z',
                clientId: assigned,
                trainerId: owner,
                correctsAssessmentId: completedId,
            }
        );
        assert.equal(protectedField.status, 400, JSON.stringify(protectedField.json));

        const stillDraft = await request(
            'GET',
            `/clients/${assigned}/assessments/${draftId}`,
            owner
        );
        assert.equal(stillDraft.status, 200, JSON.stringify(stillDraft.json));
        assert.equal(stillDraft.json.data.assessment.status, 'draft');
        assert.equal(stillDraft.json.data.assessment.completedAt, null);
    });

    await test('correction from a completed assessment creates a new linked draft', async () => {
        const original = await request(
            'GET',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(original.status, 200, JSON.stringify(original.json));

        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {}
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.correctsAssessmentId, completedId);
        assert.equal(res.json.data.assessment.completedAt, null);
        assert.notEqual(res.json.data.assessment.id, completedId);
        assert.deepEqual(res.json.data.assessment.answers.goals, []);
        assert.equal(res.json.data.assessment.answers.sleep, null);
        correctionDraftId = res.json.data.assessment.id;
    });

    await test('original assessment remains unchanged after correction', async () => {
        const original = await request(
            'GET',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(original.status, 200, JSON.stringify(original.json));
        assert.equal(original.json.data.assessment.status, 'completed');
        assert.equal(original.json.data.assessment.correctsAssessmentId, null);
        assert.deepEqual(original.json.data.assessment.answers.goals, [
            'weight_loss_fat_reduction',
        ]);
        assert.equal(original.json.data.assessment.answers.sleep, 'poor');
        assert.equal(original.json.data.assessment.answers.hydration, 'moderate');
        assert.equal(original.json.data.assessment.answers.followUp, 'one_week');
    });

    await test('correction from a draft returns 409', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(created.status, 201, JSON.stringify(created.json));

        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${created.json.data.assessment.id}/corrections`,
            owner,
            {}
        );
        assert.equal(res.status, 409, JSON.stringify(res.json));
        assert.equal(res.json.errors?.[0]?.code, 'NOT_COMPLETED');
    });

    await test('optional partial answers are persisted on a correction draft', async () => {
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {
                answers: {
                    sleep: 'optimal',
                    goals: ['body_recomposition_tone'],
                },
            }
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.correctsAssessmentId, completedId);
        assert.equal(res.json.data.assessment.answers.sleep, 'optimal');
        assert.deepEqual(res.json.data.assessment.answers.goals, [
            'body_recomposition_tone',
        ]);
        assert.equal(res.json.data.assessment.answers.hydration, null);
    });

    await test('multiple corrections are supported', async () => {
        const list = await request('GET', `/clients/${assigned}/assessments`, owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        const corrections = list.json.data.assessments.filter(
            (item) => item.correctsAssessmentId === completedId
        );
        assert.ok(corrections.length >= 2);
        assert.ok(corrections.every((item) => item.status === 'draft'));
        assert.ok(corrections.some((item) => item.id === correctionDraftId));
    });

    await test('correction rejects invalid input and protected fields', async () => {
        const invalid = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            { answers: { sleep: 'excellent' } }
        );
        assert.equal(invalid.status, 400, JSON.stringify(invalid.json));

        const protectedField = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {
                answers: { sleep: 'fair' },
                status: 'completed',
                completedAt: '2026-01-01T00:00:00.000Z',
                clientId: assigned,
                trainerId: owner,
                correctsAssessmentId: completedId,
            }
        );
        assert.equal(protectedField.status, 400, JSON.stringify(protectedField.json));
    });

    await test('owning trainer can complete and create corrections', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { sleep: 'fair' },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));

        const complete = await request(
            'POST',
            `/clients/${assigned}/assessments/${created.json.data.assessment.id}/complete`,
            owner,
            {}
        );
        assert.equal(complete.status, 200, JSON.stringify(complete.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${complete.json.data.assessment.id}/corrections`,
            owner,
            {}
        );
        assert.equal(correction.status, 201, JSON.stringify(correction.json));
    });

    await test('non-owning trainer is denied', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const draftId = created.json.data.assessment.id;

        const complete = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            other,
            {}
        );
        assert.equal(complete.status, 403, JSON.stringify(complete.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            other,
            {}
        );
        assert.equal(correction.status, 403, JSON.stringify(correction.json));
    });

    await test('admin without ownership is denied', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const draftId = created.json.data.assessment.id;

        const complete = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            admin,
            {}
        );
        assert.equal(complete.status, 403, JSON.stringify(complete.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            admin,
            {}
        );
        assert.equal(correction.status, 403, JSON.stringify(correction.json));

        const clientComplete = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            clientUser,
            {}
        );
        assert.equal(clientComplete.status, 403, JSON.stringify(clientComplete.json));
    });

    await test('deactivated client cannot complete or create corrections', async () => {
        const complete = await request(
            'POST',
            `/clients/${deactivated}/assessments/${deactivatedDraftId}/complete`,
            owner,
            {}
        );
        assert.equal(complete.status, 403, JSON.stringify(complete.json));
        assert.equal(complete.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const correction = await request(
            'POST',
            `/clients/${deactivated}/assessments/${deactivatedCompletedId}/corrections`,
            owner,
            {}
        );
        assert.equal(correction.status, 403, JSON.stringify(correction.json));
        assert.equal(correction.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const read = await request(
            'GET',
            `/clients/${deactivated}/assessments/${deactivatedCompletedId}`,
            owner
        );
        assert.equal(read.status, 200, JSON.stringify(read.json));
        assert.equal(read.json.data.assessment.status, 'completed');
    });

    await test('cross-client assessment IDs cannot be accessed or modified', async () => {
        const complete = await request(
            'POST',
            `/clients/${assigned}/assessments/${otherClientDraftId}/complete`,
            owner,
            {}
        );
        assert.equal(complete.status, 404, JSON.stringify(complete.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${otherClientCompletedId}/corrections`,
            owner,
            {}
        );
        assert.equal(correction.status, 404, JSON.stringify(correction.json));

        const otherDraft = await request(
            'GET',
            `/clients/${otherClient}/assessments/${otherClientDraftId}`,
            owner
        );
        assert.equal(otherDraft.status, 200, JSON.stringify(otherDraft.json));
        assert.equal(otherDraft.json.data.assessment.status, 'draft');

        const otherCompleted = await request(
            'GET',
            `/clients/${otherClient}/assessments/${otherClientCompletedId}`,
            owner
        );
        assert.equal(otherCompleted.status, 200, JSON.stringify(otherCompleted.json));
        assert.equal(otherCompleted.json.data.assessment.status, 'completed');
        assert.equal(otherCompleted.json.data.assessment.correctsAssessmentId, null);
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
