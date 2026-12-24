import healthReferenceService from './health-reference.service.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import {
    applyLocaleResponseHeaders,
    getRequestLocale,
} from './health-reference.locale.js';

/**
 * @desc    List system health reference options (public read-only catalog)
 * @route   GET /api/v1/health-reference-options
 * @access  Public
 */
export const listHealthReferenceOptions = asyncHandler(async (req, res) => {
    const { category, includeInactive } = req.query;
    const locale = getRequestLocale(req);

    const options = await healthReferenceService.listHealthReferenceOptions({
        category: category ? String(category) : undefined,
        includeInactive: includeInactive === 'true' || includeInactive === true,
        locale,
    });

    applyLocaleResponseHeaders(res, locale);
    res.status(200).json(
        new ApiResponse(200, { options }, 'Health reference options retrieved successfully')
    );
});
