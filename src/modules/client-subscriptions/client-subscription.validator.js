import Joi from 'joi';
import { PACKAGE_DURATION_VALUES } from './client-subscription.constants.js';
import { ApiError } from '../../utils/ApiError.js';

/**
 * POST /clients/:id/subscription
 * Only packageDuration is client-controlled. Server owns dates/status/ids.
 */
export const validateCreateSubscription = Joi.object({
    packageDuration: Joi.string()
        .valid(...PACKAGE_DURATION_VALUES)
        .required()
        .messages({
            'any.required': 'Package duration is required',
            'any.only': `Package duration must be one of: ${PACKAGE_DURATION_VALUES.join(', ')}`,
        }),
    trainerId: Joi.forbidden(),
    clientId: Joi.forbidden(),
    status: Joi.forbidden(),
    startDate: Joi.forbidden(),
    endDate: Joi.forbidden(),
}).unknown(false);

/**
 * PATCH /clients/:id/subscription
 * Dates, status, and relationships remain server-owned. Unlike the legacy
 * create validator, this middleware gives invalid package values a stable code.
 */
const updateSubscriptionSchema = Joi.object({
    packageDuration: Joi.string()
        .valid(...PACKAGE_DURATION_VALUES)
        .required(),
    trainerId: Joi.forbidden(),
    clientId: Joi.forbidden(),
    status: Joi.forbidden(),
    startDate: Joi.forbidden(),
    endDate: Joi.forbidden(),
}).unknown(false);

export const validateUpdateSubscription = (req, res, next) => {
    const { error, value } = updateSubscriptionSchema.validate(req.body, {
        abortEarly: false,
        stripUnknown: true,
    });

    if (error) {
        const durationError = error.details.find(
            (detail) =>
                detail.path[0] === 'packageDuration' &&
                ['any.only', 'any.required', 'string.base'].includes(detail.type)
        );

        if (durationError) {
            throw new ApiError(400, 'Invalid package duration', [
                {
                    field: 'packageDuration',
                    message: `Package duration must be one of: ${PACKAGE_DURATION_VALUES.join(', ')}`,
                    code: 'INVALID_PACKAGE_DURATION',
                },
            ]);
        }

        throw new ApiError(
            400,
            'Validation failed',
            error.details.map((detail) => ({
                field: detail.path.join('.'),
                message: detail.message,
            }))
        );
    }

    req.body = value;
    next();
};

/**
 * GET /clients/:id/subscription/history
 */
export const validateSubscriptionHistoryQuery = Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(10),
});
