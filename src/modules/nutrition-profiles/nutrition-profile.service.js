import NutritionProfile from './nutrition-profile.model.js';
import { ApiError } from '../../utils/ApiError.js';
import { loadAccessibleClientDocument } from './nutrition-profile.helpers.js';
import {
    enrichNutritionProfilePublic,
    mapNutritionProfileToPublic,
    normalizeProfilePayload,
} from './nutrition-profile.mapper.js';
import { validateHealthOptionIdsForCategory } from '../health-reference/health-reference.helpers.js';
import { normalizeNutritionAllergySelection } from '../health-reference/allergy-selection.js';
import mongoose from 'mongoose';

/**
 * Validate ID-based selections against the health reference catalog.
 * Allergy `none`/`other` are accepted as catalog IDs, then normalized so they
 * are not stored as ordinary food-allergy profile records.
 *
 * @param {object} body
 * @param {import('mongoose').Document|null} existingProfile
 */
const validateNutritionProfileOptionIds = async (body, existingProfile, session) => {
    const existingAllergyIds = (existingProfile?.allergyOptionIds ?? []).map((id) =>
        id.toString()
    );
    const existingDietaryIds = (existingProfile?.dietaryRestrictionOptionIds ?? []).map(
        (id) => id.toString()
    );

    if (body.allergyOptionIds !== undefined || body.allergies !== undefined) {
        const normalized = await normalizeNutritionAllergySelection({
            allergyOptionIds: body.allergyOptionIds,
            allergies: body.allergies,
            existingIds: existingAllergyIds,
            fieldName: 'allergyOptionIds',
            session,
        });
        if (normalized.allergyOptionIds !== undefined) {
            body.allergyOptionIds = normalized.allergyOptionIds;
        }
        if (normalized.allergies !== undefined) {
            body.allergies = normalized.allergies;
        }
    }

    if (body.dietaryRestrictionOptionIds !== undefined) {
        await validateHealthOptionIdsForCategory({
            category: 'dietary_restriction',
            requestedIds: body.dietaryRestrictionOptionIds,
            existingIds: existingDietaryIds,
            fieldName: 'dietaryRestrictionOptionIds',
            session,
        });
    }
};

/**
 * @param {string} clientId
 * @param {string} trainerId
 */
const getNutritionProfile = async (clientId, trainerId, locale) => {
    await loadAccessibleClientDocument(clientId, trainerId);

    const profile = await NutritionProfile.findOne({ clientId });
    if (!profile) {
        return null;
    }

    const mapped = mapNutritionProfileToPublic(profile);
    return enrichNutritionProfilePublic(mapped, locale);
};

/**
 * Load and apply a nutrition profile upsert without saving it.
 * The caller must have already verified that `trainerId` owns `client`.
 *
 * @param {import('mongoose').Document} client
 * @param {object} body
 * @param {string} trainerId
 * @param {{ session?: import('mongoose').ClientSession }} [options]
 * @returns {Promise<import('mongoose').Document>}
 */
export const prepareNutritionProfileUpsert = async (
    client,
    body,
    trainerId,
    { session } = {}
) => {
    let query = NutritionProfile.findOne({ clientId: client._id });
    if (session) {
        query = query.session(session);
    }
    let profile = await query;

    await validateNutritionProfileOptionIds(body, profile, session);

    const payload = normalizeProfilePayload(body);

    if (Object.keys(payload).length === 0) {
        throw new ApiError(400, 'No valid nutrition profile fields provided');
    }

    if (!profile) {
        profile = new NutritionProfile({
            clientId: client._id,
            trainerId,
            allergies: [],
            allergyOptionIds: [],
            dietaryRestrictions: [],
            dietaryRestrictionOptionIds: [],
            foodPreferences: [],
            ...payload,
        });
    } else {
        Object.assign(profile, payload);
        profile.trainerId = trainerId;
    }

    return profile;
};

/**
 * Create or update the single Nutrition Profile for a client.
 *
 * @param {string} clientId
 * @param {object} body
 * @param {string} trainerId
 */
const upsertNutritionProfile = async (clientId, body, trainerId, locale) => {
    const client = await loadAccessibleClientDocument(clientId, trainerId);
    const profile = await prepareNutritionProfileUpsert(client, body, trainerId);

    await profile.save();
    const mapped = mapNutritionProfileToPublic(profile);
    return enrichNutritionProfilePublic(mapped, locale);
};

/**
 * Initial nutrition profile write during client creation (same rules as upsert).
 *
 * @param {string} clientId
 * @param {string} trainerId
 * @param {object} body
 */
const createNutritionProfileForNewClient = async (clientId, trainerId, body, locale) => {
    await validateNutritionProfileOptionIds(body, null);
    const payload = normalizeProfilePayload(body);

    if (Object.keys(payload).length === 0) {
        return null;
    }

    const profile = await NutritionProfile.create({
        clientId: new mongoose.Types.ObjectId(clientId),
        trainerId,
        allergies: [],
        allergyOptionIds: [],
        dietaryRestrictions: [],
        dietaryRestrictionOptionIds: [],
        foodPreferences: [],
        ...payload,
    });

    const mapped = mapNutritionProfileToPublic(profile);
    return enrichNutritionProfilePublic(mapped, locale);
};

export default {
    getNutritionProfile,
    upsertNutritionProfile,
    createNutritionProfileForNewClient,
};
