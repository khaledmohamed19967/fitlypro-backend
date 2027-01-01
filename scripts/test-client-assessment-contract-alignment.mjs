/**
 * Client Assessment current-contract alignment checks.
 * Runs the real Express app against an in-memory Mongoose store (no database).
 *
 * Run: node scripts/test-client-assessment-contract-alignment.mjs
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
import { CANONICAL_INJURY_CATALOG_CODES } from '../src/modules/health-reference/canonical-injury-options.js';
import {
    CLIENT_ASSESSMENT_ADDITIONAL_GOALS,
    CLIENT_ASSESSMENT_ALLERGIES_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_CONDITIONS_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_CURRENT_ALLERGIES,
    CLIENT_ASSESSMENT_DIET_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_EATING_BEHAVIORS,
    CLIENT_ASSESSMENT_FOLLOW_UP,
    CLIENT_ASSESSMENT_GOALS,
    CLIENT_ASSESSMENT_INJURIES,
    CLIENT_ASSESSMENT_INJURIES_OTHER_MAX_LENGTH,
    CLIENT_ASSESSMENT_LEGACY_ALLERGIES,
    CLIENT_ASSESSMENT_LEGACY_GOALS,
    CLIENT_ASSESSMENT_MACRO_FOCUS,
    CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE,
    CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE_DETAILS_MAX_LENGTH,
    CLIENT_ASSESSMENT_PHASES,
    CLIENT_ASSESSMENT_PRIMARY_GOAL_OTHER_MAX_LENGTH,
    CLIENT_ASSESSMENT_PRIMARY_GOALS,
    emptyClientAssessmentAnswers,
} from '../src/modules/client-assessments/client-assessment.constants.js';
import { mapClientAssessmentToPublic } from '../src/modules/client-assessments/client-assessment.mapper.js';
import {
    validateCreateClientAssessment,
    validateUpdateClientAssessment,
} from '../src/modules/client-assessments/client-assessment.validator.js';

const FRONTEND_ANSWER_KEYS = [
    'primaryGoal',
    'primaryGoalOther',
    'goals',
    'symptoms',
    'symptomsOther',
    'injuries',
    'injuriesOther',
    'nutritionExperience',
    'nutritionExperienceDetails',
    'sleep',
    'activity',
    'stress',
    'conditions',
    'conditionsDetails',
    'allergies',
    'allergiesDetails',
    'medications',
    'medicationsDetails',
    'supplements',
    'supplementsDetails',
    'mealFrequency',
    'hydration',
    'caffeine',
    'breakfast',
    'lunch',
    'dinner',
    'eatingBehaviors',
    'dietDetails',
    'nutritionPhase',
    'macroFocus',
    'followUp',
];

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
        email: `assessment-align${seq}@example.com`,
        role,
        isActive: true,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const assigned = addUser('client', { trainer: owner });
const deactivated = addUser('client', { trainer: owner, isActive: false });

for (const code of CANONICAL_INJURY_CATALOG_CODES) {
    put(HealthReferenceOption, {
        category: 'body_area',
        code,
        label: code,
        status: 'active',
        sortOrder: 1,
    });
}
put(HealthReferenceOption, {
    category: 'allergy',
    code: 'peanuts',
    label: 'Peanut Allergy',
    status: 'active',
    sortOrder: 1,
});

const currentFrontendAnswers = () => ({
    ...emptyClientAssessmentAnswers(),
    primaryGoal: 'other',
    primaryGoalOther: 'Custom primary goal',
    goals: ['muscle_definition', 'sleep_quality'],
    symptoms: ['low_energy'],
    injuries: ['knee', 'other'],
    injuriesOther: 'Old ACL strain',
    nutritionExperience: 'followed_plan_maintained_results',
    nutritionExperienceDetails: 'Kept results for six months',
    sleep: 'fair',
    activity: 'lightly_active',
    stress: 'moderate',
    conditions: ['diabetes', 'other'],
    conditionsDetails: 'Managed with diet',
    allergies: ['peanuts', 'other'],
    allergiesDetails: 'Mild reaction',
    medications: 'reported',
    medicationsDetails: 'Metformin',
    supplements: ['creatine'],
    supplementsDetails: 'Daily',
    mealFrequency: 'three_structured_meals',
    hydration: 'moderate',
    caffeine: 'one_to_two_cups',
    breakfast: 'high_protein',
    lunch: 'protein_greens_salad',
    dinner: 'balanced_whole_foods',
    eatingBehaviors: ['none'],
    dietDetails: 'Prefers home cooking',
    nutritionPhase: 'caloric_deficit',
    macroFocus: 'balanced_macros',
    followUp: 'two_weeks',
});

const historicalAnswers = {
    goals: ['weight_loss_fat_reduction'],
    symptoms: ['chronic_low_energy'],
    nutritionExperience: 'struggled_long_term_adherence',
    sleep: 'poor',
    conditions: ['pcos'],
    allergies: ['dairy_lactose_whey'],
    eatingBehaviors: ['sugar_carb_cravings'],
    nutritionPhase: 'maintenance_reverse',
    macroFocus: 'high_protein_mod_carb_low_fat',
    followUp: 'one_week',
};

const historicalId = putRaw(ClientAssessment, {
    _id: new mongoose.Types.ObjectId(),
    clientId: assigned,
    trainerId: owner,
    status: 'completed',
    answers: historicalAnswers,
    completedAt: new Date('2026-12-12T11:05:00.000Z'),
    correctsAssessmentId: null,
});

const deactivatedDraftId = putRaw(ClientAssessment, {
    _id: new mongoose.Types.ObjectId(),
    clientId: deactivated,
    trainerId: owner,
    status: 'draft',
    answers: { ...emptyClientAssessmentAnswers(), sleep: 'fair' },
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
                payload.idempotencyKey ?? `contract-create-${++createKeySeq}-${Date.now()}`,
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

const joiValidate = (schema, body) =>
    schema.validate(body, { abortEarly: false, stripUnknown: true });

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

let draftId;
let completedId;
let correctionId;

try {
    await test('empty answers and mapper expose all 31 current frontend keys', async () => {
        const empty = emptyClientAssessmentAnswers();
        assert.deepEqual(Object.keys(empty), FRONTEND_ANSWER_KEYS);
        assert.equal(FRONTEND_ANSWER_KEYS.length, 31);

        const mapped = mapClientAssessmentToPublic({
            _id: new mongoose.Types.ObjectId(),
            clientId: assigned,
            trainerId: owner,
            status: 'draft',
            answers: {},
            createdAt: new Date('2026-12-28T09:00:00.000Z'),
            updatedAt: new Date('2026-12-29T16:30:00.000Z'),
            completedAt: null,
            correctsAssessmentId: null,
        });
        assert.deepEqual(Object.keys(mapped.answers), FRONTEND_ANSWER_KEYS);
        assert.equal(mapped.answers.primaryGoal, null);
        assert.equal(mapped.answers.primaryGoalOther, '');
        assert.deepEqual(mapped.answers.injuries, []);
        assert.equal(mapped.answers.injuriesOther, '');
        assert.equal(mapped.answers.nutritionExperienceDetails, '');
        assert.equal(mapped.answers.conditionsDetails, '');
        assert.equal(mapped.answers.allergiesDetails, '');
        assert.equal(mapped.answers.dietDetails, '');
        assert.equal(mapped.answers.nutritionPhase, null);
        assert.equal(mapped.answers.macroFocus, null);
        assert.equal(mapped.answers.followUp, null);
    });

    await test('Joi accepts a full current frontend answers payload', async () => {
        const payload = currentFrontendAnswers();
        assert.deepEqual(Object.keys(payload), FRONTEND_ANSWER_KEYS);
        const created = joiValidate(validateCreateClientAssessment, {
            answers: payload,
            idempotencyKey: 'contract-create-key',
        });
        assert.equal(created.error, undefined, created.error?.message);
        const updated = joiValidate(validateUpdateClientAssessment, {
            answers: payload,
            revision: 1,
        });
        assert.equal(updated.error, undefined, updated.error?.message);
    });

    await test('Joi rejects invalid enums, unknown keys, invalid types, duplicates, and none combinations', async () => {
        const cases = [
            { answers: { primaryGoal: 'fat_loss' } },
            { answers: { goals: ['fat_loss'] } },
            { answers: { injuries: ['hand'] } },
            { answers: { nutritionExperience: 'unknown_experience' } },
            { answers: { conditions: ['asthma'] } },
            { answers: { allergies: ['lactose'] } },
            { answers: { eatingBehaviors: ['late_night'] } },
            { answers: { unexpectedField: true } },
            { answers: { primaryGoalOther: 12 } },
            { answers: { injuries: 'knee' } },
            { answers: { dietDetails: ['notes'] } },
            { answers: { goals: ['muscle_definition', 'muscle_definition'] } },
            { answers: { injuries: ['none', 'knee'] } },
            { answers: { allergies: ['none', 'peanuts'] } },
            { answers: { eatingBehaviors: ['none', 'late_night_snacking'] } },
        ];
        for (const body of cases) {
            const result = joiValidate(validateCreateClientAssessment, {
                ...body,
                idempotencyKey: 'contract-create-key',
            });
            assert.ok(result.error, JSON.stringify(body));
        }
    });

    await test('Joi accepts historical payloads and historical intervention fields', async () => {
        const historical = joiValidate(validateCreateClientAssessment, {
            answers: historicalAnswers,
            idempotencyKey: 'contract-historical-key',
        });
        assert.equal(historical.error, undefined, historical.error?.message);

        const intervention = joiValidate(validateCreateClientAssessment, {
            answers: {
                nutritionPhase: 'caloric_surplus',
                macroFocus: 'high_protein_low_carb_med_fat',
                followUp: 'four_weeks',
            },
            idempotencyKey: 'contract-intervention-key',
        });
        assert.equal(intervention.error, undefined, intervention.error?.message);
    });

    await test('create with no answers returns current unanswered defaults', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {});
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const answers = res.json.data.assessment.answers;
        assert.deepEqual(Object.keys(answers), FRONTEND_ANSWER_KEYS);
        assert.equal(answers.primaryGoal, null);
        assert.equal(answers.primaryGoalOther, '');
        assert.deepEqual(answers.injuries, []);
        assert.equal(answers.injuriesOther, '');
        assert.equal(answers.nutritionExperienceDetails, '');
        assert.equal(answers.conditionsDetails, '');
        assert.equal(answers.allergiesDetails, '');
        assert.equal(answers.dietDetails, '');
        draftId = res.json.data.assessment.id;
    });

    await test('create persists a full current frontend answers payload', async () => {
        const payload = currentFrontendAnswers();
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: payload,
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.deepEqual(res.json.data.assessment.answers, payload);
    });

    await test('every current primaryGoal, additional goal, injury, nutritionExperience, condition, catalog allergy, and eatingBehavior none is accepted', async () => {
        for (const value of CLIENT_ASSESSMENT_PRIMARY_GOALS) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { primaryGoal: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.primaryGoal, value);
        }

        for (const value of CLIENT_ASSESSMENT_ADDITIONAL_GOALS) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { goals: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.goals, [value]);
        }

        for (const value of CLIENT_ASSESSMENT_INJURIES) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { injuries: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.injuries, [value]);
        }

        for (const value of CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { nutritionExperience: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.nutritionExperience, value);
        }

        for (const value of ['diabetes', 'other']) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { conditions: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.conditions, [value]);
        }

        for (const value of CLIENT_ASSESSMENT_CURRENT_ALLERGIES) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { allergies: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.allergies, [value]);
        }

        const noneBehaviors = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { eatingBehaviors: ['none'] } }
        );
        assert.equal(noneBehaviors.status, 200, JSON.stringify(noneBehaviors.json));
        assert.deepEqual(noneBehaviors.json.data.assessment.answers.eatingBehaviors, [
            'none',
        ]);
        assert.ok(CLIENT_ASSESSMENT_EATING_BEHAVIORS.includes('none'));
    });

    await test('historical enum values remain accepted and readable', async () => {
        for (const value of CLIENT_ASSESSMENT_LEGACY_GOALS) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { goals: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.goals, [value]);
        }

        for (const value of CLIENT_ASSESSMENT_LEGACY_ALLERGIES) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { allergies: [value] } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.deepEqual(res.json.data.assessment.answers.allergies, [value]);
        }

        const detail = await request(
            'GET',
            `/clients/${assigned}/assessments/${historicalId}`,
            owner
        );
        assert.equal(detail.status, 200, JSON.stringify(detail.json));
        assert.deepEqual(detail.json.data.assessment.answers.goals, [
            'weight_loss_fat_reduction',
        ]);
        assert.deepEqual(detail.json.data.assessment.answers.symptoms, [
            'chronic_low_energy',
        ]);
        assert.deepEqual(detail.json.data.assessment.answers.allergies, [
            'dairy_lactose_whey',
        ]);
        assert.equal(detail.json.data.assessment.answers.nutritionPhase, 'maintenance_reverse');
        assert.equal(
            detail.json.data.assessment.answers.macroFocus,
            'high_protein_mod_carb_low_fat'
        );
        assert.equal(detail.json.data.assessment.answers.followUp, 'one_week');
        assert.equal(detail.json.data.assessment.answers.primaryGoal, null);
        assert.equal(detail.json.data.assessment.answers.dietDetails, '');
        assert.deepEqual(detail.json.data.assessment.answers.injuries, []);
    });

    await test('details fields accept empty strings and max lengths, and reject overlong or non-string values', async () => {
        const maxCases = [
            ['primaryGoalOther', CLIENT_ASSESSMENT_PRIMARY_GOAL_OTHER_MAX_LENGTH],
            ['injuriesOther', CLIENT_ASSESSMENT_INJURIES_OTHER_MAX_LENGTH],
            [
                'nutritionExperienceDetails',
                CLIENT_ASSESSMENT_NUTRITION_EXPERIENCE_DETAILS_MAX_LENGTH,
            ],
            ['conditionsDetails', CLIENT_ASSESSMENT_CONDITIONS_DETAILS_MAX_LENGTH],
            ['allergiesDetails', CLIENT_ASSESSMENT_ALLERGIES_DETAILS_MAX_LENGTH],
            ['dietDetails', CLIENT_ASSESSMENT_DIET_DETAILS_MAX_LENGTH],
        ];

        for (const [field, max] of maxCases) {
            const accepted = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { [field]: 'a'.repeat(max) } }
            );
            assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
            assert.equal(accepted.json.data.assessment.answers[field].length, max);

            const empty = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { [field]: '' } }
            );
            assert.equal(empty.status, 200, JSON.stringify(empty.json));
            assert.equal(empty.json.data.assessment.answers[field], '');

            const tooLong = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { [field]: 'a'.repeat(max + 1) } }
            );
            assert.equal(tooLong.status, 400, JSON.stringify(tooLong.json));

            const invalidType = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { [field]: 12 } }
            );
            assert.equal(invalidType.status, 400, JSON.stringify(invalidType.json));
        }
    });

    await test('exclusive none is enforced for injuries, allergies, and eatingBehaviors', async () => {
        const injuries = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { injuries: ['none', 'knee'] } }
        );
        assert.equal(injuries.status, 400, JSON.stringify(injuries.json));

        const allergies = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { allergies: ['none', 'milk'] } }
        );
        assert.equal(allergies.status, 400, JSON.stringify(allergies.json));

        const behaviors = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { eatingBehaviors: ['none', 'late_night_snacking'] } }
        );
        assert.equal(behaviors.status, 400, JSON.stringify(behaviors.json));
    });

    await test('duplicate multi-select values are rejected', async () => {
        const goals = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { goals: ['strength', 'strength'] } }
        );
        assert.equal(goals.status, 400, JSON.stringify(goals.json));

        const injuries = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { injuries: ['knee', 'knee'] } }
        );
        assert.equal(injuries.status, 400, JSON.stringify(injuries.json));

        const allergies = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { allergies: ['soy', 'soy'] } }
        );
        assert.equal(allergies.status, 400, JSON.stringify(allergies.json));
    });

    await test('partial PATCH preserves omitted fields and details survive selection changes', async () => {
        const seeded = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    primaryGoal: 'other',
                    primaryGoalOther: 'Keep this text',
                    injuries: ['other'],
                    injuriesOther: 'Keep injury notes',
                    nutritionExperience: 'other',
                    nutritionExperienceDetails: 'Keep experience notes',
                    conditions: ['diabetes'],
                    conditionsDetails: 'Keep condition notes',
                    allergies: ['sesame'],
                    allergiesDetails: 'Keep allergy notes',
                    eatingBehaviors: ['late_night_snacking'],
                    dietDetails: 'Keep diet notes',
                    sleep: 'optimal',
                },
            }
        );
        assert.equal(seeded.status, 200, JSON.stringify(seeded.json));

        const partial = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            { answers: { hydration: 'excellent' } }
        );
        assert.equal(partial.status, 200, JSON.stringify(partial.json));
        assert.equal(partial.json.data.assessment.answers.hydration, 'excellent');
        assert.equal(partial.json.data.assessment.answers.primaryGoalOther, 'Keep this text');
        assert.equal(partial.json.data.assessment.answers.injuriesOther, 'Keep injury notes');
        assert.equal(
            partial.json.data.assessment.answers.nutritionExperienceDetails,
            'Keep experience notes'
        );
        assert.equal(
            partial.json.data.assessment.answers.conditionsDetails,
            'Keep condition notes'
        );
        assert.equal(partial.json.data.assessment.answers.allergiesDetails, 'Keep allergy notes');
        assert.equal(partial.json.data.assessment.answers.dietDetails, 'Keep diet notes');
        assert.equal(partial.json.data.assessment.answers.sleep, 'optimal');

        const selectionOnly = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    primaryGoal: 'weight_loss',
                    injuries: ['none'],
                    conditions: ['none_healthy_baseline'],
                    allergies: ['none'],
                    eatingBehaviors: ['none'],
                },
            }
        );
        assert.equal(selectionOnly.status, 200, JSON.stringify(selectionOnly.json));
        assert.equal(
            selectionOnly.json.data.assessment.answers.primaryGoalOther,
            'Keep this text'
        );
        assert.equal(
            selectionOnly.json.data.assessment.answers.injuriesOther,
            'Keep injury notes'
        );
        assert.equal(
            selectionOnly.json.data.assessment.answers.conditionsDetails,
            'Keep condition notes'
        );
        assert.equal(
            selectionOnly.json.data.assessment.answers.allergiesDetails,
            'Keep allergy notes'
        );
        assert.equal(selectionOnly.json.data.assessment.answers.dietDetails, 'Keep diet notes');
    });

    await test('explicit null, empty array, and empty strings clear stored values', async () => {
        const res = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            owner,
            {
                answers: {
                    primaryGoal: null,
                    primaryGoalOther: '',
                    injuries: [],
                    injuriesOther: '',
                    nutritionExperience: null,
                    nutritionExperienceDetails: '',
                    conditionsDetails: '',
                    allergiesDetails: '',
                    dietDetails: '',
                },
            }
        );
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.data.assessment.answers.primaryGoal, null);
        assert.equal(res.json.data.assessment.answers.primaryGoalOther, '');
        assert.deepEqual(res.json.data.assessment.answers.injuries, []);
        assert.equal(res.json.data.assessment.answers.injuriesOther, '');
        assert.equal(res.json.data.assessment.answers.nutritionExperience, null);
        assert.equal(res.json.data.assessment.answers.nutritionExperienceDetails, '');
        assert.equal(res.json.data.assessment.answers.conditionsDetails, '');
        assert.equal(res.json.data.assessment.answers.allergiesDetails, '');
        assert.equal(res.json.data.assessment.answers.dietDetails, '');
        assert.equal(res.json.data.assessment.answers.sleep, 'optimal');
    });

    await test('complete persists current fields and completed records remain immutable', async () => {
        const created = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: currentFrontendAnswers(),
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        completedId = created.json.data.assessment.id;

        const completed = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/complete`,
            owner,
            { answers: { followUp: 'four_weeks' } }
        );
        assert.equal(completed.status, 200, JSON.stringify(completed.json));
        assert.equal(completed.json.data.assessment.status, 'completed');
        assert.equal(completed.json.data.assessment.answers.primaryGoal, 'other');
        assert.equal(completed.json.data.assessment.answers.dietDetails, 'Prefers home cooking');
        assert.equal(completed.json.data.assessment.answers.followUp, 'four_weeks');
        assert.deepEqual(completed.json.data.assessment.answers.allergies, [
            'peanuts',
            'other',
        ]);

        const patch = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${completedId}`,
            owner,
            { answers: { sleep: 'poor' } }
        );
        assert.equal(patch.status, 409, JSON.stringify(patch.json));
    });

    await test('correction starts from empty answers plus payload and leaves the original unchanged', async () => {
        const correction = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {}
        );
        assert.equal(correction.status, 201, JSON.stringify(correction.json));
        assert.equal(correction.json.data.assessment.status, 'draft');
        assert.equal(correction.json.data.assessment.correctsAssessmentId, completedId);
        assert.equal(correction.json.data.assessment.answers.primaryGoal, null);
        assert.deepEqual(correction.json.data.assessment.answers.goals, []);
        assert.equal(correction.json.data.assessment.answers.dietDetails, '');
        correctionId = correction.json.data.assessment.id;

        const withPayload = await request(
            'POST',
            `/clients/${assigned}/assessments/${completedId}/corrections`,
            owner,
            {
                answers: {
                    primaryGoal: 'muscle_gain',
                    injuries: ['none'],
                    allergies: ['eggs'],
                    eatingBehaviors: ['none'],
                    dietDetails: 'Correction notes',
                },
            }
        );
        assert.equal(withPayload.status, 201, JSON.stringify(withPayload.json));
        assert.equal(withPayload.json.data.assessment.answers.primaryGoal, 'muscle_gain');
        assert.deepEqual(withPayload.json.data.assessment.answers.injuries, ['none']);
        assert.equal(withPayload.json.data.assessment.answers.sleep, null);
        assert.equal(withPayload.json.data.assessment.answers.dietDetails, 'Correction notes');

        const original = await request(
            'GET',
            `/clients/${assigned}/assessments/${completedId}`,
            owner
        );
        assert.equal(original.status, 200, JSON.stringify(original.json));
        assert.equal(original.json.data.assessment.status, 'completed');
        assert.equal(original.json.data.assessment.answers.primaryGoal, 'other');
        assert.equal(original.json.data.assessment.correctsAssessmentId, null);
    });

    await test('list and detail return the aligned answer contract', async () => {
        const list = await request('GET', `/clients/${assigned}/assessments`, owner);
        assert.equal(list.status, 200, JSON.stringify(list.json));
        const listed = list.json.data.assessments.find((item) => item.id === completedId);
        assert.ok(listed);
        assert.deepEqual(Object.keys(listed.answers), FRONTEND_ANSWER_KEYS);
        assert.equal(listed.answers.primaryGoal, 'other');

        const detail = await request(
            'GET',
            `/clients/${assigned}/assessments/${correctionId}`,
            owner
        );
        assert.equal(detail.status, 200, JSON.stringify(detail.json));
        assert.deepEqual(Object.keys(detail.json.data.assessment.answers), FRONTEND_ANSWER_KEYS);
    });

    await test('historical intervention values remain accepted on writes', async () => {
        for (const value of CLIENT_ASSESSMENT_PHASES) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { nutritionPhase: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.nutritionPhase, value);
        }
        for (const value of CLIENT_ASSESSMENT_MACRO_FOCUS) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { macroFocus: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.macroFocus, value);
        }
        for (const value of CLIENT_ASSESSMENT_FOLLOW_UP) {
            const res = await request(
                'PATCH',
                `/clients/${assigned}/assessments/${draftId}`,
                owner,
                { answers: { followUp: value } }
            );
            assert.equal(res.status, 200, JSON.stringify(res.json));
            assert.equal(res.json.data.assessment.answers.followUp, value);
        }
        assert.equal(CLIENT_ASSESSMENT_GOALS.length, 15);
    });

    await test('unknown answer keys remain rejected', async () => {
        const res = await request('POST', `/clients/${assigned}/assessments`, owner, {
            answers: { primaryGoal: 'weight_loss', unexpectedField: 'nope' },
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await test('ownership and deactivated-client protections remain intact', async () => {
        const otherTrainer = await request(
            'PATCH',
            `/clients/${assigned}/assessments/${draftId}`,
            other,
            { answers: { primaryGoal: 'weight_loss' } }
        );
        assert.equal(otherTrainer.status, 403, JSON.stringify(otherTrainer.json));

        const deactivatedWrite = await request(
            'PATCH',
            `/clients/${deactivated}/assessments/${deactivatedDraftId}`,
            owner,
            { answers: { primaryGoal: 'weight_loss' } }
        );
        assert.equal(deactivatedWrite.status, 403, JSON.stringify(deactivatedWrite.json));
        assert.equal(deactivatedWrite.json.errors?.[0]?.code, 'CLIENT_DEACTIVATED');

        const deactivatedRead = await request(
            'GET',
            `/clients/${deactivated}/assessments/${deactivatedDraftId}`,
            owner
        );
        assert.equal(deactivatedRead.status, 200, JSON.stringify(deactivatedRead.json));
    });

    await test('model accepts current values and rejects exclusive none combinations', async () => {
        const valid = new ClientAssessment({
            clientId: assigned,
            trainerId: owner,
            answers: currentFrontendAnswers(),
        });
        await valid.validate();

        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    injuries: ['none', 'foot'],
                },
            }).validate()
        );
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    eatingBehaviors: ['none', 'sugar_carb_cravings'],
                },
            }).validate()
        );
        await assert.rejects(
            new ClientAssessment({
                clientId: assigned,
                trainerId: owner,
                answers: {
                    ...emptyClientAssessmentAnswers(),
                    allergies: ['none', 'wheat'],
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
