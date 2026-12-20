import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
    inspectFirebaseConfiguration,
    isFirebaseConfigured,
} from '../../integrations/firebase/admin.js';
import {
    listDeviceTokens,
    registerDeviceToken,
    unregisterDeviceToken,
} from './notification.device.service.js';
import { sendToUser } from './notification.service.js';
import {
    cronSecretsMatch,
    readCronCredential,
    resolveNotificationCronAuth,
} from './notification.cron-auth.js';
import { runNotificationJobs } from './notification.scheduler.js';
import { sendHardcodedTrainerFcmSmokeTest } from './notification.fcm-smoke.service.js';
import {
    countUnreadNotifications,
    listTrainerNotifications,
    markAllTrainerNotificationsRead,
    markTrainerNotificationRead,
} from './notification.inbox.service.js';

export const registerDevice = asyncHandler(async (req, res) => {
    await registerDeviceToken(req.user._id, {
        ...req.body,
        userAgent: req.get('user-agent'),
    });
    res.status(200).json(new ApiResponse(200, null, 'Device registered'));
});

export const unregisterDevice = asyncHandler(async (req, res) => {
    const result = await unregisterDeviceToken(req.user._id, req.body.token);
    if (!result.deletedCount) {
        throw new ApiError(404, 'Device not found');
    }
    res.status(200).json(new ApiResponse(200, null, 'Device removed'));
});

export const listDevices = asyncHandler(async (req, res) => {
    const devices = await listDeviceTokens(req.user._id);
    res.status(200).json(new ApiResponse(200, devices, 'Devices retrieved'));
});

export const listNotifications = asyncHandler(async (req, res) => {
    const result = await listTrainerNotifications(req.user._id, req.query);
    res.status(200).json(new ApiResponse(200, result, 'Notifications retrieved'));
});

export const getUnreadNotificationCount = asyncHandler(async (req, res) => {
    const unreadCount = await countUnreadNotifications(req.user._id);
    res.status(200).json(
        new ApiResponse(200, { unreadCount }, 'Unread notification count retrieved')
    );
});

export const markNotificationRead = asyncHandler(async (req, res) => {
    const result = await markTrainerNotificationRead(req.user._id, req.params.id);
    res.status(200).json(new ApiResponse(200, result, 'Notification marked as read'));
});

export const markAllNotificationsRead = asyncHandler(async (req, res) => {
    const result = await markAllTrainerNotificationsRead(req.user._id);
    res.status(200).json(new ApiResponse(200, result, 'Notifications marked as read'));
});

export const runScheduledNotifications = asyncHandler(async (req, res) => {
    const auth = resolveNotificationCronAuth();
    if (auth.status !== 'ok') {
        throw new ApiError(503, 'Notification scheduler is not configured');
    }

    const provided = readCronCredential(req);
    if (!provided || !cronSecretsMatch(provided, auth.secret)) {
        throw new ApiError(401, 'Not authorized to run notification jobs');
    }

    const result = await runNotificationJobs();
    if (!result.ok) {
        throw new ApiError(500, 'Notification jobs failed');
    }
    res.status(200).json(new ApiResponse(200, result, 'Notification jobs processed'));
});

const requireNotificationCronAuth = (req) => {
    const auth = resolveNotificationCronAuth();
    if (auth.status !== 'ok') {
        throw new ApiError(503, 'Notification scheduler is not configured');
    }

    const provided = readCronCredential(req);
    if (!provided || !cronSecretsMatch(provided, auth.secret)) {
        throw new ApiError(401, 'Not authorized to run notification jobs');
    }
};

// Temporary internal diagnostic. Cron-authenticated. Does not send FCM or run the worker.
export const inspectFirebaseConfig = asyncHandler(async (req, res) => {
    requireNotificationCronAuth(req);
    res.status(200).json(
        new ApiResponse(200, inspectFirebaseConfiguration(), 'Firebase configuration inspected')
    );
});

// Temporary internal FCM smoke test. Cron-authenticated. Recipient is hardcoded.
export const sendTrainerFcmSmokeTest = asyncHandler(async (req, res) => {
    requireNotificationCronAuth(req);
    const result = await sendHardcodedTrainerFcmSmokeTest();
    res.status(200).json(new ApiResponse(200, result, 'FCM smoke test processed'));
});

// Diagnostic send to the authenticated user's own devices. Unavailable in production.
export const sendTestNotification = asyncHandler(async (req, res) => {
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
        throw new ApiError(404, 'Route not found');
    }
    if (!isFirebaseConfigured()) {
        throw new ApiError(503, 'Push notifications are not configured');
    }
    const result = await sendToUser(req.user._id, {
        type: 'fitlyflow_test',
        title: 'FitlyFlow test notification',
        body: 'Push notifications are connected to this account.',
        clickAction: '/',
    });
    res.status(200).json(new ApiResponse(200, result, 'Test notification processed'));
});
