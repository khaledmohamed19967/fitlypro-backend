/**
 * Idempotent reconciliation migration for enforcing:
 *   "One Current Workout Plan Per Client"
 *
 * Current-plan candidates per client:
 *   1. PlanAssignment documents with status === 'active'
 *   2. WorkoutPlan documents with status === 'draft' and ObjectId draftMeta.clientId
 *
 * Selection policy (deterministic):
 *   Sort candidates by createdAt DESC, then _id DESC.
 *   - Keep candidates[0] (newest).
 *   - Older active PlanAssignments -> set status = 'cancelled' (preserving dates/progress/logs).
 *   - Older client-scoped Drafts -> delete permanently ONLY if zero PlanAssignment,
 *     WorkoutSession, WorkoutSetLog, or WorkoutPlanVersion rows reference the plan.
 *   - If an older Draft is referenced, abort that client's transaction, preserve all records,
 *     report the conflict, and exit non-zero (unresolved).
 *
 * Usage:
 *   Dry-run (default, zero writes):
 *     node scripts/reconcile-workout-plan-single-current.mjs --target=testing --confirm-db-name=<db> --dry-run
 *   Execute writes:
 *     node scripts/reconcile-workout-plan-single-current.mjs --target=testing --confirm-db-name=<db> --execute
 *
 * Never executed automatically on server startup.
 */

import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import WorkoutPlan from '../src/modules/workout-plans/workout-plan.model.js';
import PlanAssignment from '../src/modules/workout-plans/plan-assignment.model.js';
import WorkoutPlanVersion from '../src/modules/workout-plans/workout-plan-version.model.js';
import WorkoutSession from '../src/modules/workout-plans/workout-session.model.js';
import WorkoutSetLog from '../src/modules/workout-plans/workout-set-log.model.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const DEFAULT_BATCH_SIZE = 50;

const parseCliArgs = (argv) => {
    const flags = new Set();
    const values = new Map();

    for (const arg of argv) {
        if (arg === '--' || arg === '') continue;
        if (!arg.startsWith('--')) {
            throw new Error(`Unexpected positional argument: ${arg}`);
        }
        const eqIndex = arg.indexOf('=');
        if (eqIndex !== -1) {
            const key = arg.slice(0, eqIndex);
            const val = arg.slice(eqIndex + 1);
            values.set(key, val);
        } else {
            flags.add(arg);
        }
    }

    const dryRunFlag = flags.has('--dry-run');
    const executeFlag = flags.has('--execute');
    if (dryRunFlag && executeFlag) {
        throw new Error('Pass either --dry-run or --execute, not both');
    }

    const batchSizeRaw = values.get('--batch-size');
    const batchSize =
        batchSizeRaw != null ? Number.parseInt(batchSizeRaw, 10) : DEFAULT_BATCH_SIZE;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
        throw new Error('--batch-size must be an integer between 1 and 500');
    }

    return {
        target: values.get('--target') ?? null,
        confirmDbName: values.get('--confirm-db-name') ?? null,
        dbNameOverride: values.get('--db-name') ?? null,
        dryRun: !executeFlag,
        execute: executeFlag,
        confirmProductionExecute: flags.has('--confirm-production-execute'),
        batchSize,
    };
};

const verifyAndResolveTarget = async (options) => {
    if (!['testing', 'production'].includes(options.target)) {
        throw new Error('Specify --target=testing or --target=production');
    }
    if (!config.database.url) {
        throw new Error('APP_DB_URL / config.database.url is not configured');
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
        if (options.execute && !options.confirmProductionExecute) {
            throw new Error(
                'Production execution requires explicit --confirm-production-execute'
            );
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

    return {
        uri: uri.toString(),
        databaseName,
        expectedHosts,
    };
};

const toTimestampMs = (dateValue) => {
    if (!dateValue) return 0;
    const ms = new Date(dateValue).getTime();
    return Number.isFinite(ms) ? ms : 0;
};

/**
 * Sort candidates by createdAt DESC, then _id DESC (hex comparison matches ObjectId order).
 */
export const compareCandidatesNewestFirst = (a, b) => {
    const timeDiff = toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt);
    if (timeDiff !== 0) {
        return timeDiff;
    }
    const aId = String(a._id);
    const bId = String(b._id);
    if (bId > aId) return 1;
    if (bId < aId) return -1;
    return 0;
};

const inspectDraftReferences = async (planId, session = null) => {
    const exists = (model, filter) =>
        session ? model.exists(filter).session(session) : model.exists(filter);

    if (session) {
        // MongoDB forbids parallel commands sharing one ClientSession inside a transaction.
        const hasAssignment = await exists(PlanAssignment, { planId });
        const hasSession = await exists(WorkoutSession, { planId });
        const hasSetLog = await exists(WorkoutSetLog, { planId });
        const hasVersion = await exists(WorkoutPlanVersion, { planId });
        return {
            referenced: Boolean(hasAssignment || hasSession || hasSetLog || hasVersion),
            hasAssignment: Boolean(hasAssignment),
            hasSession: Boolean(hasSession),
            hasSetLog: Boolean(hasSetLog),
            hasVersion: Boolean(hasVersion),
        };
    }

    const [hasAssignment, hasSession, hasSetLog, hasVersion] = await Promise.all([
        exists(PlanAssignment, { planId }),
        exists(WorkoutSession, { planId }),
        exists(WorkoutSetLog, { planId }),
        exists(WorkoutPlanVersion, { planId }),
    ]);

    return {
        referenced: Boolean(hasAssignment || hasSession || hasSetLog || hasVersion),
        hasAssignment: Boolean(hasAssignment),
        hasSession: Boolean(hasSession),
        hasSetLog: Boolean(hasSetLog),
        hasVersion: Boolean(hasVersion),
    };
};

const collectConflictGroups = async () => {
    const [activeAssignments, clientDrafts] = await Promise.all([
        PlanAssignment.find({ status: 'active' })
            .select('_id clientId planId trainerId startDate createdAt')
            .lean(),
        WorkoutPlan.find({
            status: 'draft',
            'draftMeta.clientId': { $type: 'objectId' },
        })
            .select('_id name trainerId ownership draftMeta createdAt')
            .lean(),
    ]);

    const byClient = new Map();

    for (const assignment of activeAssignments) {
        const key = String(assignment.clientId);
        if (!byClient.has(key)) byClient.set(key, []);
        byClient.get(key).push({
            kind: 'assignment',
            _id: assignment._id,
            planId: assignment.planId,
            clientId: assignment.clientId,
            createdAt: assignment.createdAt ?? assignment.startDate ?? null,
        });
    }

    for (const draft of clientDrafts) {
        const clientId = draft.draftMeta?.clientId;
        if (!clientId) continue;
        const key = String(clientId);
        if (!byClient.has(key)) byClient.set(key, []);
        byClient.get(key).push({
            kind: 'draft',
            _id: draft._id,
            name: draft.name ?? '',
            clientId,
            createdAt: draft.createdAt ?? null,
        });
    }

    const conflicts = [];
    for (const [clientId, candidates] of byClient.entries()) {
        if (candidates.length <= 1) continue;
        const sorted = [...candidates].sort(compareCandidatesNewestFirst);
        conflicts.push({
            clientId,
            keep: sorted[0],
            retire: sorted.slice(1),
            assignmentCount: candidates.filter((c) => c.kind === 'assignment').length,
            draftCount: candidates.filter((c) => c.kind === 'draft').length,
        });
    }

    conflicts.sort((a, b) => a.clientId.localeCompare(b.clientId));
    return {
        totalActiveAssignments: activeAssignments.length,
        totalClientDrafts: clientDrafts.length,
        totalClientsWithAnyCurrentPlan: byClient.size,
        conflicts,
    };
};

const reconcileSingleClientGroup = async (group, { execute }) => {
    const plannedAssignmentsToCancel = group.retire
        .filter((c) => c.kind === 'assignment')
        .map((c) => String(c._id));
    const plannedDraftsToInspect = group.retire.filter((c) => c.kind === 'draft');

    if (!execute) {
        const blockedDrafts = [];
        const deletableDraftIds = [];
        for (const draft of plannedDraftsToInspect) {
            const refs = await inspectDraftReferences(draft._id);
            if (refs.referenced) {
                blockedDrafts.push({
                    draftId: String(draft._id),
                    ...refs,
                });
            } else {
                deletableDraftIds.push(String(draft._id));
            }
        }

        return {
            clientId: group.clientId,
            status: blockedDrafts.length > 0 ? 'blocked_dry_run' : 'planned',
            keep: { kind: group.keep.kind, id: String(group.keep._id) },
            cancelAssignmentIds: plannedAssignmentsToCancel,
            deleteDraftIds: deletableDraftIds,
            blockedDrafts,
        };
    }

    const topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    const supportsTransactions = ['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType);
    if (!supportsTransactions) {
        throw new Error(
            'Reconciliation execution requires a transaction-capable MongoDB topology'
        );
    }

    const session = await mongoose.startSession();
    try {
        let clientOutcome;
        await session.withTransaction(async () => {
            const blockedDrafts = [];
            const deletedDraftIds = [];
            const cancelledAssignmentIds = [];

            for (const draft of plannedDraftsToInspect) {
                const refs = await inspectDraftReferences(draft._id, session);
                if (refs.referenced) {
                    blockedDrafts.push({
                        draftId: String(draft._id),
                        ...refs,
                    });
                }
            }

            if (blockedDrafts.length > 0) {
                clientOutcome = {
                    clientId: group.clientId,
                    status: 'unresolved_referenced_draft',
                    keep: { kind: group.keep.kind, id: String(group.keep._id) },
                    blockedDrafts,
                };
                return;
            }

            for (const assignmentId of plannedAssignmentsToCancel) {
                const res = await PlanAssignment.updateOne(
                    { _id: assignmentId, status: 'active' },
                    { $set: { status: 'cancelled' } },
                    { session }
                );
                if (res.modifiedCount > 0) {
                    cancelledAssignmentIds.push(assignmentId);
                }
            }

            for (const draft of plannedDraftsToInspect) {
                const res = await WorkoutPlan.deleteOne(
                    {
                        _id: draft._id,
                        status: 'draft',
                        'draftMeta.clientId': group.keep.clientId,
                    },
                    { session }
                );
                if (res.deletedCount > 0) {
                    deletedDraftIds.push(String(draft._id));
                }
            }

            clientOutcome = {
                clientId: group.clientId,
                status: 'reconciled',
                keep: { kind: group.keep.kind, id: String(group.keep._id) },
                cancelledAssignmentIds,
                deletedDraftIds,
            };
        });

        return clientOutcome;
    } catch (error) {
        return {
            clientId: group.clientId,
            status: 'failed',
            keep: { kind: group.keep.kind, id: String(group.keep._id) },
            error: error?.message ?? String(error),
        };
    } finally {
        await session.endSession().catch(() => {});
    }
};

export async function runReconciliation(argv = process.argv.slice(2)) {
    const options = parseCliArgs(argv);
    const verified = await verifyAndResolveTarget(options);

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
                'Connected MongoDB identity did not match explicit target verification'
            );
        }

        const scan = await collectConflictGroups();
        const details = [];

        for (let i = 0; i < scan.conflicts.length; i += options.batchSize) {
            const batch = scan.conflicts.slice(i, i + options.batchSize);
            for (const group of batch) {
                const result = await reconcileSingleClientGroup(group, {
                    execute: options.execute,
                });
                details.push(result);
            }
        }

        const summary = {
            mode: options.execute ? 'execute' : 'dry-run',
            target: options.target,
            databaseName: verified.databaseName,
            totalActiveAssignments: scan.totalActiveAssignments,
            totalClientDrafts: scan.totalClientDrafts,
            totalClientsWithAnyCurrentPlan: scan.totalClientsWithAnyCurrentPlan,
            conflictingClients: scan.conflicts.length,
            reconciledClients: details.filter((d) => d.status === 'reconciled').length,
            plannedClients: details.filter((d) => d.status === 'planned').length,
            unresolvedClients: details.filter(
                (d) =>
                    d.status === 'unresolved_referenced_draft' ||
                    d.status === 'blocked_dry_run'
            ).length,
            failedClients: details.filter((d) => d.status === 'failed').length,
            assignmentsCancelled: details.reduce(
                (sum, d) =>
                    sum +
                    (d.cancelledAssignmentIds?.length ?? d.cancelAssignmentIds?.length ?? 0),
                0
            ),
            draftsDeleted: details.reduce(
                (sum, d) =>
                    sum + (d.deletedDraftIds?.length ?? d.deleteDraftIds?.length ?? 0),
                0
            ),
            details,
        };

        return summary;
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
    runReconciliation()
        .then((summary) => {
            console.log(JSON.stringify(summary, null, 2));
            if (summary.unresolvedClients > 0 || summary.failedClients > 0) {
                process.exitCode = 2;
            }
        })
        .catch((err) => {
            console.error(
                `Workout plan reconciliation failed: ${err?.message ?? String(err)}`
            );
            process.exitCode = 1;
        });
}
