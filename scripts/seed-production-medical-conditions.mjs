/**
 * Insert missing `medical_condition` health reference options into Production.
 *
 * Scope: only the `medical_condition` entries from health-reference.seed-data.js,
 * written only to `healthreferenceoptions`. Existing documents are never modified.
 *
 * Dry run (default, read-only):
 *   node scripts/seed-production-medical-conditions.mjs --target=production --confirm-cluster=fitlyprocluster --confirm-db-name=test
 *
 * Write (only after explicit approval, with no backup taken by this workflow):
 *   node scripts/seed-production-medical-conditions.mjs --target=production --confirm-cluster=fitlyprocluster --confirm-db-name=test --execute --confirm-production-write --confirm-no-backup
 *
 * The transaction only rolls back failures that happen before commit. Once
 * committed, the inserted records stay in place and this script cannot undo them.
 *
 * See docs/production-medical-conditions-seed.md.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';
import {
    HEALTH_REFERENCE_CATEGORIES,
    HEALTH_REFERENCE_STATUSES,
} from '../src/modules/health-reference/health-reference.constants.js';

const CATEGORY = 'medical_condition';
const COLLECTION = 'healthreferenceoptions';
const EXPECTED_COUNT = 15;
const EXPECTED_CATALOG_DIGEST = '97dc8d8cb277';

const PRODUCTION = Object.freeze({
    clusterAlias: 'fitlyprocluster',
    srvHost: 'fitlyprocluster.j7uva9a.mongodb.net',
    replicaSet: 'atlas-jxf0sl-shard-0',
    database: 'test',
    apiBase: 'https://fitlypro-backend-production.up.railway.app/api/v1',
});

const ENV_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env.production');

const VALUE_ARGS = new Set(['--target', '--confirm-cluster', '--confirm-db-name']);
const FLAG_ARGS = new Set(['--dry-run', '--execute', '--confirm-production-write', '--confirm-no-backup']);

class SeedError extends Error {}

const redact = (message) =>
    String(message ?? '')
        .replace(/mongodb(\+srv)?:\/\/\S+/gi, '[redacted-uri]')
        .replace(/[^\s:/@]+:[^\s/@]+@/g, '[redacted]@');

const parseArgs = (argv) => {
    const values = new Map();
    const flags = new Set();
    for (const arg of argv) {
        if (arg === '--') continue;
        const eq = arg.indexOf('=');
        const key = eq === -1 ? arg : arg.slice(0, eq);
        if (values.has(key) || flags.has(key)) throw new SeedError(`Duplicate argument: ${key}`);
        if (eq !== -1 && VALUE_ARGS.has(key)) values.set(key, arg.slice(eq + 1).trim());
        else if (eq === -1 && FLAG_ARGS.has(key)) flags.add(key);
        else throw new SeedError(`Unknown or malformed argument: ${key}`);
    }

    if (values.get('--target') !== 'production') {
        throw new SeedError('Specify --target=production');
    }
    if (values.get('--confirm-cluster') !== PRODUCTION.clusterAlias) {
        throw new SeedError(`Pass --confirm-cluster=${PRODUCTION.clusterAlias}`);
    }
    if (values.get('--confirm-db-name') !== PRODUCTION.database) {
        throw new SeedError(`Pass --confirm-db-name=${PRODUCTION.database}`);
    }

    const execute = flags.has('--execute');
    const confirmed = flags.has('--confirm-production-write');
    const noBackupConfirmed = flags.has('--confirm-no-backup');
    if (execute && flags.has('--dry-run')) {
        throw new SeedError('Use either --dry-run or --execute, not both');
    }
    if (execute && !confirmed) {
        throw new SeedError('Write mode requires --execute --confirm-production-write --confirm-no-backup');
    }
    if (execute && !noBackupConfirmed) {
        throw new SeedError('Write mode requires --confirm-no-backup');
    }
    if (!execute && (confirmed || noBackupConfirmed)) {
        throw new SeedError('Write confirmation flags are only valid with --execute');
    }

    return { execute, noBackupConfirmed };
};

const normalizeHost = (host) => String(host).toLowerCase().replace(/\.$/, '');

const loadProductionUri = async () => {
    if (!fs.existsSync(ENV_FILE)) throw new SeedError('Missing .env.production');
    const raw = dotenv.parse(fs.readFileSync(ENV_FILE)).APP_DB_URL;
    if (!raw) throw new SeedError('APP_DB_URL is missing from .env.production');

    let uri;
    try {
        uri = new URL(raw);
    } catch {
        throw new SeedError('APP_DB_URL in .env.production is not a valid URI');
    }
    if (uri.protocol !== 'mongodb+srv:' || normalizeHost(uri.hostname) !== PRODUCTION.srvHost) {
        throw new SeedError('Refusing: APP_DB_URL does not point to the designated Production cluster');
    }
    const database = decodeURIComponent(uri.pathname.replace(/^\//, '')) || 'test';
    if (database !== PRODUCTION.database) {
        throw new SeedError(`Refusing: APP_DB_URL selects database "${database}"`);
    }

    const records = await dns.resolveSrv(`_mongodb._tcp.${PRODUCTION.srvHost}`);
    const hosts = new Set(records.map((record) => normalizeHost(record.name)));
    if (hosts.size === 0) throw new SeedError('Could not resolve the Production cluster hosts');
    return { raw, hosts };
};

const verifyConnection = async (db, hosts) => {
    if (db.databaseName !== PRODUCTION.database) {
        throw new SeedError('Refusing: connected database does not match the confirmed target');
    }
    const hello = await db.command({ hello: 1 });
    const members = (hello.hosts || []).map((member) => normalizeHost(member.split(':')[0]));
    if (
        hello.setName !== PRODUCTION.replicaSet ||
        members.length === 0 ||
        members.some((member) => !hosts.has(member))
    ) {
        throw new SeedError('Refusing: connected replica set is not the designated Production cluster');
    }
};

const computeCatalogDigest = (catalog) =>
    crypto
        .createHash('sha256')
        .update(JSON.stringify(catalog.map(({ code, label, sortOrder }) => [code, label, sortOrder])))
        .digest('hex')
        .slice(0, 12);

const loadCatalog = () => {
    const catalog = HEALTH_REFERENCE_SEED_OPTIONS.filter((item) => item.category === CATEGORY);
    const catalogDigest = computeCatalogDigest(catalog);
    const problems = [];
    if (catalogDigest !== EXPECTED_CATALOG_DIGEST) {
        problems.push(`Catalog digest ${catalogDigest} does not match expected ${EXPECTED_CATALOG_DIGEST}`);
    }
    if (!HEALTH_REFERENCE_CATEGORIES.includes(CATEGORY)) {
        problems.push(`Category ${CATEGORY} is not declared in HEALTH_REFERENCE_CATEGORIES`);
    }
    if (catalog.length !== EXPECTED_COUNT) {
        problems.push(`Seed catalog has ${catalog.length} ${CATEGORY} entries; expected ${EXPECTED_COUNT}`);
    }
    const seen = new Set();
    for (const item of catalog) {
        if (seen.has(item.code)) problems.push(`Duplicate seed code: ${item.code}`);
        seen.add(item.code);
        if (typeof item.code !== 'string' || !item.code.trim() || item.code !== item.code.trim() || item.code.length > 64) {
            problems.push(`Invalid seed code: ${item.code}`);
        }
        if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 120) {
            problems.push(`Invalid seed label for ${item.code}`);
        }
        if (!Number.isFinite(item.sortOrder)) problems.push(`Invalid seed sortOrder for ${item.code}`);
    }
    return { catalog, catalogDigest, problems };
};

const hasUniqueCategoryCodeIndex = async (collection) => {
    const indexes = await collection.indexes();
    return indexes.some(
        (index) =>
            index.unique === true &&
            !index.partialFilterExpression &&
            !index.sparse &&
            JSON.stringify(index.key) === JSON.stringify({ category: 1, code: 1 })
    );
};

const verifyMatchesDeployedApi = async (collection) => {
    const response = await fetch(`${PRODUCTION.apiBase}/health-reference-options?includeInactive=true`, {
        signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new SeedError(`Production API check failed with HTTP ${response.status}`);
    const body = await response.json();
    const apiIds = (body?.data?.options || []).map((option) => String(option.id));
    const dbIds = new Set(
        (await collection.find({}, { projection: { _id: 1 } }).toArray()).map((doc) => String(doc._id))
    );
    if (apiIds.length === 0 || apiIds.length !== dbIds.size || apiIds.some((id) => !dbIds.has(id))) {
        throw new SeedError('Refusing: this database does not match the catalog served by the Production API');
    }
};

const buildPlan = async (collection, catalog, seedProblems, session) => {
    const docs = await collection
        .find({ category: CATEGORY }, { session, projection: { code: 1, label: 1, status: 1, sortOrder: 1 } })
        .toArray();

    const blocking = [...seedProblems];
    const warnings = [];
    const byCode = new Map();
    for (const doc of docs) {
        if (byCode.has(doc.code)) blocking.push(`Duplicate database code: ${doc.code}`);
        byCode.set(doc.code, doc);
    }

    const catalogCodes = new Set(catalog.map((item) => item.code));
    for (const code of byCode.keys()) {
        if (!catalogCodes.has(code)) blocking.push(`Database code not in seed catalog: ${code}`);
    }

    const existing = [];
    const missing = [];
    for (const item of catalog) {
        const doc = byCode.get(item.code);
        if (!doc) {
            missing.push(item);
            continue;
        }
        existing.push({ id: String(doc._id), code: doc.code, label: doc.label, status: doc.status, sortOrder: doc.sortOrder });
        if (doc.label !== item.label) warnings.push(`${item.code}: stored label differs from seed (preserved)`);
        if (doc.sortOrder !== item.sortOrder) warnings.push(`${item.code}: stored sortOrder differs from seed (preserved)`);
        if (!HEALTH_REFERENCE_STATUSES.includes(doc.status)) {
            blocking.push(`${item.code}: invalid stored status`);
        } else if (doc.status !== 'active') {
            warnings.push(`${item.code}: stored status is ${doc.status} (preserved)`);
        }
    }

    return { existing, missing, blocking, warnings };
};

const snapshotExisting = async (collection, session) => {
    const docs = await collection.find({}, { session }).sort({ _id: 1 }).toArray();
    return new Map(docs.map((doc) => [String(doc._id), JSON.stringify(doc)]));
};

const insertMissing = async (collection, items, session) => {
    const now = new Date();
    let inserted = 0;
    for (const item of items) {
        if (item.category !== CATEGORY) throw new SeedError(`Refusing to insert category ${item.category}`);
        const result = await collection.updateOne(
            { category: CATEGORY, code: item.code },
            {
                $setOnInsert: {
                    category: CATEGORY,
                    code: item.code,
                    label: item.label,
                    status: 'active',
                    sortOrder: item.sortOrder,
                    createdAt: now,
                    updatedAt: now,
                    __v: 0,
                },
            },
            { upsert: true, session }
        );
        if (result.modifiedCount !== 0) throw new SeedError(`Unexpected modification for ${item.code}`);
        inserted += result.upsertedCount;
    }
    return inserted;
};

const executePlan = async (client, collection, catalog, seedProblems) => {
    if (computeCatalogDigest(catalog) !== EXPECTED_CATALOG_DIGEST) {
        throw new SeedError(`Refusing to write: catalog digest must be ${EXPECTED_CATALOG_DIGEST}`);
    }
    const session = client.startSession();
    try {
        let inserted = 0;
        await session.withTransaction(
            async () => {
                const plan = await buildPlan(collection, catalog, seedProblems, session);
                if (plan.blocking.length) throw new SeedError(`Aborting write: ${plan.blocking.join('; ')}`);
                const before = await snapshotExisting(collection, session);
                inserted = await insertMissing(collection, plan.missing, session);
                const after = await snapshotExisting(collection, session);
                for (const [id, value] of before) {
                    if (after.get(id) !== value) throw new SeedError(`Existing document ${id} changed; rolling back`);
                }
                if (inserted !== plan.missing.length || after.size !== before.size + inserted) {
                    throw new SeedError('Inserted count mismatch; rolling back');
                }
            },
            { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' }
        );
        return inserted;
    } finally {
        await session.endSession();
    }
};

const main = async () => {
    const options = parseArgs(process.argv.slice(2));
    const { catalog, catalogDigest, problems } = loadCatalog();
    if (options.execute && catalogDigest !== EXPECTED_CATALOG_DIGEST) {
        throw new SeedError(
            `Refusing to write: catalog digest ${catalogDigest} does not match expected ${EXPECTED_CATALOG_DIGEST}`
        );
    }
    const { raw, hosts } = await loadProductionUri();

    const client = new mongoose.mongo.MongoClient(raw, {
        serverSelectionTimeoutMS: 15000,
        readPreference: 'primary',
        appName: 'seed-production-medical-conditions',
    });

    try {
        await client.connect();
        const db = client.db();
        await verifyConnection(db, hosts);

        const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
        if (!exists) throw new SeedError(`Refusing: collection ${COLLECTION} does not exist`);
        const collection = db.collection(COLLECTION);
        await verifyMatchesDeployedApi(collection);

        const seedProblems = [...problems];
        if (!(await hasUniqueCategoryCodeIndex(collection))) {
            seedProblems.push('Missing unique (category, code) index');
        }

        const plan = await buildPlan(collection, catalog, seedProblems);

        const report = {
            mode: options.execute ? 'execute' : 'dry-run',
            target: {
                cluster: PRODUCTION.clusterAlias,
                database: db.databaseName,
                collection: COLLECTION,
                category: CATEGORY,
                matchesDeployedApi: true,
            },
            catalogDigest,
            expected: catalog.length,
            existingCount: plan.existing.length,
            existing: plan.existing,
            missingCount: plan.missing.length,
            missing: plan.missing.map((item) => item.code),
            wouldInsert: plan.missing.map(({ code, label, sortOrder }) => ({
                category: CATEGORY,
                code,
                label,
                status: 'active',
                sortOrder,
            })),
            blockingIssues: plan.blocking,
            warnings: plan.warnings,
        };

        if (!options.execute) {
            console.log(JSON.stringify({ ...report, written: 0 }, null, 2));
            if (plan.blocking.length) process.exitCode = 2;
            return;
        }

        if (plan.blocking.length) {
            console.log(JSON.stringify({ ...report, written: 0 }, null, 2));
            throw new SeedError('Refusing to write while blocking issues exist');
        }

        const written = await executePlan(client, collection, catalog, seedProblems);
        const after = await buildPlan(collection, catalog, seedProblems);
        console.log(
            JSON.stringify(
                {
                    ...report,
                    noBackupConfirmed: options.noBackupConfirmed,
                    written,
                    afterCount: after.existing.length,
                    remainingMissing: after.missing.length,
                },
                null,
                2
            )
        );
        if (after.missing.length) process.exitCode = 2;
    } finally {
        await client.close();
    }
};

main().catch((error) => {
    const detail = error instanceof SeedError ? error.message : `${error?.name || 'Error'}: ${error?.message || ''}`;
    console.error(redact(detail));
    process.exitCode = 1;
});
