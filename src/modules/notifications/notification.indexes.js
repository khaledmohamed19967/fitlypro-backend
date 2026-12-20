import DeviceToken from './device-token.model.js';
import NotificationOutbox from './notification-outbox.model.js';
import NotificationSchedulerLock from './notification-scheduler-lock.model.js';
import NotificationRecoveryCursor from './notification-recovery-cursor.model.js';
import NotificationSubscriptionCursor from './notification-subscription-cursor.model.js';
import NotificationScheduledSubscription from './notification-scheduled-subscription.model.js';
import Notification from './notification.model.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';

export const NOTIFICATION_INDEXES = Object.freeze([
    {
        collection: () => DeviceToken.collection.collectionName,
        keys: { tokenHash: 1 },
        options: { unique: true, name: 'fcm_token_hash_unique' },
        duplicateField: 'tokenHash',
    },
    {
        collection: () => DeviceToken.collection.collectionName,
        keys: { user: 1, lastUsedAt: -1 },
        options: { name: 'device_token_user_last_used' },
    },
    {
        collection: () => NotificationSchedulerLock.collection.collectionName,
        keys: { key: 1 },
        options: { unique: true, name: 'notification_scheduler_lock_key_unique' },
        duplicateField: 'key',
    },
    {
        collection: () => NotificationRecoveryCursor.collection.collectionName,
        keys: { key: 1 },
        options: { unique: true, name: 'notification_recovery_cursor_key_unique' },
        duplicateField: 'key',
    },
    {
        collection: () => NotificationRecoveryCursor.collection.collectionName,
        keys: { key: 1, owner: 1, lockedUntil: 1 },
        options: { name: 'notification_recovery_cursor_lease' },
    },
    {
        collection: () => ClientSubscription.collection.collectionName,
        keys: { status: 1, _id: 1 },
        options: { name: 'client_subscription_status_id' },
    },
    {
        collection: () => NotificationSubscriptionCursor.collection.collectionName,
        keys: { key: 1 },
        options: { unique: true, name: 'notification_subscription_cursor_key_unique' },
        duplicateField: 'key',
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { idempotencyKey: 1 },
        options: { unique: true, name: 'notification_scheduled_subscription_idempotency_unique' },
        duplicateField: 'idempotencyKey',
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { subscriptionId: 1, type: 1, scheduledUtcDate: 1 },
        options: { unique: true, name: 'notification_scheduled_subscription_slot_unique' },
        duplicateFields: ['subscriptionId', 'type', 'scheduledUtcDate'],
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { status: 1, scheduledAt: 1, nextRetryAt: 1 },
        options: { name: 'notification_scheduled_subscription_due' },
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { status: 1, claimedAt: 1 },
        options: { name: 'notification_scheduled_subscription_stale' },
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { subscriptionId: 1, status: 1 },
        options: { name: 'notification_scheduled_subscription_owner_status' },
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { clientId: 1, status: 1 },
        options: { name: 'notification_scheduled_subscription_client_status' },
    },
    {
        collection: () => NotificationScheduledSubscription.collection.collectionName,
        keys: { status: 1, _id: 1 },
        options: { name: 'notification_scheduled_subscription_status_id' },
    },
    {
        collection: () => NotificationOutbox.collection.collectionName,
        keys: { idempotencyKey: 1 },
        options: { unique: true, name: 'notification_outbox_idempotency_unique' },
        duplicateField: 'idempotencyKey',
    },
    {
        collection: () => NotificationOutbox.collection.collectionName,
        keys: { status: 1, nextRetryAt: 1, createdAt: 1 },
        options: { name: 'notification_outbox_claim_retry' },
    },
    {
        collection: () => NotificationOutbox.collection.collectionName,
        keys: { status: 1, claimedAt: 1 },
        options: { name: 'notification_outbox_stale_processing' },
    },
    {
        collection: () => Notification.collection.collectionName,
        keys: { recipientUserId: 1, dedupeKey: 1 },
        options: { unique: true, name: 'notification_recipient_dedupe_unique' },
        duplicateFields: ['recipientUserId', 'dedupeKey'],
    },
    {
        collection: () => Notification.collection.collectionName,
        keys: { recipientUserId: 1, createdAt: -1 },
        options: { name: 'notification_recipient_created' },
    },
    {
        collection: () => Notification.collection.collectionName,
        keys: { recipientUserId: 1, readAt: 1, createdAt: -1 },
        options: { name: 'notification_recipient_read_created' },
    },
]);

const readIndexes = async (collection) => {
    try {
        return await collection.indexes();
    } catch (error) {
        if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') return [];
        throw error;
    }
};

const findDuplicates = async (collection, field) =>
    collection
        .aggregate([
            { $match: { [field]: { $exists: true, $ne: null } } },
            { $group: { _id: `$${field}`, count: { $sum: 1 }, ids: { $push: '$_id' } } },
            { $match: { count: { $gt: 1 } } },
            { $project: { _id: 0, value: '$_id', count: 1, ids: 1 } },
        ])
        .toArray();

const findCompositeDuplicates = async (collection, fields) =>
    collection
        .aggregate([
            {
                $group: {
                    _id: Object.fromEntries(fields.map((field) => [field, `$${field}`])),
                    count: { $sum: 1 },
                    ids: { $push: '$_id' },
                },
            },
            { $match: { count: { $gt: 1 } } },
            { $project: { _id: 0, value: '$_id', count: 1, ids: 1 } },
        ])
        .toArray();

const indexMatches = (existing, definition) =>
    JSON.stringify(existing.key) === JSON.stringify(definition.keys) &&
    Boolean(existing.unique) === Boolean(definition.options.unique);

export const inspectNotificationIndexDuplicates = async (db) => {
    const duplicates = [];
    for (const definition of NOTIFICATION_INDEXES) {
        if (!definition.duplicateField && !definition.duplicateFields) continue;
        const collectionName = definition.collection();
        const rows = definition.duplicateFields
            ? await findCompositeDuplicates(db.collection(collectionName), definition.duplicateFields)
            : await findDuplicates(db.collection(collectionName), definition.duplicateField);
        if (rows.length) {
            duplicates.push({
                collection: collectionName,
                field: definition.duplicateField || definition.duplicateFields.join('+'),
                index: definition.options.name,
                groups: rows.map((row) => ({
                    count: row.count,
                    ids: row.ids.map((id) => String(id)),
                })),
            });
        }
    }
    return duplicates;
};

export const ensureNotificationIndexes = async (db, { execute = false } = {}) => {
    const duplicates = await inspectNotificationIndexDuplicates(db);
    const indexes = [];

    for (const definition of NOTIFICATION_INDEXES) {
        const collectionName = definition.collection();
        const existing = (await readIndexes(db.collection(collectionName))).find(
            (entry) => entry.name === definition.options.name
        );

        if (existing) {
            indexes.push({
                collection: collectionName,
                name: definition.options.name,
                state: indexMatches(existing, definition) ? 'already-existing' : 'failed',
                reason: indexMatches(existing, definition) ? null : 'definition-mismatch',
            });
            continue;
        }

        if (duplicates.length > 0) {
            indexes.push({
                collection: collectionName,
                name: definition.options.name,
                state: (definition.duplicateField || definition.duplicateFields) &&
                    duplicates.some((entry) => entry.index === definition.options.name)
                    ? 'failed'
                    : 'would-create',
                reason: (definition.duplicateField || definition.duplicateFields) &&
                    duplicates.some((entry) => entry.index === definition.options.name)
                    ? 'duplicate-values'
                    : 'blocked-by-duplicates',
            });
            continue;
        }

        if (!execute) {
            indexes.push({
                collection: collectionName,
                name: definition.options.name,
                state: 'would-create',
            });
            continue;
        }

        try {
            await db.collection(collectionName).createIndex(definition.keys, definition.options);
            indexes.push({
                collection: collectionName,
                name: definition.options.name,
                state: 'created',
            });
        } catch (error) {
            indexes.push({
                collection: collectionName,
                name: definition.options.name,
                state: 'failed',
                reason: error?.code === 11000 ? 'duplicate-values' : 'create-failed',
            });
        }
    }

    const failed = indexes.some((entry) => entry.state === 'failed') || duplicates.length > 0;
    return {
        executed: Boolean(execute) && !failed,
        duplicates,
        indexes,
    };
};
