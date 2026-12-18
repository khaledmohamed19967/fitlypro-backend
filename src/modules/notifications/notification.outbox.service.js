import crypto from 'node:crypto';
import config from '../../config/index.js';
import User from '../users/user.model.js';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import { deliverToRecipient } from './notification.delivery.js';
import {
    CLIENT_DELIVERY_HOLD_MS,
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

const insertOutbox = async (doc) => {
    await ensureOutboxIndexes();
    try {
        await NotificationOutbox.create(doc);
        return true;
    } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
    }
};

export const enqueueRegistrationSubmitted = async (request) => {
    if (!request?._id || !request.trainerId) return false;
    if (request.approvalStatus && request.approvalStatus !== 'pending') return false;

    return insertOutbox({
        idempotencyKey: registrationIdempotencyKey(request._id),
        type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
        recipientUserId: request.trainerId,
        recipientRole: RECIPIENT_ROLES.TRAINER,
        registrationRequestId: request._id,
        status: OUTBOX_STATUSES.PENDING,
        nextRetryAt: new Date(),
    });
};

export const registrationIdempotencyKey = (requestId) =>
    `registration_submitted:${requestId}`;

export const subscriptionIdempotencyKey = (identity, type, utcDate) =>
    `subscription:${identity}:${type}:${utcDate}`;

export const enqueueSubscriptionNotification = async ({
    clientId,
    trainerId,
    subscriptionId = null,
    type,
    now = new Date(),
}) => {
    const utcDate = utcDateString(now);
    if (subscriptionId) {
        const legacy = await NotificationOutbox.findOne({
            idempotencyKey: subscriptionIdempotencyKey(clientId, type, utcDate),
        })
            .select('_id')
            .lean();
        if (legacy) return false;
    }
    const identity = subscriptionId || clientId;
    return insertOutbox({
        idempotencyKey: subscriptionIdempotencyKey(identity, type, utcDate),
        type,
        recipientUserId: trainerId,
        recipientRole: RECIPIENT_ROLES.TRAINER,
        clientId,
        subscriptionId,
        utcDate,
        status: OUTBOX_STATUSES.PENDING,
        nextRetryAt: new Date(),
    });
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
        { sort: { nextRetryAt: 1, createdAt: 1 }, new: true }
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
                ? new Date('9999-01-01T00:00:00.000Z')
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

    if (record.type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON) {
        if (classified?.bucket !== SUBSCRIPTION_PACKAGE_BUCKETS.EXPIRING_SOON) {
            return { skip: 'package_state_changed' };
        }
        return {
            title: 'Subscription expiring soon',
            body: `${name}'s package expires in ${classified.daysUntilEnd} day${classified.daysUntilEnd === 1 ? '' : 's'}.`,
            clickAction: '/trainer/clients',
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
            clickAction: '/trainer/clients',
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
            clickAction: '/trainer/clients',
            clientId: client._id,
        };
    }

    return { skip: 'unknown_notification_type' };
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
        .select('trainer isActive firstName lastName startDate packageDuration endDate')
        .lean();

    if (!client || client.isActive === false) {
        return { skip: 'client_ownership_changed' };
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

    const classified = classifySubscriptionPackage(client, now);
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

            const result = await deliverToRecipient(record.recipientUserId, {
                type: record.type,
                ...message,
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
