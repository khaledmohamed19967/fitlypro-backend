import crypto from 'node:crypto';
import config from '../../config/index.js';
import mongoose from 'mongoose';
import User from '../users/user.model.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import { persistTrainerInboxNotification } from './notification.persist.service.js';
import { deliverToRecipient } from './notification.delivery.js';
import {
    CLIENT_DELIVERY_HOLD_MS,
    EXHAUSTED_RETRY_AT,
    EXPIRES_TODAY_DELIVERY_GRACE_MS,
    NOTIFICATION_TYPES,
    OUTBOX_BASE_RETRY_MS,
    OUTBOX_DRAIN_TIME_BUDGET_MS,
    OUTBOX_MAX_ATTEMPTS,
    OUTBOX_MAX_RETRY_MS,
    OUTBOX_PROCESS_BATCH_SIZE,
    OUTBOX_STALE_PROCESSING_MS,
    OUTBOX_STATUSES,
    RECIPIENT_ROLES,
} from './notification.constants.js';
import {
    classifySubscriptionPackage,
    isEffectiveEndInRecentlyExpiredWindow,
    SUBSCRIPTION_PACKAGE_BUCKETS,
    utcCalendarDayMs,
} from '../clients/client.subscription-attention.js';

const utcDateString = (now = new Date()) => now.toISOString().slice(0, 10);

const retryDelayMs = (attempts) =>
    Math.min(OUTBOX_BASE_RETRY_MS * 2 ** Math.max(attempts - 1, 0), OUTBOX_MAX_RETRY_MS);

const safeLastError = (value) => String(value || 'delivery_failed').slice(0, 300);

export const resolveRecipientRole = (record) =>
    record?.recipientRole === RECIPIENT_ROLES.CLIENT
        ? RECIPIENT_ROLES.CLIENT
        : RECIPIENT_ROLES.TRAINER;

const isClientDeliveryEnabled = () => config.notifications.clientPushDeliveryEnabled === true;

let outboxIndexesReady = null;

const ensureOutboxIndexes = () => {
    if (!outboxIndexesReady) {
        outboxIndexesReady = NotificationOutbox.collection.createIndex(
            { idempotencyKey: 1 },
            { unique: true, name: 'notification_outbox_idempotency_unique' }
        );
    }
    return outboxIndexesReady;
};

const insertOutbox = async (doc, session = null) => {
    await ensureOutboxIndexes();
    try {
        if (session) {
            await NotificationOutbox.create([doc], { session });
        } else {
            await NotificationOutbox.create(doc);
        }
        return true;
    } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
    }
};

export const enqueueRegistrationSubmitted = async (request) => {
    if (!request?._id || !request.trainerId) return false;
    if (request.approvalStatus && request.approvalStatus !== 'pending') return false;

    const dedupeKey = registrationIdempotencyKey(request._id);
    const created = await insertOutbox({
        idempotencyKey: dedupeKey,
        type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
        recipientUserId: request.trainerId,
        recipientRole: RECIPIENT_ROLES.TRAINER,
        registrationRequestId: request._id,
        status: OUTBOX_STATUSES.PENDING,
        nextRetryAt: new Date(),
    });
    await persistTrainerInboxNotification({
        type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
        recipientUserId: request.trainerId,
        registrationRequestId: request._id,
        dedupeKey,
    });
    return created;
};

export const registrationIdempotencyKey = (requestId) =>
    `registration_submitted:${requestId}`;

export const subscriptionIdempotencyKey = (identity, type, utcDate) =>
    `subscription:${identity}:${type}:${utcDate}`;

export const enqueueSubscriptionNotification = async ({
    clientId,
    trainerId,
    subscriptionId = null,
    subscriptionVersion = null,
    type,
    now = new Date(),
    session = null,
}) => {
    const utcDate = utcDateString(now);
    if (subscriptionId) {
        let legacyQuery = NotificationOutbox.findOne({
            idempotencyKey: subscriptionIdempotencyKey(clientId, type, utcDate),
        }).select('_id');
        if (session) legacyQuery = legacyQuery.session(session);
        const legacy = await legacyQuery.lean();
        if (legacy) {
            await persistTrainerInboxNotification({
                type,
                recipientUserId: trainerId,
                clientId,
                subscriptionId,
                dedupeKey: subscriptionIdempotencyKey(clientId, type, utcDate),
                session,
                now,
            });
            return false;
        }
    }
    const identity = subscriptionId || clientId;
    const idempotencyKey = subscriptionIdempotencyKey(identity, type, utcDate);
    let existingQuery = NotificationOutbox.findOne({ idempotencyKey }).select('_id');
    if (session) existingQuery = existingQuery.session(session);
    if (await existingQuery.lean()) {
        await persistTrainerInboxNotification({
            type,
            recipientUserId: trainerId,
            clientId,
            subscriptionId,
            dedupeKey: idempotencyKey,
            session,
            now,
        });
        return false;
    }
    const created = await insertOutbox(
        {
            idempotencyKey,
            type,
            recipientUserId: trainerId,
            recipientRole: RECIPIENT_ROLES.TRAINER,
            clientId,
            subscriptionId,
            subscriptionVersion,
            utcDate,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        },
        session
    );
    await persistTrainerInboxNotification({
        type,
        recipientUserId: trainerId,
        clientId,
        subscriptionId,
        dedupeKey: idempotencyKey,
        session,
        now,
    });
    return created;
};

const claimFilter = (now, excludedIds) => {
    const staleBefore = new Date(now.getTime() - OUTBOX_STALE_PROCESSING_MS);
    const filter = {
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
    };

    if (excludedIds.length) {
        filter._id = { $nin: excludedIds };
    }
    return filter;
};

const claimNextOutbox = async (owner, excludedIds = []) => {
    const now = new Date();
    return NotificationOutbox.findOneAndUpdate(
        claimFilter(now, excludedIds),
        {
            $set: {
                status: OUTBOX_STATUSES.PROCESSING,
                claimedAt: now,
                claimOwner: owner,
            },
            $inc: { attempts: 1 },
        },
        { sort: { nextRetryAt: 1, createdAt: 1 }, returnDocument: 'after' }
    );
};

const ownedProcessingFilter = (id, owner) => ({
    _id: id,
    status: OUTBOX_STATUSES.PROCESSING,
    claimOwner: owner,
});

export const markSkipped = (id, owner, reason) =>
    NotificationOutbox.updateOne(ownedProcessingFilter(id, owner), {
        $set: {
            status: OUTBOX_STATUSES.SKIPPED,
            lastError: safeLastError(reason),
            claimOwner: null,
        },
    });

export const markSent = (id, owner) =>
    NotificationOutbox.updateOne(ownedProcessingFilter(id, owner), {
        $set: {
            status: OUTBOX_STATUSES.SENT,
            sentAt: new Date(),
            lastError: null,
            claimOwner: null,
        },
    });

export const markRetryOrFailed = (record, owner, reason) => {
    const exhausted = record.attempts >= OUTBOX_MAX_ATTEMPTS;
    return NotificationOutbox.updateOne(ownedProcessingFilter(record._id, owner), {
        $set: {
            status: OUTBOX_STATUSES.FAILED,
            lastError: safeLastError(reason),
            nextRetryAt: exhausted
                ? new Date(EXHAUSTED_RETRY_AT)
                : new Date(Date.now() + retryDelayMs(record.attempts)),
            claimOwner: null,
        },
    });
};

const holdClientDelivery = (record, owner, reason) =>
    NotificationOutbox.updateOne(ownedProcessingFilter(record._id, owner), {
        $set: {
            status: OUTBOX_STATUSES.PENDING,
            lastError: safeLastError(reason),
            nextRetryAt: new Date(Date.now() + CLIENT_DELIVERY_HOLD_MS),
            claimOwner: null,
        },
    });

const trainerSubscriptionMessage = (record, client, classified, now) => {
    const name = `${client.firstName || ''} ${client.lastName || ''}`.trim() || 'A client';
    const clickAction = `/trainer/clients/${client._id}`;

    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON) {
        if (classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRING_SOON) {
            return { skip: 'package_state_changed' };
        }
        return {
            title: 'Subscription expiring soon',
            body: `${name}'s package expires in ${classified.daysUntilEnd} day${classified.daysUntilEnd === 1 ? '' : 's'}.`,
            clickAction,
            clientId: client._id,
        };
    }

    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY) {
        if (classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRES_TODAY) {
            return { skip: 'package_state_changed' };
        }
        return {
            title: 'Subscription expires today',
            body: `${name}'s package expires today.`,
            clickAction,
            clientId: client._id,
        };
    }

    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED) {
        if (
            classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRED ||
            !isEffectiveEndInRecentlyExpiredWindow(classified.effectiveEnd, now)
        ) {
            return { skip: 'package_state_changed' };
        }
        const daysAgo = Math.abs(classified.daysUntilEnd);
        return {
            title: 'Subscription expired',
            body: `${name}'s package expired ${daysAgo} day${daysAgo === 1 ? '' : 's'} ago.`,
            clickAction,
            clientId: client._id,
        };
    }

    return { skip: 'unknown_notification_type' };
};

const SUBSCRIPTION_KEY_PATTERN =
    /^subscription:([a-fA-F0-9]{24}):([^:]+):(\d{4}-\d{2}-\d{2})$/;

const classifyAuthoritativeSubscription = (subscription, now) =>
    classifySubscriptionPackage(
        {
            startDate: subscription.startDate,
            endDate: subscription.endDate,
        },
        now
    );

const DAY_MS = 24 * 60 * 60 * 1000;

const expiresTodayGraceClassification = (subscription, record, now) => {
    if (record.type !== NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY || !record.utcDate) {
        return null;
    }
    const eventDay = utcCalendarDayMs(`${record.utcDate}T00:00:00.000Z`);
    const endDay = utcCalendarDayMs(subscription?.endDate);
    if (eventDay == null || endDay == null || eventDay !== endDay) return null;
    const graceEndsAt = eventDay + DAY_MS + EXPIRES_TODAY_DELIVERY_GRACE_MS;
    if (now.getTime() >= graceEndsAt) return 'elapsed';
    const asOfEventDay = new Date(eventDay + 12 * 60 * 60 * 1000);
    const classified = classifyAuthoritativeSubscription(subscription, asOfEventDay);
    if (classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRES_TODAY) return null;
    return classified;
};

const subscriptionMatchesRecordType = (subscription, record, now) => {
    if (!subscription || subscription.packageDuration === 'ongoing' || subscription.endDate == null) {
        return false;
    }
    const classified = classifyAuthoritativeSubscription(subscription, now);
    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON) {
        return classified?.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRING_SOON;
    }
    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY) {
        if (classified?.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRES_TODAY) return true;
        const grace = expiresTodayGraceClassification(subscription, record, now);
        return Boolean(grace && grace !== 'elapsed');
    }
    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED) {
        return (
            classified?.bucket === SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRED &&
            isEffectiveEndInRecentlyExpiredWindow(classified.effectiveEnd, now)
        );
    }
    return false;
};

const resolveDeliverySubscription = async (record, now) => {
    if (record.subscriptionId) {
        const subscription = await ClientSubscription.findById(record.subscriptionId).lean();
        return { subscription, legacy: false };
    }

    const keyMatch = String(record.idempotencyKey || '').match(SUBSCRIPTION_KEY_PATTERN);
    const keyIdentity = keyMatch?.[1] ?? null;
    if (keyIdentity && mongoose.isValidObjectId(keyIdentity)) {
        const keyed = await ClientSubscription.findById(keyIdentity).lean();
        if (keyed) {
            return { subscription: keyed, legacy: true };
        }
    }

    if (!record.clientId) {
        return { skip: 'legacy_subscription_unresolved' };
    }

    const trainerId =
        resolveRecipientRole(record) === RECIPIENT_ROLES.TRAINER
            ? record.recipientUserId
            : null;
    const candidates = await ClientSubscription.find({
        clientId: record.clientId,
        ...(trainerId ? { trainerId } : {}),
    }).lean();

    if (candidates.length === 1) {
        return { subscription: candidates[0], legacy: true };
    }

    const matching = candidates.filter((subscription) =>
        subscriptionMatchesRecordType(subscription, record, now)
    );
    if (matching.length === 1) {
        return { subscription: matching[0], legacy: true };
    }

    return { skip: 'legacy_subscription_unresolved' };
};

const buildMessage = async (record, now) => {
    const recipientRole = resolveRecipientRole(record);

    if (record.type === NOTIFICATION_TYPES.REGISTRATION_SUBMITTED) {
        if (recipientRole !== RECIPIENT_ROLES.TRAINER) {
            return { hold: 'client_delivery_disabled' };
        }
        const request = await ClientRegistrationRequest.findById(record.registrationRequestId)
            .select('trainerId firstName lastName')
            .lean();
        if (!request || String(request.trainerId) !== String(record.recipientUserId)) {
            return { skip: 'registration_recipient_mismatch' };
        }
        const name = `${request.firstName || ''} ${request.lastName || ''}`.trim() || 'A prospect';
        return {
            title: 'New registration',
            body: `${name} submitted a registration form.`,
            clickAction: '/trainer/clients',
            registrationRequestId: request._id,
        };
    }

    const client = await User.findOne({
        _id: record.clientId,
        role: 'client',
    })
        .select('trainer isActive firstName lastName')
        .lean();

    if (!client || client.isActive === false) {
        return { skip: 'client_inactive' };
    }

    if (recipientRole === RECIPIENT_ROLES.TRAINER) {
        if (String(client.trainer) !== String(record.recipientUserId)) {
            return { skip: 'client_ownership_changed' };
        }
    } else if (String(client._id) !== String(record.recipientUserId)) {
        return { skip: 'client_recipient_mismatch' };
    }

    if (recipientRole === RECIPIENT_ROLES.CLIENT) {
        if (!isClientDeliveryEnabled()) {
            return { hold: 'client_delivery_disabled' };
        }
        return { hold: 'client_delivery_not_ready' };
    }

    const resolved = await resolveDeliverySubscription(record, now);
    if (resolved.skip) return { skip: resolved.skip };
    const subscription = resolved.subscription;
    if (!subscription) return { skip: 'subscription_missing' };
    if (String(subscription.clientId) !== String(record.clientId)) {
        return { skip: 'subscription_client_mismatch' };
    }
    if (String(subscription.trainerId) !== String(record.recipientUserId)) {
        return { skip: 'subscription_trainer_mismatch' };
    }
    if (String(client.trainer) !== String(subscription.trainerId)) {
        return { skip: 'client_ownership_changed' };
    }
    if (subscription.status !== 'active') {
        return { skip: 'subscription_not_active' };
    }
    if (
        record.subscriptionVersion != null &&
        subscription.__v != null &&
        Number(record.subscriptionVersion) !== Number(subscription.__v)
    ) {
        return { skip: 'subscription_version_changed' };
    }

    let classified = classifyAuthoritativeSubscription(subscription, now);
    if (
        record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY &&
        classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRES_TODAY
    ) {
        const grace = expiresTodayGraceClassification(subscription, record, now);
        if (grace === 'elapsed') return { skip: 'expires_today_grace_elapsed' };
        if (grace) classified = grace;
    }
    return trainerSubscriptionMessage(record, client, classified, now);
};

const applyCompletion = async (result, summary, field) => {
    if (!result?.matchedCount) {
        summary.lostClaims += 1;
        return false;
    }
    summary[field] += 1;
    return true;
};

export const processOutboxBatch = async ({
    limit = config.notifications.outboxBatchSize || OUTBOX_PROCESS_BATCH_SIZE,
    now = new Date(),
    owner = crypto.randomUUID(),
    excludedIds = [],
    deadlineAt = null,
    beforeDeliver = null,
} = {}) => {
    const summary = { claimed: 0, sent: 0, skipped: 0, retried: 0, held: 0, lostClaims: 0 };
    const claimedIds = [];

    for (let index = 0; index < limit; index += 1) {
        if (deadlineAt && Date.now() >= deadlineAt) break;

        const record = await claimNextOutbox(owner, [...excludedIds, ...claimedIds]);
        if (!record) break;
        summary.claimed += 1;
        claimedIds.push(record._id);

        try {
            const recipientRole = resolveRecipientRole(record);
            if (recipientRole === RECIPIENT_ROLES.CLIENT && !isClientDeliveryEnabled()) {
                await applyCompletion(
                    await holdClientDelivery(record, owner, 'client_delivery_disabled'),
                    summary,
                    'held'
                );
                continue;
            }

            const message = await buildMessage(record, now);
            if (message.hold) {
                await applyCompletion(
                    await holdClientDelivery(record, owner, message.hold),
                    summary,
                    'held'
                );
                continue;
            }
            if (message.skip) {
                await applyCompletion(
                    await markSkipped(record._id, owner, message.skip),
                    summary,
                    'skipped'
                );
                continue;
            }

            if (beforeDeliver) await beforeDeliver(record);

            const confirmed = await buildMessage(record, now);
            if (confirmed.hold) {
                await applyCompletion(
                    await holdClientDelivery(record, owner, confirmed.hold),
                    summary,
                    'held'
                );
                continue;
            }
            if (confirmed.skip) {
                await applyCompletion(
                    await markSkipped(record._id, owner, confirmed.skip),
                    summary,
                    'skipped'
                );
                continue;
            }

            const result = await deliverToRecipient(record.recipientUserId, {
                type: record.type,
                ...confirmed,
            });

            if (result.noDevices) {
                await applyCompletion(await markSent(record._id, owner), summary, 'sent');
                continue;
            }

            if (result.successCount > 0) {
                await applyCompletion(await markSent(record._id, owner), summary, 'sent');
                continue;
            }

            if (result.allInvalid) {
                await applyCompletion(
                    await markRetryOrFailed(record, owner, 'invalid_device_tokens'),
                    summary,
                    'retried'
                );
                continue;
            }

            if (result.transientFailure || result.permanentFailure) {
                await applyCompletion(
                    await markRetryOrFailed(
                        record,
                        owner,
                        result.permanentFailure
                            ? 'device_delivery_failed'
                            : 'transient_delivery_failure'
                    ),
                    summary,
                    'retried'
                );
                continue;
            }

            await applyCompletion(
                await markRetryOrFailed(record, owner, 'device_delivery_failed'),
                summary,
                'retried'
            );
        } catch (error) {
            const code = error?.statusCode === 503 ? 'configuration' : 'processing_error';
            await applyCompletion(
                await markRetryOrFailed(record, owner, code),
                summary,
                'retried'
            );
            console.warn('[notifications] Outbox processing failed', { code });
        }
    }

    return { ...summary, claimedIds };
};

export const processOutboxDrain = async ({
    batchSize = config.notifications.outboxBatchSize || OUTBOX_PROCESS_BATCH_SIZE,
    timeBudgetMs = config.notifications.outboxDrainTimeBudgetMs || OUTBOX_DRAIN_TIME_BUDGET_MS,
    now = new Date(),
    owner = crypto.randomUUID(),
} = {}) => {
    const startedAt = Date.now();
    const deadlineAt = startedAt + Math.max(timeBudgetMs, 0);
    const summary = {
        claimed: 0,
        sent: 0,
        skipped: 0,
        retried: 0,
        held: 0,
        lostClaims: 0,
        batches: 0,
        stoppedForBudget: false,
    };
    const seenIds = [];

    while (Date.now() < deadlineAt) {
        const batch = await processOutboxBatch({
            limit: batchSize,
            now,
            owner,
            excludedIds: seenIds,
            deadlineAt,
        });
        summary.batches += 1;
        summary.claimed += batch.claimed;
        summary.sent += batch.sent;
        summary.skipped += batch.skipped;
        summary.retried += batch.retried;
        summary.held += batch.held;
        summary.lostClaims += batch.lostClaims;
        seenIds.push(...batch.claimedIds);

        if (batch.claimed === 0) break;
        if (Date.now() >= deadlineAt) {
            summary.stoppedForBudget = true;
            break;
        }
    }

    if (Date.now() >= deadlineAt && summary.claimed > 0) {
        summary.stoppedForBudget = true;
    }

    return summary;
};
