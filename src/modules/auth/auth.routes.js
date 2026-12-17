import express from 'express';
import authController from './auth.controller.js';
import { validate, validateParams } from '../../middlewares/validate.js';
import {
    validateRegister,
    validateLogin,
    validateUpdateProfile,
    validateUpdatePassword,
} from './auth.validator.js';
import { authorize, protect } from '../../middlewares/auth.middleware.js';
import {
    validateCreateAvatarUploadIntent,
    validateTrainerAvatarUploadParams,
} from '../avatars/avatar-upload.validator.js';
import upload from '../../middlewares/upload.js';

const router = express.Router();

router.post(
    '/register',
    upload.none(),  // will sent only on expect send form data
    validate(validateRegister),
    authController.register
);

router.post(
    '/login',
    validate(validateLogin),
    authController.login
);

router.post(
    '/me/avatar-upload-intents',
    protect,
    authorize('trainer'),
    validate(validateCreateAvatarUploadIntent),
    authController.createSelfAvatarUploadIntent
);

router.post(
    '/me/avatar-upload-intents/:uploadId/confirm',
    protect,
    authorize('trainer'),
    validateParams(validateTrainerAvatarUploadParams),
    authController.confirmSelfAvatarUpload
);

router.delete(
    '/me/avatar',
    protect,
    authorize('trainer'),
    authController.clearSelfAvatar
);

router.get(
    '/me',
    protect,
    authController.getProfile
);

router.put(
    '/me',
    protect,
    validate(validateUpdateProfile),
    authController.updateProfile
);

router.put(
    '/password',
    protect,
    validate(validateUpdatePassword),
    authController.updatePassword
);

export default router;
