import config from '../../config/index.js';
import {
    JPEG_PNG_CONTENT_TYPES,
    JPEG_PNG_MIME_VALUES,
} from '../../utils/imageUpload.js';

export const BODY_PHOTO_TYPES = Object.freeze(['front', 'back', 'leftSide', 'rightSide']);
export const LEGACY_BODY_PHOTO_TYPES = Object.freeze(['side']);
export const ALL_BODY_PHOTO_TYPES = Object.freeze([
    ...BODY_PHOTO_TYPES,
    ...LEGACY_BODY_PHOTO_TYPES,
]);

export const BODY_PHOTO_DISPLAY_NAMES = Object.freeze({
    front: 'Front',
    back: 'Back',
    leftSide: 'Left Side',
    rightSide: 'Right Side',
    side: 'Side',
});

export const BODY_PHOTO_UPLOAD_STATUSES = Object.freeze([
    'pending',
    'confirmed',
    'replaced',
    'expired',
    'attached',
    'promotion_in_progress',
    'promoted',
    'failed',
    'rejected',
]);

export const BODY_PHOTO_ALLOWED_CONTENT_TYPES = JPEG_PNG_CONTENT_TYPES;
export const BODY_PHOTO_ALLOWED_MIME_VALUES = JPEG_PNG_MIME_VALUES;

export const BODY_PHOTO_MAX_SIZE_BYTES = Math.min(
    10 * 1024 * 1024,
    config.clientFiles?.maxUploadSizeBytes || 25 * 1024 * 1024
);

export const BODY_PHOTO_KEY_PREFIX = 'prospect-body-photos/';
export const PHOTOS_FOLDER_NAME = 'Photos';

export const getBodyPhotoUploadUrlExpiresIn = () =>
    Math.min(config.clientFiles?.uploadUrlExpiresIn || 300, 300);

export const BODY_PHOTO_CONFIRMED_TTL_MS = 24 * 60 * 60 * 1000;
export const BODY_PHOTO_PROMOTION_CLAIM_TTL_MS = 30_000;
export const BODY_PHOTO_PROMOTION_WAIT_ATTEMPTS = 10;
export const BODY_PHOTO_PROMOTION_WAIT_MS = 150;
