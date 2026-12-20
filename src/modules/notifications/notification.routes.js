import express from 'express';
import { authorize, protect } from '../../middlewares/auth.middleware.js';
import { validate, validateParams, validateQuery } from '../../middlewares/validate.js';
import {
    getUnreadNotificationCount,
    inspectFirebaseConfig,
    listDevices,
    listNotifications,
    markAllNotificationsRead,
    markNotificationRead,
    registerDevice,
    runScheduledNotifications,
    sendTestNotification,
    sendTrainerFcmSmokeTest,
    unregisterDevice,
} from './notification.controller.js';
import {
    validateListNotificationsQuery,
    validateNotificationIdParam,
    validateRegisterDevice,
    validateUnregisterDevice,
} from './notification.validator.js';

const router = express.Router();

router.get('/devices', protect, listDevices);
router.post('/devices', protect, validate(validateRegisterDevice), registerDevice);
router.delete('/devices', protect, validate(validateUnregisterDevice), unregisterDevice);
router.post('/test', protect, sendTestNotification);

router.get(
    '/unread-count',
    protect,
    authorize('trainer'),
    getUnreadNotificationCount
);
router.get(
    '/',
    protect,
    authorize('trainer'),
    validateQuery(validateListNotificationsQuery),
    listNotifications
);
router.post('/read-all', protect, authorize('trainer'), markAllNotificationsRead);
router.patch(
    '/:id/read',
    protect,
    authorize('trainer'),
    validateParams(validateNotificationIdParam),
    markNotificationRead
);

export const notificationJobRoutes = express.Router();
notificationJobRoutes.get('/run', runScheduledNotifications);
notificationJobRoutes.post('/run', runScheduledNotifications);
notificationJobRoutes.get('/firebase-config', inspectFirebaseConfig);
notificationJobRoutes.post('/fcm-smoke-test', sendTrainerFcmSmokeTest);

export default router;
