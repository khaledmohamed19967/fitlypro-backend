/**
 * Training Assessment create idempotency and optimistic concurrency checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-training-assessment-concurrency.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import TrainingAssessment from '../src/modules/training-assessments/training-assessment.model.js';
import { emptyTrainingAssessmentAnswers } from '../src/modules/training-assessments/training-assessment.constants.js';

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
        const parts = path.split('.');
        let cursor = next;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const part = parts[i];
            cursor[part] = { ...(cursor[part] ?? {}) };
            cursor = cursor[part];
        }
        cursor[parts[parts.length - 1]] = value;
    }
    next.updatedAt = new Date();
    return next;
};

mongoose.Query.prototype.exec = async function exec() {
    const Model = this.model;
    const filter = this.cast(Model);
    const rows = [...table(Model).values()].filter((row) => matches(row, filter));
    const options = this.getOptions();

    if (this.op === 'findOneAndUpdate') {
        const row = rows[0];
        if (!row) return null;
        const next = applySet(row, this.getUpdate()?.$set);
        table(Model).set(String(row._id), next);
        return options.lean ? { ...next } : Model.hydrate({ ...next });
    }

    if (this.op !== 'find' && this.op !== 'findOne') {
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }

    const docs = rows.map((row) => (options.lean ? { ...row } : Model.hydrate({ ...row })));
    return this.op === 'findOne' ? docs[0] ?? null : docs;
};

mongoose.Model.prototype.save = async function save() {
    await this.validate();
    if (this.constructor.modelName === 'TrainingAssessment' && this.idempotencyKey) {
        const duplicate = [...table(this.constructor).values()].find(
            (row) =>
                String(row.trainerId) === String(this.trainerId) &&
                String(row.clientId) === String(this.clientId) &&
                row.idempotencyKey === this.idempotencyKey &&
                String(row._id) !== String(this._id)
        );
        if (duplicate) {
            const error = new Error('Duplicate idempotency key');
            error.code = 11000;
            throw error;
        }
    }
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
        email: `training-concurrency${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const assigned = addUser('client', { trainer: owner });
const otherClient = addUser('client', { trainer: owner });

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

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

const pathFor = (clientId, assessmentId) =>
    assessmentId
        ? `/clients/${clientId}/training-assessments/${assessmentId}`
        : `/clients/${clientId}/training-assessments`;

try {
    await test('same idempotency key is scoped to trainer and client', async () => {
        const first = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'shared-looking-key',
        });
        const secondClient = await send('POST', pathFor(otherClient), owner, {
            idempotencyKey: 'shared-looking-key',
        });
        assert.equal(first.status, 201, JSON.stringify(first.json));
        assert.equal(secondClient.status, 201, JSON.stringify(secondClient.json));
        assert.notEqual(first.json.data.assessment.id, secondClient.json.data.assessment.id);
    });

    await test('concurrent creates with the same key resolve to one draft', async () => {
        const [first, second] = await Promise.all([
            send('POST', pathFor(assigned), owner, {
                idempotencyKey: 'training-concurrent-key',
            }),
            send('POST', pathFor(assigned), owner, {
                idempotencyKey: 'training-concurrent-key',
            }),
        ]);
        assert.equal(first.status, 201, JSON.stringify(first.json));
        assert.equal(second.status, 201, JSON.stringify(second.json));
        assert.equal(first.json.data.assessment.id, second.json.data.assessment.id);
    });

    await test('current revision PATCH succeeds and stale complete conflicts', async () => {
        const created = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-stale-complete',
            answers: {
                trainingBackground: { lastRegularTraining: 'never' },
                physicalAssessment: { balanceStability: 'poor' },
            },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const id = created.json.data.assessment.id;

        const updated = await send('PATCH', pathFor(assigned, id), owner, {
            revision: 1,
            answers: { trainerEvaluation: { keyStrengths: 'Consistent attendance' } },
        });
        assert.equal(updated.status, 200, JSON.stringify(updated.json));
        assert.equal(updated.json.data.assessment.revision, 2);

        const stale = await send('POST', `${pathFor(assigned, id)}/complete`, owner, {
            revision: 1,
        });
        assert.equal(stale.status, 409, JSON.stringify(stale.json));
        assert.equal(stale.json.errors?.[0]?.code, 'STALE_REVISION');

        const complete = await send('POST', `${pathFor(assigned, id)}/complete`, owner, {
            revision: 2,
        });
        assert.equal(complete.status, 200, JSON.stringify(complete.json));
        assert.equal(complete.json.data.assessment.revision, 3);
        assert.equal(complete.json.data.assessment.status, 'completed');
    });

    await test('list and detail responses include revision', async () => {
        const list = await send('GET', pathFor(assigned), owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        assert.ok(list.json.data.assessments.every((item) => Number.isInteger(item.revision)));

        const detail = await send(
            'GET',
            pathFor(assigned, list.json.data.assessments[0].id),
            owner
        );
        assert.equal(detail.status, 200, JSON.stringify(detail.json));
        assert.equal(typeof detail.json.data.assessment.revision, 'number');
        assert.deepEqual(
            Object.keys(detail.json.data.assessment.answers),
            Object.keys(emptyTrainingAssessmentAnswers())
        );
        assert.deepEqual(
            Object.keys(detail.json.data.assessment.answers.bodyComposition),
            Object.keys(emptyTrainingAssessmentAnswers().bodyComposition)
        );
        assert.equal(detail.json.data.assessment.answers.bodyComposition.heightCm, null);
        assert.equal(
            detail.json.data.assessment.answers.bodyComposition.measurementNotes,
            ''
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
