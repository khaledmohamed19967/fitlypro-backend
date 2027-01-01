/**
 * Client Assessment completion → Client Profile injury/allergy sync checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-profile-sync.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientAssessment from '../src/modules/client-assessments/client-assessment.model.js';
import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import NutritionProfile from '../src/modules/nutrition-profiles/nutrition-profile.model.js';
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

    if (this.op === 'deleteOne' || this.op === 'deleteMany') {
        for (const row of rows) table(Model).delete(String(row._id));
        return { deletedCount: rows.length };
    }

    if (this.op !== 'find' && this.op !== 'findOne') {
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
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

const option = (category, code, label = code) =>
    put(HealthReferenceOption, { category, code, label, status: 'active', sortOrder: 1 });

const catalog = {
    neck: option('body_area', 'neck', 'Neck'),
    lowerBack: option('body_area', 'lower_back', 'Lower Back'),
    knee: option('body_area', 'knee', 'Knee'),
    foot: option('body_area', 'foot', 'Foot'),
    none: option('allergy', 'none', 'None'),
    peanuts: option('allergy', 'peanuts', 'Peanuts'),
    milk: option('allergy', 'milk', 'Milk'),
    wheat: option('allergy', 'wheat', 'Wheat'),
    other: option('allergy', 'other', 'Other'),
    vegan: option('dietary_restriction', 'vegan', 'Vegan'),
    asthma: option('medical_condition', 'asthma', 'Asthma'),
};

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `assessment-sync${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');

const seedClient = (profile = {}) => {
    const id = addUser('client', {
        trainer: owner,
        injuryAreaOptionIds: profile.injuryAreaOptionIds ?? [catalog.neck],
        injuryDetails: profile.injuryDetails ?? 'Existing ACL note',
        injuries: profile.injuries ?? 'legacy knee note',
        medicalConditionOptionIds: [catalog.asthma],
        medicalConditionOther: 'seasonal notes',
    });
    put(NutritionProfile, {
        clientId: id,
        trainerId: owner,
        allergyOptionIds: profile.allergyOptionIds ?? [catalog.milk],
        allergies: profile.allergies ?? ['Existing custom dairy'],
        dietaryRestrictionOptionIds: [catalog.vegan],
        dietaryRestrictions: ['low FODMAP'],
        foodPreferences: ['rice'],
        notes: 'keep nutrition notes',
    });
    return id;
};

const clientDoc = (id) => table(User).get(String(id));
const profileDoc = (id) =>
    [...table(NutritionProfile).values()].find((row) => String(row.clientId) === String(id));
const assessmentDoc = (id) => table(ClientAssessment).get(String(id));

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
        console.error(`FAIL: ${name}\n  ${err.stack || err.message}`);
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
                payload.idempotencyKey ?? `sync-create-${++createKeySeq}-${Date.now()}`,
            ...payload,
        };
    }
    const needsRevision =
        payload &&
        typeof payload === 'object' &&
        payload.revision == null &&
        method === 'POST' &&
        path.endsWith('/complete');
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

const createAndComplete = async (clientId, answers) => {
    const created = await request('POST', `/clients/${clientId}/assessments`, owner, {
        answers,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const assessmentId = created.json.data.assessment.id;
    const completed = await request(
        'POST',
        `/clients/${clientId}/assessments/${assessmentId}/complete`,
        owner,
        { answers }
    );
    return { created, completed, assessmentId };
};

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

try {
    await test('1. new injury updates profile catalog IDs', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            injuries: ['lower_back', 'knee'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        assert.deepEqual(
            user.injuryAreaOptionIds.map(String).sort(),
            [catalog.lowerBack, catalog.knee].sort()
        );
        assert.equal(user.injuryDetails, null);
        assert.equal(user.injuries, null);
        assert.deepEqual(completed.json.data.assessment.answers.injuries, [
            'lower_back',
            'knee',
        ]);
    });

    await test('2. new allergy updates profile catalog IDs', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            allergies: ['peanuts', 'wheat'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const profile = profileDoc(clientId);
        assert.deepEqual(
            profile.allergyOptionIds.map(String).sort(),
            [catalog.peanuts, catalog.wheat].sort()
        );
        assert.deepEqual(profile.allergies, []);
    });

    await test('3. explicit none clears injuries and allergies', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            injuries: ['none'],
            allergies: ['none'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        const profile = profileDoc(clientId);
        assert.deepEqual(user.injuryAreaOptionIds, []);
        assert.equal(user.injuryDetails, null);
        assert.equal(user.injuries, null);
        assert.deepEqual(profile.allergyOptionIds, []);
        assert.deepEqual(profile.allergies, []);
    });

    await test('4. omitted answers preserve existing profile values', async () => {
        const clientId = seedClient();
        const beforeUser = clone(clientDoc(clientId));
        const beforeProfile = clone(profileDoc(clientId));
        const { completed } = await createAndComplete(clientId, { sleep: 'poor' });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        const profile = profileDoc(clientId);
        assert.deepEqual(user.injuryAreaOptionIds.map(String), beforeUser.injuryAreaOptionIds.map(String));
        assert.equal(user.injuryDetails, beforeUser.injuryDetails);
        assert.deepEqual(
            profile.allergyOptionIds.map(String),
            beforeProfile.allergyOptionIds.map(String)
        );
        assert.deepEqual(profile.allergies, beforeProfile.allergies);
    });

    await test('5. other and custom text persist correctly', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            injuries: ['other'],
            injuriesOther: 'Post-op shoulder reconstruction',
            allergies: ['other'],
            allergiesDetails: 'Kiwi',
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        const profile = profileDoc(clientId);
        assert.deepEqual(user.injuryAreaOptionIds, []);
        assert.equal(user.injuryDetails, 'Post-op shoulder reconstruction');
        assert.deepEqual(profile.allergyOptionIds, []);
        assert.deepEqual(profile.allergies, ['Kiwi']);
        assert.deepEqual(completed.json.data.assessment.answers.injuries, ['other']);
        assert.equal(
            completed.json.data.assessment.answers.injuriesOther,
            'Post-op shoulder reconstruction'
        );
    });

    await test('6. foot mapping is explicit and is not stored as other', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            injuries: ['foot', 'neck'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        assert.deepEqual(
            user.injuryAreaOptionIds.map(String).sort(),
            [catalog.foot, catalog.neck].sort()
        );
        assert.equal(user.injuryDetails, null);
        assert.deepEqual(completed.json.data.assessment.answers.injuries, ['foot', 'neck']);
    });

    await test('7. unsupported legacy allergy values do not cause silent data loss', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            allergies: ['dairy_lactose_whey', 'nuts_soy_eggs', 'peanuts'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const profile = profileDoc(clientId);
        assert.deepEqual(profile.allergyOptionIds.map(String), [catalog.peanuts]);
        assert.deepEqual(profile.allergies.sort(), ['dairy_lactose_whey', 'nuts_soy_eggs'].sort());
        assert.equal(profile.allergyOptionIds.map(String).includes(catalog.milk), false);
        assert.deepEqual(completed.json.data.assessment.answers.allergies, [
            'dairy_lactose_whey',
            'nuts_soy_eggs',
            'peanuts',
        ]);
    });

    await test('8. dietary restrictions and medical conditions remain unchanged', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            injuries: ['neck'],
            allergies: ['peanuts'],
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        const profile = profileDoc(clientId);
        assert.deepEqual(user.medicalConditionOptionIds.map(String), [catalog.asthma]);
        assert.equal(user.medicalConditionOther, 'seasonal notes');
        assert.deepEqual(profile.dietaryRestrictionOptionIds.map(String), [catalog.vegan]);
        assert.deepEqual(profile.dietaryRestrictions, ['low FODMAP']);
        assert.deepEqual(profile.foodPreferences, ['rice']);
        assert.equal(profile.notes, 'keep nutrition notes');
    });

    await test('9. profile sync failure does not leave a completed assessment', async () => {
        const clientId = seedClient();
        const created = await request('POST', `/clients/${clientId}/assessments`, owner, {
            answers: { injuries: ['lower_back'], allergies: ['peanuts'] },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const assessmentId = created.json.data.assessment.id;
        const beforeUser = clone(clientDoc(clientId));
        const beforeProfile = clone(profileDoc(clientId));

        const originalSave = NutritionProfile.prototype.save;
        let failOnce = true;
        NutritionProfile.prototype.save = async function failSave() {
            if (failOnce) {
                failOnce = false;
                throw new Error('forced nutrition profile write failure');
            }
            return originalSave.call(this);
        };
        try {
            const completed = await request(
                'POST',
                `/clients/${clientId}/assessments/${assessmentId}/complete`,
                owner,
                { answers: { injuries: ['lower_back'], allergies: ['peanuts'] } }
            );
            assert.notEqual(completed.status, 200, JSON.stringify(completed.json));
        } finally {
            NutritionProfile.prototype.save = originalSave;
            NutritionProfile.prototype.$save = originalSave;
        }

        const assessment = assessmentDoc(assessmentId);
        const user = clientDoc(clientId);
        const profile = profileDoc(clientId);
        assert.equal(assessment.status, 'draft');
        assert.equal(assessment.completedAt, null);
        assert.deepEqual(
            user.injuryAreaOptionIds.map(String),
            beforeUser.injuryAreaOptionIds.map(String)
        );
        assert.equal(user.injuryDetails, beforeUser.injuryDetails);
        assert.equal(user.injuries, beforeUser.injuries);
        assert.deepEqual(
            profile.allergyOptionIds.map(String),
            beforeProfile.allergyOptionIds.map(String)
        );
        assert.deepEqual(profile.allergies, beforeProfile.allergies);
    });

    await test('empty injury arrays preserve existing profile injuries', async () => {
        const clientId = seedClient();
        const created = await request('POST', `/clients/${clientId}/assessments`, owner, {
            answers: { injuries: [], allergies: [] },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const assessmentId = created.json.data.assessment.id;
        const completed = await request(
            'POST',
            `/clients/${clientId}/assessments/${assessmentId}/complete`,
            owner,
            { answers: { injuries: [], allergies: [] } }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const user = clientDoc(clientId);
        assert.deepEqual(user.injuryAreaOptionIds.map(String), [catalog.neck]);
        assert.equal(user.injuryDetails, 'Existing ACL note');
        const profile = profileDoc(clientId);
        assert.deepEqual(profile.allergyOptionIds.map(String), [catalog.milk]);
        assert.deepEqual(profile.allergies, ['Existing custom dairy']);
    });

    await test('other can combine with catalog food allergies', async () => {
        const clientId = seedClient();
        const { completed } = await createAndComplete(clientId, {
            allergies: ['peanuts', 'other'],
            allergiesDetails: 'Kiwi',
        });
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        const profile = profileDoc(clientId);
        assert.deepEqual(profile.allergyOptionIds.map(String), [catalog.peanuts]);
        assert.deepEqual(profile.allergies, ['Kiwi']);
        assert.equal(profile.allergyOptionIds.map(String).includes(catalog.other), false);
        assert.equal(profile.allergyOptionIds.map(String).includes(catalog.none), false);
    });
} finally {
    server.close();
}

if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    process.exit(1);
}

console.log(`\n${passed} passed`);
