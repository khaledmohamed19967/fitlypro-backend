/**
 * Client update validation and atomic User + NutritionProfile writes.
 * Runs the real route handlers against an in-memory Mongoose store (no database, no server).
 *
 * Run: node scripts/test-client-update-integrity.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import User from '../src/modules/users/user.model.js';
import clientRoutes from '../src/modules/clients/client.routes.js';
import clientService from '../src/modules/clients/client.service.js';
import {
    validateCreateClient,
    validateUpdateClient,
    validateUpdateClientPlan,
} from '../src/modules/clients/client.validator.js';
import NutritionProfile from '../src/modules/nutrition-profiles/nutrition-profile.model.js';
import nutritionProfileRoutes from '../src/modules/nutrition-profiles/nutrition-profile.routes.js';
import nutritionProfileService from '../src/modules/nutrition-profiles/nutrition-profile.service.js';
import {
    NUTRITION_LIST_ITEM_MAX_LENGTH,
    NUTRITION_LIST_MAX_ITEMS,
} from '../src/modules/nutrition-profiles/nutrition-profile.constants.js';
import { validateUpsertNutritionProfile } from '../src/modules/nutrition-profiles/nutrition-profile.validator.js';
import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import { HEALTH_OPTION_SELECTION_MAX } from '../src/modules/health-reference/health-reference.constants.js';
import {
    dedupeObjectIdStrings,
    validateHealthOptionIdsForCategory,
} from '../src/modules/health-reference/health-reference.helpers.js';
import { healthOptionIdList } from '../src/modules/health-reference/health-reference.validator.js';
import AvatarUpload from '../src/modules/avatars/avatar-upload.model.js';
import { AVATAR_UPLOAD_SCOPES } from '../src/modules/avatars/avatar-upload.constants.js';

// ---------------------------------------------------------------------------
// In-memory transactional store
// ---------------------------------------------------------------------------

const store = new Map();
const ops = [];
const events = [];
let topology = 'ReplicaSetWithPrimary';
let activeSession = null;
let hooks = {};

const table = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
};

const rowsFor = (name, session) => {
    const rows = new Map(table(name));
    for (const [id, row] of session?.pending.get(name) ?? []) rows.set(id, row);
    return rows;
};

const toRaw = (doc) => {
    const raw = doc.toObject({ virtuals: false, depopulate: true });
    raw.createdAt ??= new Date();
    raw.updatedAt ??= raw.createdAt;
    return raw;
};

const put = (Model, data) => {
    const raw = toRaw(new Model(data));
    table(Model.modelName).set(String(raw._id), raw);
    return String(raw._id);
};

const get = (Model, id) => table(Model.modelName).get(String(id));
const profileOf = (clientId) =>
    [...table('NutritionProfile').values()].find((p) => String(p.clientId) === clientId);

const snapshot = () =>
    JSON.stringify(
        ['User', 'NutritionProfile'].map((name) => [...table(name).values()])
    );

const same = (a, b) =>
    a instanceof Date || b instanceof Date
        ? a != null && b != null && new Date(a).getTime() === new Date(b).getTime()
        : String(a) === String(b);

const matches = (row, filter) =>
    Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') return expected.some((branch) => matches(row, branch));
        const actual = row[key];
        if (expected === null) return actual == null;
        if (expected?.$in) return expected.$in.some((item) => same(item, actual));
        if (expected?.$gt) return actual != null && actual > expected.$gt;
        return actual != null && same(actual, expected);
    });

const record = (model, op, session) => {
    ops.push({ model, op, session: session ?? null, inTransaction: Boolean(activeSession) });
};

mongoose.Query.prototype.exec = async function exec() {
    const Model = this.model;
    const options = this.getOptions();
    const session = options.session ?? null;
    const filter = this.cast(Model);
    record(Model.modelName, this.op, session);

    const rows = [...rowsFor(Model.modelName, session).values()].filter((r) => matches(r, filter));

    if (this.op === 'findOneAndUpdate' || this.op === 'updateOne') {
        const row = rows[0];
        if (!row) return this.op === 'updateOne' ? { modifiedCount: 0 } : null;
        const next = { ...row, ...this.getUpdate().$set };
        table(Model.modelName).set(String(row._id), next);
        if (Model.modelName === 'AvatarUpload') {
            const set = this.getUpdate().$set;
            if (set.status === 'consumed') events.push('avatar:claim');
            else if (set.status === 'confirmed') events.push('avatar:release');
            else if (set.consumedByUserId) events.push('avatar:link');
        }
        return this.op === 'updateOne' ? { modifiedCount: 1 } : Model.hydrate({ ...next });
    }

    if (this.op !== 'find' && this.op !== 'findOne') {
        throw new Error(`Unexpected in-memory operation ${this.op} on ${Model.modelName}`);
    }

    const docs = rows.map((row) => {
        if (options.lean) return { ...row };
        const doc = Model.hydrate({ ...row });
        if (session) doc.$session(session);
        return doc;
    });
    const populate = Object.values(this._mongooseOptions.populate ?? {});
    if (populate.length && docs.length) await Model.populate(docs, populate);
    return this.op === 'findOne' ? docs[0] ?? null : docs;
};

mongoose.Model.prototype.save = async function save(options = {}) {
    const name = this.constructor.modelName;
    const session = options.session ?? null;
    record(name, 'save', session);
    await hooks.beforeSave?.(name);
    await this.validate();
    const raw = toRaw(this);
    if (session) {
        if (!session.pending.has(name)) session.pending.set(name, new Map());
        session.pending.get(name).set(String(raw._id), raw);
    } else {
        table(name).set(String(raw._id), raw);
    }
    return this;
};
mongoose.Model.prototype.$save = mongoose.Model.prototype.save;

const originalPopulate = mongoose.Document.prototype.populate;
mongoose.Document.prototype.populate = function populate(...args) {
    events.push('response:populate');
    assert.equal(this.$session(), null, 'response document still holds a session');
    return originalPopulate.apply(this, args);
};

mongoose.connection.getClient = () => ({ topology: { description: { type: topology } } });

const labeledError = (label) => {
    const error = new Error(label);
    error.hasErrorLabel = (value) => value === label;
    return error;
};

mongoose.startSession = async () => {
    events.push('session:start');
    const session = {
        pending: new Map(),
        async withTransaction(fn) {
            for (;;) {
                session.pending = new Map();
                activeSession = session;
                try {
                    await fn(session);
                } catch (error) {
                    activeSession = null;
                    events.push('tx:abort');
                    if (error.hasErrorLabel?.('TransientTransactionError')) {
                        hooks.onRetry?.();
                        continue;
                    }
                    throw error;
                }
                activeSession = null;
                await hooks.beforeCommit?.();
                for (const [name, rows] of session.pending) {
                    for (const [id, row] of rows) table(name).set(id, row);
                }
                events.push('tx:commit');
                return;
            }
        },
        async endSession() {
            events.push('session:end');
        },
    };
    return session;
};

// ---------------------------------------------------------------------------
// Route dispatch
// ---------------------------------------------------------------------------

const routeHandlers = (router, path, method) =>
    router.stack
        .find((layer) => layer.route?.path === path)
        .route.stack.filter((layer) => layer.method === method)
        .map((layer) => layer.handle);

const dispatch = (handlers, { id, userId, body }) =>
    new Promise((resolve) => {
        const req = { params: { id }, user: { id: userId }, body, headers: {}, locale: 'en' };
        let status = 200;
        const res = {
            set() {
                return res;
            },
            status(code) {
                status = code;
                return res;
            },
            json(payload) {
                resolve({ status, json: JSON.parse(JSON.stringify(payload)) });
            },
        };
        let index = 0;
        const next = (error) => {
            if (error) {
                resolve({ status: error.statusCode ?? 500, error });
                return;
            }
            try {
                handlers[index++](req, res, next);
            } catch (err) {
                next(err);
            }
        };
        next();
    });

const clientPut = routeHandlers(clientRoutes, '/:id', 'put');
const nutritionPut = routeHandlers(nutritionProfileRoutes, '/', 'put');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let seq = 0;
const addUser = (role, extra = {}) => {
    seq += 1;
    return put(User, {
        firstName: 'Test',
        lastName: `User${seq}`,
        email: `integrity${seq}@example.com`,
        role,
        ...extra,
    });
};

const owner = addUser('trainer');
const other = addUser('trainer');
const option = (category, code, status = 'active') =>
    put(HealthReferenceOption, { category, code, label: code, status });

const peanut = option('allergy', 'peanut');
const milk = option('allergy', 'milk');
const retired = option('allergy', 'retired', 'inactive');
const vegan = option('dietary_restriction', 'vegan');
const knee = option('body_area', 'knee');
const asthma = option('medical_condition', 'asthma');

const newClient = (profile = { allergies: ['soy'] }) => {
    const id = addUser('client', { trainer: owner, currentWeight: 80 });
    if (profile) put(NutritionProfile, { clientId: id, trainerId: owner, ...profile });
    return id;
};

const newAvatar = (trainerId = owner) => {
    const uploadId = randomUUID();
    const now = new Date();
    const id = put(AvatarUpload, {
        uploadId,
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
        trainerId,
        objectKey: `profile-avatars/trainer/${trainerId}/${uploadId}.jpg`,
        expectedContentType: 'image/jpeg',
        expectedSize: 100,
        status: 'confirmed',
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        confirmedAt: now,
        consumeExpiresAt: new Date(now.getTime() + 60_000),
    });
    return { uploadId, row: () => get(AvatarUpload, id) };
};

const update = (id, body, userId = owner) => dispatch(clientPut, { id, userId, body });
const updateNutrition = (id, body, userId = owner) =>
    dispatch(nutritionPut, { id, userId, body });

const check = (schema, body) =>
    schema.validate(body, { abortEarly: false, stripUnknown: true });

const ids = (n) => Array.from({ length: n }, () => String(new mongoose.Types.ObjectId()));
const items = (n, length = 5) => Array.from({ length: n }, () => 'a'.repeat(length));

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
const test = async (name, fn) => {
    ops.length = 0;
    events.length = 0;
    hooks = {};
    topology = 'ReplicaSetWithPrimary';
    try {
        await fn();
        passed += 1;
        console.log(`PASS: ${name}`);
    } catch (err) {
        failures.push(name);
        console.error(`FAIL: ${name}\n  ${err.stack}`);
    }
};

const assertRolledBack = async (fn, status) => {
    const before = snapshot();
    const res = await fn();
    assert.equal(res.status, status, res.error?.message ?? JSON.stringify(res.json));
    assert.equal(snapshot(), before, 'records changed after a failed update');
    return res;
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

await test('shared limits are 120 characters and 50 items', () => {
    assert.equal(NUTRITION_LIST_ITEM_MAX_LENGTH, 120);
    assert.equal(NUTRITION_LIST_MAX_ITEMS, 50);
    assert.equal(HEALTH_OPTION_SELECTION_MAX, NUTRITION_LIST_MAX_ITEMS);
});

for (const [name, schema] of [
    ['client update', validateUpdateClient],
    ['nutrition profile', validateUpsertNutritionProfile],
]) {
    for (const field of ['allergies', 'dietaryRestrictions']) {
        await test(`${name} enforces ${field} boundaries`, () => {
            assert.equal(check(schema, { [field]: items(50, 120) }).error, undefined);
            assert.equal(check(schema, { [field]: [` ${'a'.repeat(120)} `] }).error, undefined);
            assert.ok(check(schema, { [field]: items(1, 121) }).error);
            assert.ok(check(schema, { [field]: items(51) }).error);
            assert.ok(check(schema, { [field]: ['  '] }).error);
            assert.deepEqual(check(schema, { [field]: [] }).value[field], []);
            assert.deepEqual(check(schema, { [field]: ['soy', 'soy'] }).value[field], ['soy', 'soy']);
        });
    }
}

await test('schema enforces limits on new and changed fields', async () => {
    const base = { clientId: new mongoose.Types.ObjectId(), trainerId: owner };
    for (const field of ['allergies', 'dietaryRestrictions', 'foodPreferences']) {
        await new NutritionProfile({ ...base, [field]: items(50, 120) }).validate();
        await assert.rejects(new NutritionProfile({ ...base, [field]: items(51) }).validate());
        await assert.rejects(new NutritionProfile({ ...base, [field]: items(1, 121) }).validate());

        const doc = NutritionProfile.hydrate({ ...base, [field]: ['ok'] });
        doc[field] = items(51);
        await assert.rejects(doc.validate());
        doc[field] = items(1, 121);
        await assert.rejects(doc.validate());
    }
    for (const field of ['allergyOptionIds', 'dietaryRestrictionOptionIds']) {
        await new NutritionProfile({ ...base, [field]: ids(50) }).validate();
        await assert.rejects(new NutritionProfile({ ...base, [field]: ids(51) }).validate());
        const doc = NutritionProfile.hydrate({ ...base, [field]: [] });
        doc[field] = ids(51);
        await assert.rejects(doc.validate());
    }
});

await test('legacy oversized lists do not block unrelated updates', async () => {
    const client = newClient({
        allergies: items(60),
        dietaryRestrictions: items(1, 150),
        allergyOptionIds: ids(55),
    });
    const res = await updateNutrition(client, { notes: 'still editable' });
    assert.equal(res.status, 200, res.error?.message);
    assert.equal(profileOf(client).allergies.length, 60);

    const atomic = await update(client, { firstName: 'Legacy', dietaryRestrictionOptionIds: [vegan] });
    assert.equal(atomic.status, 200, atomic.error?.message);
    assert.equal(profileOf(client).allergies.length, 60);
});

await test('uppercase health-reference IDs are normalized', async () => {
    const upper = peanut.toUpperCase();
    assert.deepEqual(check(healthOptionIdList, [upper]).value, [peanut]);
    assert.ok(check(healthOptionIdList, [upper, peanut]).error);
    assert.deepEqual(dedupeObjectIdStrings([upper, peanut]), [peanut]);

    const validated = await validateHealthOptionIdsForCategory({
        category: 'allergy',
        requestedIds: [upper],
        fieldName: 'allergyOptionIds',
    });
    assert.deepEqual(validated, [peanut]);
    await assert.rejects(
        validateHealthOptionIdsForCategory({
            category: 'allergy',
            requestedIds: [upper, peanut],
            fieldName: 'allergyOptionIds',
        }),
        (err) => err.statusCode === 400 && err.errors[0].message === 'IDs must be unique'
    );
    await validateHealthOptionIdsForCategory({
        category: 'allergy',
        requestedIds: [retired.toUpperCase()],
        existingIds: [retired],
        fieldName: 'allergyOptionIds',
    });

    const client = newClient();
    const res = await clientService.updateClient(
        client,
        { allergyOptionIds: [upper], injuryAreaOptionIds: [knee.toUpperCase()] },
        owner
    );
    assert.deepEqual(res.allergyOptionIds, [peanut]);
    assert.deepEqual(res.injuryAreaOptionIds, [knee]);

    const http = await updateNutrition(client, { allergyOptionIds: [milk.toUpperCase()] });
    assert.equal(http.status, 200, http.error?.message);
    assert.deepEqual(http.json.data.nutritionProfile.allergyOptionIds, [milk]);
});

await test('unknown fields are rejected on both endpoints', async () => {
    const client = newClient();
    for (const extra of [{ activityLevel: 'sedentary' }, { notes: 'x' }, { email: 'a@b.co' }]) {
        await assertRolledBack(() => update(client, { firstName: 'Nope', ...extra }), 400);
    }
    for (const extra of [{ injuries: 'x' }, { targetWeight: 70 }, { height: 170 }]) {
        await assertRolledBack(() => updateNutrition(client, { notes: 'ok', ...extra }), 400);
    }
});

await test('other client endpoints keep stripping unknown fields', () => {
    const plan = check(validateUpdateClientPlan, { currentWeight: 70, unknownField: 1 });
    assert.equal(plan.error, undefined);
    assert.equal(plan.value.unknownField, undefined);
    const create = check(validateCreateClient, {
        firstName: 'New',
        lastName: 'Client',
        email: 'new@example.com',
        password: 'secret123',
        primaryFitnessGoal: 'general_fitness',
        unknownField: 1,
    });
    assert.equal(create.error, undefined);
});

await test('empty nutrition profile payloads are rejected', async () => {
    const client = newClient();
    for (const body of [{}, undefined]) {
        const res = await assertRolledBack(() => updateNutrition(client, body), 400);
        assert.equal(res.error.message, 'Validation failed');
    }
    assert.equal((await updateNutrition(client, { activityLevel: null })).status, 200);
    assert.equal((await updateNutrition(client, { allergies: [] })).status, 200);
});

await test('Edit Client payload is accepted', async () => {
    const client = newClient();
    const avatar = newAvatar();
    const res = await update(client, {
        firstName: 'Sara',
        lastName: 'Ali',
        phone: '+201000000000',
        phoneCountryIso: 'EG',
        dateOfBirth: '1995-05-05',
        gender: 'female',
        primaryFitnessGoal: 'general_fitness',
        currentWeight: 70,
        targetWeight: 65,
        height: 165,
        experienceLevel: 'beginner',
        additionalNotes: '',
        medicalConditions: 'note',
        injuryAreaOptionIds: [knee],
        injuries: null,
        injuryDetails: 'detail',
        medicalConditionOptionIds: [asthma],
        medicalConditionOther: '',
        allergyOptionIds: [peanut],
        dietaryRestrictionOptionIds: [vegan],
        dietaryRestrictions: [],
        allergies: ['soy, raw', 'kiwi'],
        avatarUploadId: avatar.uploadId,
    });
    assert.equal(res.status, 200, res.error?.message);
    assert.deepEqual(res.json.data.unmappedAllergies, ['soy, raw', 'kiwi']);
});

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

await test('combined update commits both documents in one session', async () => {
    const client = newClient();
    const res = await update(client, {
        firstName: 'Atomic',
        injuryAreaOptionIds: [knee],
        medicalConditionOptionIds: [asthma],
        allergyOptionIds: [peanut],
        dietaryRestrictionOptionIds: [vegan],
        allergies: ['kiwi', 'kiwi'],
    });
    assert.equal(res.status, 200, res.error?.message);
    assert.equal(get(User, client).firstName, 'Atomic');
    assert.deepEqual(profileOf(client).allergies, ['kiwi', 'kiwi']);

    const inTx = ops.filter((op) => op.inTransaction);
    const session = inTx[0].session;
    assert.ok(session);
    assert.ok(inTx.every((op) => op.session === session), 'operation without the transaction session');
    assert.deepEqual(
        inTx.map((op) => `${op.model}.${op.op}`),
        [
            'User.findOne',
            'HealthReferenceOption.find',
            'HealthReferenceOption.find',
            'NutritionProfile.findOne',
            'HealthReferenceOption.find',
            'HealthReferenceOption.find',
            'User.save',
            'NutritionProfile.save',
        ]
    );
    assert.ok(ops.filter((op) => !op.inTransaction).every((op) => op.session === null));
    assert.deepEqual(events, ['session:start', 'tx:commit', 'session:end', 'response:populate']);
});

await test('combined update creates a missing nutrition profile', async () => {
    const client = newClient(null);
    const res = await update(client, { dietaryRestrictions: ['low salt'] });
    assert.equal(res.status, 200, res.error?.message);
    assert.equal(String(profileOf(client).trainerId), owner);
    assert.deepEqual(res.json.data.unmappedDietaryRestrictions, ['low salt']);
});

await test('invalid nutrition selections fail before any write', async () => {
    const client = newClient();
    for (const patch of [
        { allergyOptionIds: ids(1) },
        { allergyOptionIds: [vegan] },
        { allergyOptionIds: [retired] },
        { dietaryRestrictionOptionIds: [peanut] },
    ]) {
        ops.length = 0;
        await assertRolledBack(() => update(client, { firstName: 'Nope', ...patch }), 400);
        assert.ok(!ops.some((op) => op.op === 'save'));
    }
});

await test('model validation runs on both documents before writes', async () => {
    const client = newClient();
    const before = snapshot();
    await assert.rejects(
        clientService.updateClient(client, { firstName: 'Nope', allergies: items(51) }, owner),
        (err) => err.statusCode === 400 && err.errors[0].field === 'allergies'
    );
    await assert.rejects(
        clientService.updateClient(client, { firstName: 'x'.repeat(500), allergies: ['a'] }, owner),
        (err) => err.statusCode === 400
    );
    assert.ok(!ops.some((op) => op.op === 'save'));
    assert.equal(snapshot(), before);
});

for (const model of ['User', 'NutritionProfile']) {
    await test(`failed ${model} save rolls back both documents`, async () => {
        const client = newClient();
        hooks.beforeSave = (name) => {
            if (name === model) throw new Error('write failed');
        };
        await assertRolledBack(() => update(client, { firstName: 'Nope', allergies: ['x'] }), 500);
        assert.ok(events.includes('tx:abort'));
        assert.ok(events.includes('session:end'));
        assert.ok(!events.includes('response:populate'));
    });
}

await test('duplicate nutrition profile creation returns 409', async () => {
    const client = newClient(null);
    hooks.beforeSave = (name) => {
        if (name === 'NutritionProfile') throw Object.assign(new Error('dup'), { code: 11000 });
    };
    await assertRolledBack(() => update(client, { firstName: 'Nope', allergies: ['x'] }), 409);
});

await test('unsupported topology returns 503 without writing', async () => {
    const client = newClient();
    const avatar = newAvatar();
    topology = 'Single';
    await assertRolledBack(
        () => update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId }),
        503
    );
    assert.equal(avatar.row().status, 'confirmed');
});

// ---------------------------------------------------------------------------
// Avatar lifecycle
// ---------------------------------------------------------------------------

await test('avatar is claimed before and linked after commit', async () => {
    const client = newClient();
    const avatar = newAvatar();
    const res = await update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId });
    assert.equal(res.status, 200, res.error?.message);
    assert.deepEqual(events, [
        'avatar:claim',
        'session:start',
        'tx:commit',
        'session:end',
        'avatar:link',
        'response:populate',
    ]);
    assert.equal(get(User, client).avatarKey, avatar.row().objectKey);
    assert.equal(String(avatar.row().consumedByUserId), client);
});

await test('retried transaction reloads documents and claims the avatar once', async () => {
    const client = newClient();
    const avatar = newAvatar();
    let attempts = 0;
    hooks.beforeSave = (name) => {
        if (name === 'NutritionProfile' && attempts++ === 0) {
            throw labeledError('TransientTransactionError');
        }
    };
    hooks.onRetry = () => {
        get(User, client).lastName = 'Concurrent';
    };
    const res = await update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId });
    assert.equal(res.status, 200, res.error?.message);
    assert.equal(attempts, 2);
    assert.equal(res.json.data.lastName, 'Concurrent');
    assert.equal(get(User, client).avatarKey, avatar.row().objectKey);
    assert.equal(events.filter((e) => e === 'avatar:claim').length, 1);
    assert.ok(!events.includes('avatar:release'));
});

await test('failed transaction releases the avatar claim', async () => {
    const client = newClient();
    const avatar = newAvatar();
    await assertRolledBack(
        () => update(client, { allergyOptionIds: [vegan], avatarUploadId: avatar.uploadId }),
        400
    );
    assert.equal(avatar.row().status, 'confirmed');
    assert.equal(avatar.row().consumedAt, null);
    assert.ok(!events.includes('avatar:link'));
});

await test('invalid injury selection is reported before avatar errors', async () => {
    const client = newClient();
    const res = await update(client, {
        allergies: ['x'],
        injuryAreaOptionIds: ids(1),
        avatarUploadId: randomUUID(),
    });
    assert.equal(res.status, 400);
});

for (const [label, makeError] of [
    ['unknown commit result', () => labeledError('UnknownTransactionCommitResult')],
    ['unlabeled commit failure', () => new Error('commit failed')],
]) {
    await test(`${label} keeps the avatar claim`, async () => {
        const client = newClient();
        const avatar = newAvatar();
        hooks.beforeCommit = () => {
            throw makeError();
        };
        const res = await update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId });
        assert.equal(res.status, 503);
        assert.equal(avatar.row().status, 'consumed');
        assert.ok(!events.includes('avatar:release'));
        assert.ok(!events.includes('avatar:link'));
    });
}

await test('transient commit failure releases the avatar claim', async () => {
    const client = newClient();
    const avatar = newAvatar();
    hooks.beforeCommit = () => {
        throw labeledError('TransientTransactionError');
    };
    await assertRolledBack(
        () => update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId }),
        500
    );
    assert.equal(avatar.row().status, 'confirmed');
});

// ---------------------------------------------------------------------------
// Ownership and compatibility
// ---------------------------------------------------------------------------

await test('ownership failures write nothing and claim no avatar', async () => {
    const client = newClient();
    const unassigned = addUser('client', { trainer: null });
    const avatar = newAvatar(other);
    for (const [id, caller] of [
        [client, other],
        [unassigned, other],
    ]) {
        await assertRolledBack(
            () => update(id, { allergies: ['x'], avatarUploadId: avatar.uploadId }, caller),
            403
        );
        await assertRolledBack(() => updateNutrition(id, { allergies: ['x'] }, caller), 403);
    }
    assert.equal(avatar.row().status, 'confirmed');
    assert.deepEqual(events, []);
    await assertRolledBack(() => update(ids(1)[0], { allergies: ['x'] }), 404);
});

await test('ownership is rechecked inside the transaction', async () => {
    const client = newClient();
    const avatar = newAvatar();
    const start = mongoose.startSession;
    mongoose.startSession = async () => {
        get(User, client).trainer = new mongoose.Types.ObjectId(other);
        return start();
    };
    try {
        const res = await update(client, { allergies: ['x'], avatarUploadId: avatar.uploadId });
        assert.equal(res.status, 403);
    } finally {
        mongoose.startSession = start;
    }
    assert.deepEqual(profileOf(client).allergies, ['soy']);
    assert.equal(avatar.row().status, 'confirmed');
});

await test('response contract matches a non-transactional update', async () => {
    const client = newClient({ allergies: ['soy'], allergyOptionIds: [peanut] });
    const plain = await update(client, { firstName: 'Plain' });
    const atomic = await update(client, { firstName: 'Plain', allergies: ['soy'] });
    assert.equal(atomic.status, 200);
    assert.deepEqual(Object.keys(atomic.json), Object.keys(plain.json));
    assert.equal(atomic.json.message, 'Client updated successfully');
    assert.deepEqual(Object.keys(atomic.json.data), Object.keys(plain.json.data));
    assert.deepEqual(atomic.json.data, plain.json.data);
});

await test('updates without nutrition fields skip transactions', async () => {
    const client = newClient(null);
    const avatar = newAvatar();
    topology = 'Single';
    const res = await update(client, {
        firstName: 'Simple',
        injuryAreaOptionIds: [knee],
        avatarUploadId: avatar.uploadId,
    });
    assert.equal(res.status, 200, res.error?.message);
    assert.equal(res.json.data.firstName, 'Simple');
    assert.equal(profileOf(client), undefined);
    assert.deepEqual(events, ['avatar:claim', 'avatar:link', 'response:populate']);
    assert.ok(ops.every((op) => op.session === null));
});

await test('non-transactional save failure still releases the avatar', async () => {
    const client = newClient();
    const avatar = newAvatar();
    hooks.beforeSave = () => {
        throw new Error('write failed');
    };
    await assertRolledBack(
        () => update(client, { firstName: 'Nope', avatarUploadId: avatar.uploadId }),
        500
    );
    assert.equal(avatar.row().status, 'confirmed');
});

await test('standalone nutrition profile upsert is unchanged', async () => {
    const client = newClient(null);
    const created = await nutritionProfileService.upsertNutritionProfile(
        client,
        { allergies: [' a ', 'a'], notes: '' },
        owner
    );
    assert.deepEqual(created.allergies, ['a', 'a']);
    assert.equal(created.notes, null);
    await assert.rejects(
        nutritionProfileService.upsertNutritionProfile(client, {}, owner),
        (err) => err.statusCode === 400
    );
    assert.ok(ops.every((op) => op.session === null));
});

assert.equal(mongoose.connection.readyState, 0);
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
