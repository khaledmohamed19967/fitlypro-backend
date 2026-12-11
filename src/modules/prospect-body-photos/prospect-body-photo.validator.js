import Joi from 'joi';
import {
    BODY_PHOTO_ALLOWED_MIME_VALUES,
    BODY_PHOTO_MAX_SIZE_BYTES,
    BODY_PHOTO_TYPES,
} from './prospect-body-photo.constants.js';
import { UUID_PATTERN } from '../avatars/avatar-upload.model.js';

export const bodyPhotoUploadIdSchema = Joi.string()
    .trim()
    .pattern(UUID_PATTERN)
    .messages({
        'string.pattern.base': 'Invalid body photo upload ID',
        'string.empty': 'Invalid body photo upload ID',
    });

export const validateCreateBodyPhotoUploadIntent = Joi.object({
    photoType: Joi.string()
        .trim()
        .valid(...BODY_PHOTO_TYPES)
        .required()
        .messages({
            'any.only': 'photoType must be front, back, leftSide, or rightSide',
            'any.required': 'photoType is required',
        }),
    fileName: Joi.string().trim().min(1).max(255).required().messages({
        'string.empty': 'File name is required',
        'any.required': 'File name is required',
        'string.max': 'File name cannot exceed 255 characters',
    }),
    contentType: Joi.string()
        .trim()
        .lowercase()
        .valid(...BODY_PHOTO_ALLOWED_MIME_VALUES)
        .required()
        .messages({
            'any.only': 'Only JPEG and PNG images are supported for body photos',
            'any.required': 'Content type is required',
        }),
    size: Joi.number()
        .integer()
        .min(1)
        .max(BODY_PHOTO_MAX_SIZE_BYTES)
        .required()
        .messages({
            'number.base': 'File size must be a whole number of bytes',
            'number.integer': 'File size must be a whole number of bytes',
            'number.min': 'File size must be at least 1 byte',
            'number.max': `Body photo size cannot exceed ${BODY_PHOTO_MAX_SIZE_BYTES} bytes (10 MB)`,
            'any.required': 'File size is required',
        }),
}).unknown(false);

export const validateBodyPhotoUploadParams = Joi.object({
    token: Joi.string().trim().min(1).required(),
    uploadId: bodyPhotoUploadIdSchema.required(),
}).unknown(false);

export const bodyPhotoUploadIdsFieldSchema = Joi.object({
    front: bodyPhotoUploadIdSchema.allow(null).optional(),
    back: bodyPhotoUploadIdSchema.allow(null).optional(),
    leftSide: bodyPhotoUploadIdSchema.allow(null).optional(),
    rightSide: bodyPhotoUploadIdSchema.allow(null).optional(),
})
    .unknown(false)
    .optional()
    .allow(null);
