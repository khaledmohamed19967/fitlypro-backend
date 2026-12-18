import Joi from 'joi';

export const validateRegisterDevice = Joi.object({
    token: Joi.string().trim().min(20).max(4096).required(),
    platform: Joi.string().valid('web', 'ios', 'android', 'unknown').default('unknown'),
}).required();

export const validateUnregisterDevice = Joi.object({
    token: Joi.string().trim().min(20).max(4096).required(),
}).required();
