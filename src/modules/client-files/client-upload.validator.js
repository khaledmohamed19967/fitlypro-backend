import Joi from 'joi';
import config from '../../config/index.js';
import { CLIENT_FILE_MIME_TYPES } from './client-files.constants.js';

const objectId = Joi.string().pattern(/^[a-f\d]{24}$/i);

export const validateClientUploadParams = Joi.object({
    clientId: objectId.required(),
    fileId: objectId,
}).unknown(false);

export const validateCreateClientUploadBody = Joi.object({
    folderId: objectId.allow(null),
    fileName: Joi.string().trim().min(1).max(1024).required(),
    mimeType: Joi.string().valid(...Object.keys(CLIENT_FILE_MIME_TYPES)).required(),
    size: Joi.number().integer().min(1).max(config.clientFiles.maxUploadSizeBytes).required(),
}).unknown(false);

export const validateConfirmClientUploadBody = Joi.object({}).unknown(false);
