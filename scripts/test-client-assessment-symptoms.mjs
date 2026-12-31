/**
 * Client Assessment symptoms contract checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-symptoms.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientAssessment from '../src/modules/client-assessments/client-assessment.model.js';
import {
    CLIENT_ASSESSMENT_CURRENT_SYMPTOMS,
    CLIENT_ASSESSMENT_LEGACY_SYMPTOMS,
    CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH,
    emptyClientAssessmentAnswers,
} from '../src/modules/client-assessments/client-assessment.constants.js';
import { mapClientAssessmentToPublic } from '../src/modules/client-assessments/client-assessment.mapper.js';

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

const putRaw = (Model, data) => {
    const raw = clone(data);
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
        email: `assessment-symptoms${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const assigned = addUser('client', { trainer: owner });

const currentSymptomsWithoutNone = CLIENT_ASSESSMENT_CURRENT_SYMPTOMS.filter(
    (value) => value !== 'none'
);
const maxSymptomsOther = 'a'.repeat(CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH);
const tooLongSymptomsOther = 'a'.repeat(CLIENT_ASSESSMENT_SYMPTOMS_OTHER_MAX_LENGTH + 1);

const legacyAnswers = { ...emptyClientAssessmentAnswers() };
delete legacyAnswers.symptomsOther;
legacyAnswers.symptoms = ['chronic_low_energy', 'brain_fog_poor_clarity'];
legacyAnswers.sleep = 'fair';

const legacyId = putRaw(ClientAssessment, {
    _id: new mongoose.Types.ObjectId(),
    clientId: assigned,
    trainerId: owner,
    status: 'draft',
    answers: legacyAnswers,
    completedAt: null,
    correctsAssessmentId: null,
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
                payload.idempotencyKey ?? `symptoms-create-${++createKeySeq}-${Date.now()}`,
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

let symptomsDraftId;
let completedId;

try {
    await test('all 12 current symptom values are accepted', async () => {
        const noneOnly = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { symptoms: ['none'] },
        });
        assert.equal(noneOnly.status, 201, JSON.stringify(noneOnly.json));
        assert.deepEqual(noneOnly.json.data.assessment.answers.symptoms, ['none']);

        const current = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { symptoms: currentSymptomsWithoutNone },
        });
        assert.equal(current.status, 201, JSON.stringify(current.json));
        assert.deepEqual(
            current.json.data.assessment.answers.symptoms,
            currentSymptomsWithoutNone
        );
        symptomsDraftId = current.json.data.assessment.id;
    });

    await test('all 6 historical symptom values remain accepted', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { symptoms: [...CLIENT_ASSESSMENT_LEGACY_SYMPTOMS] },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, [
            ...CLIENT_ASSESSMENT_LEGACY_SYMPTOMS,
        ]);
    });

    await test('unknown symptom values are rejected', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { symptoms: ['not_a_symptom'] },
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('none alone is accepted', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['none'] } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['none']);
    });

    await test('none combined with another symptom is rejected', async () => {
        const current = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['none', 'headaches'] } }
        );
        assert.equal(current.status, 400, JSON.stringify(current.json));

        const historical = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['none', 'chronic_low_energy'] } }
        );
        assert.equal(historical.status, 400, JSON.stringify(historical.json));
    });

    await test('empty symptoms array is accepted', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: [] } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, []);
    });

    await test('duplicate symptom values are rejected', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['headaches', 'headaches'] } }
        );
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('symptomsOther accepts valid strings up to 200 characters', async () => {
        const empty = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['other'], symptomsOther: '' } }
        );
        assert.equal(empty.status, 200, JSON.stringify(empty.json));
        assert.equal(empty.json.data.assessment.answers.symptomsOther, '');

        const max = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptomsOther: maxSymptomsOther } }
        );
        assert.equal(max.status, 200, JSON.stringify(max.json));
        assert.equal(max.json.data.assessment.answers.symptomsOther, maxSymptomsOther);
    });

    await test('symptomsOther longer than 200 characters is rejected', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptomsOther: tooLongSymptomsOther } }
        );
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('non-string symptomsOther values are rejected', async () => {
        const numberValue = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptomsOther: 12 } }
        );
        assert.equal(numberValue.status, 400, JSON.stringify(numberValue.json));

        const nullValue = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptomsOther: null } }
        );
        assert.equal(nullValue.status, 400, JSON.stringify(nullValue.json));
    });

    await test('create persists and returns symptomsOther', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                symptoms: ['other'],
                symptomsOther: 'night sweats',
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['other']);
        assert.equal(res.json.data.assessment.answers.symptomsOther, 'night sweats');
        symptomsDraftId = res.json.data.assessment.id;
    });

    await test('partial update preserves symptomsOther when omitted', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { sleep: 'poor' } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
        assert.equal(res.json.data.assessment.answers.symptomsOther, 'night sweats');
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['other']);
    });

    await test('symptomsOther is preserved when other is deselected', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${symptomsDraftId}`,
            owner,
            { answers: { symptoms: ['headaches'] } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['headaches']);
        assert.equal(res.json.data.assessment.answers.symptomsOther, 'night sweats');
    });

    await test('completion supports new symptom fields', async () => {
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${symptomsDraftId}/complete`,
            owner,
            {
                answers: {
                    symptoms: ['other', 'nausea'],
                    symptomsOther: 'completed clarification',
                },
            }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['other', 'nausea']);
        assert.equal(
            res.json.data.assessment.answers.symptomsOther,
            'completed clarification'
        );
        completedId = res.json.data.assessment.id;
    });

    await test('correction supports new symptom fields', async () => {
        const res = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {
                answers: {
                    symptoms: ['other'],
                    symptomsOther: 'correction clarification',
                },
            }
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.correctsAssessmentId, completedId);
        assert.deepEqual(res.json.data.assessment.answers.symptoms, ['other']);
        assert.equal(
            res.json.data.assessment.answers.symptomsOther,
            'correction clarification'
        );
    });

    await test('existing assessments without symptomsOther remain readable', async () => {
        const mapped = mapClientAssessmentToPublic({
            _id: legacyId,
            clientId: assigned,
            trainerId: owner,
            status: 'draft',
            answers: legacyAnswers,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            updatedAt: new Date('2026-12-01T10:00:00.000Z'),
            completedAt: null,
            correctsAssessmentId: null,
        });
        assert.equal(mapped.answers.symptomsOther, '');
        assert.deepEqual(mapped.answers.symptoms, [
            'chronic_low_energy',
            'brain_fog_poor_clarity',
        ]);

        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${legacyId}`,
            owner
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.symptomsOther, '');
        assert.deepEqual(res.json.data.assessment.answers.symptoms, [
            'chronic_low_energy',
            'brain_fog_poor_clarity',
        ]);
        assert.equal(res.json.data.assessment.answers.sleep, 'fair');
    });

    await test('historical symptoms remain editable on existing drafts', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${legacyId}`,
            owner,
            {
                answers: {
                    symptoms: ['chronic_soreness_poor_recovery'],
                    symptomsOther: '',
                },
            }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.symptoms, [
            'chronic_soreness_poor_recovery',
        ]);
        assert.equal(res.json.data.assessment.answers.sleep, 'fair');
    });

    await test('unknown answer keys remain rejected', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { symptoms: ['headaches'], unexpectedField: 'nope' },
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('other trainer remains denied for symptom writes', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${legacyId}`,
            other,
            { answers: { symptoms: ['low_energy'] } }
        );
        assert.equal(res.status, 403, JSON.stringify(res.json));
    });

    await test('model rejects exclusive none combinations and overlong symptomsOther', async () => {
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    symptoms: ['none', 'bloating'],
                },
            }).validate()
        );
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    symptomsOther: tooLongSymptomsOther,
                },
            }).validate()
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
