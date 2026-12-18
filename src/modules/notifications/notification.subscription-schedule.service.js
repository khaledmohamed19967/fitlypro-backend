import crypto from 'node:crypto';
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
    CURSOR_LEASE_MS,
    EXECUTABLE_SCHEDULED_JOB_STATUSES,
    NOTIFICATION_TYPES,
    SCHEDULE_REPAIR_BATCH_SIZE,
    SCHEDULE_REPAIR_MAX_RECONCILE_ATTEMPTS,
    SCHEDULED_JOB_STATUSES,
    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
} from './notification.constants.js';
import {
    acquireCursorLease,
    holdsCursorLease,
    releaseCursorLease,
    saveOwnedCursor,
} from './notification.cursor-lease.js';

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
            EXECUTABLE_SCHEDULED_JOB_STATUSES.includes(job.status) &&
            utcCalendarDayMs(job.expectedEndDate) !== utcCalendarDayMs(source.endDate)
        ) {
            return true;
        }
    }

    const today = new Date(now).toISOString().slice(0, 10);
    return jobs.some(
        (job) =>
            EXECUTABLE_SCHEDULED_JOB_STATUSES.includes(job.status) &&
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
            status: { $in: [...EXECUTABLE_SCHEDULED_JOB_STATUSES] },
            scheduledUtcDate: { $gte: today },
            ...(desiredKeys.length ? { idempotencyKey: { $nin: desiredKeys } } : {}),
        },
        { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED, claimOwner: null } },
        options
    );

    const subscriptionVersion = source.__v ?? 0;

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
                        subscriptionVersion,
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
                    subscriptionVersion,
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
            status: { $in: [...EXECUTABLE_SCHEDULED_JOB_STATUSES] },
        },
        { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED, claimOwner: null } },
        session ? { session } : {}
    );
    return result.modifiedCount;
};

const subscriptionVersionToken = (subscription) => {
    if (!subscription) return null;
    return [
        String(subscription._id),
        subscription.status ?? '',
        subscription.packageDuration ?? '',
        subscription.__v ?? '',
        subscription.updatedAt ? new Date(subscription.updatedAt).toISOString() : '',
        subscription.endDate ? new Date(subscription.endDate).toISOString() : '',
        subscription.startDate ? new Date(subscription.startDate).toISOString() : '',
        String(subscription.trainerId ?? ''),
    ].join('|');
};

const loadSubscription = (subscriptionId) =>
    ClientSubscription.findById(subscriptionId).lean();

export const inspectSubscriptionSchedule = async (subscriptionId, now = new Date()) => {
    const subscription = await loadSubscription(subscriptionId);
    const jobs = await NotificationScheduledSubscription.find({ subscriptionId })
        .select('idempotencyKey type scheduledUtcDate status expectedEndDate')
        .sort({ scheduledUtcDate: 1, type: 1 })
        .lean();
    const expected = subscription ? buildDesiredSubscriptionJobs(subscription, now) : [];
    const expectedKeys = expected.map((job) =>
        scheduledSubscriptionKey(subscription._id, job.type, job.scheduledUtcDate)
    );
    const needsRepair = subscription
        ? subscription.status === 'active'
            ? await scheduleNeedsRepair(subscription, now)
            : jobs.some((job) => EXECUTABLE_SCHEDULED_JOB_STATUSES.includes(job.status))
        : jobs.some((job) => EXECUTABLE_SCHEDULED_JOB_STATUSES.includes(job.status));

    return {
        subscriptionId: String(subscriptionId),
        found: Boolean(subscription),
        status: subscription?.status ?? null,
        version: subscription ? subscriptionVersionToken(subscription) : null,
        expected,
        jobs,
        expectedKeys,
        needsRepair,
    };
};

export const reconcileSubscriptionSchedule = async (
    subscriptionId,
    { now = new Date(), beforeWrite = null } = {}
) => {
    for (let attempt = 1; attempt <= SCHEDULE_REPAIR_MAX_RECONCILE_ATTEMPTS; attempt += 1) {
        const latest = await loadSubscription(subscriptionId);
        if (!latest) {
            const cancelled = await cancelPendingSubscriptionJobs({ subscriptionId });
            return { repaired: cancelled > 0, reason: 'subscription_missing', attempts: attempt };
        }

        if (latest.status !== 'active') {
            const cancelled = await cancelPendingSubscriptionJobs({ subscriptionId: latest._id });
            return { repaired: cancelled > 0, reason: 'subscription_not_active', attempts: attempt };
        }

        const needsRepair = await scheduleNeedsRepair(latest, now);
        if (!needsRepair) {
            return { repaired: false, reason: 'consistent', attempts: attempt };
        }

        if (beforeWrite) await beforeWrite(latest, attempt);

        const fresh = await loadSubscription(subscriptionId);
        if (!fresh || subscriptionVersionToken(fresh) !== subscriptionVersionToken(latest)) {
            continue;
        }

        await syncSubscriptionSchedule(fresh, { now });

        const after = await loadSubscription(subscriptionId);
        if (!after || subscriptionVersionToken(after) !== subscriptionVersionToken(fresh)) {
            continue;
        }

        return { repaired: true, reason: 'synced', attempts: attempt };
    }

    return { repaired: false, reason: 'concurrent_change', attempts: SCHEDULE_REPAIR_MAX_RECONCILE_ATTEMPTS };
};

const saveRepairCursor = (key, lastRequestId, owner) =>
    saveOwnedCursor(
        NotificationRecoveryCursor,
        key,
        owner,
        { lastRequestId },
        new Date()
    );

const extendRepairLease = (key, owner) =>
    NotificationRecoveryCursor.updateOne(
        { key, owner, lockedUntil: { $gt: new Date() } },
        { $set: { lockedUntil: new Date(Date.now() + CURSOR_LEASE_MS) } }
    );

const repairOwnedPass = async ({
    key,
    owner,
    deadlineAt,
    batchSize,
    maxBatches,
    loadBatch,
    processItem,
    summary,
}) => {
    const leased = await acquireCursorLease(
        NotificationRecoveryCursor,
        key,
        owner,
        new Date()
    );
    if (!leased) {
        summary.acquired = false;
        return summary;
    }

    summary.acquired = true;
    let lastId = leased.lastRequestId || null;

    try {
        for (;;) {
            if (deadlineAt && Date.now() >= deadlineAt) {
                summary.stoppedForBudget = true;
                break;
            }
            if (maxBatches !== null && summary.batches >= maxBatches) break;

            const ownsLease = await holdsCursorLease(
                NotificationRecoveryCursor,
                key,
                owner,
                new Date()
            );
            if (!ownsLease) {
                summary.lostOwnership = true;
                return summary;
            }

            const items = await loadBatch(lastId, batchSize);
            summary.batches += 1;

            if (items.length === 0) {
                const reset = await saveRepairCursor(key, null, owner);
                if (!reset) {
                    summary.lostOwnership = true;
                    return summary;
                }
                summary.completedPass = true;
                break;
            }

            for (const item of items) {
                if (deadlineAt && Date.now() >= deadlineAt) {
                    summary.stoppedForBudget = true;
                    return summary;
                }

                const stillOwner = await holdsCursorLease(
                    NotificationRecoveryCursor,
                    key,
                    owner,
                    new Date()
                );
                if (!stillOwner) {
                    summary.lostOwnership = true;
                    return summary;
                }

                summary.scanned += 1;
                const result = await processItem(item);
                if (result?.repaired) summary.repaired += 1;
                if (result?.skipped) summary.skipped += 1;

                lastId = item._id;
                const saved = await saveRepairCursor(key, lastId, owner);
                if (!saved) {
                    summary.lostOwnership = true;
                    return summary;
                }
                await extendRepairLease(key, owner);
            }

            if (items.length < batchSize) {
                const reset = await saveRepairCursor(key, null, owner);
                if (!reset) {
                    summary.lostOwnership = true;
                    return summary;
                }
                summary.completedPass = true;
                break;
            }
        }

        return summary;
    } finally {
        await releaseCursorLease(NotificationRecoveryCursor, key, owner);
    }
};

export const repairSubscriptionSchedules = async ({
    deadlineAt = null,
    batchSize = SCHEDULE_REPAIR_BATCH_SIZE,
    maxBatches = null,
    owner = crypto.randomUUID(),
    now = new Date(),
    beforeWrite = null,
} = {}) => {
    const summary = {
        scanned: 0,
        repaired: 0,
        skipped: 0,
        batches: 0,
        stoppedForBudget: false,
        completedPass: false,
        acquired: false,
        lostOwnership: false,
        jobPassCompleted: false,
    };

    await repairOwnedPass({
        key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
        owner,
        deadlineAt,
        batchSize,
        maxBatches,
        summary,
        loadBatch: (lastId, limit) => {
            const query = { status: 'active' };
            if (lastId) query._id = { $gt: lastId };
            return ClientSubscription.find(query).sort({ _id: 1 }).limit(limit).lean();
        },
        processItem: async (subscription) =>
            reconcileSubscriptionSchedule(subscription._id, { now, beforeWrite }),
    });

    if (
        summary.lostOwnership ||
        summary.acquired === false ||
        summary.stoppedForBudget ||
        (deadlineAt && Date.now() >= deadlineAt)
    ) {
        return summary;
    }

    const jobSummary = {
        scanned: 0,
        repaired: 0,
        skipped: 0,
        batches: 0,
        stoppedForBudget: false,
        completedPass: false,
        acquired: false,
        lostOwnership: false,
    };

    await repairOwnedPass({
        key: SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
        owner: `${owner}:jobs`,
        deadlineAt,
        batchSize,
        maxBatches,
        summary: jobSummary,
        loadBatch: (lastId, limit) => {
            const query = {
                status: { $in: [...EXECUTABLE_SCHEDULED_JOB_STATUSES] },
            };
            if (lastId) query._id = { $gt: lastId };
            return NotificationScheduledSubscription.find(query).sort({ _id: 1 }).limit(limit).lean();
        },
        processItem: async (job) => {
            const latest = await loadSubscription(job.subscriptionId);
            if (!latest || latest.status !== 'active') {
                const cancelled = await cancelPendingSubscriptionJobs({ _id: job._id });
                return { repaired: cancelled > 0 };
            }
            return reconcileSubscriptionSchedule(latest._id, { now, beforeWrite });
        },
    });

    summary.scanned += jobSummary.scanned;
    summary.repaired += jobSummary.repaired;
    summary.skipped += jobSummary.skipped;
    summary.batches += jobSummary.batches;
    summary.stoppedForBudget = summary.stoppedForBudget || jobSummary.stoppedForBudget;
    summary.lostOwnership = summary.lostOwnership || jobSummary.lostOwnership;
    summary.jobPassCompleted = Boolean(jobSummary.completedPass);
    if (jobSummary.acquired === false) summary.acquired = false;
    return summary;
};

export { notificationTypeFor };
