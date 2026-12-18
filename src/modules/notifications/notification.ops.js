import NotificationSchedulerLock from './notification-scheduler-lock.model.js';
import NotificationRecoveryCursor from './notification-recovery-cursor.model.js';
import NotificationScheduledSubscription from './notification-scheduled-subscription.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import {
    EXHAUSTED_RETRY_AT,
    OUTBOX_MAX_ATTEMPTS,
    OUTBOX_STATUSES,
    OUTBOX_STALE_PROCESSING_MS,
    REGISTRATION_RECOVERY_CURSOR_KEY,
    SCHEDULED_JOB_MAX_ATTEMPTS,
    SCHEDULED_JOB_STATUSES,
    SCHEDULER_LOCK_KEY,
    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
    TARGET_SCHEDULER_INTERVAL_MS,
} from './notification.constants.js';

const exhaustedAt = () => new Date(EXHAUSTED_RETRY_AT);

export const summarizeNotificationOperations = async (now = new Date()) => {
    const staleBefore = new Date(now.getTime() - OUTBOX_STALE_PROCESSING_MS);
    const dueFilter = {
        status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] },
        scheduledAt: { $lte: now },
        nextRetryAt: { $lte: now },
    };
    const failedFilter = { status: SCHEDULED_JOB_STATUSES.FAILED };
    const exhaustedFilter = {
        status: SCHEDULED_JOB_STATUSES.FAILED,
        attempts: { $gte: SCHEDULED_JOB_MAX_ATTEMPTS },
        nextRetryAt: { $gte: exhaustedAt() },
    };

    const jobFields = '_id subscriptionId type scheduledUtcDate attempts nextRetryAt lastError status';
    const mapJob = (job) => ({
        id: String(job._id),
        subscriptionId: String(job.subscriptionId),
        type: job.type,
        scheduledUtcDate: job.scheduledUtcDate,
        status: job.status,
        attempts: job.attempts,
        nextRetryAt: job.nextRetryAt,
        lastError: job.lastError,
    });

    const [
        lock,
        dueJobs,
        failedJobs,
        dueJobSamples,
        failedJobSamples,
        exhaustedJobs,
        claimableOutbox,
        exhaustedOutbox,
        cursors,
    ] = await Promise.all([
        NotificationSchedulerLock.findOne({ key: SCHEDULER_LOCK_KEY }).lean(),
        NotificationScheduledSubscription.countDocuments(dueFilter),
        NotificationScheduledSubscription.countDocuments(failedFilter),
        NotificationScheduledSubscription.find(dueFilter).select(jobFields).limit(50).lean(),
        NotificationScheduledSubscription.find(failedFilter).select(jobFields).limit(50).lean(),
        NotificationScheduledSubscription.find(exhaustedFilter)
            .select(jobFields)
            .limit(50)
            .lean(),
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
        NotificationOutbox.countDocuments({
            status: OUTBOX_STATUSES.FAILED,
            attempts: { $gte: OUTBOX_MAX_ATTEMPTS },
            nextRetryAt: { $gte: exhaustedAt() },
        }),
        NotificationRecoveryCursor.find({
            key: {
                $in: [
                    REGISTRATION_RECOVERY_CURSOR_KEY,
                    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
                    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
                ],
            },
        })
            .select('key lastRequestId owner lockedUntil')
            .lean(),
    ]);

    return {
        now: now.toISOString(),
        targetSchedulerIntervalMs: TARGET_SCHEDULER_INTERVAL_MS,
        lock: lock
            ? {
                  owner: lock.owner,
                  lockedUntil: lock.lockedUntil,
                  held: lock.lockedUntil ? new Date(lock.lockedUntil).getTime() > now.getTime() : false,
              }
            : null,
        dueScheduledJobs: dueJobs,
        failedScheduledJobs: failedJobs,
        dueScheduledJobSamples: dueJobSamples.map(mapJob),
        failedScheduledJobSamples: failedJobSamples.map(mapJob),
        exhaustedScheduledJobs: exhaustedJobs.map(mapJob),
        claimableOutbox,
        exhaustedOutbox,
        cursors: cursors.map((cursor) => ({
            key: cursor.key,
            lastRequestId: cursor.lastRequestId ? String(cursor.lastRequestId) : null,
            owner: cursor.owner,
            lockedUntil: cursor.lockedUntil,
        })),
    };
};

export const retryExhaustedScheduledJob = async (jobId, now = new Date()) => {
    const result = await NotificationScheduledSubscription.updateOne(
        {
            _id: jobId,
            status: SCHEDULED_JOB_STATUSES.FAILED,
            attempts: { $gte: SCHEDULED_JOB_MAX_ATTEMPTS },
            nextRetryAt: { $gte: exhaustedAt() },
        },
        {
            $set: {
                status: SCHEDULED_JOB_STATUSES.PENDING,
                attempts: 0,
                nextRetryAt: now,
                claimOwner: null,
                claimedAt: null,
                lastError: null,
            },
        }
    );
    return { matched: result.matchedCount === 1, modified: result.modifiedCount === 1 };
};
