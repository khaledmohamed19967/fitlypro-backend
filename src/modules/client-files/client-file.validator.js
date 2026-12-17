import Joi from 'joi';
import { CLIENT_FILE_STATUSES } from './client-files.constants.js';

const objectId = Joi.string().pattern(/^[a-f\d]{24}$/i);

export const validateClientFileParams = Joi.object({
    clientId: objectId.required(),
}).unknown(false);

export const validateClientFileResourceParams = Joi.object({
    clientId: objectId.required(),
    fileId: objectId.required(),
}).unknown(false);

export const validateListClientFilesQuery = Joi.object({
    folderId: Joi.alternatives().try(objectId, Joi.valid('root')).default('root'),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(50),
    status: Joi.string().valid(...CLIENT_FILE_STATUSES),
}).unknown(false);

export const validateMoveClientFileBody = Joi.object({
    folderId: objectId.allow(null).required(),
}).unknown(false);