/**
 * Preflight and explicitly install Nutrition draft/assignment indexes.
 * Dry-run (default): node scripts/ensure-nutrition-draft-indexes.mjs --target=testing
 * Execute:           node scripts/ensure-nutrition-draft-indexes.mjs --target=testing --execute
 * No conflicting records are modified or deleted. No indexes are dropped.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';

export const nutritionDraftIndexes = [
    {
        collection: 'nutritionplans',
        keys: { 'ownership.type': 1, 'ownership.trainerId': 1, status: 1, updatedAt: -1 },
        options: { name: 'trainer_drafts_updated_idx', partialFilterExpression: { status: 'draft' } },
    },
    {
        collection: 'nutritionplans',
        keys: { 'ownership.type': 1, 'ownership.trainerId': 1, 'draftMeta.clientId': 1, updatedAt: -1 },
        options: {
            name: 'trainer_client_drafts_updated_idx',
            partialFilterExpression: { status: 'draft', 'draftMeta.clientId': { $type: 'objectId' } },
        },
    },
    {
        collection: 'nutritionplans',
        keys: { 'draftMeta.clientId': 1 },
        options: {
            unique: true,
            name: 'draftMeta_clientId_1_draft_unique',
            partialFilterExpression: { status: 'draft', 'draftMeta.clientId': { $type: 'objectId' } },
        },
    },
    {
        collection: 'nutritionplanassignments',
        keys: { trainerId: 1, clientId: 1 },
        options: {
            unique: true,
            name: 'trainerId_1_clientId_1_active_unique',
            partialFilterExpression: { status: 'active' },
        },
    },
    {
        collection: 'clientnutritionplanguards',
        keys: { trainerId: 1, clientId: 1 },
        options: { unique: true, name: 'trainerId_1_clientId_1_unique' },
    },
];

const duplicateGroups = async (collection, keyFields, match = {}) =>
    collection.aggregate([
        { $match: match },
        { $group: { _id: keyFields, count: { $sum: 1 }, ids: { $push: '$_id' } } },
        { $match: { count: { $gt: 1 } } },
    ]).toArray();

export const inspectNutritionIndexConflicts = async (db) => {
    const plans = db.collection('nutritionplans');
    const assignments = db.collection('nutritionplanassignments');
    const guards = db.collection('clientnutritionplanguards');
    const [activeAssignmentDuplicates, clientDraftDuplicates, draftAssignmentCoexistence, guardDuplicates] = await Promise.all([
        duplicateGroups(assignments, { trainerId: '$trainerId', clientId: '$clientId' }, { status: 'active' }),
        duplicateGroups(plans, { clientId: '$draftMeta.clientId' }, {
            status: 'draft',
            'draftMeta.clientId': { $type: 'objectId' },
        }),
        plans.aggregate([
            { $match: { status: 'draft', 'draftMeta.clientId': { $type: 'objectId' } } },
            { $lookup: {
                from: 'nutritionplanassignments',
                let: { draftClientId: '$draftMeta.clientId' },
                pipeline: [
                    { $match: { $expr: { $and: [
                        { $eq: ['$clientId', '$$draftClientId'] },
                        { $eq: ['$status', 'active'] },
                    ] } } },
                    { $project: { _id: 1, trainerId: 1, clientId: 1, planId: 1 } },
                ],
                as: 'activeAssignments',
            } },
            { $match: { 'activeAssignments.0': { $exists: true } } },
            { $project: { _id: 1, clientId: '$draftMeta.clientId', activeAssignments: 1 } },
        ]).toArray(),
        duplicateGroups(guards, { trainerId: '$trainerId', clientId: '$clientId' }),
    ]);
    return { activeAssignmentDuplicates, clientDraftDuplicates, draftAssignmentCoexistence, guardDuplicates };
};

const readIndexes = async (collection) => {
    try { return await collection.indexes(); }
    catch (error) { if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') return []; throw error; }
};

const stableJson = (value) => {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

export const ensureNutritionDraftIndexes = async (db, { execute = false } = {}) => {
    const conflicts = await inspectNutritionIndexConflicts(db);
    const conflictCount = Object.values(conflicts).reduce((sum, rows) => sum + rows.length, 0);
    const existingByCollection = {};
    for (const collectionName of new Set(nutritionDraftIndexes.map((index) => index.collection))) {
        existingByCollection[collectionName] = await readIndexes(db.collection(collectionName));
    }

    const indexResults = [];
    const definitionMismatches = [];
    for (const index of nutritionDraftIndexes) {
        const existing = existingByCollection[index.collection].find((entry) => entry.name === index.options.name);
        if (!existing) continue;
        const matches = JSON.stringify(existing.key) === JSON.stringify(index.keys)
            && Boolean(existing.unique) === Boolean(index.options.unique)
            && (!index.options.partialFilterExpression
                || stableJson(existing.partialFilterExpression) === stableJson(index.options.partialFilterExpression));
        if (!matches) definitionMismatches.push({ collection: index.collection, name: index.options.name, actual: existing });
    }
    for (const index of nutritionDraftIndexes) {
        const existing = existingByCollection[index.collection].find((entry) => entry.name === index.options.name);
        if (existing) {
            const matches = JSON.stringify(existing.key) === JSON.stringify(index.keys)
                && Boolean(existing.unique) === Boolean(index.options.unique)
                && (!index.options.partialFilterExpression
                    || stableJson(existing.partialFilterExpression) === stableJson(index.options.partialFilterExpression));
            indexResults.push({ name: index.options.name, state: matches ? 'present' : 'definition-mismatch' });
        } else if (execute && conflictCount === 0 && definitionMismatches.length === 0) {
            await db.collection(index.collection).createIndex(index.keys, index.options);
            indexResults.push({ name: index.options.name, state: 'created' });
        } else {
            indexResults.push({ name: index.options.name, state: 'would-create' });
        }
    }

    if (execute && (conflictCount > 0 || definitionMismatches.length > 0)) {
        return { executed: false, conflicts, definitionMismatches, indexes: indexResults };
    }

    // Verify desired definitions when already present or after explicit creation.
    if (execute) {
        for (const collectionName of Object.keys(existingByCollection)) {
            existingByCollection[collectionName] = await readIndexes(db.collection(collectionName));
        }
        for (const index of nutritionDraftIndexes) {
            const actual = existingByCollection[index.collection].find((entry) => entry.name === index.options.name);
            if (!actual || JSON.stringify(actual.key) !== JSON.stringify(index.keys) || Boolean(actual.unique) !== Boolean(index.options.unique)
                || (index.options.partialFilterExpression && stableJson(actual.partialFilterExpression) !== stableJson(index.options.partialFilterExpression))) {
                throw new Error(`Index verification failed for ${index.options.name}`);
            }
        }
    }

    return { executed: execute, conflicts, definitionMismatches, indexes: indexResults };
};

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectExecution) {
    const execute = process.argv.includes('--execute');
    const testingHost = 'fitlyflow-testing.skptcvb.mongodb.net';
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing Nutrition index operation without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') throw new Error('Refusing Nutrition index operation in production mode');
    const uri = new URL(process.env.APP_DB_URL ?? '');
    if (uri.hostname.toLowerCase() !== testingHost) throw new Error(`Refusing unexpected MongoDB host: ${uri.hostname}`);
    if (!uri.pathname.toLowerCase().includes('test')) throw new Error('Refusing Nutrition index operation unless the database name is explicitly testing-scoped');
    await mongoose.connect(uri.toString(), { autoIndex: false, autoCreate: false });
    try {
        const result = await ensureNutritionDraftIndexes(mongoose.connection.db, { execute });
        console.log(JSON.stringify(result, null, 2));
        if (Object.values(result.conflicts).some((rows) => rows.length > 0) || result.definitionMismatches?.length > 0) process.exitCode = 2;
    } finally {
        await mongoose.disconnect();
    }
}
