import express from 'express';
import { protect } from '../../middlewares/auth.middleware.js';
import { validate } from '../../middlewares/validate.js';
import {
    listDevices,
    registerDevice,
    sendTestNotification,
    unregisterDevice,
} from './notification.controller.js';
import {
    validateRegisterDevice,
    validateUnregisterDevice,
} from './notification.validator.js';

const router = express.Router();
router.use(protect);
router.get('/devices', listDevices);
router.post('/devices', validate(validateRegisterDevice), registerDevice);
router.delete('/devices', validate(validateUnregisterDevice), unregisterDevice);
router.post('/test', sendTestNotification);

export default router;

