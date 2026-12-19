import crypto from 'node:crypto';
import mongoose from 'mongoose';
import User from '../users/user.model.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import { utcCalendarDayMs } from '../clients/client.subscription-attention.js';
import NotificationScheduledSubscription from './notification-scheduled-subscription.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import { enqueueSubscriptionNotification, subscriptionIdempotencyKey } from './notification.outbox.service.js';
import {
    notificationTypeFor,
} from './notification.subscription-schedule.service.js';
import {
    EXHAUSTED_RETRY_AT,
    OUTBOX_BASE_RETRY_MS,
    OUTBOX_MAX_RETRY_MS,
    SCHEDULED_JOB_BATCH_SIZE,
    SCHEDULED_JOB_MAX_ATTEMPTS,
    SCHEDULED_JOB_STALE_MS,
    SCHEDULED_JOB_STATUSES,
} from './notification.constants.js';

const retryDelayMs = (attempts) =>
    Math.min(OUTBOX_BASE_RETRY_MS * 2 ** Math.max(attempts - 1, 0), OUTBOX_MAX_RETRY_MS);

const dateFromUtcDay = (utcDate) => new Date(`${utcDate}T12:00:00.000Z`);

const transactionsSupported = () => {
    try {
        const topologyType = mongoose.connection.getClient()?.topology?.description?.type;
        return ['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType);
    } catch {
        return false;
    }
};

const claimNextDueJob = (owner, now) => {
    const staleBefore = new Date(now.getTime() - SCHEDULED_JOB_STALE_MS);
    return NotificationScheduledSubscription.findOneAndUpdate(
        {
            $or: [
                {
                    status: {
                        $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED],
                    },
                    scheduledAt: { $lte: now },
                    nextRetryAt: { $lte: now },
                },
                {
                    status: SCHEDULED_JOB_STATUSES.PROCESSING,
                    claimedAt: { $lte: staleBefore },
                },
            ],
        },
        {
            $set: {
                status: SCHEDULED_JOB_STATUSES.PROCESSING,
                claimedAt: now,
                claimOwner: owner,
            },
            $inc: { attempts: 1 },
        },
        { sort: { scheduledAt: 1, createdAt: 1 }, returnDocument: 'after' }
    );
};

const ownedFilter = (id, owner) => ({
    _id: id,
    status: SCHEDULED_JOB_STATUSES.PROCESSING,
    claimOwner: owner,
});

const finishOwned = (id, owner, fields, session = null) =>
    NotificationScheduledSubscription.updateOne(
        ownedFilter(id, owner),
        { $set: fields },
        session ? { session } : {}
    );

const withSession = (query, session) => (session ? query.session(session) : query);

const explainIneligible = async (job, session = null) => {
    const subscription = await withSession(
        ClientSubscription.findById(job.subscriptionId),
        session
    ).lean();
    if (!subscription) return 'subscription_missing';
    if (subscription.status !== 'active') return 'subscription_not_active';
    if (
        job.subscriptionVersion != null &&
        subscription.__v != null &&
        Number(job.subscriptionVersion) !== Number(subscription.__v)
    ) {
        return 'subscription_version_changed';
    }

    const client = await withSession(
        User.findOne({ _id: job.clientId, role: 'client' }).select('isActive trainer'),
        session
    ).lean();
    if (!client || client.isActive === false) return 'client_inactive';
    if (String(client.trainer) !== String(subscription.trainerId)) return 'trainer_changed';

    const expectedEnd = utcCalendarDayMs(job.expectedEndDate);
    const currentEnd = utcCalendarDayMs(subscription.endDate);
    if (expectedEnd == null || currentEnd == null || expectedEnd !== currentEnd) {
        return 'subscription_end_changed';
    }

    const type = notificationTypeFor(subscription, dateFromUtcDay(job.scheduledUtcDate));
    if (type !== job.type) return 'notification_no_longer_due';
    return null;
};

const loadOwnedJob = async (id, owner, session = null) =>
    withSession(NotificationScheduledSubscription.findOne(ownedFilter(id, owner)), session);

const confirmOutbox = async (subscription, job, session = null) =>
    withSession(
        NotificationOutbox.findOne({
            idempotencyKey: {
                $in: [
                    subscriptionIdempotencyKey(
                        subscription._id,
                        job.type,
                        job.scheduledUtcDate
                    ),
                    subscriptionIdempotencyKey(
                        subscription.clientId,
                        job.type,
                        job.scheduledUtcDate
                    ),
                ],
            },
        }).select('_id'),
        session
    ).lean();

const enqueueClaimedJob = async ({
    job,
    owner,
    enqueueFn,
    session = null,
}) => {
    const liveJob = await loadOwnedJob(job._id, owner, session);
    if (!liveJob) return { skipped: true };

    const reason = await explainIneligible(liveJob, session);
    if (reason) {
        const cancelled = await finishOwned(
            liveJob._id,
            owner,
            {
                status: SCHEDULED_JOB_STATUSES.CANCELLED,
                lastError: reason.slice(0, 300),
                claimOwner: null,
            },
            session
        );
        return { cancelled: Boolean(cancelled.matchedCount) };
    }

    const subscription = await withSession(
        ClientSubscription.findById(liveJob.subscriptionId).select('trainerId clientId __v status'),
        session
    ).lean();
    if (!subscription || subscription.status !== 'active') {
        const cancelled = await finishOwned(
            liveJob._id,
            owner,
            {
                status: SCHEDULED_JOB_STATUSES.CANCELLED,
                lastError: 'subscription_not_active',
                claimOwner: null,
            },
            session
        );
        return { cancelled: Boolean(cancelled.matchedCount) };
    }

    const stillOwned = await loadOwnedJob(liveJob._id, owner, session);
    if (!stillOwned) return { skipped: true };

    const created = await enqueueFn({
        clientId: subscription.clientId,
        trainerId: subscription.trainerId,
        subscriptionId: subscription._id,
        subscriptionVersion: subscription.__v ?? null,
        type: liveJob.type,
        now: dateFromUtcDay(liveJob.scheduledUtcDate),
        session,
    });
    const outbox = await confirmOutbox(subscription, liveJob, session);
    if (!outbox) {
        throw new Error('outbox_unconfirmed');
    }

    const completed = await finishOwned(
        liveJob._id,
        owner,
        {
            status: SCHEDULED_JOB_STATUSES.COMPLETED,
            outboxId: outbox?._id ?? null,
            lastError: null,
            claimOwner: null,
        },
        session
    );
    return {
        completed: Boolean(completed.matchedCount),
        enqueued: Boolean(completed.matchedCount && created),
        lostClaim: !completed.matchedCount,
    };
};

export const processDueScheduledNotifications = async (nowOrOptions = {}, maybeOptions = {}) => {
    const options =
        nowOrOptions instanceof Date
            ? { now: nowOrOptions, ...maybeOptions }
            : nowOrOptions || {};
    const {
        now = new Date(),
        deadlineAt = null,
        batchSize = SCHEDULED_JOB_BATCH_SIZE,
        owner = crypto.randomUUID(),
        maxJobs = null,
        enqueueFn = enqueueSubscriptionNotification,
        beforeEnqueue = null,
    } = options;
    const summary = {
        scanned: 0,
        claimed: 0,
        enqueued: 0,
        completed: 0,
        cancelled: 0,
        retried: 0,
        stoppedForBudget: false,
        completedPass: false,
        batches: 0,
    };

    while (maxJobs === null || summary.claimed < maxJobs) {
        if (deadlineAt && Date.now() >= deadlineAt) {
            summary.stoppedForBudget = true;
            break;
        }

        const job = await claimNextDueJob(owner, now);
        if (!job) {
            summary.completedPass = true;
            break;
        }
        summary.claimed += 1;
        summary.scanned += 1;
        if (summary.claimed % batchSize === 1) summary.batches += 1;

        if (beforeEnqueue) await beforeEnqueue(job);

        try {
            const useTransaction =
                enqueueFn === enqueueSubscriptionNotification && transactionsSupported();
            let result;
            if (useTransaction) {
                const session = await mongoose.startSession();
                try {
                    await session.withTransaction(async () => {
                        result = await enqueueClaimedJob({
                            job,
                            owner,
                            enqueueFn,
                            session,
                        });
                    });
                } finally {
                    await session.endSession().catch(() => {});
                }
            } else {
                result = await enqueueClaimedJob({ job, owner, enqueueFn });
            }

            if (result?.cancelled) summary.cancelled += 1;
            if (result?.completed) {
                summary.completed += 1;
                if (result.enqueued) summary.enqueued += 1;
            }
        } catch (error) {
            const exhausted = job.attempts >= SCHEDULED_JOB_MAX_ATTEMPTS;
            await finishOwned(job._id, owner, {
                status: SCHEDULED_JOB_STATUSES.FAILED,
                lastError: String(error?.code || error?.name || 'enqueue_failed').slice(0, 300),
                nextRetryAt: exhausted
                    ? new Date(EXHAUSTED_RETRY_AT)
                    : new Date(now.getTime() + retryDelayMs(job.attempts)),
                claimOwner: null,
            });
            summary.retried += 1;
            console.warn('[notifications] Scheduled subscription enqueue failed', {
                code: error?.code === 11000 ? 'duplicate' : 'enqueue_failed',
            });
        }
    }

    return summary;
};
