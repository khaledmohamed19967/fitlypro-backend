import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import {
    classifySubscriptionPackage,
    isEffectiveEndInRecentlyExpiredWindow,
    SUBSCRIPTION_PACKAGE_BUCKETS,
    utcCalendarDayMs,
} from '../clients/client.subscription-attention.js';
import NotificationRecoveryCursor from './notification-recovery-cursor.model.js';
import NotificationScheduledSubscription from './notification-scheduled-subscription.model.js';
import {
    NOTIFICATION_TYPES,
    SCHEDULE_REPAIR_BATCH_SIZE,
    SCHEDULED_JOB_STATUSES,
    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
} from './notification.constants.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const scheduledSubscriptionKey = (subscriptionId, type, utcDate) =>
    `scheduled-subscription:${subscriptionId}:${type}:${utcDate}`;

const notificationTypeFor = (subscription, asOf) => {
    if (!subscription || subscription.packageDuration === 'ongoing' || subscription.endDate == null) {
        return null;
    }
    const classified = classifySubscriptionPackage(
        {
            startDate: subscription.startDate,
            endDate: subscription.endDate,
        },
        asOf
    );
    if (!classified) return null;
    if (classified.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRING_SOON) {
        return NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON;
    }
    if (classified.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRES_TODAY) {
        return NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY;
    }
    if (
        classified.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRED &&
        isEffectiveEndInRecentlyExpiredWindow(classified.effectiveEnd, asOf)
    ) {
        return NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED;
    }
    return null;
};

export const buildDesiredSubscriptionJobs = (subscription, now = new Date()) => {
    if (
        !subscription ||
        subscription.status !== 'active' ||
        subscription.packageDuration === 'ongoing' ||
        subscription.endDate == null
    ) {
        return [];
    }

    const endDay = utcCalendarDayMs(subscription.endDate);
    const todayDay = utcCalendarDayMs(now);
    if (endDay == null || todayDay == null) return [];

    const jobs = [];
    for (let offset = -7; offset <= 7; offset += 1) {
        const dayMs = endDay + offset * DAY_MS;
        if (dayMs < todayDay) continue;
        const asOf = new Date(dayMs + 12 * 60 * 60 * 1000);
        const type = notificationTypeFor(subscription, asOf);
        if (!type) continue;
        jobs.push({
            type,
            scheduledUtcDate: new Date(dayMs).toISOString().slice(0, 10),
            scheduledAt: new Date(dayMs),
            expectedEndDate: subscription.endDate,
        });
    }
    return jobs;
};

const plainSubscription = (subscription) =>
    typeof subscription?.toObject === 'function'
        ? subscription.toObject()
        : subscription;

let scheduledIndexesReady = null;

export const ensureScheduledSubscriptionIndexes = () => {
    if (!scheduledIndexesReady) {
        scheduledIndexesReady = Promise.all([
            NotificationScheduledSubscription.collection.createIndex(
                { idempotencyKey: 1 },
                { unique: true, name: 'notification_scheduled_subscription_idempotency_unique' }
            ),
            NotificationScheduledSubscription.collection.createIndex(
                { subscriptionId: 1, type: 1, scheduledUtcDate: 1 },
                { unique: true, name: 'notification_scheduled_subscription_slot_unique' }
            ),
        ]);
    }
    return scheduledIndexesReady;
};

export const scheduleNeedsRepair = async (subscription, now = new Date()) => {
    const source = plainSubscription(subscription);
    const desired = buildDesiredSubscriptionJobs(source, now);
    const desiredKeys = new Set(
        desired.map((job) => scheduledSubscriptionKey(source._id, job.type, job.scheduledUtcDate))
    );
    const jobs = await NotificationScheduledSubscription.find({ subscriptionId: source._id })
        .select('idempotencyKey status expectedEndDate scheduledUtcDate')
        .lean();

    for (const key of desiredKeys) {
        const job = jobs.find((entry) => entry.idempotencyKey === key);
        if (!job || job.status === SCHEDULED_JOB_STATUSES.CANCELLED) return true;
        if (
            (job.status === SCHEDULED_JOB_STATUSES.PENDING ||
                job.status === SCHEDULED_JOB_STATUSES.FAILED) &&
            utcCalendarDayMs(job.expectedEndDate) !== utcCalendarDayMs(source.endDate)
        ) {
            return true;
        }
    }

    const today = new Date(now).toISOString().slice(0, 10);
    return jobs.some(
        (job) =>
            (job.status === SCHEDULED_JOB_STATUSES.PENDING ||
                job.status === SCHEDULED_JOB_STATUSES.FAILED) &&
            job.scheduledUtcDate >= today &&
            !desiredKeys.has(job.idempotencyKey)
    );
};

export const syncSubscriptionSchedule = async (subscription, { session, now = new Date() } = {}) => {
    await ensureScheduledSubscriptionIndexes();
    const source = plainSubscription(subscription);
    if (!source?._id) {
        throw new Error('Subscription schedule sync requires a subscription id');
    }

    const desired = buildDesiredSubscriptionJobs(source, now);
    const desiredKeys = desired.map((job) =>
        scheduledSubscriptionKey(source._id, job.type, job.scheduledUtcDate)
    );
    const today = now.toISOString().slice(0, 10);

    const options = session ? { session } : {};
    await NotificationScheduledSubscription.updateMany(
        {
            subscriptionId: source._id,
            status: {
                $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED],
            },
            scheduledUtcDate: { $gte: today },
            ...(desiredKeys.length ? { idempotencyKey: { $nin: desiredKeys } } : {}),
        },
        { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED, claimOwner: null } },
        options
    );

    for (const job of desired) {
        const idempotencyKey = scheduledSubscriptionKey(
            source._id,
            job.type,
            job.scheduledUtcDate
        );
        try {
            await NotificationScheduledSubscription.updateOne(
                { idempotencyKey },
                {
                    $setOnInsert: {
                        idempotencyKey,
                        subscriptionId: source._id,
                        clientId: source.clientId,
                        type: job.type,
                        scheduledAt: job.scheduledAt,
                        scheduledUtcDate: job.scheduledUtcDate,
                        status: SCHEDULED_JOB_STATUSES.PENDING,
                        attempts: 0,
                        nextRetryAt: job.scheduledAt,
                    },
                    $set: {
                        trainerId: source.trainerId,
                        expectedEndDate: job.expectedEndDate,
                    },
                },
                { upsert: true, ...options }
            );
        } catch (error) {
            if (error?.code !== 11000) throw error;
        }

        await NotificationScheduledSubscription.updateOne(
            { idempotencyKey, status: SCHEDULED_JOB_STATUSES.CANCELLED },
            {
                $set: {
                    status: SCHEDULED_JOB_STATUSES.PENDING,
                    trainerId: source.trainerId,
                    expectedEndDate: job.expectedEndDate,
                    nextRetryAt: job.scheduledAt,
                    claimOwner: null,
                    lastError: null,
                },
            },
            options
        );
    }

    return { scheduled: desired.length };
};

export const cancelPendingSubscriptionJobs = async (filter, { session } = {}) => {
    const result = await NotificationScheduledSubscription.updateMany(
        {
            ...filter,
            status: {
                $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED],
            },
        },
        { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED, claimOwner: null } },
        session ? { session } : {}
    );
    return result.modifiedCount;
};

export const repairSubscriptionSchedules = async ({
    deadlineAt = null,
    batchSize = SCHEDULE_REPAIR_BATCH_SIZE,
    maxBatches = null,
} = {}) => {
    const summary = {
        scanned: 0,
        repaired: 0,
        batches: 0,
        stoppedForBudget: false,
        completedPass: false,
    };
    const cursor = await NotificationRecoveryCursor.findOne({
        key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
    }).lean();
    let lastId = cursor?.lastRequestId || null;

    for (;;) {
        if (deadlineAt && Date.now() >= deadlineAt) {
            summary.stoppedForBudget = true;
            break;
        }
        if (maxBatches !== null && summary.batches >= maxBatches) break;

        const query = { status: 'active' };
        if (lastId) query._id = { $gt: lastId };
        const subscriptions = await ClientSubscription.find(query)
            .sort({ _id: 1 })
            .limit(batchSize)
            .lean();
        summary.batches += 1;

        if (subscriptions.length === 0) {
            await NotificationRecoveryCursor.updateOne(
                { key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY },
                { $set: { lastRequestId: null } },
                { upsert: true }
            );
            summary.completedPass = true;
            break;
        }

        for (const subscription of subscriptions) {
            if (deadlineAt && Date.now() >= deadlineAt) {
                summary.stoppedForBudget = true;
                return summary;
            }
            summary.scanned += 1;
            if (await scheduleNeedsRepair(subscription)) {
                await syncSubscriptionSchedule(subscription);
                summary.repaired += 1;
            }
            lastId = subscription._id;
            await NotificationRecoveryCursor.updateOne(
                { key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY },
                { $set: { lastRequestId: lastId } },
                { upsert: true }
            );
        }

        if (subscriptions.length < batchSize) {
            await NotificationRecoveryCursor.updateOne(
                { key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY },
                { $set: { lastRequestId: null } },
                { upsert: true }
            );
            summary.completedPass = true;
            break;
        }
    }

    if (!summary.stoppedForBudget && (!deadlineAt || Date.now() < deadlineAt)) {
        const jobCursor = await NotificationRecoveryCursor.findOne({
            key: SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
        }).lean();
        const jobQuery = {
            status: {
                $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED],
            },
        };
        if (jobCursor?.lastRequestId) jobQuery._id = { $gt: jobCursor.lastRequestId };
        const pendingJobs = await NotificationScheduledSubscription.find(jobQuery)
            .sort({ _id: 1 })
            .limit(batchSize)
            .lean();
        let lastJobId = jobCursor?.lastRequestId || null;
        for (const job of pendingJobs) {
            if (deadlineAt && Date.now() >= deadlineAt) {
                summary.stoppedForBudget = true;
                break;
            }
            const subscription = await ClientSubscription.findById(job.subscriptionId).lean();
            if (!subscription || subscription.status !== 'active') {
                await cancelPendingSubscriptionJobs({ _id: job._id });
                summary.repaired += 1;
            } else if (await scheduleNeedsRepair(subscription)) {
                await syncSubscriptionSchedule(subscription);
                summary.repaired += 1;
            }
            lastJobId = job._id;
        }
        await NotificationRecoveryCursor.updateOne(
            { key: SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY },
            {
                $set: {
                    lastRequestId:
                        pendingJobs.length < batchSize || summary.stoppedForBudget
                            ? summary.stoppedForBudget
                                ? lastJobId
                                : null
                            : lastJobId,
                },
            },
            { upsert: true }
        );
    }

    return summary;
};

export { notificationTypeFor };
