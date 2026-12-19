import express from 'express';
import { protect } from '../../middlewares/auth.middleware.js';
import { validate } from '../../middlewares/validate.js';
import {
    inspectFirebaseConfig,
    listDevices,
    registerDevice,
    runScheduledNotifications,
    sendTestNotification,
    sendTrainerFcmSmokeTest,
    unregisterDevice,
} from './notification.controller.js';
import {
    validateRegisterDevice,
    validateUnregisterDevice,
} from './notification.validator.js';

const router = express.Router();

router.get('/devices', protect, listDevices);
router.post('/devices', protect, validate(validateRegisterDevice), registerDevice);
router.delete('/devices', protect, validate(validateUnregisterDevice), unregisterDevice);
router.post('/test', protect, sendTestNotification);

export const notificationJobRoutes = express.Router();
notificationJobRoutes.get('/run', runScheduledNotifications);
notificationJobRoutes.post('/run', runScheduledNotifications);
notificationJobRoutes.get('/firebase-config', inspectFirebaseConfig);
notificationJobRoutes.post('/fcm-smoke-test', sendTrainerFcmSmokeTest);

export default router;
