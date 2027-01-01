import mongoose from 'mongoose';
import User from '../users/user.model.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    isClientInNeedsAttentionSet,
    resolveSubscriptionNeedsAttention,
} from './client.subscription-attention.js';
import {
    filterClientsBySubscriptionExpiry,
    isSubscriptionExpiryFilter,
} from './client.subscription-expiry-filter.js';
import { buildClientListScopeQuery } from './client.list-scope.js';
import { buildClientListSummary } from './client.list-summary.js';
import workoutPlanService from '../workout-plans/workout-plan.service.js';
import nutritionPlanAssignmentService from '../nutrition-plan-assignments/nutrition-plan-assignment.service.js';
import clientSubscriptionService from '../client-subscriptions/client-subscription.service.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import {
    cancelPendingSubscriptionJobs,
    syncSubscriptionSchedule,
} from '../notifications/notification.subscription-schedule.service.js';
import {
    enrichClientPublicProfileWithInjuryAreas,
    validateHealthOptionIdsForCategory,
    validateMedicalConditionRules,
} from '../health-reference/health-reference.helpers.js';
import { normalizeNutritionAllergySelection } from '../health-reference/allergy-selection.js';
import NutritionProfile from '../nutrition-profiles/nutrition-profile.model.js';
import nutritionProfileService, {
    prepareNutritionProfileUpsert,
} from '../nutrition-profiles/nutrition-profile.service.js';
import {
    assertClientUpdateTransactionSupport,
    isClientUpdateOutcomeUnknown,
    runClientUpdateTransaction,
} from './client.update-transaction.js';
import {
    assertClientOwnedByTrainer,
    loadClientForCoachMutation,
} from './client.access.js';
import { completeClientDeactivation } from './client.deactivation.js';
import {
    CLIENT_FULL_UPDATE_FIELDS,
    CLIENT_NUTRITION_PROFILE_UPDATE_FIELDS,
    CLIENT_PLAN_UPDATE_FIELDS,
    pickAllowedUpdateFields,
} from './client.update-allowlist.js';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import { CLIENT_REGISTRATION_REQUEST_STATUS } from '../client-registration-requests/client-registration-request.constants.js';
import { AVATAR_UPLOAD_SCOPES } from '../avatars/avatar-upload.constants.js';
import {
    attachSignedAvatarToProfile,
    attachSignedAvatarsToProfiles,
    claimConfirmedAvatarUpload,
    linkConsumedAvatarUpload,
    releaseClaimedAvatarUpload,
} from '../avatars/avatar-upload.service.js';

/**
 * Client Service
 * Business logic for client operations (using User model only)
 */

// =========================================================================
// Service Methods
// =========================================================================

const mapInjuryAreaIdsToObjectIds = (idStrings) =>
    (idStrings ?? []).map((id) => new mongoose.Types.ObjectId(id));

const normalizeOptionalStringField = (value) => {
    if (value === '' || value == null) {
        return value === '' ? undefined : null;
    }
    return value;
};

const buildClientResponse = async (client, clientId, trainerId, locale) => {
    await client.populate('trainer', 'firstName lastName email');
    const avatarKey =
        client.avatarKey !== undefined
            ? client.avatarKey
            : (await User.findById(client._id).select('+avatarKey').lean())
                  ?.avatarKey ?? null;
    const profile = client.getPublicProfile();
    const withInjuries = await enrichClientPublicProfileWithInjuryAreas(profile, locale);
    const withNutrition = await enrichClientWithNutritionRestrictionIds(
        withInjuries,
        clientId ?? client._id?.toString(),
        trainerId,
        locale
    );
    return attachSignedAvatarToProfile(withNutrition, avatarKey);
};

/**
 * Attach nutrition restriction IDs and display-ready option objects
 * (canonical store: NutritionProfile). Reuses getNutritionProfile enrichment
 * (allergyOptions / dietaryRestrictionOptions / unmapped* legacy strings).
 * Does not create a NutritionProfile. Does not treat foodPreferences as allergies.
 */
const enrichClientWithNutritionRestrictionIds = async (
    publicProfile,
    clientId,
    trainerId,
    locale
) => {
    if (!clientId || !trainerId) {
        return publicProfile;
    }

    try {
        const nutrition = await nutritionProfileService.getNutritionProfile(
            clientId,
            trainerId,
            locale
        );
        if (!nutrition) {
            return publicProfile;
        }

        return {
            ...publicProfile,
            allergyOptionIds: nutrition.allergyOptionIds ?? [],
            allergyOptions: nutrition.allergyOptions ?? [],
            dietaryRestrictionOptionIds:
                nutrition.dietaryRestrictionOptionIds ?? [],
            dietaryRestrictionOptions:
                nutrition.dietaryRestrictionOptions ?? [],
            unmappedAllergies: nutrition.unmappedAllergies ?? [],
            unmappedDietaryRestrictions:
                nutrition.unmappedDietaryRestrictions ?? [],
        };
    } catch {
        return publicProfile;
    }
};

/**
 * Apply allowlisted User fields; does not save.
 *
 * @param {import('mongoose').Document} client
 * @param {Record<string, unknown>} patch
 * @param {readonly string[]} allowedKeys
 */
const applyAllowlistedUserUpdates = (client, patch, allowedKeys) => {
    const userPatch = pickAllowedUpdateFields(patch, allowedKeys);

    /**
     * Joi empty-phone contract sets `phone` (and country fields) to undefined while
     * keeping the own keys. pickAllowedUpdateFields skips undefined, so detect clear
     * from the validated patch itself.
     */
    const phoneSubmitted = Object.prototype.hasOwnProperty.call(patch, 'phone');
    const clearingPhone = phoneSubmitted && (patch.phone === '' || patch.phone == null);

    for (const [key, value] of Object.entries(userPatch)) {
        if (
            key === 'phone' ||
            key === 'phoneCountryIso' ||
            key === 'phoneCountryCode' ||
            key === 'additionalNotes' ||
            key === 'medicalConditions' ||
            key === 'injuries'
        ) {
            const normalized = normalizeOptionalStringField(value);
            if (normalized === undefined) {
                client[key] = undefined;
            } else {
                client[key] = normalized;
            }
            continue;
        }
        client[key] = value;
    }

    // Clearing phone also clears structured country fields (legacy rows had none).
    // Assigning undefined → Mongoose $unset on save (do not persist null placeholders).
    if (clearingPhone) {
        client.phone = undefined;
        client.phoneCountryIso = undefined;
        client.phoneCountryCode = undefined;
    }

    /**
     * Legacy-only phone write: Joi sets phoneCountryIso/Code to undefined, but
     * pickAllowedUpdateFields skips undefined keys — so stale country metadata
     * would otherwise remain. Explicitly $unset when phone is updated without
     * structured country fields in the applied patch.
     */
    const legacyPhoneOnlyUpdate =
        Object.prototype.hasOwnProperty.call(userPatch, 'phone') &&
        !clearingPhone &&
        userPatch.phoneCountryIso === undefined &&
        userPatch.phoneCountryCode === undefined;

    if (legacyPhoneOnlyUpdate) {
        client.phoneCountryIso = undefined;
        client.phoneCountryCode = undefined;
    }
};

/**
 * Roll back a client created in this request after a failed post-create step
 * (nutrition profile or subscription). Never call for pre-existing clients.
 *
 * @param {import('mongoose').Types.ObjectId|string} clientId
 * @param {import('mongoose').Types.ObjectId|string} trainerId
 */
const rollbackNewlyCreatedClient = async (clientId, trainerId) => {
    await cancelPendingSubscriptionJobs({ clientId });
    await ClientSubscription.deleteMany({ clientId, trainerId });
    await NutritionProfile.deleteMany({ clientId });
    await User.findByIdAndDelete(clientId);
};

const applyMedicalConditionUpdates = async (
    client,
    { medicalConditionOptionIds, medicalConditionOther },
    session
) => {
    if (medicalConditionOptionIds !== undefined) {
        const validated = await validateHealthOptionIdsForCategory({
            category: 'medical_condition',
            requestedIds: medicalConditionOptionIds,
            existingIds: (client.medicalConditionOptionIds ?? []).map((id) =>
                id.toString()
            ),
            fieldName: 'medicalConditionOptionIds',
            session,
        });
        client.medicalConditionOptionIds = mapInjuryAreaIdsToObjectIds(validated ?? []);
    }

    if (medicalConditionOptionIds !== undefined || medicalConditionOther !== undefined) {
        const effectiveOptionIds = (client.medicalConditionOptionIds ?? []).map((id) =>
            id.toString()
        );
        const effectiveOther =
            medicalConditionOther !== undefined
                ? medicalConditionOther === '' || medicalConditionOther == null
                    ? null
                    : String(medicalConditionOther).trim()
                : client.medicalConditionOther ?? null;
        await validateMedicalConditionRules({
            optionIds: effectiveOptionIds,
            otherText: effectiveOther,
            session,
        });
    }

    if (medicalConditionOther !== undefined) {
        client.medicalConditionOther =
            medicalConditionOther === '' || medicalConditionOther == null
                ? null
                : String(medicalConditionOther).trim();
    }
};

const applyInjuryUpdates = async (
    client,
    { injuryAreaOptionIds, injuryDetails },
    session
) => {
    if (injuryAreaOptionIds !== undefined) {
        const validated = await validateHealthOptionIdsForCategory({
            category: 'body_area',
            requestedIds: injuryAreaOptionIds,
            existingIds: (client.injuryAreaOptionIds ?? []).map((id) => id.toString()),
            fieldName: 'injuryAreaOptionIds',
            session,
        });
        client.injuryAreaOptionIds = mapInjuryAreaIdsToObjectIds(validated ?? []);
    }

    if (injuryDetails !== undefined) {
        client.injuryDetails =
            injuryDetails === '' || injuryDetails == null
                ? null
                : String(injuryDetails).trim();
    }
};

const applyClientUserUpdates = async (client, updateData, session) => {
    await applyInjuryUpdates(client, updateData, session);
    await applyMedicalConditionUpdates(client, updateData, session);
    applyAllowlistedUserUpdates(client, updateData, CLIENT_FULL_UPDATE_FIELDS);
};

/**
 * Create a new client (creates User with role='client' and fitness data).
 * Optional packageDuration creates a ClientSubscription via Subscription Service
 * (dates + User snapshot sync). Does not write package fields directly.
 */
const createClient = async (clientData, trainerId, locale) => {
    const {
        allergyOptionIds,
        allergies,
        dietaryRestrictionOptionIds,
        injuryAreaOptionIds,
        injuryDetails,
        medicalConditionOptionIds,
        medicalConditionOther,
        packageDuration,
        avatarUploadId,
        startDate: _ignoredStartDate,
        endDate: _ignoredEndDate,
        ...restClientData
    } = clientData;

    // 1. Check if user with this email already exists
    const existingUser = await User.findByEmail(restClientData.email);
    if (existingUser) {
        if (
            existingUser.role === 'client' &&
            !existingUser.isActive &&
            existingUser.trainer?.toString() === String(trainerId)
        ) {
            throw new ApiError(
                409,
                'This client was deactivated. Reactivate them instead of creating a duplicate account.',
                [
                    {
                        field: 'email',
                        message:
                            'A deactivated client with this email already exists on your roster.',
                        code: 'CLIENT_INACTIVE_REACTIVATE',
                    },
                ]
            );
        }
        throw new ApiError(400, 'User with this email already exists');
    }

    // 2. Verify trainer exists and has trainer role
    const trainer = await User.findById(trainerId);
    if (!trainer) {
        throw new ApiError(404, 'Trainer not found');
    }
    if (trainer.role !== 'trainer') {
        throw new ApiError(403, 'Only trainers can add clients');
    }

    const validatedInjuryAreaIds = await validateHealthOptionIdsForCategory({
        category: 'body_area',
        requestedIds: injuryAreaOptionIds,
        existingIds: [],
        fieldName: 'injuryAreaOptionIds',
    });

    const validatedMedicalConditionIds = await validateHealthOptionIdsForCategory({
        category: 'medical_condition',
        requestedIds: medicalConditionOptionIds,
        existingIds: [],
        fieldName: 'medicalConditionOptionIds',
    });
    if (validatedMedicalConditionIds !== undefined || medicalConditionOther !== undefined) {
        await validateMedicalConditionRules({
            optionIds: validatedMedicalConditionIds ?? [],
            otherText: medicalConditionOther,
        });
    }

    const nutritionCreateBody = {};
    if (allergyOptionIds !== undefined) {
        nutritionCreateBody.allergyOptionIds = allergyOptionIds;
    }
    if (allergies !== undefined) {
        nutritionCreateBody.allergies = allergies;
    }
    if (dietaryRestrictionOptionIds !== undefined) {
        nutritionCreateBody.dietaryRestrictionOptionIds = dietaryRestrictionOptionIds;
    }

    if (
        nutritionCreateBody.allergyOptionIds !== undefined ||
        nutritionCreateBody.allergies !== undefined
    ) {
        const normalized = await normalizeNutritionAllergySelection({
            allergyOptionIds: nutritionCreateBody.allergyOptionIds,
            allergies: nutritionCreateBody.allergies,
            existingIds: [],
            fieldName: 'allergyOptionIds',
        });
        if (normalized.allergyOptionIds !== undefined) {
            nutritionCreateBody.allergyOptionIds = normalized.allergyOptionIds;
        }
        if (normalized.allergies !== undefined) {
            nutritionCreateBody.allergies = normalized.allergies;
        }
    }
    if (nutritionCreateBody.dietaryRestrictionOptionIds !== undefined) {
        await validateHealthOptionIdsForCategory({
            category: 'dietary_restriction',
            requestedIds: nutritionCreateBody.dietaryRestrictionOptionIds,
            existingIds: [],
            fieldName: 'dietaryRestrictionOptionIds',
        });
    }

    let claimedAvatar = null;
    if (avatarUploadId) {
        claimedAvatar = await claimConfirmedAvatarUpload({
            uploadId: avatarUploadId,
            scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
            trainerId,
        });
    }

    // 3. Create User with client role and all fitness data.
    // joinedCoachAt marks first coach association (same event as User create).
    const associationAt = new Date();
    const userData = {
        // Personal information
        firstName: restClientData.firstName,
        lastName: restClientData.lastName,
        email: restClientData.email,
        password: restClientData.password,
        phone: restClientData.phone,
        phoneCountryIso: restClientData.phoneCountryIso,
        phoneCountryCode: restClientData.phoneCountryCode,
        dateOfBirth: restClientData.dateOfBirth,
        gender: restClientData.gender,
        role: 'client',
        trainer: trainerId,
        joinedCoachAt: associationAt,
        avatarKey: claimedAvatar?.objectKey ?? null,

        // Fitness information (optional)
        primaryFitnessGoal: restClientData.primaryFitnessGoal,
        currentWeight: restClientData.currentWeight,
        targetWeight: restClientData.targetWeight,
        height: restClientData.height,
        experienceLevel: restClientData.experienceLevel,

        // Program details (optional; subscription snapshot owned by ClientSubscription)
        programType: restClientData.programType,
        sessionsPerWeek: restClientData.sessionsPerWeek,

        // Additional information (optional)
        additionalNotes: restClientData.additionalNotes,
        medicalConditions: restClientData.medicalConditions,
        medicalConditionOptionIds:
            validatedMedicalConditionIds !== undefined
                ? mapInjuryAreaIdsToObjectIds(validatedMedicalConditionIds)
                : undefined,
        medicalConditionOther:
            medicalConditionOther === '' || medicalConditionOther == null
                ? null
                : medicalConditionOther,
        injuries: restClientData.injuries,
        injuryAreaOptionIds:
            validatedInjuryAreaIds !== undefined
                ? mapInjuryAreaIdsToObjectIds(validatedInjuryAreaIds)
                : undefined,
        injuryDetails:
            injuryDetails === '' || injuryDetails == null
                ? null
                : injuryDetails,
    };

    if (userData.injuryAreaOptionIds === undefined) {
        delete userData.injuryAreaOptionIds;
    }
    if (userData.medicalConditionOptionIds === undefined) {
        delete userData.medicalConditionOptionIds;
    }

    let client;
    try {
        client = await User.create(userData);

        if (Object.keys(nutritionCreateBody).length > 0) {
            await nutritionProfileService.createNutritionProfileForNewClient(
                client._id.toString(),
                trainerId,
                nutritionCreateBody
            );
        }

        if (packageDuration) {
            await clientSubscriptionService.createSubscription({
                trainerId: String(trainerId),
                clientId: client._id.toString(),
                packageDuration,
            });
        }

        if (claimedAvatar) {
            await linkConsumedAvatarUpload({
                uploadId: claimedAvatar.uploadId,
                userId: client._id,
            });
        }
    } catch (err) {
        if (claimedAvatar) {
            await releaseClaimedAvatarUpload({
                uploadId: claimedAvatar.uploadId,
                claimedAt: claimedAvatar.consumedAt,
            }).catch(() => {});
        }
        if (client?._id) {
            try {
                await rollbackNewlyCreatedClient(client._id, trainerId);
            } catch (rollbackErr) {
                const original = err?.message || String(err);
                const rollback = rollbackErr?.message || String(rollbackErr);
                throw new ApiError(
                    500,
                    `Client creation failed (${original}) and rollback failed (${rollback})`
                );
            }
        }
        throw err;
    }

    const refreshed = await User.findById(client._id).select('+avatarKey');
    await refreshed.populate('trainer', 'firstName lastName email');
    const profile = refreshed.getPublicProfile();
    const withInjuries = await enrichClientPublicProfileWithInjuryAreas(profile, locale);
    return attachSignedAvatarToProfile(withInjuries, refreshed.avatarKey);
};

/**
 * Trainer-scoped count of registration requests awaiting approval.
 * Independent of list search / pagination / status filters.
 *
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @returns {Promise<number>}
 */
const countPendingRegistrationRequests = async (trainerId) => {
    if (!mongoose.Types.ObjectId.isValid(String(trainerId))) {
        return 0;
    }

    const count = await ClientRegistrationRequest.countDocuments({
        trainerId: new mongoose.Types.ObjectId(String(trainerId)),
        approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
    });

    return Number.isFinite(count) && count > 0 ? count : 0;
};

/**
 * GET /clients list payload: paginated or search rows + roster summary (same scope).
 */
const listTrainerClients = async (
    trainerId,
    {
        page = 1,
        limit = 10,
        search,
        status,
        packageDuration,
        subscriptionExpiry,
        needsAttention,
    } = {}
) => {
    const scopeQuery = buildClientListScopeQuery(trainerId, {
        search,
        status,
        packageDuration,
    });

    const summaryPromise = buildClientListSummary(scopeQuery);
    const pendingRegistrationRequestsPromise =
        countPendingRegistrationRequests(trainerId);

    const expiryFilter = isSubscriptionExpiryFilter(subscriptionExpiry)
        ? subscriptionExpiry
        : undefined;
    const needsAttentionFilter = needsAttention === true;
    const hasSearch = Boolean(search && String(search).trim());

    // Search / subscriptionExpiry / needsAttention require a full roster pass before pagination.
    if (hasSearch || expiryFilter || needsAttentionFilter) {
        const clients = await User.find(scopeQuery)
            .select('+avatarKey')
            .populate('trainer', 'firstName lastName email')
            .sort({ createdAt: -1 });

        let filtered = expiryFilter
            ? filterClientsBySubscriptionExpiry(clients, expiryFilter)
            : clients;

        if (needsAttentionFilter) {
            filtered = filtered.filter((client) =>
                isClientInNeedsAttentionSet(
                    {
                        startDate: client.startDate,
                        packageDuration: client.packageDuration,
                        endDate: client.endDate,
                        isActive: client.isActive,
                    },
                    new Date()
                )
            );
        }

        let pageClients = filtered;
        let pagination;

        if (hasSearch) {
            pagination = {
                page: 1,
                limit: filtered.length,
                total: filtered.length,
                pages: filtered.length > 0 ? 1 : 0,
            };
        } else {
            const total = filtered.length;
            const safeLimit = Math.max(1, Number(limit) || 10);
            const safePage = Math.max(1, Number(page) || 1);
            const skip = (safePage - 1) * safeLimit;
            pageClients = filtered.slice(skip, skip + safeLimit);
            pagination = {
                page: safePage,
                limit: safeLimit,
                total,
                pages: Math.ceil(total / safeLimit) || 0,
            };
        }

        const enriched = await enrichClientListRows(trainerId, pageClients);

        const [summary, pendingRegistrationRequests] = await Promise.all([
            summaryPromise,
            pendingRegistrationRequestsPromise,
        ]);

        return {
            clients: enriched,
            pagination,
            summary,
            pendingRegistrationRequests,
        };
    }

    const [listResult, summary, pendingRegistrationRequests] = await Promise.all([
        getClientsByTrainer(trainerId, scopeQuery, { page, limit }),
        summaryPromise,
        pendingRegistrationRequestsPromise,
    ]);

    return {
        ...listResult,
        summary,
        pendingRegistrationRequests,
    };
};

/**
 * Paginated clients for a pre-built scope query (trainer roster slice).
 */
const getClientsByTrainer = async (trainerId, scopeQuery, pagination = {}) => {
    const { page = 1, limit = 10 } = pagination;
    const skip = (page - 1) * limit;

    const total = await User.countDocuments(scopeQuery);

    const clients = await User.find(scopeQuery)
        .select('+avatarKey')
        .populate('trainer', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit);

    return {
        clients: await enrichClientListRows(trainerId, clients),
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit) || 0,
        },
    };
};

/**
 * Get client by ID
 */
const getClientById = async (clientId, trainerId = null, locale) => {
    const client = await User.findOne({
        _id: clientId,
        role: 'client',
    })
        .select('+avatarKey')
        .populate('trainer', 'firstName lastName email');

    if (!client) {
        throw new ApiError(404, 'Client not found');
    }

    assertClientOwnedByTrainer(client, trainerId);

    const profile = client.getPublicProfile();
    const withInjuries = await enrichClientPublicProfileWithInjuryAreas(profile, locale);
    const withNutrition = await enrichClientWithNutritionRestrictionIds(
        withInjuries,
        clientId,
        trainerId,
        locale
    );
    const enriched = await attachSignedAvatarToProfile(
        withNutrition,
        client.avatarKey
    );

    const [workoutPlanSummary, nutritionPlanSummary] = await Promise.all([
        workoutPlanService.getClientDetailsWorkoutPlanSummary(clientId, trainerId),
        nutritionPlanAssignmentService.getClientDetailsNutritionPlanSummary(
            clientId,
            trainerId
        ),
    ]);

    return {
        ...enriched,
        workoutPlanSummary,
        nutritionPlanSummary,
    };
};

/**
 * Save User and NutritionProfile changes together or not at all.
 */
const updateClientWithNutritionProfile = async (
    preloadedClient,
    clientId,
    updateData,
    nutritionPatch,
    trainerId,
    locale
) => {
    assertClientUpdateTransactionSupport();

    const { avatarUploadId } = updateData;
    let claimedAvatar = null;
    if (avatarUploadId) {
        // Keep reporting invalid health selections before avatar errors.
        await applyClientUserUpdates(preloadedClient, updateData);
        claimedAvatar = await claimConfirmedAvatarUpload({
            uploadId: avatarUploadId,
            scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
            trainerId,
        });
    }

    let client;
    try {
        client = await runClientUpdateTransaction(async (session) => {
            const current = await loadClientForCoachMutation(clientId, trainerId, {
                session,
            });
            await applyClientUserUpdates(current, updateData, session);
            if (claimedAvatar) {
                current.avatarKey = claimedAvatar.objectKey;
            }

            const profile = await prepareNutritionProfileUpsert(
                current,
                nutritionPatch,
                trainerId,
                { session }
            );

            await current.validate();
            await profile.validate();

            await current.save({ session });
            await profile.save({ session });
            return current;
        });
    } catch (err) {
        if (claimedAvatar && !isClientUpdateOutcomeUnknown(err)) {
            await releaseClaimedAvatarUpload({
                uploadId: claimedAvatar.uploadId,
                claimedAt: claimedAvatar.consumedAt,
            }).catch(() => {});
        }
        throw err;
    }

    client.$session(null);

    if (claimedAvatar) {
        await linkConsumedAvatarUpload({
            uploadId: claimedAvatar.uploadId,
            userId: client._id,
        });
    }

    return buildClientResponse(client, clientId, trainerId, locale);
};

/**
 * Update client profile (personal, fitness, health, allergies/dietary restrictions).
 * Coaching subscription snapshot fields are not writable here.
 */
const updateClient = async (clientId, updateData, trainerId = null, locale) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);

    const nutritionPatch = pickAllowedUpdateFields(
        updateData,
        CLIENT_NUTRITION_PROFILE_UPDATE_FIELDS
    );
    if (Object.keys(nutritionPatch).length > 0) {
        return updateClientWithNutritionProfile(
            client,
            clientId,
            updateData,
            nutritionPatch,
            trainerId,
            locale
        );
    }

    await applyClientUserUpdates(client, updateData);

    const { avatarUploadId } = updateData;
    let claimedAvatar = null;
    if (avatarUploadId) {
        claimedAvatar = await claimConfirmedAvatarUpload({
            uploadId: avatarUploadId,
            scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
            trainerId,
        });
        client.avatarKey = claimedAvatar.objectKey;
    }

    try {
        await client.save();
    } catch (err) {
        if (claimedAvatar) {
            await releaseClaimedAvatarUpload({
                uploadId: claimedAvatar.uploadId,
                claimedAt: claimedAvatar.consumedAt,
            }).catch(() => {});
        }
        throw err;
    }

    if (claimedAvatar) {
        await linkConsumedAvatarUpload({
            uploadId: claimedAvatar.uploadId,
            userId: client._id,
        });
    }

    return buildClientResponse(client, clientId, trainerId, locale);
};

/**
 * Update fitness / non-subscription program fields (BFF PUT /clients/:id/plan).
 * Does not create or mutate ClientSubscription / User package snapshot.
 */
const updateClientPlan = async (clientId, updateData, trainerId = null, locale) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);

    applyAllowlistedUserUpdates(client, updateData, CLIENT_PLAN_UPDATE_FIELDS);
    await client.save();

    return buildClientResponse(client, clientId, trainerId, locale);
};

/**
 * Delete client (soft delete - deactivate)
 */
const deleteClient = async (clientId, trainerId = null) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);

    try {
        await completeClientDeactivation(
            client._id,
            trainerId,
            Boolean(client.isActive)
        );
    } catch (err) {
        const detail = err?.message || String(err);
        throw new ApiError(500, 'Failed to deactivate client', [
            { field: 'clientId', message: detail },
        ]);
    }

    const refreshed = await User.findById(client._id);
    if (!refreshed || refreshed.isActive) {
        throw new ApiError(500, 'Failed to deactivate client', [
            {
                field: 'clientId',
                message:
                    'Deactivation did not complete. Retry the request; cancelled assignments are not restored automatically.',
            },
        ]);
    }

    return refreshed.getPublicProfile();
};

/**
 * Reactivate a previously deactivated client (same user document; no assignment restore).
 */
const reactivateClient = async (clientId, trainerId, locale) => {
    const client = await loadClientForCoachMutation(clientId, trainerId);

    if (client.isActive) {
        const profile = client.getPublicProfile();
        return enrichClientPublicProfileWithInjuryAreas(profile, locale);
    }

    let topologyType;
    try {
        topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }
    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType)) {
        throw new ApiError(503, 'Client reactivation requires MongoDB transactions');
    }

    let session;
    try {
        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            const current = await User.findOne({
                _id: clientId,
                role: 'client',
                trainer: trainerId,
            }).session(session);
            if (!current) {
                throw new ApiError(404, 'Client not found');
            }
            if (!current.isActive) {
                const updated = await User.updateOne(
                    { _id: clientId, role: 'client', trainer: trainerId, isActive: false },
                    { $set: { isActive: true } },
                    { session }
                );
                if (updated.modifiedCount === 0) {
                    throw new ApiError(500, 'Failed to reactivate client');
                }
            }

            const activeSubscription = await ClientSubscription.findOne({
                clientId,
                trainerId,
                status: 'active',
            }).session(session);
            if (activeSubscription) {
                await syncSubscriptionSchedule(activeSubscription, { session });
            }
        });
    } catch (error) {
        if (error instanceof ApiError) {
            throw error;
        }
        throw new ApiError(
            500,
            'Client reactivated schedule could not be restored',
            [
                {
                    field: 'clientId',
                    message:
                        'Reactivation was rolled back because the notification schedule could not be synchronized',
                    code: 'CLIENT_REACTIVATION_SCHEDULE_SYNC_FAILED',
                },
            ]
        );
    } finally {
        try {
            await session?.endSession();
        } catch {
            // Do not replace the API result with driver cleanup details.
        }
    }

    const refreshed = await User.findById(clientId);
    await refreshed.populate('trainer', 'firstName lastName email');
    const profile = refreshed.getPublicProfile();
    return enrichClientPublicProfileWithInjuryAreas(profile, locale);
};

/**
 * Add progress note to client
 */
const addProgressNote = async (clientId, noteData, trainerId = null) => {
    const client = await User.findOne({
        _id: clientId,
        role: 'client',
    });

    if (!client) {
        throw new ApiError(404, 'Client not found');
    }

    assertClientOwnedByTrainer(client, trainerId);

    // Add progress note using the User model's method
    await client.addProgressNote(
        noteData.weight,
        noteData.notes,
        trainerId
    );

    await client.populate('trainer', 'firstName lastName email');
    return client.getPublicProfile();
};

/**
 * Get client statistics for a trainer
 */
const getTrainerStats = async (trainerId) => {
    const stats = await User.aggregate([
        {
            $match: {
                role: 'client',
                trainer: trainerId,
            },
        },
        {
            $group: {
                _id: null,
                totalClients: { $sum: 1 },
                activeClients: {
                    $sum: { $cond: [{ $eq: ['$isActive', true] }, 1, 0] },
                },
                inactiveClients: {
                    $sum: { $cond: [{ $eq: ['$isActive', false] }, 1, 0] },
                },
            },
        },
    ]);

    return (
        stats[0] || {
            totalClients: 0,
            activeClients: 0,
            inactiveClients: 0,
        }
    );
};

/**
 * Workout assignment bulk lookup + subscription needsAttention + signed avatar URLs.
 */
const enrichClientListRows = async (trainerId, clientDocs) => {
    const keysById = new Map(
        clientDocs.map((doc) => [String(doc._id), doc.avatarKey ?? null])
    );
    const profiles = clientDocs.map((client) => client.getPublicProfile());
    const withAvatars = await attachSignedAvatarsToProfiles(profiles, keysById);
    const withWorkout = await attachWorkoutPlanAssignments(trainerId, withAvatars);
    return attachSubscriptionNeedsAttention(withWorkout);
};

const attachSubscriptionNeedsAttention = (profiles) => {
    if (!Array.isArray(profiles)) {
        return profiles;
    }
    return profiles.map((client) => ({
        ...client,
        needsAttention: resolveSubscriptionNeedsAttention({
            startDate: client.startDate,
            packageDuration: client.packageDuration,
            endDate: client.endDate,
            isActive: client.isActive,
        }),
    }));
};

/**
 * Attach the current workout assignment (or null) using the same DTO as
 * GET /clients/:id/workout-plan-assignment. One batch lookup per list/search.
 */
const attachWorkoutPlanAssignments = async (trainerId, profiles) => {
    if (!Array.isArray(profiles) || profiles.length === 0) {
        return profiles;
    }

    const assignments = await workoutPlanService.getActiveAssignmentsForClients(
        trainerId,
        profiles.map((client) => client.id)
    );

    return profiles.map((client) => ({
        ...client,
        workoutPlanAssignment:
            assignments.get(String(client.id)) ?? null,
    }));
};

export default {
    createClient,
    listTrainerClients,
    getClientsByTrainer,
    getClientById,
    updateClient,
    updateClientPlan,
    deleteClient,
    reactivateClient,
    addProgressNote,
    getTrainerStats,
};
