import express from 'express';
import {
    createClientProspectInvitation,
    previewClientProspectInvitation,
    registerClientProspectInvitation,
    reissueClientProspectInvitation,
    revokeClientProspectInvitation,
    createProspectAvatarUploadIntent,
    confirmProspectAvatarUpload,
    createProspectBodyPhotoUploadIntent,
    confirmProspectBodyPhotoUpload,
} from './client-prospect-invitation.controller.js';
import {
    validateCreateClientProspectInvitation,
    validateProspectRegistration,
} from './client-prospect-invitation.validator.js';
import {
    validateCreateAvatarUploadIntent,
    validateProspectAvatarTokenParam,
    validateProspectAvatarUploadParams,
} from '../avatars/avatar-upload.validator.js';
import {
    validateBodyPhotoUploadParams,
    validateCreateBodyPhotoUploadIntent,
} from '../prospect-body-photos/prospect-body-photo.validator.js';
import { validate, validateParams } from '../../middlewares/validate.js';
import { protect, authorize } from '../../middlewares/auth.middleware.js';

const router = express.Router();

/**
 * Coach create / reissue / revoke — authenticated.
 * Public preview / register — no auth (token in path).
 */

router.post(
    '/',
    protect,
    authorize('trainer', 'admin'),
    validate(validateCreateClientProspectInvitation),
    createClientProspectInvitation
);

router.post(
    '/:invitationId/reissue',
    protect,
    authorize('trainer', 'admin'),
    reissueClientProspectInvitation
);

router.post(
    '/:invitationId/revoke',
    protect,
    authorize('trainer', 'admin'),
    revokeClientProspectInvitation
);

router.get('/:token', previewClientProspectInvitation);

router.post(
    '/:token/avatar-upload-intents',
    validateParams(validateProspectAvatarTokenParam),
    validate(validateCreateAvatarUploadIntent),
    createProspectAvatarUploadIntent
);

router.post(
    '/:token/avatar-upload-intents/:uploadId/confirm',
    validateParams(validateProspectAvatarUploadParams),
    confirmProspectAvatarUpload
);

router.post(
    '/:token/body-photo-upload-intents',
    validateParams(validateProspectAvatarTokenParam),
    validate(validateCreateBodyPhotoUploadIntent),
    createProspectBodyPhotoUploadIntent
);

router.post(
    '/:token/body-photo-upload-intents/:uploadId/confirm',
    validateParams(validateBodyPhotoUploadParams),
    confirmProspectBodyPhotoUpload
);

router.post(
    '/:token/register',
    validate(validateProspectRegistration),
    registerClientProspectInvitation
);

export default router;
