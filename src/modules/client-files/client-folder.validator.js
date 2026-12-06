import Joi from 'joi';

const objectId = Joi.string().pattern(/^[a-f\d]{24}$/i);
const folderName = Joi.string().trim().min(1).max(100);

export const validateClientFolderParams = Joi.object({
    clientId: objectId.required(),
    folderId: objectId,
}).unknown(false);

export const validateListClientFoldersQuery = Joi.object({
    parentId: Joi.alternatives().try(objectId, Joi.valid('root')).default('root'),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(50),
}).unknown(false);

export const validateCreateClientFolderBody = Joi.object({
    name: folderName.required(),
    parentId: objectId.allow(null).default(null),
}).unknown(false);

export const validateUpdateClientFolderBody = Joi.object({
    name: folderName,
    parentId: objectId.allow(null),
}).min(1).unknown(false);
