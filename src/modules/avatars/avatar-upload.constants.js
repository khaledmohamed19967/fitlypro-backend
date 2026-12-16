import config from '../../config/index.js';

export const AVATAR_UPLOAD_SCOPES = Object.freeze({
    TRAINER_CLIENT_CREATE: 'trainer_client_create',
    TRAINER_SELF: 'trainer_self',
    PROSPECT_REGISTRATION: 'prospect_registration',
});

export const AVATAR_UPLOAD_SCOPE_VALUES = Object.freeze(
    Object.values(AVATAR_UPLOAD_SCOPES)
);

export const AVATAR_UPLOAD_STATUSES = Object.freeze([
    'pending',
    'confirmed',
    'consumed',
    'expired',
]);

export const AVATAR_ALLOWED_CONTENT_TYPES = Object.freeze({
    'image/jpeg': Object.freeze(['jpg', 'jpeg']),
    'image/png': Object.freeze(['png']),
});

export const AVATAR_ALLOWED_MIME_VALUES = Object.freeze(
    Object.keys(AVATAR_ALLOWED_CONTENT_TYPES)
);

export const AVATAR_MAX_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB

export const AVATAR_KEY_PREFIX = 'profile-avatars/';

export const getAvatarUploadUrlExpiresIn = () =>
    Math.min(config.clientFiles?.uploadUrlExpiresIn || 300, 300);

// Confirmed avatars remain valid long enough for a user to finish filling out the form.
export const AVATAR_CONFIRMED_TTL_MS = 24 * 60 * 60 * 1000;
