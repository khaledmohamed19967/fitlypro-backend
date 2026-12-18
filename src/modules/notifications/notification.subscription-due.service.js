import crypto from 'node:crypto';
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

const finishOwned = (id, owner, fields) =>
    NotificationScheduledSubscription.updateOne(ownedFilter(id, owner), { $set: fields });

const explainIneligible = async (job) => {
    const subscription = await ClientSubscription.findById(job.subscriptionId).lean();
    if (!subscription) return 'subscription_missing';
    if (subscription.status !== 'active') return 'subscription_not_active';

    const client = await User.findOne({ _id: job.clientId, role: 'client' })
        .select('isActive trainer')
        .lean();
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

        try {
            const reason = await explainIneligible(job);
            if (reason) {
                const cancelled = await finishOwned(job._id, owner, {
                    status: SCHEDULED_JOB_STATUSES.CANCELLED,
                    lastError: reason.slice(0, 300),
                    claimOwner: null,
                });
                if (cancelled.matchedCount) summary.cancelled += 1;
                continue;
            }

            const subscription = await ClientSubscription.findById(job.subscriptionId)
                .select('trainerId clientId')
                .lean();
            const created = await enqueueFn({
                clientId: subscription.clientId,
                trainerId: subscription.trainerId,
                subscriptionId: subscription._id,
                type: job.type,
                now: dateFromUtcDay(job.scheduledUtcDate),
            });
            const outbox = await NotificationOutbox.findOne({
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
            })
                .select('_id')
                .lean();
            if (!outbox) {
                throw new Error('outbox_unconfirmed');
            }

            const completed = await finishOwned(job._id, owner, {
                status: SCHEDULED_JOB_STATUSES.COMPLETED,
                outboxId: outbox?._id ?? null,
                lastError: null,
                claimOwner: null,
            });
            if (completed.matchedCount) {
                summary.completed += 1;
                if (created) summary.enqueued += 1;
            }
        } catch (error) {
            const exhausted = job.attempts >= SCHEDULED_JOB_MAX_ATTEMPTS;
            await finishOwned(job._id, owner, {
                status: SCHEDULED_JOB_STATUSES.FAILED,
                lastError: String(error?.code || error?.name || 'enqueue_failed').slice(0, 300),
                nextRetryAt: exhausted
                    ? new Date('9999-01-01T00:00:00.000Z')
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
