import crypto from 'node:crypto';
import NotificationSchedulerLock from './notification-scheduler-lock.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import NotificationRecoveryCursor from './notification-recovery-cursor.model.js';
import NotificationSubscriptionCursor from './notification-subscription-cursor.model.js';
import NotificationScheduledSubscription from './notification-scheduled-subscription.model.js';
import config from '../../config/index.js';
import { processOutboxDrain } from './notification.outbox.service.js';
import { processDueScheduledNotifications } from './notification.subscription-due.service.js';
import { repairSubscriptionSchedules } from './notification.subscription-schedule.service.js';
import { recoverMissingRegistrationNotifications } from './notification.recovery.service.js';
import {
    DRAIN_BUDGET_RATIO,
    NOTIFICATION_TYPES,
    OUTBOX_STATUSES,
    OUTBOX_STALE_PROCESSING_MS,
    RECOVERY_BUDGET_RATIO,
    REGISTRATION_RECOVERY_CURSOR_KEY,
    SAFE_WORKER_BUDGET_MS,
    SCAN_BUDGET_RATIO,
    SCHEDULER_LOCK_KEY,
    SCHEDULER_LOCK_MS,
    SUBSCRIPTION_SCAN_CURSOR_KEY,
    WORKER_TIME_BUDGET_MS,
} from './notification.constants.js';
import { saveOwnedCursor } from './notification.cursor-lease.js';

const acquireSchedulerLock = async (owner, now) => {
    const lockedUntil = new Date(now.getTime() + SCHEDULER_LOCK_MS);
    try {
        const lock = await NotificationSchedulerLock.findOneAndUpdate(
            {
                key: SCHEDULER_LOCK_KEY,
                $or: [{ lockedUntil: { $lte: now } }, { lockedUntil: null }],
            },
            {
                $set: { owner, lockedUntil },
                $setOnInsert: { key: SCHEDULER_LOCK_KEY },
            },
            { upsert: true, returnDocument: 'after' }
        );
        return lock?.owner === owner;
    } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
    }
};

const releaseSchedulerLock = (owner) =>
    NotificationSchedulerLock.updateOne(
        { key: SCHEDULER_LOCK_KEY, owner },
        { $set: { lockedUntil: new Date(0) } }
    );

export const saveSubscriptionScanCursor = (lastClientId, owner, scanDate = undefined, now = new Date()) =>
    saveOwnedCursor(
        NotificationSubscriptionCursor,
        SUBSCRIPTION_SCAN_CURSOR_KEY,
        owner,
        scanDate === undefined ? { lastClientId } : { lastClientId, scanDate },
        now
    );

export const allocateStageBudgets = (totalMs) => {
    const total = Math.max(Number(totalMs) || 0, 0);
    const drainReserveMs = Math.floor(total * DRAIN_BUDGET_RATIO);
    const scanReserveMs = Math.floor(total * SCAN_BUDGET_RATIO);
    const recoveryMaxMs = Math.max(total - drainReserveMs - scanReserveMs, 0);
    return {
        totalMs: total,
        recoveryMaxMs,
        scanReserveMs,
        drainReserveMs,
        recoveryRatio: RECOVERY_BUDGET_RATIO,
    };
};

export const enqueueDueSubscriptionNotifications = async (
    now = new Date(),
    { deadlineAt = null, maxBatches = null, batchSize = 25 } = {}
) =>
    processDueScheduledNotifications({
        now,
        deadlineAt,
        batchSize,
        maxJobs: maxBatches == null ? null : Math.max(batchSize, 1) * maxBatches,
    });

const jobBudgetMs = (overrideMs) => {
    const configured =
        overrideMs ??
        config.notifications.outboxDrainTimeBudgetMs ??
        WORKER_TIME_BUDGET_MS;
    return Math.min(Math.max(configured, 0), SAFE_WORKER_BUDGET_MS);
};

const runStage = async (stage, work, failures) => {
    try {
        return await work();
    } catch (error) {
        failures.push(stage);
        console.warn('[notifications] Job stage failed', {
            stage,
            code: error?.code || error?.name || 'stage_failed',
        });
        return null;
    }
};

const stageStatus = (result, failed, skipped = false) => {
    if (failed) return 'failed';
    if (skipped) return 'skipped';
    if (!result) return 'skipped';
    if (result.acquired === false) return 'skipped';
    if (result.lostOwnership) return 'paused';
    if (result.stoppedForBudget) return 'paused';
    if (result.completedPass === false && (result.scanned > 0 || result.batches > 0)) {
        return 'paused';
    }
    return 'completed';
};

const remainingWork = async (now) => {
    const staleBefore = new Date(now.getTime() - OUTBOX_STALE_PROCESSING_MS);
    const [recoveryCursor, dueJobs, claimableOutbox] = await Promise.all([
        NotificationRecoveryCursor.findOne({ key: REGISTRATION_RECOVERY_CURSOR_KEY })
            .select('lastRequestId')
            .lean(),
        NotificationScheduledSubscription.countDocuments({
            status: { $in: ['pending', 'failed'] },
            scheduledAt: { $lte: now },
            nextRetryAt: { $lte: now },
        }),
        NotificationOutbox.countDocuments({
            $or: [
                {
                    status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED] },
                    nextRetryAt: { $lte: now },
                },
                {
                    status: OUTBOX_STATUSES.PROCESSING,
                    claimedAt: { $lte: staleBefore },
                },
            ],
        }),
    ]);

    return {
        recoveryPassIncomplete: Boolean(recoveryCursor?.lastRequestId),
        subscriptionPassIncomplete: dueJobs > 0,
        dueSubscriptionJobs: dueJobs,
        claimableOutbox,
    };
};

export const runNotificationJobs = async ({
    now = new Date(),
    timeBudgetMs = null,
    recoverFn = recoverMissingRegistrationNotifications,
    enqueueFn = processDueScheduledNotifications,
    drainFn = processOutboxDrain,
    repairFn = repairSubscriptionSchedules,
} = {}) => {
    const owner = crypto.randomUUID();
    const startedAt = Date.now();
    const totalBudgetMs = jobBudgetMs(timeBudgetMs);
    const budgets = allocateStageBudgets(totalBudgetMs);
    const overallDeadlineAt = startedAt + totalBudgetMs;
    const failures = [];
    const stages = [];
    const locked = await acquireSchedulerLock(owner, now);

    try {
        stages.push('recovery');
        const recoveryDeadlineAt = Math.min(
            Date.now() + budgets.recoveryMaxMs,
            overallDeadlineAt - budgets.scanReserveMs - budgets.drainReserveMs
        );
        const recovery = await runStage(
            'recovery',
            () => recoverFn({ deadlineAt: recoveryDeadlineAt, now }),
            failures
        );

        let subscription = {
            scanned: 0,
            enqueued: 0,
            stoppedForBudget: false,
            completedPass: false,
            acquired: false,
        };
        if (locked) {
            stages.push('subscription');
            const dueDeadlineAt = overallDeadlineAt - budgets.drainReserveMs;
            if (Date.now() >= dueDeadlineAt) {
                subscription = {
                    ...subscription,
                    stoppedForBudget: true,
                    acquired: true,
                };
            } else {
                subscription =
                    (await runStage(
                        'subscription',
                        () => enqueueFn(now, { deadlineAt: dueDeadlineAt }),
                        failures
                    )) || subscription;
                if (
                    subscription &&
                    !subscription.stoppedForBudget &&
                    Date.now() + 250 < dueDeadlineAt
                ) {
                    await runStage(
                        'subscription-repair',
                        () => repairFn({ deadlineAt: dueDeadlineAt }),
                        failures
                    );
                }
            }
        }

        stages.push('drain');
        const remainingMs = Math.max(overallDeadlineAt - Date.now(), 0);
        const delivery = await runStage(
            'drain',
            () => drainFn({ now, timeBudgetMs: remainingMs }),
            failures
        );

        const remaining = await remainingWork(now).catch(() => ({
            recoveryPassIncomplete: null,
            subscriptionPassIncomplete: null,
            claimableOutbox: null,
        }));

        const result = {
            ok: failures.length === 0,
            locked,
            scanned: subscription.scanned,
            enqueued: subscription.enqueued,
            recovery: recovery
                ? {
                      ...recovery,
                      status: stageStatus(recovery, failures.includes('recovery')),
                  }
                : { status: 'failed' },
            subscription: {
                ...subscription,
                status: stageStatus(
                    subscription,
                    failures.includes('subscription'),
                    !locked
                ),
            },
            delivery: delivery
                ? {
                      ...delivery,
                      status: stageStatus(delivery, failures.includes('drain')),
                  }
                : { status: 'failed' },
            budgets: {
                totalMs: budgets.totalMs,
                recoveryMaxMs: budgets.recoveryMaxMs,
                scanReserveMs: budgets.scanReserveMs,
                drainReserveMs: budgets.drainReserveMs,
            },
            remainingWork: remaining,
            stages,
            failures,
            stoppedForBudget:
                Boolean(recovery?.stoppedForBudget) ||
                Boolean(subscription.stoppedForBudget) ||
                Boolean(delivery?.stoppedForBudget),
        };

        console.info('[notifications] Job finished', {
            ok: result.ok,
            locked: result.locked,
            recoveryStatus: result.recovery.status,
            recovered: recovery?.recovered ?? 0,
            subscriptionStatus: result.subscription.status,
            scanned: result.scanned,
            enqueued: result.enqueued,
            subscriptionCompleted: Boolean(subscription.completedPass),
            drainStatus: result.delivery.status,
            drained: delivery?.claimed ?? 0,
            sent: delivery?.sent ?? 0,
            retried: delivery?.retried ?? 0,
            skipped: delivery?.skipped ?? 0,
            failures: result.failures,
            stoppedForBudget: result.stoppedForBudget,
            remainingWork: result.remainingWork,
        });

        return result;
    } finally {
        if (locked) await releaseSchedulerLock(owner);
    }
};
