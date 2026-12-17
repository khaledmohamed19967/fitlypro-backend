/**
 * Ensure workout single-current-plan-per-client indexes (Phase 2).
 *
 * Actions:
 *   1. Preflight check: abort if > 1 active PlanAssignment exists for any clientId.
 *   2. Preflight check: abort if > 1 client-scoped Draft WorkoutPlan exists for any draftMeta.clientId.
 *   3. Drop legacy / superseded indexes (`planId_1_clientId_1`, `planId_1_clientId_1_active_unique`) if present.
 *   4. Sync indexes for PlanAssignment, WorkoutPlan, and ClientWorkoutPlanGuard.
 *
 * Usage:
 *   node scripts/ensure-workout-assignment-unique-index.mjs --target=testing --confirm-db-name=<db>
 */

import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import PlanAssignment from '../src/modules/workout-plans/plan-assignment.model.js';
import WorkoutPlan from '../src/modules/workout-plans/workout-plan.model.js';
import ClientWorkoutPlanGuard from '../src/modules/workout-plans/client-workout-plan-guard.model.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';

const parseCliArgs = (argv) => {
    const values = new Map();
    const flags = new Set();

    for (const arg of argv) {
        if (arg === '--' || arg === '') continue;
        if (!arg.startsWith('--')) {
            throw new Error(`Unexpected positional argument: ${arg}`);
        }
        const eq = arg.indexOf('=');
        if (eq !== -1) {
            values.set(arg.slice(0, eq), arg.slice(eq + 1));
        } else {
            flags.add(arg);
        }
    }

    return {
        target: values.get('--target') ?? null,
        confirmDbName: values.get('--confirm-db-name') ?? null,
        dbNameOverride: values.get('--db-name') ?? null,
        confirmProduction: flags.has('--confirm-production-indexes'),
    };
};

const verifyTarget = async (options) => {
    if (!['testing', 'production'].includes(options.target)) {
        throw new Error('Specify --target=testing or --target=production');
    }
    if (!config.database.url) {
        throw new Error('APP_DB_URL / config.database.url is required');
    }

    const uri = new URL(config.database.url);
    if (options.dbNameOverride) {
        if (options.target !== 'testing') {
            throw new Error('--db-name override is only allowed with --target=testing');
        }
        uri.pathname = `/${options.dbNameOverride}`;
    }

    const databaseName = uri.pathname.replace(/^\//, '') || 'test';
    if (!options.confirmDbName || options.confirmDbName !== databaseName) {
        throw new Error('Pass --confirm-db-name matching the target database name');
    }

    let expectedHosts;
    if (options.target === 'testing') {
        if (
            process.env.NODE_ENV === 'production' ||
            process.env.APP_NODE_ENV === 'production'
        ) {
            throw new Error('Refusing Testing target while production mode is active');
        }
        if (uri.hostname.toLowerCase() !== TESTING_HOST) {
            throw new Error('Refusing: configured host is not the designated Testing MongoDB host');
        }
        const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
        expectedHosts = new Set(
            records.map((r) => r.name.toLowerCase().replace(/\.$/, ''))
        );
        const actualHosts = (uri.searchParams.get('hosts') || '')
            .split(',')
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean);
        if (actualHosts.some((h) => !expectedHosts.has(h.split(':')[0]))) {
            throw new Error('Refusing: URI hosts do not match the Testing MongoDB cluster');
        }
    } else {
        if (uri.hostname.toLowerCase() === TESTING_HOST) {
            throw new Error('Refusing Production target on the Testing MongoDB host');
        }
        if (!options.confirmProduction) {
            throw new Error('Production index rollout requires --confirm-production-indexes');
        }
        expectedHosts =
            uri.protocol === 'mongodb+srv:'
                ? new Set(
                      (await dns.resolveSrv(`_mongodb._tcp.${uri.hostname}`)).map((r) =>
                          r.name.toLowerCase().replace(/\.$/, '')
                      )
                  )
                : new Set(
                      (uri.searchParams.get('hosts') || uri.hostname)
                          .split(',')
                          .map((h) => h.trim().toLowerCase().split(':')[0])
                  );
    }

    return { uri: uri.toString(), databaseName, expectedHosts };
};

export async function runEnsureWorkoutPlanIndexes(argv = process.argv.slice(2)) {
    const options = parseCliArgs(argv);
    const verified = await verifyTarget(options);

    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);

    await mongoose.connect(verified.uri, {
        serverSelectionTimeoutMS: 10000,
        autoIndex: false,
        autoCreate: false,
    });

    try {
        if (
            mongoose.connection.name !== verified.databaseName ||
            !verified.expectedHosts.has(
                mongoose.connection.host.toLowerCase().replace(/\.$/, '')
            )
        ) {
            throw new Error(
                'Connected MongoDB identity did not match explicit target confirmation'
            );
        }

        const assignmentCol = mongoose.connection.collection('planassignments');
        const workoutPlanCol = mongoose.connection.collection('workoutplans');

        const [dupAssignments, dupDrafts] = await Promise.all([
            assignmentCol
                .aggregate([
                    { $match: { status: 'active' } },
                    { $group: { _id: '$clientId', count: { $sum: 1 } } },
                    { $match: { count: { $gt: 1 } } },
                ])
                .toArray(),
            workoutPlanCol
                .aggregate([
                    {
                        $match: {
                            status: 'draft',
                            'draftMeta.clientId': { $type: 'objectId' },
                        },
                    },
                    { $group: { _id: '$draftMeta.clientId', count: { $sum: 1 } } },
                    { $match: { count: { $gt: 1 } } },
                ])
                .toArray(),
        ]);

        if (dupAssignments.length > 0 || dupDrafts.length > 0) {
            throw new Error(
                `Abort index sync: found ${dupAssignments.length} client(s) with duplicate active PlanAssignments and ${dupDrafts.length} client(s) with duplicate Drafts. Run scripts/reconcile-workout-plan-single-current.mjs first.`
            );
        }

        const existingAssignmentIndexes = await assignmentCol
            .indexes()
            .catch(() => []);

        const droppedIndexes = [];
        for (const indexName of [
            'planId_1_clientId_1',
            'planId_1_clientId_1_active_unique',
        ]) {
            const found = existingAssignmentIndexes.find((idx) => idx.name === indexName);
            if (found) {
                await assignmentCol.dropIndex(indexName);
                droppedIndexes.push(indexName);
            }
        }

        await PlanAssignment.syncIndexes();
        await WorkoutPlan.syncIndexes();
        await ClientWorkoutPlanGuard.syncIndexes();

        const [afterAssignments, afterPlans, afterGuards] = await Promise.all([
            assignmentCol.indexes(),
            workoutPlanCol.indexes(),
            mongoose.connection.collection('clientworkoutplanguards').indexes(),
        ]);

        const summarize = (list) =>
            list.map((i) => ({
                name: i.name,
                key: i.key,
                unique: Boolean(i.unique),
                partial: i.partialFilterExpression ?? null,
            }));

        return {
            target: options.target,
            databaseName: verified.databaseName,
            droppedIndexes,
            indexes: {
                planassignments: summarize(afterAssignments),
                workoutplans: summarize(afterPlans),
                clientworkoutplanguards: summarize(afterGuards),
            },
        };
    } finally {
        if (mongoose.connection.readyState) {
            await mongoose.disconnect();
        }
    }
}

const isDirectRun =
    process.argv[1] &&
    import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isDirectRun) {
    runEnsureWorkoutPlanIndexes()
        .then((report) => {
            console.log(JSON.stringify(report, null, 2));
        })
        .catch((err) => {
            console.error(`Index rollout failed: ${err?.message ?? String(err)}`);
            process.exitCode = 1;
        });
}
