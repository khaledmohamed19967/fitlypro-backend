/**
 * Client Assessment create idempotency and optimistic concurrency checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-concurrency.mjs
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
    if (this.constructor.modelName === 'ClientAssessment' && this.idempotencyKey) {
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
        email: `assessment-concurrency${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const assigned = addUser('client', { trainer: owner });
const otherClient = addUser('client', { trainer: owner });
const otherTrainerClient = addUser('client', { trainer: other });

const historicalDraftId = new mongoose.Types.ObjectId().toString();
table(ClientAssessment).set(historicalDraftId, {
    _id: historicalDraftId,
    clientId: assigned,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'poor' },
    completedAt: null,
    correctsAssessmentId: null,
    createdAt: new Date('2026-12-01T09:00:00.000Z'),
    updatedAt: new Date('2026-12-01T09:00:00.000Z'),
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

const request = async (method, path, userId, body) => {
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

const assessmentCount = (clientId) =>
    [...table(ClientAssessment).values()].filter((row) => String(row.clientId) === String(clientId))
        .length;

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

try {
    await test('same idempotency key creates only one draft', async () => {
        const before = assessmentCount(assigned);
        const first = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'create-attempt-same-key',
            answers: { sleep: 'fair' },
        });
        const second = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'create-attempt-same-key',
            answers: { sleep: 'optimal' },
        });

        assert.equal(first.status, 201, JSON.stringify(first.json));
        assert.equal(second.status, 201, JSON.stringify(second.json));
        assert.equal(first.json.data.assessment.id, second.json.data.assessment.id);
        assert.equal(second.json.data.assessment.answers.sleep, 'fair');
        assert.equal(first.json.data.assessment.revision, 1);
        assert.equal(assessmentCount(assigned), before + 1);
    });

    await test('concurrent same-key requests create only one draft', async () => {
        const before = assessmentCount(assigned);
        const [first, second] = await Promise.all([
            request('POST', `/clients/${assigned}/assessments`, owner, {
                idempotencyKey: 'create-attempt-concurrent',
                answers: { sleep: 'fair' },
            }),
            request('POST', `/clients/${assigned}/assessments`, owner, {
                idempotencyKey: 'create-attempt-concurrent',
                answers: { sleep: 'optimal' },
            }),
        ]);

        assert.equal(first.status, 201, JSON.stringify(first.json));
        assert.equal(second.status, 201, JSON.stringify(second.json));
        assert.equal(first.json.data.assessment.id, second.json.data.assessment.id);
        assert.equal(assessmentCount(assigned), before + 1);
    });

    await test('different keys create separate drafts', async () => {
        const first = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'create-attempt-key-a',
        });
        const second = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'create-attempt-key-b',
        });

        assert.equal(first.status, 201, JSON.stringify(first.json));
        assert.equal(second.status, 201, JSON.stringify(second.json));
        assert.notEqual(first.json.data.assessment.id, second.json.data.assessment.id);
    });

    await test('idempotency is scoped to the authenticated trainer and client', async () => {
        const ownerCreate = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'shared-looking-key',
            answers: { sleep: 'fair' },
        });
        assert.equal(ownerCreate.status, 201, JSON.stringify(ownerCreate.json));

        const otherClientCreate = await request(
            'POST',
            `/clients/${otherClient}/assessments`,
            owner,
            {
                idempotencyKey: 'shared-looking-key',
                answers: { sleep: 'optimal' },
            }
        );
        assert.equal(otherClientCreate.status, 201, JSON.stringify(otherClientCreate.json));
        assert.notEqual(
            ownerCreate.json.data.assessment.id,
            otherClientCreate.json.data.assessment.id
        );

        const otherTrainerCreate = await request(
            'POST',
            `/clients/${otherTrainerClient}/assessments`,
            other,
            {
                idempotencyKey: 'shared-looking-key',
                answers: { sleep: 'poor' },
            }
        );
        assert.equal(otherTrainerCreate.status, 201, JSON.stringify(otherTrainerCreate.json));
        assert.notEqual(
            ownerCreate.json.data.assessment.id,
            otherTrainerCreate.json.data.assessment.id
        );

        const stolen = await request('POST', `/clients/${assigned}/assessments`, other, {
            idempotencyKey: 'shared-looking-key',
        });
        assert.equal(stolen.status, 403, JSON.stringify(stolen.json));
    });

    await test('stale PATCH returns 409 without modifying answers', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'stale-patch-key',
            answers: { sleep: 'fair' },
        });
        const draftId = created.json.data.assessment.id;

        const current = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { revision: 1, answers: { sleep: 'optimal' } }
        );
        assert.equal(current.status, 200, JSON.stringify(current.json));
        assert.equal(current.json.data.assessment.revision, 2);

        const stale = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { revision: 1, answers: { sleep: 'poor' } }
        );
        assert.equal(stale.status, 409, JSON.stringify(stale.json));
        assert.equal(stale.json.errors?.[0]?.code, 'STALE_REVISION');

        const detail = await request(
            'GET',
            `/clients/${assigned}/assessments/${draftId}`,
            owner
        );
        assert.equal(detail.json.data.assessment.answers.sleep, 'optimal');
        assert.equal(detail.json.data.assessment.revision, 2);
    });

    await test('current revision PATCH succeeds and increments revision', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'current-patch-key',
            answers: { sleep: 'fair' },
        });
        const draftId = created.json.data.assessment.id;
        assert.equal(created.json.data.assessment.revision, 1);

        const updated = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { revision: 1, answers: { hydration: 'moderate' } }
        );
        assert.equal(updated.status, 200, JSON.stringify(updated.json));
        assert.equal(updated.json.data.assessment.revision, 2);
        assert.equal(updated.json.data.assessment.answers.sleep, 'fair');
        assert.equal(updated.json.data.assessment.answers.hydration, 'moderate');
    });

    await test('historical drafts without revision accept expected revision 1', async () => {
        const updated = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${historicalDraftId}`,
            owner,
            { revision: 1, answers: { sleep: 'fair' } }
        );
        assert.equal(updated.status, 200, JSON.stringify(updated.json));
        assert.equal(updated.json.data.assessment.revision, 2);
        assert.equal(updated.json.data.assessment.answers.sleep, 'fair');
    });

    await test('stale completion returns 409', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'stale-complete-key',
            answers: { sleep: 'fair' },
        });
        const draftId = created.json.data.assessment.id;

        const saved = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { revision: 1, answers: { sleep: 'optimal' } }
        );
        assert.equal(saved.status, 200, JSON.stringify(saved.json));

        const stale = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(stale.status, 409, JSON.stringify(stale.json));
        assert.equal(stale.json.errors?.[0]?.code, 'STALE_REVISION');

        const detail = await request(
            'GET',
            `/clients/${assigned}/assessments/${draftId}`,
            owner
        );
        assert.equal(detail.json.data.assessment.status, 'draft');
        assert.equal(detail.json.data.assessment.revision, 2);
        assert.equal(detail.json.data.assessment.answers.sleep, 'optimal');
    });

    await test('current revision completion succeeds', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'current-complete-key',
            answers: { sleep: 'fair' },
        });
        const draftId = created.json.data.assessment.id;

        const completed = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            { revision: 1, answers: { followUp: 'one_week' } }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        assert.equal(completed.json.data.assessment.status, 'completed');
        assert.equal(completed.json.data.assessment.revision, 2);
        assert.equal(completed.json.data.assessment.answers.followUp, 'one_week');
    });

    await test('completed records remain immutable', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'immutable-complete-key',
            answers: { sleep: 'fair' },
        });
        const draftId = created.json.data.assessment.id;
        const completed = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));

        const patch = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { revision: 2, answers: { sleep: 'poor' } }
        );
        assert.equal(patch.status, 409, JSON.stringify(patch.json));
        assert.equal(patch.json.errors?.[0]?.code, 'NOT_A_DRAFT');

        const completeAgain = await request(
            'POST',
            `/clients/${assigned}/assessments/${draftId}/complete`,
            owner,
            { revision: 2 }
        );
        assert.equal(completeAgain.status, 409, JSON.stringify(completeAgain.json));
        assert.equal(completeAgain.json.errors?.[0]?.code, 'NOT_A_DRAFT');
    });

    await test('correction lifecycle remains unchanged', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            idempotencyKey: 'correction-source-key',
            answers: { sleep: 'fair' },
        });
        const completed = await request(
            'POST',
            `/clients/${assigned}/assessments/${created.json.data.assessment.id}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${completed.json.data.assessment.id}/corrections`,
            owner,
            { answers: { sleep: 'optimal' } }
        );
        assert.equal(correction.status, 201, JSON.stringify(correction.json));
        assert.equal(correction.json.data.assessment.status, 'draft');
        assert.equal(correction.json.data.assessment.revision, 1);
        assert.equal(
            correction.json.data.assessment.correctsAssessmentId,
            completed.json.data.assessment.id
        );

        const original = await request(
            'GET',
            `/clients/${assigned}/assessments/${completed.json.data.assessment.id}`,
            owner
        );
        assert.equal(original.json.data.assessment.status, 'completed');
        assert.equal(original.json.data.assessment.answers.sleep, 'fair');
        assert.equal(original.json.data.assessment.revision, 2);
    });

    await test('list and detail responses include revision', async () => {
        const list = await request('GET', `/clients/${assigned}/assessments`, owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        assert.ok(list.json.data.assessments.every((item) => Number.isInteger(item.revision)));
    });
} finally {
    server.close();
}

if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    process.exit(1);
}

console.log(`\n${passed} passed`);
