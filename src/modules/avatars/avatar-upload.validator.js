import Joi from 'joi';
import {
    AVATAR_ALLOWED_MIME_VALUES,
    AVATAR_MAX_SIZE_BYTES,
} from './avatar-upload.constants.js';
import { UUID_PATTERN } from './avatar-upload.model.js';

export const avatarUploadIdSchema = Joi.string()
    .trim()
    .pattern(UUID_PATTERN)
    .messages({
        'string.pattern.base': 'Invalid avatar upload ID',
        'string.empty': 'Invalid avatar upload ID',
    });

export const validateCreateAvatarUploadIntent = Joi.object({
    fileName: Joi.string().trim().min(1).max(255).required().messages({
        'string.empty': 'File name is required',
        'any.required': 'File name is required',
        'string.max': 'File name cannot exceed 255 characters',
    }),
    contentType: Joi.string()
        .trim()
        .lowercase()
        .valid(...AVATAR_ALLOWED_MIME_VALUES)
        .required()
        .messages({
            'any.only': 'Only JPEG and PNG images are supported for avatars',
            'any.required': 'Content type is required',
        }),
    size: Joi.number()
        .integer()
        .min(1)
        .max(AVATAR_MAX_SIZE_BYTES)
        .required()
        .messages({
            'number.base': 'File size must be a whole number of bytes',
            'number.integer': 'File size must be a whole number of bytes',
            'number.min': 'File size must be at least 1 byte',
            'number.max': `Avatar size cannot exceed ${AVATAR_MAX_SIZE_BYTES} bytes (5 MB)`,
            'any.required': 'File size is required',
        }),
}).unknown(false);

export const validateTrainerAvatarUploadParams = Joi.object({
    uploadId: avatarUploadIdSchema.required(),
}).unknown(false);

export const validateProspectAvatarTokenParam = Joi.object({
    token: Joi.string().trim().min(1).required(),
}).unknown(false);

export const validateProspectAvatarUploadParams = Joi.object({
    token: Joi.string().trim().min(1).required(),
    uploadId: avatarUploadIdSchema.required(),
}).unknown(false);
