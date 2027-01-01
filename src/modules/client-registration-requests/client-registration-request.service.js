import mongoose from 'mongoose';
import ClientRegistrationRequest from './client-registration-request.model.js';
import {
    CLIENT_REGISTRATION_REQUEST_STATUS,
    PASSWORD_INVITATION_CLAIM_TTL_MS,
    PASSWORD_INVITATION_INBOX_STATUS,
    PASSWORD_INVITATION_WAIT_ATTEMPTS,
    PASSWORD_INVITATION_WAIT_MS,
    REGISTRATION_LIST_RECORD_TYPE,
    REGISTRATION_WORKFLOW_FILTER,
} from './client-registration-request.constants.js';
import User from '../users/user.model.js';
import NutritionProfile from '../nutrition-profiles/nutrition-profile.model.js';
import nutritionProfileService from '../nutrition-profiles/nutrition-profile.service.js';
import ClientInvitation from '../client-invitations/client-invitation.model.js';
import { CLIENT_INVITATION_STATUS } from '../client-invitations/client-invitation.constants.js';
import clientInvitationService from '../client-invitations/client-invitation.service.js';
import ClientProspectInvitation from '../client-prospect-invitations/client-prospect-invitation.model.js';
import { CLIENT_PROSPECT_INVITATION_STATUS } from '../client-prospect-invitations/client-prospect-invitation.constants.js';
import ClientSubscription from '../client-subscriptions/client-subscription.model.js';
import clientSubscriptionService from '../client-subscriptions/client-subscription.service.js';
import { cancelPendingSubscriptionJobs } from '../notifications/notification.subscription-schedule.service.js';
import {
    loadHealthOptionsMap,
    mapOrderedHealthOptions,
} from '../health-reference/health-reference.helpers.js';
import {
    buildPaginationMeta,
    paginateCollection,
    resolvePagination,
} from '../../utils/pagination.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    buildPhoneInboxSearchClauses,
    escapePhoneSearchRegex,
    toPhoneResponseFields,
} from '../../utils/phone.js';
import {
    attachSignedAvatarToProfile,
    attachSignedAvatarsToProfiles,
} from '../avatars/avatar-upload.service.js';
import {
    formatRegistrationRequestBodyPhotos,
    promoteRegistrationBodyPhotosToClientFiles,
    rejectAndCleanupRegistrationBodyPhotos,
} from '../prospect-body-photos/prospect-body-photo.service.js';

const escapeRegex = escapePhoneSearchRegex;

const toIdString = (value) => (value == null ? null : String(value));

const toIsoDate = (value) => {
    if (value == null || value === '') {
        return null;
    }
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const optionIdList = (values) =>
    (Array.isArray(values) ? values : []).map((id) => String(id)).filter(Boolean);

const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

const isDuplicateKey = (err) => {
    if (!err) return false;
    if (err.code === 11000 || err.codeName === 'DuplicateKey') return true;
    const cause = err.cause;
    return Boolean(cause && (cause.code === 11000 || cause.codeName === 'DuplicateKey'));
};

const unsetCreatedUser = {
    $or: [{ createdUserId: null }, { createdUserId: { $exists: false } }],
};

const emailConflict = () =>
    new ApiError(409, 'User with this email already exists', [
        {
            field: 'email',
            message: 'User with this email already exists',
            code: 'EMAIL_ALREADY_EXISTS',
        },
    ]);

const alreadyRejected = () =>
    new ApiError(409, 'Registration request has already been rejected', [
        {
            field: 'approvalStatus',
            message: 'Registration request has already been rejected',
            code: 'REGISTRATION_REQUEST_REJECTED',
        },
    ]);

const alreadyApproved = () =>
    new ApiError(409, 'Registration request has already been approved', [
        {
            field: 'approvalStatus',
            message: 'Registration request has already been approved',
            code: 'REGISTRATION_REQUEST_APPROVED',
        },
    ]);

const invitationRetryError = (clientId) =>
    new ApiError(
        500,
        'Client was approved, but the password invitation could not be created. Retry approval to finish setup.',
        [
            {
                field: 'invitation',
                message: 'Retry approval to create the password invitation.',
                code: 'INVITATION_RETRYABLE',
                clientId: clientId ? String(clientId) : undefined,
            },
        ]
    );

/**
 * Load a request and prove the caller is the owning trainer.
 * Admin-on-behalf and body-supplied trainer ids are not accepted.
 *
 * @param {string} requestId
 * @param {string} trainerId
 */
const loadOwnedRequest = async (requestId, trainerId) => {
    if (!isValidObjectId(requestId)) {
        throw new ApiError(400, 'Invalid registration request ID');
    }
    if (!isValidObjectId(trainerId)) {
        throw new ApiError(400, 'Invalid trainer ID');
    }

    const request = await ClientRegistrationRequest.findById(requestId).select(
        '+avatarKey +bodyPhotos.front.objectKey +bodyPhotos.back.objectKey +bodyPhotos.leftSide.objectKey +bodyPhotos.rightSide.objectKey +bodyPhotos.side.objectKey'
    );
    if (!request) {
        throw new ApiError(404, 'Registration request not found');
    }

    if (String(request.trainerId) !== String(trainerId)) {
        throw new ApiError(403, 'You do not have access to this registration request');
    }

    return request;
};

const assertEmailAvailableForNewClient = async (request) => {
    const existing = await User.findOne({ email: request.email });
    if (!existing) {
        return;
    }

    const linkedHere =
        existing.registrationRequestId &&
        String(existing.registrationRequestId) === String(request._id);

    if (!linkedHere) {
        throw emailConflict();
    }
};

/**
 * Return the claim to pending only when this request still has no client.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 */
const revertApprovalClaim = async (requestId) => {
    const linked = await User.findOne({ registrationRequestId: requestId }).select('_id');
    if (linked) {
        return;
    }

    await ClientRegistrationRequest.updateOne(
        {
            _id: requestId,
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED,
            ...unsetCreatedUser,
        },
        {
            $set: {
                approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
                reviewedAt: null,
                reviewedBy: null,
            },
        }
    );
};

/**
 * Roll back a client created in this approval attempt (nutrition / subscription failure).
 * Only deletes the User when it is linked to this registration request.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 * @param {import('mongoose').Types.ObjectId|string} userId
 */
const rollbackNewClient = async (requestId, userId) => {
    if (userId) {
        const linked = await User.findById(userId).select(
            '_id trainer registrationRequestId'
        );
        if (
            linked &&
            linked.registrationRequestId &&
            String(linked.registrationRequestId) === String(requestId)
        ) {
            if (linked.trainer) {
                await cancelPendingSubscriptionJobs({ clientId: linked._id });
                await ClientSubscription.deleteMany({
                    clientId: linked._id,
                    trainerId: linked.trainer,
                });
            } else {
                await cancelPendingSubscriptionJobs({ clientId: linked._id });
            }
            await NutritionProfile.deleteMany({ clientId: linked._id });
            await User.findByIdAndDelete(linked._id);
        }
    }
    await revertApprovalClaim(requestId);
};

const wrapRollbackFailure = (originalErr, rollbackErr) => {
    const original = originalErr?.message || String(originalErr);
    const rollback = rollbackErr?.message || String(rollbackErr);
    return new ApiError(
        500,
        `Registration approval failed (${original}) and rollback failed (${rollback})`
    );
};

const idList = (values) => (Array.isArray(values) ? values.map((id) => String(id)) : []);

/**
 * Copy submitted profile fields. Password is intentionally omitted.
 * Package snapshot fields (startDate / endDate / packageDuration) are NOT copied —
 * Subscription Service owns those via createSubscription after User create.
 *
 * @param {import('mongoose').Document} request
 */
const buildApprovedClientData = (request) => {
    const data = {
        firstName: request.firstName,
        lastName: request.lastName,
        email: request.email,
        role: 'client',
        trainer: request.trainerId,
        joinedCoachAt: new Date(),
        isActive: true,
        registrationRequestId: request._id,
        avatarKey: request.avatarKey ?? null,
        primaryFitnessGoal: request.primaryFitnessGoal,
    };

    const optionalKeys = [
        'phone',
        'phoneCountryIso',
        'phoneCountryCode',
        'dateOfBirth',
        'gender',
        'currentWeight',
        'targetWeight',
        'height',
        'experienceLevel',
        'programType',
        'sessionsPerWeek',
        'additionalNotes',
        'medicalConditions',
        'injuries',
    ];

    for (const key of optionalKeys) {
        if (request[key] != null && request[key] !== '') {
            data[key] = request[key];
        }
    }

    if (request.injuryAreaOptionIds?.length) {
        data.injuryAreaOptionIds = request.injuryAreaOptionIds;
    }

    if (request.medicalConditionOptionIds?.length) {
        data.medicalConditionOptionIds = request.medicalConditionOptionIds;
    }

    data.injuryDetails =
        request.injuryDetails == null || request.injuryDetails === ''
            ? null
            : request.injuryDetails;

    data.medicalConditionOther =
        request.medicalConditionOther == null || request.medicalConditionOther === ''
            ? null
            : request.medicalConditionOther;

    return data;
};

const findLinkedUser = (requestId) =>
    User.findOne({ registrationRequestId: requestId });

const createOrRecoverClient = async (request) => {
    const existing = await findLinkedUser(request._id);
    if (existing) {
        return { user: existing, createdInThisCall: false };
    }

    try {
        const user = await User.create(buildApprovedClientData(request));
        return { user, createdInThisCall: true };
    } catch (err) {
        if (!isDuplicateKey(err)) {
            await revertApprovalClaim(request._id);
            throw err;
        }

        const recovered = await findLinkedUser(request._id);
        if (recovered) {
            return { user: recovered, createdInThisCall: false };
        }

        await revertApprovalClaim(request._id);
        throw emailConflict();
    }
};

/**
 * Create a nutrition profile only when the request actually contains restrictions.
 * Direct Add Client skips the profile when those fields are absent.
 *
 * @param {import('mongoose').Document} request
 * @param {import('mongoose').Document} user
 * @param {boolean} createdInThisCall
 */
const ensureNutritionProfile = async (request, user, createdInThisCall) => {
    const allergyOptionIds = idList(request.allergyOptionIds);
    const dietaryRestrictionOptionIds = idList(request.dietaryRestrictionOptionIds);
    const allergies = Array.isArray(request.allergies)
        ? request.allergies.map((value) => String(value).trim()).filter(Boolean)
        : [];

    if (
        allergyOptionIds.length === 0 &&
        dietaryRestrictionOptionIds.length === 0 &&
        allergies.length === 0
    ) {
        return;
    }

    const existing = await NutritionProfile.findOne({ clientId: user._id }).select('_id');
    if (existing) {
        return;
    }

    const body = {};
    if (allergyOptionIds.length > 0) {
        body.allergyOptionIds = allergyOptionIds;
    }
    if (allergies.length > 0) {
        body.allergies = allergies;
    }
    if (dietaryRestrictionOptionIds.length > 0) {
        body.dietaryRestrictionOptionIds = dietaryRestrictionOptionIds;
    }

    try {
        await nutritionProfileService.createNutritionProfileForNewClient(
            user._id.toString(),
            String(request.trainerId),
            body
        );
    } catch (err) {
        if (isDuplicateKey(err)) {
            return;
        }
        if (createdInThisCall) {
            try {
                await rollbackNewClient(request._id, user._id);
            } catch (rollbackErr) {
                throw wrapRollbackFailure(err, rollbackErr);
            }
        }
        throw err;
    }
};

/**
 * If the registration request has a packageDuration preference, create a real
 * ClientSubscription via Subscription Service (dates + User snapshot sync).
 * Idempotent: skips when any subscription already exists for the trainer/client pair.
 *
 * @param {import('mongoose').Document} request
 * @param {import('mongoose').Document} user
 * @param {boolean} createdInThisCall
 */
const ensureClientSubscription = async (request, user, createdInThisCall) => {
    const packageDuration = request.packageDuration;
    if (packageDuration == null || packageDuration === '') {
        return;
    }

    const trainerId = String(request.trainerId);
    const clientId = user._id.toString();

    const existing = await ClientSubscription.findOne({
        trainerId: request.trainerId,
        clientId: user._id,
    }).select('_id');

    if (existing) {
        return;
    }

    try {
        await clientSubscriptionService.createSubscription({
            trainerId,
            clientId,
            packageDuration,
        });
    } catch (err) {
        // Only treat concurrent duplicate-active conflicts as success.
        // Snapshot-sync failures leave a row behind and must roll back when we
        // created the client in this attempt (deleteMany in rollbackNewClient).
        const conflictCode = err?.errors?.[0]?.code;
        const isConcurrentActiveConflict =
            err?.statusCode === 409 &&
            conflictCode === 'ACTIVE_SUBSCRIPTION_EXISTS';

        if (isConcurrentActiveConflict) {
            const raced = await ClientSubscription.findOne({
                trainerId: request.trainerId,
                clientId: user._id,
            }).select('_id');
            if (raced) {
                return;
            }
        }

        if (createdInThisCall) {
            try {
                await rollbackNewClient(request._id, user._id);
            } catch (rollbackErr) {
                throw wrapRollbackFailure(err, rollbackErr);
            }
        }
        throw err;
    }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const invitationIsUsable = (invitation) =>
    Boolean(
        invitation &&
            invitation.status === CLIENT_INVITATION_STATUS.PENDING &&
            invitation.usedAt == null &&
            invitation.expiresAt instanceof Date &&
            invitation.expiresAt.getTime() > Date.now()
    );

const findUsablePendingInvitation = async (clientId, trainerId) => {
    return ClientInvitation.findOne({
        clientId,
        trainerId,
        status: CLIENT_INVITATION_STATUS.PENDING,
        usedAt: null,
        expiresAt: { $gt: new Date() },
    }).sort({ expiresAt: -1 });
};

const reusedInvitation = (invitation) => ({
    state: 'reused',
    invitationId: String(invitation._id),
    expiresAt: invitation.expiresAt,
});

const createdInvitation = (created) => ({
    state: 'created',
    invitationId: String(created.invitationId),
    invitationUrl: created.invitationUrl,
    expiresAt: created.expiresAt,
});

const passwordInvitationUnsetClause = {
    $or: [{ passwordInvitationId: null }, { passwordInvitationId: { $exists: false } }],
};

const claimAvailableClause = (now) => {
    const staleBefore = new Date(now.getTime() - PASSWORD_INVITATION_CLAIM_TTL_MS);
    return {
        $or: [
            { passwordInvitationClaimedAt: null },
            { passwordInvitationClaimedAt: { $exists: false } },
            { passwordInvitationClaimedAt: { $lte: staleBefore } },
        ],
    };
};

/**
 * Clear a stale or failed invitation-create claim without touching a finished link.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 * @param {Date} claimedAt
 */
const releaseInvitationClaim = async (requestId, claimedAt) => {
    await ClientRegistrationRequest.updateOne(
        {
            _id: requestId,
            passwordInvitationClaimedAt: claimedAt,
            $and: [passwordInvitationUnsetClause],
        },
        { $set: { passwordInvitationClaimedAt: null } }
    );
};

/**
 * Persist the invitation produced by the claim holder.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 * @param {import('mongoose').Types.ObjectId|string} invitationId
 * @param {Date} claimedAt
 */
const persistPasswordInvitationLink = async (requestId, invitationId, claimedAt) => {
    await ClientRegistrationRequest.updateOne(
        {
            _id: requestId,
            passwordInvitationClaimedAt: claimedAt,
            $and: [passwordInvitationUnsetClause],
        },
        {
            $set: {
                passwordInvitationId: invitationId,
                passwordInvitationClaimedAt: null,
            },
        }
    );
};

/**
 * Drop a stored invitation link that is no longer usable so a retry can replace it.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 * @param {import('mongoose').Types.ObjectId|string} invitationId
 */
const clearUnusablePasswordInvitationLink = async (requestId, invitationId) => {
    await ClientRegistrationRequest.updateOne(
        {
            _id: requestId,
            passwordInvitationId: invitationId,
        },
        {
            $set: {
                passwordInvitationId: null,
                passwordInvitationClaimedAt: null,
            },
        }
    );
};

/**
 * Resolve a usable invitation already associated with this approval, if any.
 *
 * @param {import('mongoose').Document} request
 * @param {import('mongoose').Document} user
 */
const resolveLinkedUsableInvitation = async (request, user) => {
    if (request.passwordInvitationId) {
        const linked = await ClientInvitation.findById(request.passwordInvitationId);
        if (invitationIsUsable(linked)) {
            return linked;
        }
        await clearUnusablePasswordInvitationLink(request._id, request.passwordInvitationId);
    }

    const pending = await findUsablePendingInvitation(user._id, request.trainerId);
    if (!pending) {
        return null;
    }

    await ClientRegistrationRequest.updateOne(
        {
            _id: request._id,
            $and: [passwordInvitationUnsetClause],
        },
        {
            $set: {
                passwordInvitationId: pending._id,
                passwordInvitationClaimedAt: null,
            },
        }
    );

    return pending;
};

/**
 * Wait briefly for the claim holder to finish. Primary safety is the claim itself.
 *
 * @param {import('mongoose').Types.ObjectId} requestId
 * @param {import('mongoose').Document} user
 */
const waitForLinkedUsableInvitation = async (requestId, user) => {
    for (let attempt = 0; attempt < PASSWORD_INVITATION_WAIT_ATTEMPTS; attempt += 1) {
        const fresh = await ClientRegistrationRequest.findById(requestId);
        if (!fresh) {
            return null;
        }

        const linked = await resolveLinkedUsableInvitation(fresh, user);
        if (linked) {
            return linked;
        }

        const claimStillHeld =
            fresh.passwordInvitationClaimedAt instanceof Date &&
            Date.now() - fresh.passwordInvitationClaimedAt.getTime() <
                PASSWORD_INVITATION_CLAIM_TTL_MS;

        if (!claimStillHeld) {
            return null;
        }

        await sleep(PASSWORD_INVITATION_WAIT_MS);
    }

    return null;
};

/**
 * Create or reuse exactly one usable password invitation for an approved request.
 * Concurrent approvals coordinate through passwordInvitationClaimedAt so a returned
 * URL cannot be revoked by a second createInvitation call.
 *
 * @param {import('mongoose').Document} request
 * @param {import('mongoose').Document} user
 * @param {number} [attempt]
 */
const ensurePasswordInvitation = async (request, user, attempt = 0) => {
    const alreadyLinked = await resolveLinkedUsableInvitation(request, user);
    if (alreadyLinked) {
        return reusedInvitation(alreadyLinked);
    }

    const now = new Date();
    const claimed = await ClientRegistrationRequest.findOneAndUpdate(
        {
            _id: request._id,
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED,
            $and: [passwordInvitationUnsetClause, claimAvailableClause(now)],
        },
        {
            $set: {
                passwordInvitationClaimedAt: now,
            },
        },
        { returnDocument: 'after' }
    );

    if (!claimed) {
        const waited = await waitForLinkedUsableInvitation(request._id, user);
        if (waited) {
            return reusedInvitation(waited);
        }

        // Claim holder finished without linking, or claim became reclaimable.
        if (attempt < 1) {
            const fresh =
                (await ClientRegistrationRequest.findById(request._id)) || request;
            return ensurePasswordInvitation(fresh, user, attempt + 1);
        }

        throw invitationRetryError(user._id);
    }

    try {
        // Another path may have linked a usable invite between our first check and claim.
        const raced = await resolveLinkedUsableInvitation(claimed, user);
        if (raced) {
            await releaseInvitationClaim(request._id, now);
            return reusedInvitation(raced);
        }

        const created = await clientInvitationService.createInvitation(
            user._id.toString(),
            String(request.trainerId)
        );

        await persistPasswordInvitationLink(request._id, created.invitationId, now);
        return createdInvitation(created);
    } catch (err) {
        await releaseInvitationClaim(request._id, now);
        if (err instanceof ApiError && err.errors?.[0]?.code === 'INVITATION_RETRYABLE') {
            throw err;
        }
        throw invitationRetryError(user._id);
    }
};

const persistCreatedUserId = async (requestId, userId) => {
    await ClientRegistrationRequest.updateOne(
        { _id: requestId, ...unsetCreatedUser },
        { $set: { createdUserId: userId } }
    );
};

const toApprovalResponse = (request, user, invitation, bodyPhotos = null) => ({
    registrationRequestId: String(request._id),
    approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED,
    clientId: String(user._id),
    invitation,
    ...(bodyPhotos ? { bodyPhotos } : {}),
});

/**
 * Finish an approved request: one client, nutrition only when needed,
 * optional subscription via Subscription Service, body photos -> Client Files, then invitation.
 * Safe to call again after a crash, R2 promotion failure, or a failed invitation.
 *
 * @param {import('mongoose').Document} request
 */
const provisionApprovedRequest = async (request) => {
    const { user, createdInThisCall } = await createOrRecoverClient(request);
    await ensureNutritionProfile(request, user, createdInThisCall);
    await ensureClientSubscription(request, user, createdInThisCall);
    await persistCreatedUserId(request._id, user._id);

    const bodyPhotos = await promoteRegistrationBodyPhotosToClientFiles({
        request,
        user,
    });

    // Reload so invitation claim fields are current after concurrent approvals.
    const freshRequest =
        (await ClientRegistrationRequest.findById(request._id).select('+avatarKey')) || request;
    const invitation = await ensurePasswordInvitation(freshRequest, user);
    return toApprovalResponse(freshRequest, user, invitation, bodyPhotos);
};

/**
 * Claim pending → approved, then create the passwordless client.
 * A repeated call resumes provisioning instead of creating another user.
 *
 * @param {string} requestId
 * @param {string} trainerId authenticated owning trainer
 */
const approve = async (requestId, trainerId) => {
    const request = await loadOwnedRequest(requestId, trainerId);

    if (request.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED) {
        throw alreadyRejected();
    }

    if (
        request.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED ||
        request.createdUserId
    ) {
        return provisionApprovedRequest(request);
    }

    await assertEmailAvailableForNewClient(request);

    const claimed = await ClientRegistrationRequest.findOneAndUpdate(
        {
            _id: request._id,
            trainerId: request.trainerId,
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
            ...unsetCreatedUser,
        },
        {
            $set: {
                approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED,
                reviewedAt: new Date(),
                reviewedBy: request.trainerId,
            },
        },
        { returnDocument: 'after' }
    ).select('+avatarKey');

    if (!claimed) {
        const fresh = await loadOwnedRequest(requestId, trainerId);
        if (fresh.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED) {
            throw alreadyRejected();
        }
        if (
            fresh.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED ||
            fresh.createdUserId
        ) {
            return provisionApprovedRequest(fresh);
        }
        throw new ApiError(409, 'Registration request could not be approved');
    }

    return provisionApprovedRequest(claimed);
};

/**
 * Pending → rejected. Does not create a user or a password invitation.
 *
 * @param {string} requestId
 * @param {string} trainerId
 * @param {{ rejectionReason?: string|null }} [body]
 */
const reject = async (requestId, trainerId, body = {}) => {
    const request = await loadOwnedRequest(requestId, trainerId);

    if (request.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED || request.createdUserId) {
        throw alreadyApproved();
    }
    if (request.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED) {
        throw alreadyRejected();
    }

    const reason =
        typeof body.rejectionReason === 'string' && body.rejectionReason.trim()
            ? body.rejectionReason.trim()
            : null;

    const rejected = await ClientRegistrationRequest.findOneAndUpdate(
        {
            _id: request._id,
            trainerId: request.trainerId,
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
            ...unsetCreatedUser,
        },
        {
            $set: {
                approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED,
                reviewedAt: new Date(),
                reviewedBy: request.trainerId,
                rejectionReason: reason,
            },
        },
        { returnDocument: 'after' }
    );

    if (!rejected) {
        const fresh = await loadOwnedRequest(requestId, trainerId);
        if (fresh.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED || fresh.createdUserId) {
            throw alreadyApproved();
        }
        if (fresh.approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED) {
            throw alreadyRejected();
        }
        throw new ApiError(409, 'Registration request could not be rejected');
    }

    await rejectAndCleanupRegistrationBodyPhotos(rejected._id).catch(() => {});

    return {
        registrationRequestId: String(rejected._id),
        approvalStatus: rejected.approvalStatus,
        reviewedAt: rejected.reviewedAt,
        rejectionReason: rejected.rejectionReason ?? null,
    };
};

/**
 * Derive inbox invitation status from a linked ClientInvitation document.
 *
 * @param {object|null|undefined} invitation
 * @param {Date} [now]
 */
const derivePasswordInvitationSummary = (invitation, now = new Date()) => {
    if (!invitation) {
        return {
            invitationId: null,
            status: PASSWORD_INVITATION_INBOX_STATUS.NONE,
            expiresAt: null,
            hasUsableInvitation: false,
        };
    }

    const invitationId = toIdString(invitation._id ?? invitation.id);
    const expiresAt = toIsoDate(invitation.expiresAt);
    const expired =
        invitation.expiresAt instanceof Date
            ? invitation.expiresAt.getTime() <= now.getTime()
            : expiresAt
              ? new Date(expiresAt).getTime() <= now.getTime()
              : true;

    if (invitation.status === CLIENT_INVITATION_STATUS.USED || invitation.usedAt) {
        return {
            invitationId,
            status: PASSWORD_INVITATION_INBOX_STATUS.USED,
            expiresAt,
            hasUsableInvitation: false,
        };
    }

    if (invitation.status === CLIENT_INVITATION_STATUS.REVOKED) {
        return {
            invitationId,
            status: PASSWORD_INVITATION_INBOX_STATUS.REVOKED,
            expiresAt,
            hasUsableInvitation: false,
        };
    }

    if (invitation.status === CLIENT_INVITATION_STATUS.PENDING) {
        if (expired) {
            return {
                invitationId,
                status: PASSWORD_INVITATION_INBOX_STATUS.EXPIRED,
                expiresAt,
                hasUsableInvitation: false,
            };
        }

        return {
            invitationId,
            status: PASSWORD_INVITATION_INBOX_STATUS.PENDING,
            expiresAt,
            hasUsableInvitation: true,
        };
    }

    return {
        invitationId,
        status: PASSWORD_INVITATION_INBOX_STATUS.NONE,
        expiresAt,
        hasUsableInvitation: false,
    };
};

const toListInvitationSummary = (summary) => ({
    status: summary.status,
    expiresAt: summary.expiresAt,
    hasUsableInvitation: summary.hasUsableInvitation,
});

const toDetailInvitationSummary = (summary) => ({
    invitationId: summary.invitationId,
    status: summary.status,
    expiresAt: summary.expiresAt,
    hasUsableInvitation: summary.hasUsableInvitation,
});

/**
 * Batch-load ClientInvitation docs for the current list page.
 *
 * @param {Array<object>} requests
 * @returns {Promise<Map<string, object>>}
 */
const loadInvitationsById = async (requests) => {
    const ids = [
        ...new Set(
            requests
                .map((doc) => doc.passwordInvitationId)
                .filter(Boolean)
                .map((id) => String(id))
        ),
    ];

    if (ids.length === 0) {
        return new Map();
    }

    const docs = await ClientInvitation.find({ _id: { $in: ids } })
        .select('_id status expiresAt usedAt')
        .lean();

    return new Map(docs.map((doc) => [String(doc._id), doc]));
};

const mapListItem = (doc, invitationById, now) => {
    const invitation = doc.passwordInvitationId
        ? invitationById.get(String(doc.passwordInvitationId))
        : null;
    const invitationSummary = derivePasswordInvitationSummary(invitation, now);

    return {
        recordType: REGISTRATION_LIST_RECORD_TYPE.REGISTRATION_REQUEST,
        id: String(doc._id),
        firstName: doc.firstName,
        lastName: doc.lastName,
        email: doc.email,
        ...toPhoneResponseFields(doc),
        primaryFitnessGoal: doc.primaryFitnessGoal,
        approvalStatus: doc.approvalStatus,
        createdAt: toIsoDate(doc.createdAt),
        reviewedAt: toIsoDate(doc.reviewedAt),
        clientId: toIdString(doc.createdUserId),
        avatar: null,
        avatarUrl: null,
        avatarUrlExpiresAt: null,
        passwordInvitation: toListInvitationSummary(invitationSummary),
    };
};

const mapAwaitingFormListItem = (doc) => ({
    recordType: REGISTRATION_LIST_RECORD_TYPE.PROSPECT_INVITATION,
    id: String(doc._id),
    clientName: typeof doc.clientName === 'string' ? doc.clientName : '',
    ...toPhoneResponseFields(doc),
    expiresAt: toIsoDate(doc.expiresAt),
    createdAt: toIsoDate(doc.createdAt),
    status: REGISTRATION_WORKFLOW_FILTER.AWAITING_FORM,
});

const mapDetailItem = async (doc, invitation, locale) => {
    const injuryAreaOptionIds = optionIdList(doc.injuryAreaOptionIds);
    const medicalConditionOptionIds = optionIdList(doc.medicalConditionOptionIds);
    const allergyOptionIds = optionIdList(doc.allergyOptionIds);
    const dietaryRestrictionOptionIds = optionIdList(doc.dietaryRestrictionOptionIds);

    const optionMap = await loadHealthOptionsMap([
        ...injuryAreaOptionIds,
        ...medicalConditionOptionIds,
        ...allergyOptionIds,
        ...dietaryRestrictionOptionIds,
    ]);

    const invitationSummary = derivePasswordInvitationSummary(invitation);

    const bodyPhotos = await formatRegistrationRequestBodyPhotos(doc);

    return attachSignedAvatarToProfile(
        {
            id: String(doc._id),
            firstName: doc.firstName,
            lastName: doc.lastName,
            email: doc.email,
            ...toPhoneResponseFields(doc),
            dateOfBirth: toIsoDate(doc.dateOfBirth),
            gender: doc.gender ?? null,
            primaryFitnessGoal: doc.primaryFitnessGoal,
            currentWeight: doc.currentWeight ?? null,
            targetWeight: doc.targetWeight ?? null,
            height: doc.height ?? null,
            experienceLevel: doc.experienceLevel ?? null,
            programType: doc.programType ?? null,
            sessionsPerWeek: doc.sessionsPerWeek ?? null,
            startDate: toIsoDate(doc.startDate),
            packageDuration: doc.packageDuration ?? null,
            endDate: toIsoDate(doc.endDate),
            additionalNotes: doc.additionalNotes ?? null,
            medicalConditions: doc.medicalConditions ?? null,
            medicalConditionOptionIds,
            medicalConditionOptions: mapOrderedHealthOptions(
                medicalConditionOptionIds,
                optionMap,
                locale
            ),
            medicalConditionOther: doc.medicalConditionOther ?? null,
            injuries: doc.injuries ?? null,
            injuryDetails: doc.injuryDetails ?? null,
            injuryAreaOptionIds,
            injuryAreaOptions: mapOrderedHealthOptions(
                injuryAreaOptionIds,
                optionMap,
                locale
            ),
            allergyOptionIds,
            allergyOptions: mapOrderedHealthOptions(allergyOptionIds, optionMap, locale),
            allergies: Array.isArray(doc.allergies) ? [...doc.allergies] : [],
            dietaryRestrictionOptionIds,
            dietaryRestrictionOptions: mapOrderedHealthOptions(
                dietaryRestrictionOptionIds,
                optionMap,
                locale
            ),
            bodyPhotos,
            approvalStatus: doc.approvalStatus,
            reviewedAt: toIsoDate(doc.reviewedAt),
            reviewedBy: toIdString(doc.reviewedBy),
            rejectionReason: doc.rejectionReason ?? null,
            clientId: toIdString(doc.createdUserId),
            createdAt: toIsoDate(doc.createdAt),
            updatedAt: toIsoDate(doc.updatedAt),
            passwordInvitation: toDetailInvitationSummary(invitationSummary),
        },
        doc.avatarKey ?? null
    );
};

/**
 * Resolve semantic workflow filter. `workflowFilter` wins over legacy `approvalStatus`.
 *
 * @param {{ workflowFilter?: string, approvalStatus?: string }} query
 * @returns {string}
 */
const resolveWorkflowFilter = ({ workflowFilter, approvalStatus } = {}) => {
    if (workflowFilter) {
        return workflowFilter;
    }
    if (approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.PENDING) {
        return REGISTRATION_WORKFLOW_FILTER.PENDING_APPROVAL;
    }
    if (approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED) {
        return REGISTRATION_WORKFLOW_FILTER.APPROVED;
    }
    if (approvalStatus === CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED) {
        return REGISTRATION_WORKFLOW_FILTER.REJECTED;
    }
    return REGISTRATION_WORKFLOW_FILTER.ALL;
};

/**
 * Map workflow filter → registration-request approvalStatus (null = any).
 * @param {string} workflowFilter
 * @returns {string|null}
 */
const approvalStatusForWorkflowFilter = (workflowFilter) => {
    if (workflowFilter === REGISTRATION_WORKFLOW_FILTER.PENDING_APPROVAL) {
        return CLIENT_REGISTRATION_REQUEST_STATUS.PENDING;
    }
    if (workflowFilter === REGISTRATION_WORKFLOW_FILTER.APPROVED) {
        return CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED;
    }
    if (workflowFilter === REGISTRATION_WORKFLOW_FILTER.REJECTED) {
        return CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED;
    }
    return null;
};

/**
 * Trainer-scoped inbox list filter for ClientRegistrationRequest.
 *
 * @param {string} trainerId
 * @param {{ approvalStatus?: string|null, search?: string }} query
 */
const buildListFilter = (trainerId, { approvalStatus, search } = {}) => {
    if (!isValidObjectId(trainerId)) {
        throw new ApiError(400, 'Invalid trainer ID');
    }

    const filter = {
        trainerId: new mongoose.Types.ObjectId(String(trainerId)),
    };

    if (approvalStatus) {
        filter.approvalStatus = approvalStatus;
    }

    const term = typeof search === 'string' ? search.trim() : '';
    if (term) {
        const regex = new RegExp(escapeRegex(term), 'i');
        filter.$or = [
            { firstName: regex },
            { lastName: regex },
            { email: regex },
            ...buildPhoneInboxSearchClauses(term),
        ];
    }

    return filter;
};

/**
 * Awaiting-form = pending, non-expired prospect invitations that have not produced
 * a registration request. Password ClientInvitation records are never included.
 *
 * @param {import('mongoose').Types.ObjectId} trainerObjectId
 * @param {Date} now
 * @param {import('mongoose').Types.ObjectId[]} submittedInvitationIds
 * @param {string} [search]
 */
const buildAwaitingFormFilter = (
    trainerObjectId,
    now,
    submittedInvitationIds,
    search
) => {
    const filter = {
        trainerId: trainerObjectId,
        status: CLIENT_PROSPECT_INVITATION_STATUS.PENDING,
        expiresAt: { $gt: now },
    };

    if (submittedInvitationIds.length > 0) {
        filter._id = { $nin: submittedInvitationIds };
    }

    const term = typeof search === 'string' ? search.trim() : '';
    if (term) {
        const regex = new RegExp(escapeRegex(term), 'i');
        filter.$or = [{ clientName: regex }, ...buildPhoneInboxSearchClauses(term)];
    }

    return filter;
};

/**
 * Trainer-scoped stats for registration inbox cards.
 * Independent of list pagination and search.
 *
 * @param {string} trainerId
 * @param {Date} [now]
 */
const buildInboxStats = async (trainerId, now = new Date()) => {
    if (!isValidObjectId(trainerId)) {
        throw new ApiError(400, 'Invalid trainer ID');
    }

    const trainerObjectId = new mongoose.Types.ObjectId(String(trainerId));

    const [requestGroups, submittedInvitationIds] = await Promise.all([
        ClientRegistrationRequest.aggregate([
            { $match: { trainerId: trainerObjectId } },
            {
                $group: {
                    _id: '$approvalStatus',
                    count: { $sum: 1 },
                },
            },
        ]),
        ClientRegistrationRequest.distinct('invitationId', {
            trainerId: trainerObjectId,
        }),
    ]);

    const byStatus = Object.fromEntries(
        requestGroups.map((row) => [row._id, row.count])
    );

    const awaitingForm = await ClientProspectInvitation.countDocuments(
        buildAwaitingFormFilter(trainerObjectId, now, submittedInvitationIds)
    );

    return {
        approved: byStatus[CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED] ?? 0,
        pendingApproval: byStatus[CLIENT_REGISTRATION_REQUEST_STATUS.PENDING] ?? 0,
        awaitingForm,
        rejected: byStatus[CLIENT_REGISTRATION_REQUEST_STATUS.REJECTED] ?? 0,
    };
};

/**
 * List awaiting-form prospect invitations (not registration requests).
 *
 * @param {string} trainerId
 * @param {{ search?: string, page?: number, limit?: number }} query
 * @param {Date} now
 */
const listAwaitingForm = async (trainerId, query, now) => {
    const trainerObjectId = new mongoose.Types.ObjectId(String(trainerId));
    const submittedInvitationIds = await ClientRegistrationRequest.distinct(
        'invitationId',
        { trainerId: trainerObjectId }
    );

    const filter = buildAwaitingFormFilter(
        trainerObjectId,
        now,
        submittedInvitationIds,
        query.search
    );

    const { docs, pagination } = await paginateCollection({
        model: ClientProspectInvitation,
        filter,
        sort: { createdAt: -1 },
        page: query.page,
        limit: query.limit,
        lean: true,
    });

    return {
        items: docs.map(mapAwaitingFormListItem),
        pagination,
    };
};

/**
 * List all trainer workflow records from both source collections. Fetching the
 * first `skip + limit` rows from each sorted source is sufficient to determine
 * the requested page after merging, while keeping the combined total exact.
 *
 * @param {string} trainerId
 * @param {{ search?: string, page?: number, limit?: number }} query
 * @param {Date} now
 */
const listAllWorkflowRecords = async (trainerId, query, now) => {
    const { page, limit, skip } = resolvePagination(query);
    const candidateLimit = skip + limit;
    const sort = { createdAt: -1, _id: -1 };
    const trainerObjectId = new mongoose.Types.ObjectId(String(trainerId));
    const requestFilter = buildListFilter(trainerId, { search: query.search });

    const [requestCandidates, requestTotal, submittedInvitationIds] =
        await Promise.all([
            ClientRegistrationRequest.find(requestFilter)
                .select('+avatarKey')
                .sort(sort)
                .limit(candidateLimit)
                .lean(),
            ClientRegistrationRequest.countDocuments(requestFilter),
            ClientRegistrationRequest.distinct('invitationId', {
                trainerId: trainerObjectId,
            }),
        ]);

    const invitationFilter = buildAwaitingFormFilter(
        trainerObjectId,
        now,
        submittedInvitationIds,
        query.search
    );

    const [invitationCandidates, invitationTotal] = await Promise.all([
        ClientProspectInvitation.find(invitationFilter)
            .sort(sort)
            .limit(candidateLimit)
            .lean(),
        ClientProspectInvitation.countDocuments(invitationFilter),
    ]);

    const combined = [
        ...requestCandidates.map((doc) => ({
            recordType: REGISTRATION_LIST_RECORD_TYPE.REGISTRATION_REQUEST,
            doc,
        })),
        ...invitationCandidates.map((doc) => ({
            recordType: REGISTRATION_LIST_RECORD_TYPE.PROSPECT_INVITATION,
            doc,
        })),
    ].sort((left, right) => {
        const leftCreatedAt = new Date(left.doc.createdAt ?? 0).getTime();
        const rightCreatedAt = new Date(right.doc.createdAt ?? 0).getTime();
        if (leftCreatedAt !== rightCreatedAt) {
            return rightCreatedAt - leftCreatedAt;
        }
        return String(right.doc._id).localeCompare(String(left.doc._id));
    });

    const pageRecords = combined.slice(skip, skip + limit);
    const pageRequestDocs = pageRecords
        .filter(
            (record) =>
                record.recordType === REGISTRATION_LIST_RECORD_TYPE.REGISTRATION_REQUEST
        )
        .map((record) => record.doc);
    const invitationById = await loadInvitationsById(pageRequestDocs);
    const total = requestTotal + invitationTotal;

    const requestKeysById = new Map(
        pageRequestDocs.map((doc) => [String(doc._id), doc.avatarKey ?? null])
    );
    const mappedRequests = pageRecords.map((record) =>
        record.recordType === REGISTRATION_LIST_RECORD_TYPE.PROSPECT_INVITATION
            ? mapAwaitingFormListItem(record.doc)
            : mapListItem(record.doc, invitationById, now)
    );
    const signedRequestItems = await attachSignedAvatarsToProfiles(
        mappedRequests.filter(
            (item) => item.recordType === REGISTRATION_LIST_RECORD_TYPE.REGISTRATION_REQUEST
        ),
        requestKeysById
    );
    const signedById = new Map(signedRequestItems.map((item) => [item.id, item]));

    return {
        requests: mappedRequests.map((item) => signedById.get(item.id) ?? item),
        pagination: buildPaginationMeta(page, limit, total),
    };
};

/**
 * List registration requests for the authenticated trainer.
 *
 * Decision (Awaiting Form):
 * - Stats always include awaitingForm (prospect invitations).
 * - List filter `awaiting_form` returns prospect_invitation records only.
 * - Filter `all` combines submitted registration requests and eligible
 *   prospect invitations waiting for a form.
 * - Filters approved / pending_approval / rejected return registration_request
 *   records only (legacy approvalStatus still supported).
 * - Password ClientInvitation records are never listed here.
 *
 * @param {string} trainerId
 * @param {{
 *   approvalStatus?: string,
 *   workflowFilter?: string,
 *   search?: string,
 *   page?: number,
 *   limit?: number
 * }} query
 */
const list = async (trainerId, query = {}) => {
    const now = new Date();
    const workflowFilter = resolveWorkflowFilter(query);
    const statsPromise = buildInboxStats(trainerId, now);

    if (workflowFilter === REGISTRATION_WORKFLOW_FILTER.AWAITING_FORM) {
        const [awaiting, stats] = await Promise.all([
            listAwaitingForm(trainerId, query, now),
            statsPromise,
        ]);

        return {
            stats,
            workflowFilter,
            requests: awaiting.items,
            pagination: awaiting.pagination,
        };
    }

    if (workflowFilter === REGISTRATION_WORKFLOW_FILTER.ALL) {
        const [allRecords, stats] = await Promise.all([
            listAllWorkflowRecords(trainerId, query, now),
            statsPromise,
        ]);

        return {
            stats,
            workflowFilter,
            requests: allRecords.requests,
            pagination: allRecords.pagination,
        };
    }

    const approvalStatus = approvalStatusForWorkflowFilter(workflowFilter);
    const filter = buildListFilter(trainerId, {
        approvalStatus,
        search: query.search,
    });

    const [{ docs, pagination }, stats] = await Promise.all([
        paginateCollection({
            model: ClientRegistrationRequest,
            filter,
            sort: { createdAt: -1 },
            page: query.page,
            limit: query.limit,
            lean: true,
            select: '+avatarKey',
        }),
        statsPromise,
    ]);

    const invitationById = await loadInvitationsById(docs);
    const requestKeysById = new Map(
        docs.map((doc) => [String(doc._id), doc.avatarKey ?? null])
    );
    const mapped = docs.map((doc) => mapListItem(doc, invitationById, now));
    const requests = await attachSignedAvatarsToProfiles(mapped, requestKeysById);

    return {
        stats,
        workflowFilter,
        requests,
        pagination,
    };
};

/**
 * Get one owned registration request with catalog labels.
 *
 * @param {string} requestId
 * @param {string} trainerId
 */
const getById = async (requestId, trainerId, locale) => {
    const request = await loadOwnedRequest(requestId, trainerId);
    const invitation = request.passwordInvitationId
        ? await ClientInvitation.findById(request.passwordInvitationId)
              .select('_id status expiresAt usedAt')
              .lean()
        : null;

    return mapDetailItem(request, invitation, locale);
};

export { rollbackNewClient };

export default {
    list,
    getById,
    approve,
    reject,
};
