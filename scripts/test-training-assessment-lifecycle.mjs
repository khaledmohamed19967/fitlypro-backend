/**
 * Training Assessment lifecycle, ownership, and validation checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-training-assessment-lifecycle.mjs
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

    if (this.op === 'updateOne') {
        const row = rows[0];
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        const next = applySet(row, this.getUpdate()?.$set);
        table(Model).set(String(row._id), next);
        return { matchedCount: 1, modifiedCount: 1 };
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
        email: `training-assessment${seq}@example.com`,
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

const completeAnswers = () => ({
    ...emptyTrainingAssessmentAnswers(),
    trainingBackground: {
        ...emptyTrainingAssessmentAnswers().trainingBackground,
        previousTrainingExperience: 'beginner',
    },
    physicalAssessment: {
        ...emptyTrainingAssessmentAnswers().physicalAssessment,
        mobilityFlexibility: 'fair',
    },
});

const deactivatedDraftId = put(TrainingAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'draft',
    answers: completeAnswers(),
    revision: 1,
});
const deactivatedCompletedId = put(TrainingAssessment, {
    clientId: deactivated,
    trainerId: owner,
    status: 'completed',
    answers: completeAnswers(),
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
    revision: 2,
});
const otherClientDraftId = put(TrainingAssessment, {
    clientId: otherClient,
    trainerId: owner,
    status: 'draft',
    answers: emptyTrainingAssessmentAnswers(),
    revision: 1,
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

let draftId;
let completedId;
let correctionId;
let bodyCompositionDraftId;
let bodyCompositionCompletedId;

try {
    await test('create draft requires idempotencyKey', async () => {
        const res = await send('POST', pathFor(assigned), owner, {});
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('create draft with partial answers', async () => {
        const res = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-create-partial',
            answers: {
                trainingBackground: { previousTrainingExperience: 'beginner' },
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.revision, 1);
        assert.equal(
            res.json.data.assessment.answers.trainingBackground.previousTrainingExperience,
            'beginner'
        );
        assert.equal(
            res.json.data.assessment.answers.physicalAssessment.mobilityFlexibility,
            null
        );
        assert.deepEqual(
            res.json.data.assessment.answers.bodyComposition,
            emptyTrainingAssessmentAnswers().bodyComposition
        );
        draftId = res.json.data.assessment.id;
    });

    await test('idempotent retry returns the same draft', async () => {
        const res = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-create-partial',
            answers: {
                trainingBackground: { previousTrainingExperience: 'advanced' },
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.id, draftId);
        assert.equal(
            res.json.data.assessment.answers.trainingBackground.previousTrainingExperience,
            'beginner'
        );
    });

    await test('multiple drafts are allowed for one client', async () => {
        const res = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-create-second',
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const list = await send('GET', pathFor(assigned), owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        const drafts = list.json.data.assessments.filter((item) => item.status === 'draft');
        assert.ok(drafts.length >= 2);
    });

    await test('partial update preserves other nested answers and increments revision', async () => {
        const res = await send('PATCH', pathFor(assigned, draftId), owner, {
            revision: 1,
            answers: {
                physicalAssessment: { notes: 'Needs ankle mobility work' },
            },
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.revision, 2);
        assert.equal(
            res.json.data.assessment.answers.trainingBackground.previousTrainingExperience,
            'beginner'
        );
        assert.equal(
            res.json.data.assessment.answers.physicalAssessment.notes,
            'Needs ankle mobility work'
        );
    });

    await test('stale revision PATCH returns 409 STALE_REVISION', async () => {
        const res = await send('PATCH', pathFor(assigned, draftId), owner, {
            revision: 1,
            answers: {
                physicalAssessment: { movementQuality: 'good' },
            },
        });
        assert.equal(res.status, 409, JSON.stringify(res.json));
        assert.equal(res.json.errors?.[0]?.code, 'STALE_REVISION');
    });

    await test('invalid enums and payloads are rejected', async () => {
        const invalidEnum = await send('PATCH', pathFor(assigned, draftId), owner, {
            revision: 2,
            answers: {
                physicalAssessment: { mobilityFlexibility: 'excellent_plus' },
            },
        });
        assert.equal(invalidEnum.status, 400, JSON.stringify(invalidEnum.json));

        const unknownField = await send('PATCH', pathFor(assigned, draftId), owner, {
            revision: 2,
            answers: {
                sleepQuality: { rating: 'good' },
            },
        });
        assert.equal(unknownField.status, 400, JSON.stringify(unknownField.json));

        const missingRevision = await send('PATCH', pathFor(assigned, draftId), owner, {
            answers: {
                trainerEvaluation: { finalNotes: 'Ready' },
            },
        });
        assert.equal(missingRevision.status, 400, JSON.stringify(missingRevision.json));
    });

    await test('completion requires training background and a physical rating', async () => {
        const empty = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-complete-empty',
        });
        assert.equal(empty.status, 201, JSON.stringify(empty.json));

        const incomplete = await send(
            'POST',
            `${pathFor(assigned, empty.json.data.assessment.id)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(incomplete.status, 400, JSON.stringify(incomplete.json));
        assert.equal(
            incomplete.json.errors?.[0]?.code,
            'INCOMPLETE_TRAINING_ASSESSMENT'
        );

        const notesOnly = await send(
            'PATCH',
            pathFor(assigned, empty.json.data.assessment.id),
            owner,
            {
                revision: 1,
                answers: { physicalAssessment: { notes: 'Observed only' } },
            }
        );
        assert.equal(notesOnly.status, 200, JSON.stringify(notesOnly.json));

        const stillIncomplete = await send(
            'POST',
            `${pathFor(assigned, empty.json.data.assessment.id)}/complete`,
            owner,
            { revision: 2 }
        );
        assert.equal(stillIncomplete.status, 400, JSON.stringify(stillIncomplete.json));
    });

    await test('complete succeeds with required answers and increments revision', async () => {
        const rated = await send('PATCH', pathFor(assigned, draftId), owner, {
            revision: 2,
            answers: {
                physicalAssessment: { mobilityFlexibility: 'fair' },
            },
        });
        assert.equal(rated.status, 200, JSON.stringify(rated.json));

        const res = await send(
            'POST',
            `${pathFor(assigned, draftId)}/complete`,
            owner,
            { revision: 3 }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.equal(res.json.data.assessment.revision, 4);
        assert.ok(res.json.data.assessment.completedAt);
        completedId = res.json.data.assessment.id;
    });

    await test('completed records are immutable', async () => {
        const patch = await send('PATCH', pathFor(assigned, completedId), owner, {
            revision: 4,
            answers: { trainerEvaluation: { finalNotes: 'Changed' } },
        });
        assert.equal(patch.status, 409, JSON.stringify(patch.json));
        assert.equal(patch.json.errors?.[0]?.code, 'NOT_A_DRAFT');

        const complete = await send(
            'POST',
            `${pathFor(assigned, completedId)}/complete`,
            owner,
            { revision: 4 }
        );
        assert.equal(complete.status, 409, JSON.stringify(complete.json));
        assert.equal(complete.json.errors?.[0]?.code, 'NOT_A_DRAFT');

        const remove = await send('DELETE', pathFor(assigned, completedId), owner);
        assert.equal(remove.status, 409, JSON.stringify(remove.json));
        assert.equal(remove.json.errors?.[0]?.code, 'NOT_A_DRAFT');
    });

    await test('correction copies original answers and leaves the original unchanged', async () => {
        const res = await send(
            'POST',
            `${pathFor(assigned, completedId)}/corrections`,
            owner,
            {}
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(res.json.data.assessment.correctsAssessmentId, completedId);
        assert.equal(res.json.data.assessment.revision, 1);
        assert.equal(
            res.json.data.assessment.answers.trainingBackground.previousTrainingExperience,
            'beginner'
        );
        assert.equal(
            res.json.data.assessment.answers.physicalAssessment.mobilityFlexibility,
            'fair'
        );
        correctionId = res.json.data.assessment.id;

        const original = await send('GET', pathFor(assigned, completedId), owner);
        assert.equal(original.status, 200, JSON.stringify(original.json));
        assert.equal(original.json.data.assessment.status, 'completed');
        assert.equal(original.json.data.assessment.revision, 4);
        assert.equal(
            original.json.data.assessment.answers.physicalAssessment.mobilityFlexibility,
            'fair'
        );
    });

    await test('correction from a draft returns 409', async () => {
        const created = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-correct-draft',
        });
        const res = await send(
            'POST',
            `${pathFor(assigned, created.json.data.assessment.id)}/corrections`,
            owner,
            {}
        );
        assert.equal(res.status, 409, JSON.stringify(res.json));
        assert.equal(res.json.errors?.[0]?.code, 'NOT_COMPLETED');
    });

    await test('draft deletion succeeds and completed deletion stays blocked', async () => {
        const created = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-delete-draft',
        });
        const deleted = await send(
            'DELETE',
            pathFor(assigned, created.json.data.assessment.id),
            owner
        );
        assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
        assert.equal(deleted.json.data.deleted, true);

        const missing = await send(
            'GET',
            pathFor(assigned, created.json.data.assessment.id),
            owner
        );
        assert.equal(missing.status, 404, JSON.stringify(missing.json));
    });

    await test('historical records without revision map to revision 1', async () => {
        const historicalId = put(TrainingAssessment, {
            clientId: assigned,
            trainerId: owner,
            status: 'draft',
            answers: emptyTrainingAssessmentAnswers(),
        });
        const stored = table(TrainingAssessment).get(historicalId);
        delete stored.revision;

        const read = await send('GET', pathFor(assigned, historicalId), owner);
        assert.equal(read.status, 200, JSON.stringify(read.json));
        assert.equal(read.json.data.assessment.revision, 1);

        const updated = await send('PATCH', pathFor(assigned, historicalId), owner, {
            revision: 1,
            answers: {
                trainingBackground: { trainingConsistency: 'regular' },
            },
        });
        assert.equal(updated.status, 200, JSON.stringify(updated.json));
        assert.equal(updated.json.data.assessment.revision, 2);
    });

    await test('non-owning trainer, admin, and client roles are denied', async () => {
        const otherCreate = await send('POST', pathFor(assigned), other, {
            idempotencyKey: 'training-other-create',
        });
        assert.equal(otherCreate.status, 403, JSON.stringify(otherCreate.json));

        const adminPatch = await send('PATCH', pathFor(assigned, correctionId), admin, {
            revision: 1,
            answers: { trainerEvaluation: { finalNotes: 'Admin edit' } },
        });
        assert.equal(adminPatch.status, 403, JSON.stringify(adminPatch.json));

        const clientRead = await send('GET', pathFor(assigned), clientUser);
        assert.equal(clientRead.status, 403, JSON.stringify(clientRead.json));
    });

    await test('deactivated client writes are blocked and reads remain allowed', async () => {
        const create = await send('POST', pathFor(deactivated), owner, {
            idempotencyKey: 'training-deactivated-create',
        });
        assert.equal(create.status, 403, JSON.stringify(create.json));
        assert.equal(create.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const patch = await send('PATCH', pathFor(deactivated, deactivatedDraftId), owner, {
            revision: 1,
            answers: { trainerEvaluation: { finalNotes: 'Nope' } },
        });
        assert.equal(patch.status, 403, JSON.stringify(patch.json));
        assert.equal(patch.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const complete = await send(
            'POST',
            `${pathFor(deactivated, deactivatedDraftId)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(complete.status, 403, JSON.stringify(complete.json));

        const correction = await send(
            'POST',
            `${pathFor(deactivated, deactivatedCompletedId)}/corrections`,
            owner,
            {}
        );
        assert.equal(correction.status, 403, JSON.stringify(correction.json));

        const read = await send(
            'GET',
            pathFor(deactivated, deactivatedCompletedId),
            owner
        );
        assert.equal(read.status, 200, JSON.stringify(read.json));
        assert.equal(read.json.data.assessment.status, 'completed');
    });

    await test('cross-client assessment IDs cannot be accessed', async () => {
        const res = await send('GET', pathFor(assigned, otherClientDraftId), owner);
        assert.equal(res.status, 404, JSON.stringify(res.json));
    });

    const emptyBodyComposition = () => emptyTrainingAssessmentAnswers().bodyComposition;

    await test('create draft with partial bodyComposition defaults missing numerics to null', async () => {
        const res = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-body-composition-partial',
            answers: {
                bodyComposition: {
                    heightCm: 172.5,
                    currentWeightKg: 68.25,
                    measurementNotes: 'Morning measurement',
                },
            },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const body = res.json.data.assessment.answers.bodyComposition;
        assert.equal(body.heightCm, 172.5);
        assert.equal(body.currentWeightKg, 68.25);
        assert.equal(body.bodyFatPercent, null);
        assert.equal(body.waistCm, null);
        assert.equal(body.visceralFatLevel, null);
        assert.equal(body.measurementNotes, 'Morning measurement');
        assert.equal(body.bodyCompositionAssessment, '');
        assert.equal(typeof body.heightCm, 'number');
        assert.notEqual(body.bodyFatPercent, 0);
        bodyCompositionDraftId = res.json.data.assessment.id;
    });

    await test('partial bodyComposition update preserves omitted fields and other sections', async () => {
        const seeded = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
            revision: 1,
            answers: {
                trainingBackground: { previousTrainingExperience: 'intermediate' },
                bodyComposition: {
                    bodyFatPercent: 18.4,
                    waistCm: 81.2,
                    bodyCompositionAssessment: 'Baseline scan',
                },
            },
        });
        assert.equal(seeded.status, 200, JSON.stringify(seeded.json));

        const res = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
            revision: 2,
            answers: {
                bodyComposition: { hipCm: 96.5 },
            },
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.revision, 3);
        const body = res.json.data.assessment.answers.bodyComposition;
        assert.equal(body.heightCm, 172.5);
        assert.equal(body.currentWeightKg, 68.25);
        assert.equal(body.bodyFatPercent, 18.4);
        assert.equal(body.waistCm, 81.2);
        assert.equal(body.hipCm, 96.5);
        assert.equal(body.bodyCompositionAssessment, 'Baseline scan');
        assert.equal(body.measurementNotes, 'Morning measurement');
        assert.equal(
            res.json.data.assessment.answers.trainingBackground.previousTrainingExperience,
            'intermediate'
        );
    });

    await test('reload returns stored bodyComposition numbers, nulls, and notes', async () => {
        const res = await send('GET', pathFor(assigned, bodyCompositionDraftId), owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const body = res.json.data.assessment.answers.bodyComposition;
        assert.deepEqual(Object.keys(body), Object.keys(emptyBodyComposition()));
        assert.equal(body.heightCm, 172.5);
        assert.equal(body.currentWeightKg, 68.25);
        assert.equal(body.bodyFatPercent, 18.4);
        assert.equal(body.skeletalMuscleMassKg, null);
        assert.equal(body.measurementNotes, 'Morning measurement');
        assert.equal(body.bodyCompositionAssessment, 'Baseline scan');
    });

    await test('explicit null clears a numeric bodyComposition field', async () => {
        const res = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
            revision: 3,
            answers: {
                bodyComposition: { bodyFatPercent: null, measurementNotes: '' },
            },
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const body = res.json.data.assessment.answers.bodyComposition;
        assert.equal(body.bodyFatPercent, null);
        assert.equal(body.measurementNotes, '');
        assert.equal(body.heightCm, 172.5);
        assert.equal(body.waistCm, 81.2);
    });

    await test('invalid bodyComposition numbers and text are rejected', async () => {
        const revision = 4;
        const invalidPayloads = [
            { heightCm: '' },
            { currentWeightKg: 0 },
            { bodyFatPercent: -1 },
            { waistCm: 0 },
            { heightCm: 49 },
            { heightCm: 251 },
            { currentWeightKg: 19 },
            { currentWeightKg: 301 },
            { bodyFatPercent: 70.1 },
            { skeletalMuscleMassKg: 151 },
            { totalBodyWaterL: 101 },
            { visceralFatLevel: 0 },
            { rightArmCm: 151 },
            { measurementNotes: 12 },
            { bodyCompositionAssessment: 'x'.repeat(1001) },
            { measurementNotes: 'x'.repeat(1001) },
        ];

        for (const bodyComposition of invalidPayloads) {
            const res = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
                revision,
                answers: { bodyComposition },
            });
            assert.equal(res.status, 400, JSON.stringify({ bodyComposition, json: res.json }));
        }
    });

    await test('unknown bodyComposition keys bmi, waistToHipRatio, and weightKg are rejected', async () => {
        for (const key of ['bmi', 'waistToHipRatio', 'weightKg']) {
            const res = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
                revision: 4,
                answers: { bodyComposition: { [key]: 22 } },
            });
            assert.equal(res.status, 400, JSON.stringify({ key, json: res.json }));
        }
    });

    await test('list returns the full bodyComposition section', async () => {
        const res = await send('GET', pathFor(assigned), owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const listed = res.json.data.assessments.find(
            (item) => item.id === bodyCompositionDraftId
        );
        assert.ok(listed);
        assert.deepEqual(
            Object.keys(listed.answers.bodyComposition),
            Object.keys(emptyBodyComposition())
        );
        assert.equal(listed.answers.bodyComposition.heightCm, 172.5);
        assert.equal(listed.answers.bodyComposition.bodyFatPercent, null);
    });

    await test('complete succeeds when bodyComposition is omitted', async () => {
        const created = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'training-complete-without-body-composition',
            answers: {
                trainingBackground: { previousTrainingExperience: 'beginner' },
                physicalAssessment: { mobilityFlexibility: 'good' },
            },
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));

        const res = await send(
            'POST',
            `${pathFor(assigned, created.json.data.assessment.id)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.deepEqual(
            res.json.data.assessment.answers.bodyComposition,
            emptyBodyComposition()
        );
    });

    await test('complete with populated bodyComposition stores the snapshot', async () => {
        const populated = {
            heightCm: 172.5,
            currentWeightKg: 68.25,
            bodyFatPercent: 17.8,
            skeletalMuscleMassKg: 29.4,
            totalBodyWaterL: 38.1,
            visceralFatLevel: 7,
            waistCm: 80.5,
            hipCm: 96.5,
            chestCm: 94,
            rightArmCm: 31.2,
            leftArmCm: 30.8,
            rightThighCm: 54.1,
            leftThighCm: 53.9,
            rightCalfCm: 36.4,
            leftCalfCm: 36.2,
            targetWeightKg: 66,
            targetBodyFatPercent: 15,
            targetSkeletalMuscleMassKg: 31,
            bodyCompositionAssessment: 'Improved from baseline',
            measurementNotes: 'Measured after warm-up',
        };

        const patched = await send('PATCH', pathFor(assigned, bodyCompositionDraftId), owner, {
            revision: 4,
            answers: {
                physicalAssessment: { mobilityFlexibility: 'good' },
                bodyComposition: populated,
            },
        });
        assert.equal(patched.status, 200, JSON.stringify(patched.json));

        const res = await send(
            'POST',
            `${pathFor(assigned, bodyCompositionDraftId)}/complete`,
            owner,
            { revision: 5 }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.deepEqual(res.json.data.assessment.answers.bodyComposition, populated);
        bodyCompositionCompletedId = res.json.data.assessment.id;
    });

    await test('get completed assessment returns the full bodyComposition snapshot', async () => {
        const res = await send('GET', pathFor(assigned, bodyCompositionCompletedId), owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'completed');
        assert.equal(res.json.data.assessment.answers.bodyComposition.heightCm, 172.5);
        assert.equal(res.json.data.assessment.answers.bodyComposition.visceralFatLevel, 7);
        assert.equal(
            res.json.data.assessment.answers.bodyComposition.measurementNotes,
            'Measured after warm-up'
        );
    });

    await test('completed bodyComposition assessments still reject PATCH with 409', async () => {
        const res = await send('PATCH', pathFor(assigned, bodyCompositionCompletedId), owner, {
            revision: 6,
            answers: { bodyComposition: { currentWeightKg: 70 } },
        });
        assert.equal(res.status, 409, JSON.stringify(res.json));
        assert.equal(res.json.errors?.[0]?.code, 'NOT_A_DRAFT');
    });

    await test('correction drafts copy bodyComposition and leave the original unchanged', async () => {
        const res = await send(
            'POST',
            `${pathFor(assigned, bodyCompositionCompletedId)}/corrections`,
            owner,
            {}
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.status, 'draft');
        assert.equal(
            res.json.data.assessment.correctsAssessmentId,
            bodyCompositionCompletedId
        );
        assert.equal(res.json.data.assessment.answers.bodyComposition.heightCm, 172.5);
        assert.equal(res.json.data.assessment.answers.bodyComposition.currentWeightKg, 68.25);
        assert.equal(
            res.json.data.assessment.answers.bodyComposition.measurementNotes,
            'Measured after warm-up'
        );

        const original = await send(
            'GET',
            pathFor(assigned, bodyCompositionCompletedId),
            owner
        );
        assert.equal(original.status, 200, JSON.stringify(original.json));
        assert.equal(original.json.data.assessment.status, 'completed');
        assert.equal(original.json.data.assessment.answers.bodyComposition.heightCm, 172.5);
        assert.equal(
            original.json.data.assessment.answers.bodyComposition.currentWeightKg,
            68.25
        );
    });

    await test('historical assessments without bodyComposition remain readable and writable', async () => {
        const historicalAnswers = emptyTrainingAssessmentAnswers();
        delete historicalAnswers.bodyComposition;
        historicalAnswers.trainingBackground.previousTrainingExperience = 'beginner';
        historicalAnswers.physicalAssessment.mobilityFlexibility = 'fair';

        const historicalId = put(TrainingAssessment, {
            clientId: assigned,
            trainerId: owner,
            status: 'draft',
            answers: historicalAnswers,
            revision: 1,
        });
        const stored = table(TrainingAssessment).get(historicalId);
        delete stored.answers.bodyComposition;

        const read = await send('GET', pathFor(assigned, historicalId), owner);
        assert.equal(read.status, 200, JSON.stringify(read.json));
        assert.deepEqual(
            read.json.data.assessment.answers.bodyComposition,
            emptyBodyComposition()
        );

        const list = await send('GET', pathFor(assigned), owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        const listed = list.json.data.assessments.find((item) => item.id === historicalId);
        assert.ok(listed);
        assert.deepEqual(listed.answers.bodyComposition, emptyBodyComposition());

        const updated = await send('PATCH', pathFor(assigned, historicalId), owner, {
            revision: 1,
            answers: {
                bodyComposition: { heightCm: 168, currentWeightKg: 61.5 },
            },
        });
        assert.equal(updated.status, 200, JSON.stringify(updated.json));
        assert.equal(updated.json.data.assessment.answers.bodyComposition.heightCm, 168);
        assert.equal(updated.json.data.assessment.answers.bodyComposition.bodyFatPercent, null);

        const completed = await send(
            'POST',
            `${pathFor(assigned, historicalId)}/complete`,
            owner,
            { revision: 2 }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        assert.equal(completed.json.data.assessment.status, 'completed');
        assert.equal(completed.json.data.assessment.answers.bodyComposition.heightCm, 168);
    });

    await test('client profile measurement changes do not mutate saved assessment snapshots', async () => {
        const assignedUser = table(User).get(assigned);
        assignedUser.height = 190;
        assignedUser.currentWeight = 90;
        assignedUser.targetWeight = 80;

        const res = await send('GET', pathFor(assigned, bodyCompositionCompletedId), owner);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.bodyComposition.heightCm, 172.5);
        assert.equal(res.json.data.assessment.answers.bodyComposition.currentWeightKg, 68.25);
        assert.equal(assignedUser.height, 190);
        assert.equal(assignedUser.currentWeight, 90);
    });

    await test('completion and correction sync height, weight, and experienceLevel while drafts and nulls preserve profile', async () => {
        const assignedUser = table(User).get(assigned);
        assignedUser.height = 175;
        assignedUser.currentWeight = 75;
        assignedUser.targetWeight = 70;
        assignedUser.experienceLevel = 'beginner';

        const draft = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'sync-draft-check-1',
            answers: {
                trainingBackground: { previousTrainingExperience: 'beginner' },
                physicalAssessment: { mobilityFlexibility: 'good' },
                bodyComposition: { heightCm: 182, currentWeightKg: 82, targetWeightKg: 76 },
                trainingRecommendations: { recommendedTrainingLevel: 'intermediate' },
            },
        });
        assert.equal(draft.status, 201, JSON.stringify(draft.json));
        assert.equal(assignedUser.height, 175);
        assert.equal(assignedUser.currentWeight, 75);
        assert.equal(assignedUser.targetWeight, 70);
        assert.equal(assignedUser.experienceLevel, 'beginner');

        const completed = await send(
            'POST',
            `${pathFor(assigned, draft.json.data.assessment.id)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        assert.equal(table(User).get(assigned).height, 182);
        assert.equal(table(User).get(assigned).currentWeight, 82);
        assert.equal(table(User).get(assigned).targetWeight, 76);
        assert.equal(table(User).get(assigned).experienceLevel, 'intermediate');

        const correction = await send(
            'POST',
            `${pathFor(assigned, draft.json.data.assessment.id)}/corrections`,
            owner,
            {
                answers: {
                    bodyComposition: { heightCm: null, currentWeightKg: 80, targetWeightKg: null },
                    trainingRecommendations: { recommendedTrainingLevel: 'advanced' },
                },
            }
        );
        assert.equal(correction.status, 201, JSON.stringify(correction.json));
        assert.equal(table(User).get(assigned).height, 182);
        assert.equal(table(User).get(assigned).currentWeight, 82);
        assert.equal(table(User).get(assigned).targetWeight, 76);

        const completedCorrection = await send(
            'POST',
            `${pathFor(assigned, correction.json.data.assessment.id)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(completedCorrection.status, 200, JSON.stringify(completedCorrection.json));
        assert.equal(table(User).get(assigned).height, 182);
        assert.equal(table(User).get(assigned).currentWeight, 80);
        assert.equal(table(User).get(assigned).targetWeight, 76);
        assert.equal(table(User).get(assigned).experienceLevel, 'advanced');

        const targetUpdateCorrection = await send(
            'POST',
            `${pathFor(assigned, completedCorrection.json.data.assessment.id)}/corrections`,
            owner,
            {
                answers: {
                    bodyComposition: { targetWeightKg: 74 },
                },
            }
        );
        assert.equal(targetUpdateCorrection.status, 201, JSON.stringify(targetUpdateCorrection.json));
        assert.equal(table(User).get(assigned).targetWeight, 76);

        const completedTargetUpdate = await send(
            'POST',
            `${pathFor(assigned, targetUpdateCorrection.json.data.assessment.id)}/complete`,
            owner,
            { revision: 1 }
        );
        assert.equal(completedTargetUpdate.status, 200, JSON.stringify(completedTargetUpdate.json));
        assert.equal(table(User).get(assigned).targetWeight, 74);
    });

    await test('transaction failure during profile sync rolls back assessment completion', async () => {
        const draft = await send('POST', pathFor(assigned), owner, {
            idempotencyKey: 'sync-tx-rollback-1',
            answers: {
                trainingBackground: { previousTrainingExperience: 'beginner' },
                physicalAssessment: { mobilityFlexibility: 'good' },
                bodyComposition: { heightCm: 185, currentWeightKg: 85 },
            },
        });
        assert.equal(draft.status, 201, JSON.stringify(draft.json));
        const assessmentId = draft.json.data.assessment.id;

        const originalReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
        const originalStartSession = mongoose.startSession;
        const originalExec = mongoose.Query.prototype.exec;
        let rolledBack = false;

        Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
        mongoose.startSession = async () => ({
            withTransaction: async (fn) => {
                const snapshot = new Map(
                    [...table(TrainingAssessment).entries()].map(([k, v]) => [k, { ...v }])
                );
                try {
                    await fn();
                } catch (err) {
                    rolledBack = true;
                    table(TrainingAssessment).clear();
                    for (const [k, v] of snapshot.entries()) {
                        table(TrainingAssessment).set(k, v);
                    }
                    throw err;
                }
            },
            endSession: async () => {},
        });
        mongoose.Query.prototype.exec = async function mockedFailExec() {
            if (this.model.modelName === 'User' && this.op === 'updateOne') {
                throw new Error('Simulated User profile sync failure');
            }
            return originalExec.apply(this, arguments);
        };

        try {
            const res = await send(
                'POST',
                `${pathFor(assigned, assessmentId)}/complete`,
                owner,
                { revision: 1 }
            );
            assert.equal(res.status, 500);
            assert.equal(rolledBack, true);
            const stored = table(TrainingAssessment).get(assessmentId);
            assert.equal(stored.status, 'draft');
        } finally {
            mongoose.Query.prototype.exec = originalExec;
            mongoose.startSession = originalStartSession;
            if (originalReadyState) {
                Object.defineProperty(mongoose.connection, 'readyState', originalReadyState);
            } else {
                delete mongoose.connection.readyState;
            }
        }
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
