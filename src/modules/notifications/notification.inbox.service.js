import mongoose from 'mongoose';
import Notification from './notification.model.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    NOTIFICATION_LIST_DEFAULT_LIMIT,
    NOTIFICATION_LIST_DEFAULT_PAGE,
    NOTIFICATION_LIST_MAX_LIMIT,
} from './notification.constants.js';

const toPublicNotification = (row) => ({
    id: String(row._id),
    type: row.type,
    title: row.title,
    body: row.body,
    read: Boolean(row.readAt),
    readAt: row.readAt ? new Date(row.readAt).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    entityType: row.entityType,
    entityId: row.entityId ? String(row.entityId) : null,
    actionUrl: row.actionUrl,
});

const ownerFilter = (trainerId) => ({ recipientUserId: trainerId });

export const countUnreadNotifications = async (trainerId) =>
    Notification.countDocuments({
        ...ownerFilter(trainerId),
        readAt: null,
    });

export const listTrainerNotifications = async (
    trainerId,
    { status = 'all', page = NOTIFICATION_LIST_DEFAULT_PAGE, limit = NOTIFICATION_LIST_DEFAULT_LIMIT } = {}
) => {
    const safePage = Math.max(Number(page) || NOTIFICATION_LIST_DEFAULT_PAGE, 1);
    const safeLimit = Math.min(
        Math.max(Number(limit) || NOTIFICATION_LIST_DEFAULT_LIMIT, 1),
        NOTIFICATION_LIST_MAX_LIMIT
    );
    const filter = {
        ...ownerFilter(trainerId),
        ...(status === 'unread' ? { readAt: null } : {}),
    };

    const [rows, total, unreadCount] = await Promise.all([
        Notification.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        Notification.countDocuments(filter),
        countUnreadNotifications(trainerId),
    ]);

    return {
        items: rows.map(toPublicNotification),
        page: safePage,
        limit: safeLimit,
        total,
        unreadCount,
    };
};

export const markTrainerNotificationRead = async (trainerId, notificationId) => {
    if (!mongoose.isValidObjectId(notificationId)) {
        throw new ApiError(400, 'Invalid notification id');
    }

    const existing = await Notification.findOne({
        _id: notificationId,
        ...ownerFilter(trainerId),
    }).lean();

    if (!existing) {
        throw new ApiError(404, 'Notification not found');
    }

    if (!existing.readAt) {
        const readAt = new Date();
        await Notification.updateOne(
            { _id: existing._id, ...ownerFilter(trainerId), readAt: null },
            { $set: { readAt } }
        );
        existing.readAt = readAt;
    }

    return toPublicNotification(existing);
};

export const markAllTrainerNotificationsRead = async (trainerId) => {
    const result = await Notification.updateMany(
        { ...ownerFilter(trainerId), readAt: null },
        { $set: { readAt: new Date() } }
    );

    return {
        updatedCount: result.modifiedCount || 0,
        unreadCount: await countUnreadNotifications(trainerId),
    };
};
