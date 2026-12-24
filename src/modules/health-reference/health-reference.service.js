import HealthReferenceOption from './health-reference.model.js';
import { mapHealthReferenceOptionToPublic } from './health-reference.helpers.js';
import { HEALTH_REFERENCE_DEFAULT_LOCALE } from './health-reference.locale.js';

/**
 * List shared catalog options (active by default).
 * Public read-only: no user/trainer-specific data.
 *
 * @param {{ category?: string, includeInactive?: boolean, locale?: string }} query
 */
const listHealthReferenceOptions = async (query = {}) => {
    const filter = {};

    if (query.category) {
        filter.category = query.category;
    }

    if (!query.includeInactive) {
        filter.status = 'active';
    }

    const docs = await HealthReferenceOption.find(filter)
        .sort({ sortOrder: 1, label: 1 })
        .lean();

    const locale = query.locale || HEALTH_REFERENCE_DEFAULT_LOCALE;
    return docs.map((doc) => mapHealthReferenceOptionToPublic(doc, locale));
};

export default {
    listHealthReferenceOptions,
};
