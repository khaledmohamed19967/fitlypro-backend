import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
    listDeviceTokens,
    registerDeviceToken,
    unregisterDeviceToken,
} from './notification.device.service.js';
import {
    cronSecretsMatch,
    readCronCredential,
    resolveNotificationCronAuth,
} from './notification.cron-auth.js';
import { runNotificationJobs } from './notification.scheduler.js';

export const registerDevice = asyncHandler(async (req, res) => {
    await registerDeviceToken(req.user._id, req.body);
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
