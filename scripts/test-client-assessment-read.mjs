/**
 * Client Assessment model validation and read API checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-read.mjs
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
import { mapClientAssessmentToPublic } from '../src/modules/client-assessments/client-assessment.mapper.js';
import clientAssessmentService from '../src/modules/client-assessments/client-assessment.service.js';

const store = new Map();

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
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }

    if (options.sort) {
        const [[field, dir]] = Object.entries(options.sort);
        rows.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
    }

    const docs = rows.map((row) => (options.lean ? { ...row } : Model.hydrate({ ...row })));
    return this.op === 'findOne' ? docs[0] ?? null : docs;
};

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `assessment${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const sampleAnswers = () => ({
    ...emptyClientAssessmentAnswers(),
    goals: ['weight_loss_fat_reduction'],
    sleep: 'fair',
    conditions: ['pcos'],
    allergies: ['none'],
});

const owner = addUser('trainer');
const other = addUser('trainer');
const admin = addUser('admin');
const clientUser = addUser('client', { trainer: null });
const assigned = addUser('client', { trainer: owner });
const otherClient = addUser('client', { trainer: owner });
const deactivated = addUser('client', { trainer: owner, isActive: false });

const olderId = put(ClientAssessment, {
    clientId: assigned,
    trainerId: owner,
    status: 'completed',
    answers: sampleAnswers(),
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
    createdAt: new Date('2026-12-12T10:15:00.000Z'),
    updatedAt: new Date('2026-12-12T11:05:00.000Z'),
});
const newerId = put(ClientAssessment, {
    clientId: assigned,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), goals: ['body_recomposition_tone'] },
    createdAt: new Date('2026-12-28T09:00:00.000Z'),
    updatedAt: new Date('2026-12-29T16:30:00.000Z'),
});
const isolatedId = put(ClientAssessment, {
    clientId: otherClient,
    trainerId: owner,
    status: 'draft',
    answers: emptyClientAssessmentAnswers(),
    updatedAt: new Date('2026-12-30T08:00:00.000Z'),
});
const deactivatedAssessmentId = put(ClientAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'completed',
    answers: sampleAnswers(),
    completedAt: new Date('2026-12-10T09:00:00.000Z'),
    updatedAt: new Date('2026-12-10T09:00:00.000Z'),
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

const request = async (method, path, userId) => {
    const headers = { 'Content-Type': 'application/json' };
    if (userId) {
        headers.Authorization = `Bearer ${jwt.sign({ id: userId }, config.jwt.secret, {
            expiresIn: '5m',
        })}`;
    }
    const res = await fetch(`${apiBase}${path}`, { method, headers });
    return { status: res.status, json: await res.json() };
};

await test('model accepts a valid draft with frontend answer values', async () => {
    const doc = new ClientAssessment({
        clientId: assigned,
        trainerId: owner,
        status: 'draft',
        answers: sampleAnswers(),
    });
    await doc.validate();
    assert.equal(doc.status, 'draft');
    assert.equal(doc.answers.goals[0], 'weight_loss_fat_reduction');
});

await test('model rejects missing required ids and invalid status', async () => {
    await assert.rejects(
        new ClientAssessment({ trainerId: owner, status: 'draft' }).validate()
    );
    await assert.rejects(
        new ClientAssessment({ clientId: assigned, status: 'draft' }).validate()
    );
    await assert.rejects(
        new ClientAssessment({
            clientId: assigned,
            trainerId: owner,
            status: 'archived',
        }).validate()
    );
});

await test('model rejects unknown answer values and exclusive none combinations', async () => {
    await assert.rejects(
        new ClientAssessment({
            clientId: assigned,
            trainerId: owner,
            answers: { ...emptyClientAssessmentAnswers(), sleep: 'excellent' },
        }).validate()
    );
    await assert.rejects(
        new ClientAssessment({
            clientId: assigned,
            trainerId: owner,
            answers: {
                ...emptyClientAssessmentAnswers(),
                conditions: ['none_healthy_baseline', 'pcos'],
            },
        }).validate()
    );
    await assert.rejects(
        new ClientAssessment({
            clientId: assigned,
            trainerId: owner,
            answers: {
                ...emptyClientAssessmentAnswers(),
                allergies: ['none', 'gluten_wheat'],
            },
        }).validate()
    );
});

await test('model has no one-draft-per-client unique index', async () => {
    const indexes = ClientAssessment.schema.indexes();
    const uniqueDraft = indexes.find(
        ([keys, options]) => options?.unique && keys.clientId === 1 && keys.status === 1
    );
    assert.equal(uniqueDraft, undefined);
    assert.ok(
        indexes.some(
            ([keys, options]) =>
                options?.unique &&
                keys.trainerId === 1 &&
                keys.clientId === 1 &&
                keys.idempotencyKey === 1
        )
    );
    assert.ok(
        indexes.some(
            ([keys]) => keys.clientId === 1 && keys.updatedAt === -1
        )
    );
});

await test('mapper exposes id, ISO dates, and frontend answer keys', async () => {
    const mapped = mapClientAssessmentToPublic({
        _id: newerId,
        clientId: assigned,
        trainerId: owner,
        status: 'draft',
        answers: { goals: ['body_recomposition_tone'] },
        createdAt: new Date('2026-12-28T09:00:00.000Z'),
        updatedAt: new Date('2026-12-29T16:30:00.000Z'),
        completedAt: null,
        correctsAssessmentId: null,
    });
    assert.equal(mapped.id, newerId);
    assert.equal(mapped.createdAt, '2026-12-28T09:00:00.000Z');
    assert.equal(mapped.answers.sleep, null);
    assert.deepEqual(mapped.answers.symptoms, []);
    assert.equal(mapped.answers.symptomsOther, '');
    assert.equal(mapped.answers.medications, null);
    assert.equal(mapped.answers.medicationsDetails, '');
    assert.deepEqual(mapped.answers.supplements, []);
    assert.equal(mapped.answers.supplementsDetails, '');
    assert.equal(mapped._id, undefined);
    assert.equal(mapped.revision, 1);
});

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

try {
    await test('owning trainer lists assessments newest first with full answers', async () => {
        const res = await request('GET', `/clients/${assigned}/assessments`, owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.success, true);
        assert.equal(res.json.data.assessments.length, 2);
        assert.equal(res.json.data.assessments[0].id, newerId);
        assert.equal(res.json.data.assessments[1].id, olderId);
        assert.deepEqual(res.json.data.assessments[0].answers.goals, [
            'body_recomposition_tone',
        ]);
        assert.equal(res.json.data.assessments[1].answers.sleep, 'fair');
        assert.equal(
            res.json.data.assessments.some((item) => item.id === isolatedId),
            false
        );
    });

    await test('owning trainer reads one assessment for the requested client', async () => {
        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${olderId}`,
            owner
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.id, olderId);
        assert.equal(res.json.data.assessment.clientId, assigned);
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.equal(res.json.data.assessment.revision, 1);
    });

    await test('invalid client and assessment IDs return 400', async () => {
        const badClient = await request('GET', '/clients/not-an-id/assessments', owner);
        assert.equal(badClient.status, 400, JSON.stringify(badClient.json));

        const badAssessment = await request(
            'GET',
            `/clients/${assigned}/assessments/not-an-id`,
            owner
        );
        assert.equal(badAssessment.status, 400, JSON.stringify(badAssessment.json));
    });

    await test('assessment from another client returns 404', async () => {
        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${isolatedId}`,
            owner
        );
        assert.equal(res.status, 404, JSON.stringify(res.json));
        assert.equal(res.json.message, 'Assessment not found');
    });

    await test('unknown assessment ID returns 404', async () => {
        const missingId = new mongoose.Types.ObjectId().toString();
        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${missingId}`,
            owner
        );
        assert.equal(res.status, 404, JSON.stringify(res.json));
    });

    await test('other trainer is denied list and detail reads', async () => {
        const list = await request('GET', `/clients/${assigned}/assessments`, other);
        assert.equal(list.status, 403, JSON.stringify(list.json));
        assert.equal(list.json.message, 'You do not have access to this client');

        const detail = await request(
            'GET',
            `/clients/${assigned}/assessments/${newerId}`,
            other
        );
        assert.equal(detail.status, 403, JSON.stringify(detail.json));
    });

    await test('admin without ownership is denied', async () => {
        const list = await request('GET', `/clients/${assigned}/assessments`, admin);
        assert.equal(list.status, 403, JSON.stringify(list.json));
        assert.equal(list.json.message, 'You do not have access to this client');
    });

    await test('client role cannot read assessments', async () => {
        const res = await request('GET', `/clients/${assigned}/assessments`, clientUser);
        assert.equal(res.status, 403, JSON.stringify(res.json));
    });

    await test('deactivated client historical reads remain available to the owner', async () => {
        const list = await request('GET', `/clients/${deactivated}/assessments`, owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        assert.equal(list.json.data.assessments.length, 1);
        assert.equal(list.json.data.assessments[0].id, deactivatedAssessmentId);

        const detail = await request(
            'GET',
            `/clients/${deactivated}/assessments/${deactivatedAssessmentId}`,
            owner
        );
        assert.equal(detail.status, 200, JSON.stringify(detail.json));
        assert.equal(detail.json.data.assessment.id, deactivatedAssessmentId);
    });

    await test('assessment reads are not exposed on /me or Super Admin routes', async () => {
        const me = await request('GET', `/me/assessments`, clientUser);
        assert.equal(me.status, 404, JSON.stringify(me.json));

        const adminRoute = await request(
            'GET',
            `/super-admin/trainers/${owner}/clients/${assigned}/assessments`,
            admin
        );
        assert.equal(adminRoute.status, 404, JSON.stringify(adminRoute.json));
    });

    await test('service list stays scoped to the requested clientId', async () => {
        const rows = await clientAssessmentService.listClientAssessments(assigned, owner);
        assert.deepEqual(
            rows.map((row) => row.id),
            [newerId, olderId]
        );
        assert.equal(
            rows.every((row) => row.clientId === assigned),
            true
        );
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
