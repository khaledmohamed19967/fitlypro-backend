import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { isFirebaseConfigured } from '../../integrations/firebase/admin.js';
import {
    getDeviceStatus,
    registerDeviceToken,
    sendToUser,
    unregisterDeviceToken,
} from './notification.service.js';

export const registerDevice = asyncHandler(async (req, res) => {
    await registerDeviceToken(req.user._id, {
        ...req.body,
        userAgent: req.get('user-agent'),
    });
    res.status(200).json(new ApiResponse(200, null, 'Device registered'));
});

export const unregisterDevice = asyncHandler(async (req, res) => {
    await unregisterDeviceToken(req.user._id, req.body.token);
    res.status(200).json(new ApiResponse(200, null, 'Device unregistered'));
});

export const listDevices = asyncHandler(async (req, res) => {
    const devices = await getDeviceStatus(req.user._id);
    res.status(200).json(new ApiResponse(200, devices, 'Devices retrieved'));
});

// This diagnostic sends only to the authenticated user's own registered devices
// and is deliberately unavailable in production.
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

