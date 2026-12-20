import Joi from 'joi';

export const validateRegisterDevice = Joi.object({
    token: Joi.string().trim().min(20).max(4096).required(),
    platform: Joi.string().valid('web', 'ios', 'android', 'unknown').default('unknown'),
}).required();

export const validateUnregisterDevice = Joi.object({
    token: Joi.string().trim().min(20).max(4096).required(),
}).required();

export const validateListNotificationsQuery = Joi.object({
    status: Joi.string().valid('all', 'unread').default('all'),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(50).default(20),
}).required();

export const validateNotificationIdParam = Joi.object({
    id: Joi.string().hex().length(24).required(),
}).required();
