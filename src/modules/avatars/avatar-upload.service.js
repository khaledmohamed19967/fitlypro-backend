import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { isR2Configured } from '../../integrations/cloudflare-r2/r2.client.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    matchesJpegOrPngMagicBytes,
    normalizeMimeType,
    sanitizeImageFileName,
    signPrivateR2ImageUrl,
} from '../../utils/imageUpload.js';
import User from '../users/user.model.js';
import AvatarUpload from './avatar-upload.model.js';
import {
    AVATAR_ALLOWED_CONTENT_TYPES,
    AVATAR_CONFIRMED_TTL_MS,
    AVATAR_KEY_PREFIX,
    AVATAR_MAX_SIZE_BYTES,
    AVATAR_UPLOAD_SCOPES,
    getAvatarUploadUrlExpiresIn,
} from './avatar-upload.constants.js';

const isValidObjectId = (id) =>
    mongoose.Types.ObjectId.isValid(id) &&
    new mongoose.Types.ObjectId(id).toString() === String(id);

const sanitizeAvatarFileName = (input, contentType) =>
    sanitizeImageFileName(input, contentType, AVATAR_ALLOWED_CONTENT_TYPES);

const normalizeMime = normalizeMimeType;

const buildAvatarObjectKey = ({ scope, trainerId, invitationId, uploadId, contentType }) => {
    const ext = contentType === 'image/png' ? 'png' : 'jpg';
    if (scope === AVATAR_UPLOAD_SCOPES.PROSPECT_REGISTRATION) {
        return `${AVATAR_KEY_PREFIX}prospect/${invitationId}/${uploadId}.${ext}`;
    }
    if (scope === AVATAR_UPLOAD_SCOPES.TRAINER_SELF) {
        return `${AVATAR_KEY_PREFIX}self/${trainerId}/${uploadId}.${ext}`;
    }
    return `${AVATAR_KEY_PREFIX}trainer/${trainerId}/${uploadId}.${ext}`;
};

const matchesImageSignature = matchesJpegOrPngMagicBytes;

const signAvatarReadUrl = async (avatarKey) => {
    const signed = await signPrivateR2ImageUrl({
        key: avatarKey,
        expectedPrefix: AVATAR_KEY_PREFIX,
    });
    return { avatarUrl: signed.url, avatarUrlExpiresAt: signed.expiresAt };
};

/**
 * Attach signed `avatarUrl` / `avatarUrlExpiresAt` / `avatar` to a single profile
 * using a private R2 `avatarKey` (never returns `avatarKey`).
 */
export const attachSignedAvatarToProfile = async (profile, avatarKey) => {
    if (!profile || typeof profile !== 'object') return profile;
    const { avatarUrl, avatarUrlExpiresAt } = await signAvatarReadUrl(avatarKey);
    return {
        ...profile,
        avatar: avatarUrl,
        avatarUrl,
        avatarUrlExpiresAt,
    };
};

/**
 * Batch-sign avatar URLs for an array of profiles without failing if R2 is
 * unconfigured or signing fails for one key.
 */
export const attachSignedAvatarsToProfiles = async (profiles, keysById) => {
    if (!Array.isArray(profiles) || profiles.length === 0) {
        return profiles;
    }
    const uniqueKeys = [
        ...new Set(
            profiles
                .map((item) => keysById.get(String(item.id ?? item._id ?? '')))
                .filter((key) => typeof key === 'string' && key.startsWith(AVATAR_KEY_PREFIX))
        ),
    ];

    const signedByKey = new Map();
    if (uniqueKeys.length > 0 && isR2Configured()) {
        await Promise.all(
            uniqueKeys.map(async (key) => {
                signedByKey.set(key, await signAvatarReadUrl(key));
            })
        );
    }

    return profiles.map((item) => {
        const key = keysById.get(String(item.id ?? item._id ?? ''));
        const signed = key
            ? signedByKey.get(key) ?? { avatarUrl: null, avatarUrlExpiresAt: null }
            : { avatarUrl: null, avatarUrlExpiresAt: null };
        return {
            ...item,
            avatar: signed.avatarUrl,
            avatarUrl: signed.avatarUrl,
            avatarUrlExpiresAt: signed.avatarUrlExpiresAt,
        };
    });
};

const createIntentRecord = async ({
    scope,
    trainerId,
    invitationId = null,
    fileName,
    contentType,
    size,
}) => {
    const normalizedType = normalizeMime(contentType);
    if (!AVATAR_ALLOWED_CONTENT_TYPES[normalizedType]) {
        throw new ApiError(400, 'Only JPEG and PNG images are supported for avatars');
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > AVATAR_MAX_SIZE_BYTES) {
        throw new ApiError(
            400,
            `Avatar size must be between 1 and ${AVATAR_MAX_SIZE_BYTES} bytes`
        );
    }
    sanitizeAvatarFileName(fileName, normalizedType);

    const uploadId = randomUUID();
    const objectKey = buildAvatarObjectKey({
        scope,
        trainerId,
        invitationId,
        uploadId,
        contentType: normalizedType,
    });
    const issuedAt = new Date();
    const expiresIn = getAvatarUploadUrlExpiresIn();
    const signed = await r2Storage.generatePresignedAvatarPutUrl({
        key: objectKey,
        uploadId,
        contentType: normalizedType,
        expiresIn,
    });
    const expiresAt = new Date(signed.expiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= issuedAt) {
        throw new ApiError(502, 'Could not generate a valid avatar upload URL');
    }

    await AvatarUpload.create({
        uploadId,
        scope,
        trainerId,
        invitationId,
        objectKey,
        expectedContentType: normalizedType,
        expectedSize: size,
        status: 'pending',
        issuedAt,
        expiresAt,
    });

    return {
        uploadId,
        uploadUrl: signed.url,
        method: 'PUT',
        requiredHeaders: signed.headers,
        contentType: normalizedType,
        maxSizeBytes: AVATAR_MAX_SIZE_BYTES,
        expiresIn: signed.expiresIn,
        expiresAt: signed.expiresAt,
    };
};

export const createTrainerSelfAvatarUploadIntent = async ({
    trainerId,
    fileName,
    contentType,
    size,
}) => {
    if (!isValidObjectId(trainerId)) {
        throw new ApiError(400, 'Invalid trainer ID');
    }
    const trainer = await User.findById(trainerId).select('_id role isActive');
    if (!trainer || trainer.role !== 'trainer' || trainer.isActive === false) {
        throw new ApiError(403, 'Only an active trainer can upload a profile avatar');
    }
    return createIntentRecord({
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_SELF,
        trainerId: trainer._id,
        invitationId: null,
        fileName,
        contentType,
        size,
    });
};

const selfAvatarKeyForTrainer = (trainerId) =>
    new RegExp(
        `^${AVATAR_KEY_PREFIX}self/${trainerId}/[0-9a-f-]{36}\\.(jpg|png)$`,
        'i'
    );

const deleteReplacedSelfAvatar = async ({ trainerId, previousKey, assignedKey }) => {
    if (!previousKey || previousKey === assignedKey) return;
    if (!selfAvatarKeyForTrainer(trainerId).test(previousKey)) return;
    const current = await User.findById(trainerId).select('+avatarKey').lean();
    if (!current || current.avatarKey === previousKey) return;
    try {
        await r2Storage.deleteObject({ key: previousKey });
    } catch (error) {
        console.error('[avatar] previous coach avatar cleanup failed', {
            trainerId: String(trainerId),
            message: error?.message || 'unknown error',
        });
    }
};

export const confirmAndAssignTrainerSelfAvatar = async ({ trainerId, uploadId }) => {
    const existing = await AvatarUpload.findOne({ uploadId });
    assertUploadMatchesScope(existing, {
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_SELF,
        trainerId,
    });

    if (existing.status === 'consumed') {
        const user = await User.findById(trainerId).select('+avatarKey');
        if (user && user.avatarKey === existing.objectKey) {
            return attachSignedAvatarToProfile(user.getPublicProfile(), user.avatarKey);
        }
        throw new ApiError(409, 'Avatar upload has already been consumed');
    }

    await confirmAvatarUpload({
        uploadId,
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_SELF,
        trainerId,
    });

    const claimed = await claimConfirmedAvatarUpload({
        uploadId,
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_SELF,
        trainerId,
    });

    const user = await User.findById(trainerId).select('+avatarKey');
    if (!user || user.role !== 'trainer') {
        await releaseClaimedAvatarUpload({
            uploadId: claimed.uploadId,
            claimedAt: claimed.consumedAt,
        });
        throw new ApiError(403, 'Only an active trainer can upload a profile avatar');
    }

    const previousKey = user.avatarKey || null;
    user.avatarKey = claimed.objectKey;
    try {
        await user.save();
    } catch (error) {
        await releaseClaimedAvatarUpload({
            uploadId: claimed.uploadId,
            claimedAt: claimed.consumedAt,
        });
        throw error;
    }

    await linkConsumedAvatarUpload({
        uploadId: claimed.uploadId,
        userId: user._id,
    }).catch((error) => {
        console.error('[avatar] could not link consumed coach avatar upload', {
            trainerId: String(trainerId),
            message: error?.message || 'unknown error',
        });
    });
    await deleteReplacedSelfAvatar({
        trainerId,
        previousKey,
        assignedKey: claimed.objectKey,
    });
    return attachSignedAvatarToProfile(user.getPublicProfile(), user.avatarKey);
};

export const clearTrainerSelfAvatar = async ({ trainerId }) => {
    const user = await User.findById(trainerId).select('+avatarKey');
    if (!user || user.role !== 'trainer') {
        throw new ApiError(403, 'Only an active trainer can upload a profile avatar');
    }
    const previousKey = user.avatarKey || null;
    if (!previousKey) {
        return attachSignedAvatarToProfile(user.getPublicProfile(), null);
    }
    user.avatarKey = null;
    await user.save();
    await deleteReplacedSelfAvatar({
        trainerId,
        previousKey,
        assignedKey: null,
    });
    return attachSignedAvatarToProfile(user.getPublicProfile(), null);
};

export const createTrainerAvatarUploadIntent = async ({
    trainerId,
    fileName,
    contentType,
    size,
}) => {
    if (!isValidObjectId(trainerId)) {
        throw new ApiError(400, 'Invalid trainer ID');
    }
    const trainer = await User.findById(trainerId).select('_id role isActive');
    if (!trainer) {
        throw new ApiError(404, 'Trainer not found');
    }
    if (trainer.role !== 'trainer') {
        throw new ApiError(403, 'Only trainers can create client avatar uploads');
    }

    return createIntentRecord({
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
        trainerId: trainer._id,
        invitationId: null,
        fileName,
        contentType,
        size,
    });
};

export const createProspectAvatarUploadIntent = async ({
    invitation,
    fileName,
    contentType,
    size,
}) => {
    if (!invitation?._id || !invitation?.trainerId) {
        throw new ApiError(404, 'Invitation not found');
    }

    return createIntentRecord({
        scope: AVATAR_UPLOAD_SCOPES.PROSPECT_REGISTRATION,
        trainerId: invitation.trainerId,
        invitationId: invitation._id,
        fileName,
        contentType,
        size,
    });
};

const assertUploadMatchesScope = (upload, { scope, trainerId, invitationId }) => {
    if (!upload) {
        throw new ApiError(404, 'Avatar upload intent not found');
    }
    if (upload.scope !== scope) {
        throw new ApiError(403, 'Avatar upload does not belong to this workflow');
    }
    if (
        scope === AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE ||
        scope === AVATAR_UPLOAD_SCOPES.TRAINER_SELF
    ) {
        if (String(upload.trainerId) !== String(trainerId)) {
            throw new ApiError(403, 'You do not have access to this avatar upload');
        }
    } else if (scope === AVATAR_UPLOAD_SCOPES.PROSPECT_REGISTRATION) {
        if (String(upload.invitationId) !== String(invitationId)) {
            throw new ApiError(403, 'Avatar upload does not belong to this invitation');
        }
    }
};

const inspectAvatarInStorage = async (upload) => {
    let head;
    try {
        head = await r2Storage.headObject({ key: upload.objectKey });
    } catch (error) {
        if (error?.statusCode === 404) {
            throw new ApiError(404, 'Uploaded avatar object was not found in storage');
        }
        throw error;
    }

    const actualType = normalizeMime(head.contentType);
    if (
        head.key !== upload.objectKey ||
        head.metadata?.['upload-attempt-id'] !== upload.uploadId ||
        actualType !== upload.expectedContentType ||
        !AVATAR_ALLOWED_CONTENT_TYPES[actualType]
    ) {
        throw new ApiError(422, 'Uploaded avatar metadata does not match the upload intent');
    }

    if (
        !Number.isSafeInteger(head.contentLength) ||
        head.contentLength < 1 ||
        head.contentLength > AVATAR_MAX_SIZE_BYTES ||
        head.contentLength !== upload.expectedSize
    ) {
        throw new ApiError(422, 'Uploaded avatar size does not match allowed policy');
    }

    const headerBytes = await r2Storage.getObjectBytes({
        key: upload.objectKey,
        start: 0,
        end: 15,
    });
    if (!matchesImageSignature(headerBytes, upload.expectedContentType)) {
        throw new ApiError(
            422,
            'Uploaded file content is not a valid JPEG or PNG image'
        );
    }

    return {
        contentType: actualType,
        size: head.contentLength,
        etag: head.etag ?? null,
    };
};

const markPendingUploadExpired = async (uploadId) => {
    await AvatarUpload.updateOne(
        { uploadId, status: 'pending' },
        { $set: { status: 'expired' } }
    );
};

export const confirmAvatarUpload = async ({
    uploadId,
    scope,
    trainerId = null,
    invitationId = null,
}) => {
    const upload = await AvatarUpload.findOne({ uploadId });
    assertUploadMatchesScope(upload, { scope, trainerId, invitationId });

    const now = new Date();

    if (upload.status === 'consumed') {
        throw new ApiError(409, 'Avatar upload has already been consumed');
    }
    if (upload.status === 'expired') {
        throw new ApiError(410, 'Avatar upload intent has expired');
    }
    if (upload.status === 'confirmed') {
        if (upload.consumeExpiresAt && upload.consumeExpiresAt.getTime() <= now.getTime()) {
            await AvatarUpload.updateOne(
                { _id: upload._id, status: 'confirmed' },
                { $set: { status: 'expired' } }
            );
            throw new ApiError(410, 'Avatar upload has expired');
        }
        const preview = await signAvatarReadUrl(upload.objectKey);
        return {
            uploadId: upload.uploadId,
            status: 'confirmed',
            contentType: upload.actualContentType ?? upload.expectedContentType,
            size: upload.actualSize ?? upload.expectedSize,
            confirmedAt: upload.confirmedAt,
            previewUrl: preview.avatarUrl,
            previewUrlExpiresAt: preview.avatarUrlExpiresAt,
        };
    }

    if (upload.expiresAt.getTime() <= now.getTime()) {
        await markPendingUploadExpired(upload.uploadId);
        throw new ApiError(410, 'Avatar upload intent has expired');
    }

    const inspected = await inspectAvatarInStorage(upload);
    const confirmedAt = new Date();
    const consumeExpiresAt = new Date(confirmedAt.getTime() + AVATAR_CONFIRMED_TTL_MS);

    const updated = await AvatarUpload.findOneAndUpdate(
        {
            _id: upload._id,
            status: 'pending',
            expiresAt: { $gt: confirmedAt },
        },
        {
            $set: {
                status: 'confirmed',
                confirmedAt,
                consumeExpiresAt,
                actualContentType: inspected.contentType,
                actualSize: inspected.size,
                actualEtag: inspected.etag,
            },
        },
        { returnDocument: 'after' }
    );

    if (!updated) {
        const fresh = await AvatarUpload.findOne({ uploadId });
        if (fresh?.status === 'consumed') {
            throw new ApiError(409, 'Avatar upload has already been consumed');
        }
        if (fresh?.status === 'confirmed') {
            const preview = await signAvatarReadUrl(fresh.objectKey);
            return {
                uploadId: fresh.uploadId,
                status: 'confirmed',
                contentType: fresh.actualContentType ?? fresh.expectedContentType,
                size: fresh.actualSize ?? fresh.expectedSize,
                confirmedAt: fresh.confirmedAt,
                previewUrl: preview.avatarUrl,
                previewUrlExpiresAt: preview.avatarUrlExpiresAt,
            };
        }
        throw new ApiError(410, 'Avatar upload intent has expired');
    }

    const preview = await signAvatarReadUrl(updated.objectKey);
    return {
        uploadId: updated.uploadId,
        status: 'confirmed',
        contentType: updated.actualContentType,
        size: updated.actualSize,
        confirmedAt: updated.confirmedAt,
        previewUrl: preview.avatarUrl,
        previewUrlExpiresAt: preview.avatarUrlExpiresAt,
    };
};

/**
 * Validate (without mutating) that an upload is eligible for consumption before
 * downstream side effects begin.
 */
export const assertAvatarUploadConsumable = async ({
    uploadId,
    scope,
    trainerId = null,
    invitationId = null,
}) => {
    const upload = await AvatarUpload.findOne({ uploadId });
    assertUploadMatchesScope(upload, { scope, trainerId, invitationId });

    const now = new Date();
    if (upload.status === 'consumed') {
        throw new ApiError(409, 'Avatar upload has already been consumed');
    }
    if (upload.status === 'expired') {
        throw new ApiError(410, 'Avatar upload intent has expired');
    }
    if (upload.status === 'pending') {
        if (upload.expiresAt.getTime() <= now.getTime()) {
            await markPendingUploadExpired(upload.uploadId);
            throw new ApiError(410, 'Avatar upload intent has expired');
        }
        throw new ApiError(409, 'Avatar upload must be confirmed before use');
    }
    if (upload.consumeExpiresAt && upload.consumeExpiresAt.getTime() <= now.getTime()) {
        await AvatarUpload.updateOne(
            { _id: upload._id, status: 'confirmed' },
            { $set: { status: 'expired' } }
        );
        throw new ApiError(410, 'Avatar upload has expired');
    }
    return upload;
};

/**
 * Atomically claim and consume a confirmed avatar upload so concurrent
 * requests can never attach the same upload twice.
 */
export const claimConfirmedAvatarUpload = async ({
    uploadId,
    scope,
    trainerId = null,
    invitationId = null,
}) => {
    const prechecked = await assertAvatarUploadConsumable({
        uploadId,
        scope,
        trainerId,
        invitationId,
    });

    const now = new Date();
    const claimed = await AvatarUpload.findOneAndUpdate(
        {
            _id: prechecked._id,
            scope,
            ...(scope === AVATAR_UPLOAD_SCOPES.PROSPECT_REGISTRATION
                ? { invitationId }
                : { trainerId }),
            status: 'confirmed',
            consumedAt: null,
            $or: [{ consumeExpiresAt: null }, { consumeExpiresAt: { $gt: now } }],
        },
        {
            $set: {
                status: 'consumed',
                consumedAt: now,
            },
        },
        { returnDocument: 'after' }
    );

    if (!claimed) {
        throw new ApiError(409, 'Avatar upload has already been consumed');
    }

    return claimed;
};

export const linkConsumedAvatarUpload = async ({
    uploadId,
    userId = null,
    registrationRequestId = null,
}) => {
    await AvatarUpload.updateOne(
        { uploadId, status: 'consumed' },
        {
            $set: {
                ...(userId ? { consumedByUserId: userId } : {}),
                ...(registrationRequestId
                    ? { consumedByRegistrationRequestId: registrationRequestId }
                    : {}),
            },
        }
    );
};

export const releaseClaimedAvatarUpload = async ({ uploadId, claimedAt }) => {
    if (!uploadId) return;
    await AvatarUpload.updateOne(
        {
            uploadId,
            status: 'consumed',
            ...(claimedAt ? { consumedAt: claimedAt } : {}),
        },
        {
            $set: {
                status: 'confirmed',
                consumedAt: null,
                consumedByUserId: null,
                consumedByRegistrationRequestId: null,
            },
        }
    );
};

export { signAvatarReadUrl };
