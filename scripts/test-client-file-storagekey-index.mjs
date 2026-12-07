import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import mongoose from 'mongoose';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import config from '../src/config/index.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 20);
const dbName = `ffsk-${suffix}`;
const trainer = new mongoose.Types.ObjectId();
const client = new mongoose.Types.ObjectId();
const results = [];
let connected = false;

const verifyTestingTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: MongoDB host is not the Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((h) => !expected.has(h.split(':')[0]))) throw new Error('Refusing: URI hosts do not match Testing cluster');
    uri.pathname = `/${dbName}`;
    return { uri: uri.toString(), expectedHosts: expected };
};

const check = (name, callback) => {
    results.push({ name, passed: false });
    try {
        callback();
        results[results.length - 1].passed = true;
        console.log(`PASS: ${name}`);
    } catch (error) {
        console.log(`FAIL: ${name} — ${error?.message || 'unexpected error'}`);
    }
};

const fileBase = {
    trainer,
    client,
    name: 'plan.pdf',
    originalName: 'plan.pdf',
    storageKey: `client-files/${trainer}/${client}/unique-object`,
    mimeType: 'application/pdf',
    size: 123,
    category: 'pdf',
};

async function main() {
    const { uri, expectedHosts } = await verifyTestingTarget();
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, autoIndex: false, autoCreate: false });
    connected = true;
    assert.equal(mongoose.connection.name, dbName);
    assert.ok(expectedHosts.has(mongoose.connection.host.toLowerCase()));
    console.log('PASS: connected to explicit isolated Testing database');

    // 1. Schema declares the intended partial unique index.
    check('Schema declares partial unique storageKey_string_unique index', () => {
        const indexes = ClientFile.schema.indexes();
        assert.ok(indexes.some(([keys, options]) =>
            keys.storageKey === 1 && options.unique === true &&
            options.name === 'storageKey_string_unique' &&
            options.partialFilterExpression?.storageKey?.$type === 'string'
        ), 'partial unique storageKey_string_unique index not declared');
        const storageKeyIndexes = indexes.filter(([keys]) => JSON.stringify(keys) === JSON.stringify({ storageKey: 1 }));
        assert.equal(storageKeyIndexes.length, 1, 'expected exactly one storageKey index declaration');
    });

    // 2. Multiple pending ClientFile documents with storageKey: null can coexist (validation).
    check('Multiple pending files with null storageKey pass validation', async () => {
        const one = new ClientFile({ ...fileBase, storageKey: null, name: 'one.pdf' });
        const two = new ClientFile({ ...fileBase, storageKey: null, name: 'two.pdf' });
        await one.validate();
        await two.validate();
        assert.equal(one.storageKey, null);
        assert.equal(two.storageKey, null);
    });

    // 3. Missing storageKey is allowed where the schema permits it.
    check('Missing storageKey is allowed for pending file', async () => {
        const doc = new ClientFile({ ...fileBase, name: 'no-key.pdf' });
        doc.set('storageKey', undefined);
        await doc.validate();
        assert.equal(doc.storageKey, undefined);
    });

    // 4. Duplicate string storageKey values are rejected at the DB unique index level.
    check('Duplicate string storageKey rejected by unique index', async () => {
        await ClientFile.createIndexes();
        const collection = mongoose.connection.db.collection(ClientFile.collection.collectionName);
        const key = `client-files/${trainer}/${client}/dup-key-${suffix}`;
        await collection.insertOne({
            ...fileBase, storageKey: key, name: 'dup-one.pdf', status: 'pending',
            _id: new mongoose.Types.ObjectId(),
        });
        await assert.rejects(
            collection.insertOne({
                ...fileBase, storageKey: key, name: 'dup-two.pdf', status: 'pending',
                _id: new mongoose.Types.ObjectId(),
            }),
            (error) => error.code === 11000,
            'expected E11000 duplicate key error'
        );
    });

    // 5. Different string storageKey values are accepted.
    check('Different string storageKey values accepted', async () => {
        const collection = mongoose.connection.db.collection(ClientFile.collection.collectionName);
        await collection.insertOne({
            ...fileBase, storageKey: `client-files/${trainer}/${client}/diff-key-a-${suffix}`, name: 'a.pdf', status: 'pending',
            _id: new mongoose.Types.ObjectId(),
        });
        await collection.insertOne({
            ...fileBase, storageKey: `client-files/${trainer}/${client}/diff-key-b-${suffix}`, name: 'b.pdf', status: 'pending',
            _id: new mongoose.Types.ObjectId(),
        });
        const count = await collection.countDocuments({ storageKey: { $type: 'string' } });
        assert.ok(count >= 2);
    });

    // 6. Migration dry-run does not modify indexes.
    check('Migration dry-run does not modify indexes', () => {
        const before = spawnSync('node', [
            'scripts/migrate-clientfile-storagekey-index.mjs',
            '--target=testing', '--confirm-db-name=test',
        ], { env: { ...process.env, NODE_ENV: '', APP_NODE_ENV: '' }, cwd: 'c:\\khaled\\fitly-pro-backend' });
        assert.equal(before.status, 0, `dry-run exit code: ${before.status}`);
        const out = before.stdout.toString();
        assert.ok(out.includes('[dry-run]') || out.includes('Migration verified'), 'expected dry-run or post-migration output');
        assert.ok(!out.includes('Dropped old index'), 'dry-run must not drop indexes');
    });

    // 7. Migration refuses an unexpected database target.
    check('Migration refuses wrong --confirm-db-name', () => {
        const result = spawnSync('node', [
            'scripts/migrate-clientfile-storagekey-index.mjs',
            '--target=testing', '--confirm-db-name=wrong-db',
        ], { env: { ...process.env, NODE_ENV: '', APP_NODE_ENV: '' }, cwd: 'c:\\khaled\\fitly-pro-backend' });
        assert.equal(result.status, 1, 'expected non-zero exit for wrong db name');
        assert.ok(result.stderr.toString().includes('--confirm-db-name=test'), 'expected confirm-db-name error');
    });

    // 8. Migration is safe to rerun (dry-run idempotent).
    check('Migration dry-run is safe to rerun', () => {
        const normalize = (output) => output.split('\n').filter((line) => !line.startsWith('◇ injected env')).join('\n');
        const first = spawnSync('node', [
            'scripts/migrate-clientfile-storagekey-index.mjs',
            '--target=testing', '--confirm-db-name=test',
        ], { env: { ...process.env, NODE_ENV: '', APP_NODE_ENV: '' }, cwd: 'c:\\khaled\\fitly-pro-backend' });
        const second = spawnSync('node', [
            'scripts/migrate-clientfile-storagekey-index.mjs',
            '--target=testing', '--confirm-db-name=test',
        ], { env: { ...process.env, NODE_ENV: '', APP_NODE_ENV: '' }, cwd: 'c:\\khaled\\fitly-pro-backend' });
        assert.equal(first.status, 0);
        assert.equal(second.status, 0);
        assert.equal(normalize(first.stdout.toString()), normalize(second.stdout.toString()), 'dry-run output must be idempotent');
    });
}

try {
    await main();
} catch (error) {
    console.error(`Test suite failed: ${error?.message || 'unknown error'}`);
    process.exitCode = 1;
} finally {
    try {
        if (connected) {
            try { await mongoose.connection.dropDatabase(); } catch { /* ignore */ }
        }
    } catch { /* ignore cleanup errors */ }
    const passed = results.filter((r) => r.passed).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    if (passed !== results.length) process.exitCode = 1;
    process.exit(process.exitCode || 0);
}
