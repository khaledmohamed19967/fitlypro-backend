import User from '../users/user.model.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import Notification from './notification.model.js';
import { safeClickPath } from './notification.delivery.js';
import {
    NOTIFICATION_ENTITY_TYPES,
    NOTIFICATION_INBOX_ACTION_URL,
    NOTIFICATION_TYPES,
    RECIPIENT_ROLES,
} from './notification.constants.js';
import { classifySubscriptionPackage } from '../clients/client.subscription-attention.js';

const displayName = (firstName, lastName, fallback) =>
    `${firstName || ''} ${lastName || ''}`.trim() || fallback;

const withSession = (query, session) => (session ? query.session(session) : query);

const subscriptionCopy = (type, client, classified) => {
    const name = displayName(client?.firstName, client?.lastName, 'A client');

    if (type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON) {
        const days = classified?.daysUntilEnd;
        const dayLabel =
            Number.isInteger(days) && days > 0
                ? ` in ${days} day${days === 1 ? '' : 's'}`
                : '';
        return {
            title: 'Subscription expiring soon',
            body: `${name}'s subscription is approaching its end date${dayLabel}.`,
        };
    }

    if (type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY) {
        return {
            title: 'Subscription expires today',
            body: `${name}'s subscription expires today.`,
        };
    }

    return {
        title: 'Subscription expired',
        body: `${name}'s subscription has expired.`,
    };
};

const buildInboxContent = async ({
    type,
    clientId,
    registrationRequestId,
    subscriptionId,
    session,
    now = new Date(),
}) => {
    if (type === NOTIFICATION_TYPES.REGISTRATION_SUBMITTED) {
        const request = await withSession(
            ClientRegistrationRequest.findById(registrationRequestId).select(
                'firstName lastName trainerId'
            ),
            session
        ).lean();
        const name = displayName(request?.firstName, request?.lastName, 'A prospect');
        return {
            title: 'New registration request',
            body: `${name} submitted a registration form.`,
            entityType: NOTIFICATION_ENTITY_TYPES.REGISTRATION_REQUEST,
            entityId: registrationRequestId,
            actionUrl: safeClickPath(NOTIFICATION_INBOX_ACTION_URL),
        };
    }

    const client = clientId
        ? await withSession(
              User.findOne({ _id: clientId, role: 'client' }).select('firstName lastName'),
              session
          ).lean()
        : null;
    const subscription = subscriptionId
        ? await withSession(
              ClientSubscription.findById(subscriptionId).select('startDate endDate'),
              session
          ).lean()
        : null;
    const classified = subscription
        ? classifySubscriptionPackage(
              { startDate: subscription.startDate, endDate: subscription.endDate },
              now 
          )
        : null;
    const copy = subscriptionCopy(type, client, classified);

    return {
        ...copy,
        entityType: NOTIFICATION_ENTITY_TYPES.CLIENT,
        entityId: clientId,
        actionUrl: safeClickPath(`/trainer/clients/${clientId}`),
    };
};

/**
 * Persist one trainer inbox item for an accepted event.
 * Idempotent on (recipientUserId, dedupeKey). Does not send FCM.
 */
export const persistTrainerInboxNotification = async ({
    type,
    recipientUserId,
    clientId = null,
    registrationRequestId = null,
    subscriptionId = null,
    dedupeKey,
    session = null,
    now = new Date(),
} = {}) => {
    if (!type || !recipientUserId || !dedupeKey) return false;
    if (type === NOTIFICATION_TYPES.REGISTRATION_SUBMITTED && !registrationRequestId) {
        return false;
    }
    if (type !== NOTIFICATION_TYPES.REGISTRATION_SUBMITTED && !clientId) {
        return false;
    }

    const recipient = await withSession(
        User.findOne({ _id: recipientUserId, role: RECIPIENT_ROLES.TRAINER }).select('_id'),
        session
    ).lean();
    if (!recipient) return false;

    if (type !== NOTIFICATION_TYPES.REGISTRATION_SUBMITTED) {
        const ownedClient = await withSession(
            User.findOne({
                _id: clientId,
                role: 'client',
                trainer: recipientUserId,
            }).select('_id'),
            session
        ).lean();
        if (!ownedClient) return false;
    }

    const content = await buildInboxContent({
        type,
        clientId,
        registrationRequestId,
        subscriptionId,
        session,
        now,
    });

    try {
        await Notification.updateOne(
            { recipientUserId, dedupeKey },
            {
                $setOnInsert: {
                    recipientUserId,
                    recipientRole: RECIPIENT_ROLES.TRAINER,
                    type,
                    title: content.title,
                    body: content.body,
                    entityType: content.entityType,
                    entityId: content.entityId,
                    actionUrl: content.actionUrl,
                    dedupeKey,
                    readAt: null,
                },
            },
            session ? { upsert: true, session } : { upsert: true }
        );
        return true;
    } catch (error) {
        if (error?.code === 11000) return true;
        throw error;
    }
};
