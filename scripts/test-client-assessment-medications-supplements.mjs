/**
 * Client Assessment medications and supplements contract checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-medications-supplements.mjs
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
    CLIENT_ASSESSMENT_MEDICATIONS,
    CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_SUPPLEMENTS,
    CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH,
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
        email: `assessment-meds${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const assigned = addUser('client', { trainer: owner });
const deactivated = addUser('client', { trainer: owner, isActive: false });

const maxMedicationsDetails = 'a'.repeat(CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH);
const tooLongMedicationsDetails = 'a'.repeat(
    CLIENT_ASSESSMENT_MEDICATIONS_DETAILS_MAX_LENGTH + 1
);
const maxSupplementsDetails = 'b'.repeat(CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH);
const tooLongSupplementsDetails = 'b'.repeat(
    CLIENT_ASSESSMENT_SUPPLEMENTS_DETAILS_MAX_LENGTH + 1
);
const supplementsWithoutNone = CLIENT_ASSESSMENT_SUPPLEMENTS.filter(
    (value) => value !== 'none'
);

const legacyAnswers = { ...emptyClientAssessmentAnswers() };
delete legacyAnswers.medications;
delete legacyAnswers.medicationsDetails;
delete legacyAnswers.supplements;
delete legacyAnswers.supplementsDetails;
legacyAnswers.sleep = 'fair';
legacyAnswers.caffeine = 'one_to_two_cups';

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
                payload.idempotencyKey ?? `meds-create-${++createKeySeq}-${Date.now()}`,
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

let draftId;
let completedId;

try {
    await test('create with no answers returns unanswered medication and supplement defaults', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, null);
        assert.equal(res.json.data.assessment.answers.medicationsDetails, '');
        assert.deepEqual(res.json.data.assessment.answers.supplements, []);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, '');
        draftId = res.json.data.assessment.id;
    });

    await test('accepted medication values and null unanswered behavior', async () => {
        for (const value of CLIENT_ASSESSMENT_MEDICATIONS) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { medications: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.medications, value);
        }

        const unanswered = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medications: null } }
        );
        assert.equal(unanswered.status, 200, JSON.stringify(unanswered.json));
        assert.equal(unanswered.json.data.assessment.answers.medications, null);
    });

    await test('unknown medication values are rejected', async () => {
        const unknown = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medications: 'sometimes' } }
        );
        assert.equal(unknown.status, 400, JSON.stringify(unknown.json));

        const empty = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medications: '' } }
        );
        assert.equal(empty.status, 400, JSON.stringify(empty.json));
    });

    await test('accepted supplement values including none and multiple values', async () => {
        const noneOnly = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: ['none'] } }
        );
        assert.equal(noneOnly.status, 200, JSON.stringify(noneOnly.json));
        assert.deepEqual(noneOnly.json.data.assessment.answers.supplements, ['none']);

        for (const value of supplementsWithoutNone) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { supplements: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.supplements, [value]);
        }

        const multiple = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: [...supplementsWithoutNone] } }
        );
        assert.equal(multiple.status, 200, JSON.stringify(multiple.json));
        assert.deepEqual(
            multiple.json.data.assessment.answers.supplements,
            supplementsWithoutNone
        );
    });

    await test('empty supplements array is accepted as unanswered', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: [] } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers.supplements, []);
    });

    await test('exclusive none and duplicate supplement values are rejected', async () => {
        const exclusive = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: ['none', 'protein'] } }
        );
        assert.equal(exclusive.status, 400, JSON.stringify(exclusive.json));

        const duplicate = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: ['creatine', 'creatine'] } }
        );
        assert.equal(duplicate.status, 400, JSON.stringify(duplicate.json));
    });

    await test('unknown supplement values including caffeine are rejected', async () => {
        const unknown = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: ['caffeine'] } }
        );
        assert.equal(unknown.status, 400, JSON.stringify(unknown.json));

        const otherUnknown = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplements: ['whey_isolate'] } }
        );
        assert.equal(otherUnknown.status, 400, JSON.stringify(otherUnknown.json));
    });

    await test('details accept empty strings and 500-character values', async () => {
        const empty = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    medications: 'reported',
                    medicationsDetails: '',
                    supplements: ['other'],
                    supplementsDetails: '',
                },
            }
        );
        assert.equal(empty.status, 200, JSON.stringify(empty.json));
        assert.equal(empty.json.data.assessment.answers.medicationsDetails, '');
        assert.equal(empty.json.data.assessment.answers.supplementsDetails, '');

        const max = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    medicationsDetails: maxMedicationsDetails,
                    supplementsDetails: maxSupplementsDetails,
                },
            }
        );
        assert.equal(max.status, 200, JSON.stringify(max.json));
        assert.equal(
            max.json.data.assessment.answers.medicationsDetails,
            maxMedicationsDetails
        );
        assert.equal(
            max.json.data.assessment.answers.supplementsDetails,
            maxSupplementsDetails
        );
    });

    await test('details longer than 500 characters or non-string values are rejected', async () => {
        const longMeds = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medicationsDetails: tooLongMedicationsDetails } }
        );
        assert.equal(longMeds.status, 400, JSON.stringify(longMeds.json));

        const longSupps = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplementsDetails: tooLongSupplementsDetails } }
        );
        assert.equal(longSupps.status, 400, JSON.stringify(longSupps.json));

        const numberMeds = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medicationsDetails: 12 } }
        );
        assert.equal(numberMeds.status, 400, JSON.stringify(numberMeds.json));

        const arraySupps = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { supplementsDetails: ['notes'] } }
        );
        assert.equal(arraySupps.status, 400, JSON.stringify(arraySupps.json));
    });

    await test('details are optional and not required for any selection', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                medications: 'none',
                supplements: ['none'],
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, 'none');
        assert.equal(res.json.data.assessment.answers.medicationsDetails, '');
        assert.deepEqual(res.json.data.assessment.answers.supplements, ['none']);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, '');
    });

    await test('create persists and returns all four fields', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                medications: 'reported',
                medicationsDetails: 'Client reports metformin',
                supplements: ['protein', 'creatine'],
                supplementsDetails: 'Whey and creatine',
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, 'reported');
        assert.equal(
            res.json.data.assessment.answers.medicationsDetails,
            'Client reports metformin'
        );
        assert.deepEqual(res.json.data.assessment.answers.supplements, [
            'protein',
            'creatine',
        ]);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, 'Whey and creatine');
        draftId = res.json.data.assessment.id;
    });

    await test('partial update preserves omitted medication and supplement fields', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { sleep: 'poor' } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
        assert.equal(res.json.data.assessment.answers.medications, 'reported');
        assert.equal(
            res.json.data.assessment.answers.medicationsDetails,
            'Client reports metformin'
        );
        assert.deepEqual(res.json.data.assessment.answers.supplements, [
            'protein',
            'creatine',
        ]);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, 'Whey and creatine');
    });

    await test('changing selections without details preserves stored details', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { medications: 'none', supplements: ['none'] } }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, 'none');
        assert.deepEqual(res.json.data.assessment.answers.supplements, ['none']);
        assert.equal(
            res.json.data.assessment.answers.medicationsDetails,
            'Client reports metformin'
        );
        assert.equal(res.json.data.assessment.answers.supplementsDetails, 'Whey and creatine');
    });

    await test('explicit null, empty array, and empty strings clear stored values', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    medications: null,
                    medicationsDetails: '',
                    supplements: [],
                    supplementsDetails: '',
                },
            }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, null);
        assert.equal(res.json.data.assessment.answers.medicationsDetails, '');
        assert.deepEqual(res.json.data.assessment.answers.supplements, []);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, '');
        assert.equal(res.json.data.assessment.answers.sleep, 'poor');
    });

    await test('completion persists the four fields and remains immutable', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: {
                medications: 'reported',
                medicationsDetails: 'Daily tablet',
                supplements: ['vitamins_minerals'],
                supplementsDetails: 'Vitamin D',
            },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const id = created.json.data.assessment.id;

        const completed = await request(
            'POST',
            `/clients/${assigned}/assessments/${id}/complete`,
            owner,
            {
                answers: {
                    medications: 'none',
                    medicationsDetails: 'Completed clarification',
                    supplements: ['pre_workout'],
                    supplementsDetails: 'Pre-workout reported',
                },
            }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        assert.equal(completed.json.data.assessment.status, 'completed');
        assert.equal(completed.json.data.assessment.answers.medications, 'none');
        assert.equal(
            completed.json.data.assessment.answers.medicationsDetails,
            'Completed clarification'
        );
        assert.deepEqual(completed.json.data.assessment.answers.supplements, [
            'pre_workout',
        ]);
        assert.equal(
            completed.json.data.assessment.answers.supplementsDetails,
            'Pre-workout reported'
        );
        completedId = completed.json.data.assessment.id;

        const patch = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${completedId}`,
            owner,
            { answers: { medications: 'reported' } }
        );
        assert.equal(patch.status, 409, JSON.stringify(patch.json));
    });

    await test('correction persists the four fields and leaves the original unchanged', async () => {
        const original = await request(
            'GET',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(original.status, 200, JSON.stringify(original.json));

        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {
                answers: {
                    medications: 'reported',
                    medicationsDetails: 'Correction clarification',
                    supplements: ['other'],
                    supplementsDetails: 'Herbal blend',
                },
            }
        );
        assert.equal(correction.status, 201, JSON.stringify(correction.json));
        assert.equal(correction.json.data.assessment.status, 'draft');
        assert.equal(correction.json.data.assessment.correctsAssessmentId, completedId);
        assert.equal(correction.json.data.assessment.answers.medications, 'reported');
        assert.equal(
            correction.json.data.assessment.answers.medicationsDetails,
            'Correction clarification'
        );
        assert.deepEqual(correction.json.data.assessment.answers.supplements, ['other']);
        assert.equal(
            correction.json.data.assessment.answers.supplementsDetails,
            'Herbal blend'
        );
        assert.equal(correction.json.data.assessment.answers.sleep, null);

        const unchanged = await request(
            'GET',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(unchanged.status, 200, JSON.stringify(unchanged.json));
        assert.equal(unchanged.json.data.assessment.status, 'completed');
        assert.equal(unchanged.json.data.assessment.answers.medications, 'none');
        assert.equal(
            unchanged.json.data.assessment.answers.medicationsDetails,
            'Completed clarification'
        );
        assert.deepEqual(unchanged.json.data.assessment.answers.supplements, [
            'pre_workout',
        ]);
        assert.equal(
            unchanged.json.data.assessment.answers.supplementsDetails,
            'Pre-workout reported'
        );
    });

    await test('historical documents without the four fields read with defaults', async () => {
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
        assert.equal(mapped.answers.medications, null);
        assert.equal(mapped.answers.medicationsDetails, '');
        assert.deepEqual(mapped.answers.supplements, []);
        assert.equal(mapped.answers.supplementsDetails, '');
        assert.equal(mapped.answers.sleep, 'fair');
        assert.equal(mapped.answers.caffeine, 'one_to_two_cups');

        const res = await request(
            'GET',
            `/clients/${assigned}/assessments/${legacyId}`,
            owner
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.medications, null);
        assert.equal(res.json.data.assessment.answers.medicationsDetails, '');
        assert.deepEqual(res.json.data.assessment.answers.supplements, []);
        assert.equal(res.json.data.assessment.answers.supplementsDetails, '');
        assert.equal(res.json.data.assessment.answers.sleep, 'fair');
        assert.equal(res.json.data.assessment.answers.caffeine, 'one_to_two_cups');
    });

    await test('unknown answer keys remain rejected', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { medications: 'none', unexpectedField: 'nope' },
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('ownership and deactivated-client restrictions remain in place', async () => {
        const otherTrainer = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${legacyId}`,
            other,
            { answers: { medications: 'none' } }
        );
        assert.equal(otherTrainer.status, 403, JSON.stringify(otherTrainer.json));

        const deactivatedWrite = await request(
            'POST',
            `/clients/${deactivated}/assessments`,
            owner,
            { answers: { supplements: ['protein'] } }
        );
        assert.equal(deactivatedWrite.status, 403, JSON.stringify(deactivatedWrite.json));
        assert.equal(deactivatedWrite.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');
    });

    await test('model rejects exclusive none combinations and overlong details', async () => {
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    supplements: ['none', 'protein'],
                },
            }).validate()
        );
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    medicationsDetails: tooLongMedicationsDetails,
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
