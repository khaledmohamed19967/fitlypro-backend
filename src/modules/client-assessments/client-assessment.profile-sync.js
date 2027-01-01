import mongoose from 'mongoose';
import HealthReferenceOption from '../health-reference/health-reference.model.js';
import NutritionProfile from '../nutrition-profiles/nutrition-profile.model.js';
import { prepareNutritionProfileUpsert } from '../nutrition-profiles/nutrition-profile.service.js';
import { validateHealthOptionIdsForCategory } from '../health-reference/health-reference.helpers.js';
import { NUTRITION_LIST_ITEM_MAX_LENGTH } from '../nutrition-profiles/nutrition-profile.constants.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    CANONICAL_INJURY_CATALOG_CODE_SET,
    CANONICAL_INJURY_OTHER,
} from '../health-reference/canonical-injury-options.js';
import {
    CANONICAL_ALLERGY_FOOD_CODE_SET,
    CANONICAL_ALLERGY_OTHER,
} from '../health-reference/canonical-allergy-options.js';
import {
    CLIENT_ASSESSMENT_ALLERGY_NONE,
    CLIENT_ASSESSMENT_INJURY_NONE,
    CLIENT_ASSESSMENT_LEGACY_ALLERGIES,
} from './client-assessment.constants.js';

/** Current Assessment allergy codes that match catalog allergy codes 1:1. */
export const ASSESSMENT_ALLERGY_CATALOG_CODES = Object.freeze(
    Object.fromEntries(
        [...CANONICAL_ALLERGY_FOOD_CODE_SET].map((code) => [code, code])
    )
);

const LEGACY_ALLERGY_SET = new Set(CLIENT_ASSESSMENT_LEGACY_ALLERGIES);

const withSession = (query, session) => (session ? query.session(session) : query);

const uniqueStrings = (values) => {
    const seen = new Set();
    const out = [];
    for (const value of values) {
        const trimmed = String(value ?? '').trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
};

const providedAnswerList = (value) => Array.isArray(value) && value.length > 0;

export const assessmentInjuriesRequireSync = (answers) =>
    providedAnswerList(answers?.injuries);

export const assessmentAllergiesRequireSync = (answers) =>
    providedAnswerList(answers?.allergies);

const loadCatalogByCategory = async (category, session) => {
    const docs = await withSession(
        HealthReferenceOption.find({ category, status: 'active' }),
        session
    ).lean();
    const byCode = new Map();
    for (const doc of docs) {
        byCode.set(String(doc.code), doc);
    }
    return byCode;
};

const resolveInjuryCatalogCodes = (assessmentCode, catalogByCode) => {
    if (!CANONICAL_INJURY_CATALOG_CODE_SET.has(assessmentCode)) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: 'injuryAreaOptionIds',
                message: `Unsupported assessment injury mapping: ${assessmentCode}`,
            },
        ]);
    }

    if (!catalogByCode.has(assessmentCode)) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: 'injuryAreaOptionIds',
                message: `Unknown health reference option: ${assessmentCode}`,
            },
        ]);
    }

    return { catalogCodes: [assessmentCode], detail: null };
};

const joinInjuryDetails = (parts) => {
    const text = uniqueStrings(parts).join('\n');
    if (!text) return null;
    if (text.length > 500) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: 'injuryDetails',
                message: 'Injury details cannot exceed 500 characters',
            },
        ]);
    }
    return text;
};

/**
 * Resolve completed Assessment injury answers into profile writes.
 * Empty lists are treated as omitted by the caller.
 */
export const resolveAssessmentInjuryProfileUpdate = async (answers, session) => {
    const injuries = Array.isArray(answers?.injuries) ? answers.injuries : [];
    if (injuries.includes(CLIENT_ASSESSMENT_INJURY_NONE)) {
        return {
            injuryAreaOptionIds: [],
            injuryDetails: null,
            injuries: null,
        };
    }

    const catalogByCode = await loadCatalogByCategory('body_area', session);
    const catalogCodes = [];
    const details = [];

    for (const code of injuries) {
        if (code === CANONICAL_INJURY_OTHER) {
            if (answers?.injuriesOther) details.push(answers.injuriesOther);
            continue;
        }
        const resolved = resolveInjuryCatalogCodes(code, catalogByCode);
        catalogCodes.push(...resolved.catalogCodes);
        if (resolved.detail) details.push(resolved.detail);
    }

    const optionIds = uniqueStrings(catalogCodes).map((code) => {
        const doc = catalogByCode.get(code);
        if (!doc) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: 'injuryAreaOptionIds',
                    message: `Unknown health reference option: ${code}`,
                },
            ]);
        }
        return String(doc._id);
    });

    const validated = await validateHealthOptionIdsForCategory({
        category: 'body_area',
        requestedIds: optionIds,
        existingIds: [],
        fieldName: 'injuryAreaOptionIds',
        session,
    });

    return {
        injuryAreaOptionIds: validated ?? [],
        injuryDetails: joinInjuryDetails(details),
        injuries: null,
    };
};

const assertCustomAllergyLength = (value) => {
    if (value.length > NUTRITION_LIST_ITEM_MAX_LENGTH) {
        throw new ApiError(400, 'Validation failed', [
            {
                field: 'allergies',
                message: `Each allergy must be a string up to ${NUTRITION_LIST_ITEM_MAX_LENGTH} characters`,
            },
        ]);
    }
};

/**
 * Resolve completed Assessment allergy answers into NutritionProfile writes.
 * Legacy codes are stored as custom allergy strings and never mapped to catalog IDs.
 */
export const resolveAssessmentAllergyProfileUpdate = async (answers, session) => {
    const allergies = Array.isArray(answers?.allergies) ? answers.allergies : [];
    if (allergies.includes(CLIENT_ASSESSMENT_ALLERGY_NONE)) {
        return {
            allergyOptionIds: [],
            allergies: [],
        };
    }

    const catalogByCode = await loadCatalogByCategory('allergy', session);
    const optionIds = [];
    const custom = [];

    for (const code of allergies) {
        if (code === CANONICAL_ALLERGY_OTHER) {
            const details = String(answers?.allergiesDetails ?? '').trim();
            if (details) {
                assertCustomAllergyLength(details);
                custom.push(details);
            }
            continue;
        }

        if (LEGACY_ALLERGY_SET.has(code)) {
            custom.push(code);
            continue;
        }

        const catalogCode = ASSESSMENT_ALLERGY_CATALOG_CODES[code];
        const doc = catalogCode ? catalogByCode.get(catalogCode) : null;
        if (!doc) {
            throw new ApiError(400, 'Validation failed', [
                {
                    field: 'allergyOptionIds',
                    message: `Unsupported assessment allergy mapping: ${code}`,
                },
            ]);
        }
        optionIds.push(String(doc._id));
    }

    const validated = await validateHealthOptionIdsForCategory({
        category: 'allergy',
        requestedIds: uniqueStrings(optionIds),
        existingIds: [],
        fieldName: 'allergyOptionIds',
        session,
    });

    return {
        allergyOptionIds: validated ?? [],
        allergies: uniqueStrings(custom),
    };
};

const applyInjuryProfileUpdate = async (client, update, session) => {
    client.injuryAreaOptionIds = (update.injuryAreaOptionIds ?? []).map(
        (id) => new mongoose.Types.ObjectId(id)
    );
    client.injuryDetails = update.injuryDetails;
    client.injuries = update.injuries;
    await client.save(session ? { session } : undefined);
};

const applyAllergyProfileUpdate = async (client, trainerId, update, session) => {
    const profile = await prepareNutritionProfileUpsert(
        client,
        {
            allergyOptionIds: update.allergyOptionIds,
            allergies: update.allergies,
        },
        trainerId,
        { session }
    );
    await profile.save(session ? { session } : undefined);
    return profile;
};

/**
 * Copy completed Assessment injuries/allergies onto the existing Client Profile.
 * Dietary restrictions, medical conditions, and unrelated nutrition fields are left unchanged.
 */
export const syncClientProfileFromCompletedAssessment = async ({
    client,
    trainerId,
    answers,
    session,
}) => {
    const syncInjuries = assessmentInjuriesRequireSync(answers);
    const syncAllergies = assessmentAllergiesRequireSync(answers);
    if (!syncInjuries && !syncAllergies) {
        return { injuriesUpdated: false, allergiesUpdated: false };
    }

    if (syncInjuries) {
        const injuryUpdate = await resolveAssessmentInjuryProfileUpdate(answers, session);
        await applyInjuryProfileUpdate(client, injuryUpdate, session);
    }

    if (syncAllergies) {
        const allergyUpdate = await resolveAssessmentAllergyProfileUpdate(answers, session);
        await applyAllergyProfileUpdate(client, trainerId, allergyUpdate, session);
    }

    return { injuriesUpdated: syncInjuries, allergiesUpdated: syncAllergies };
};

export const snapshotClientProfileHealth = async (client) => {
    const profile = await NutritionProfile.findOne({ clientId: client._id }).lean();
    return {
        injuryAreaOptionIds: (client.injuryAreaOptionIds ?? []).map((id) => String(id)),
        injuryDetails: client.injuryDetails ?? null,
        injuries: client.injuries ?? null,
        profile: profile
            ? {
                  allergyOptionIds: (profile.allergyOptionIds ?? []).map((id) => String(id)),
                  allergies: [...(profile.allergies ?? [])],
              }
            : null,
    };
};

export const restoreClientProfileHealth = async (client, trainerId, snapshot) => {
    if (!snapshot) return;
    client.injuryAreaOptionIds = snapshot.injuryAreaOptionIds.map(
        (id) => new mongoose.Types.ObjectId(id)
    );
    client.injuryDetails = snapshot.injuryDetails;
    client.injuries = snapshot.injuries;
    await client.save();

    if (!snapshot.profile) {
        await NutritionProfile.deleteOne({ clientId: client._id });
        return;
    }

    const profile = await prepareNutritionProfileUpsert(
        client,
        {
            allergyOptionIds: snapshot.profile.allergyOptionIds,
            allergies: snapshot.profile.allergies,
        },
        trainerId
    );
    await profile.save();
};
