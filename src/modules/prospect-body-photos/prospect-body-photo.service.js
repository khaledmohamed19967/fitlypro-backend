import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    matchesJpegOrPngMagicBytes,
    normalizeMimeType,
    sanitizeImageFileName,
    signPrivateR2ImageUrl,
} from '../../utils/imageUpload.js';
import ClientFile from '../client-files/client-file.model.js';
import ClientFolder from '../client-files/client-folder.model.js';
import { activeFolderFilter } from '../client-files/client-deletion.helpers.js';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import ProspectBodyPhotoUpload from './prospect-body-photo-upload.model.js';
import {
    ALL_BODY_PHOTO_TYPES,
    BODY_PHOTO_ALLOWED_CONTENT_TYPES,
    BODY_PHOTO_CONFIRMED_TTL_MS,
    BODY_PHOTO_DISPLAY_NAMES,
    BODY_PHOTO_KEY_PREFIX,
    BODY_PHOTO_MAX_SIZE_BYTES,
    BODY_PHOTO_PROMOTION_CLAIM_TTL_MS,
    BODY_PHOTO_PROMOTION_WAIT_ATTEMPTS,
    BODY_PHOTO_PROMOTION_WAIT_MS,
    BODY_PHOTO_TYPES,
    PHOTOS_FOLDER_NAME,
    getBodyPhotoUploadUrlExpiresIn,
} from './prospect-body-photo.constants.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const buildBodyPhotoObjectKey = ({ invitationId, photoType, uploadId, contentType }) => {
    const ext = contentType === 'image/png' ? 'png' : 'jpg';
    return `${BODY_PHOTO_KEY_PREFIX}${invitationId}/${photoType}/${uploadId}.${ext}`;
};

const buildPromotedFileName = (photoType, contentType) => {
    const ext = contentType === 'image/png' ? 'png' : 'jpg';
    const label = BODY_PHOTO_DISPLAY_NAMES[photoType] ?? 'Photo';
    return `${label}.${ext}`;
};

const cleanupStagingObjectBestEffort = async (upload) => {
    if (
        !upload ||
        typeof upload.objectKey !== 'string' ||
        !upload.objectKey.startsWith(BODY_PHOTO_KEY_PREFIX)
    ) {
        return false;
    }
    const isPromotedCleanable =
        upload.status === 'promoted' && upload.promotedAt != null;
    const isUnpromotedCleanable =
        ['replaced', 'expired', 'rejected'].includes(upload.status) &&
        upload.promotedAt == null;
    if (!isPromotedCleanable && !isUnpromotedCleanable) {
        return false;
    }
    try {
        await r2Storage.deleteObject({ key: upload.objectKey });
    } catch {
        return false;
    }
    try {
        await ProspectBodyPhotoUpload.updateOne(
            { _id: upload._id, stagingCleanedAt: null },
            { $set: { stagingCleanedAt: new Date() } }
        );
        return true;
    } catch {
        return false;
    }
};

const cleanupStagingObjectsBestEffort = async (uploads) => {
    await Promise.all((uploads ?? []).map((item) => cleanupStagingObjectBestEffort(item)));
};

export const createBodyPhotoUploadIntent = async ({
    invitation,
    photoType,
    fileName,
    contentType,
    size,
}) => {
    if (!invitation?._id || !invitation?.trainerId) {
        throw new ApiError(404, 'Invitation not found');
    }
    const normalizedType = normalizeMimeType(contentType);
    if (!BODY_PHOTO_ALLOWED_CONTENT_TYPES[normalizedType]) {
        throw new ApiError(400, 'Only JPEG and PNG images are supported for body photos');
    }
    if (!BODY_PHOTO_TYPES.includes(photoType)) {
        throw new ApiError(400, 'photoType must be front, back, leftSide, or rightSide');
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > BODY_PHOTO_MAX_SIZE_BYTES) {
        throw new ApiError(
            400,
            `Body photo size must be between 1 and ${BODY_PHOTO_MAX_SIZE_BYTES} bytes`
        );
    }
    const safeOriginalName = sanitizeImageFileName(
        fileName,
        normalizedType,
        BODY_PHOTO_ALLOWED_CONTENT_TYPES
    );

    const uploadId = randomUUID();
    const objectKey = buildBodyPhotoObjectKey({
        invitationId: invitation._id,
        photoType,
        uploadId,
        contentType: normalizedType,
    });
    const issuedAt = new Date();
    const expiresIn = getBodyPhotoUploadUrlExpiresIn();
    const signed = await r2Storage.generatePresignedBodyPhotoPutUrl({
        key: objectKey,
        uploadId,
        contentType: normalizedType,
        expiresIn,
    });
    const expiresAt = new Date(signed.expiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= issuedAt) {
        throw new ApiError(502, 'Could not generate a valid body photo upload URL');
    }

    // Replacing an unconfirmed intent invalidates previous pending intents in the same slot.
    const priorPending = await ProspectBodyPhotoUpload.find({
        invitationId: invitation._id,
        photoType,
        status: 'pending',
    });
    if (priorPending.length > 0) {
        await ProspectBodyPhotoUpload.updateMany(
            {
                _id: { $in: priorPending.map((doc) => doc._id) },
                status: 'pending',
            },
            {
                $set: {
                    status: 'replaced',
                    replacedAt: issuedAt,
                    replacedByUploadId: uploadId,
                },
            }
        );
        const refreshedSuperseded = await ProspectBodyPhotoUpload.find({
            _id: { $in: priorPending.map((doc) => doc._id) },
            status: 'replaced',
        });
        await cleanupStagingObjectsBestEffort(refreshedSuperseded);
    }

    await ProspectBodyPhotoUpload.create({
        uploadId,
        trainerId: invitation.trainerId,
        invitationId: invitation._id,
        photoType,
        originalName: safeOriginalName,
        objectKey,
        expectedContentType: normalizedType,
        expectedSize: size,
        status: 'pending',
        issuedAt,
        expiresAt,
    });

    return {
        uploadId,
        photoType,
        uploadUrl: signed.url,
        method: 'PUT',
        requiredHeaders: signed.headers,
        contentType: normalizedType,
        maxSizeBytes: BODY_PHOTO_MAX_SIZE_BYTES,
        expiresIn: signed.expiresIn,
        expiresAt: signed.expiresAt,
    };
};

const inspectBodyPhotoInStorage = async (upload) => {
    let head;
    try {
        head = await r2Storage.headObject({ key: upload.objectKey });
    } catch (error) {
        if (error?.statusCode === 404) {
            throw new ApiError(404, 'Uploaded body photo object was not found in storage');
        }
        throw error;
    }

    const actualType = normalizeMimeType(head.contentType);
    if (
        head.key !== upload.objectKey ||
        head.metadata?.['upload-attempt-id'] !== upload.uploadId ||
        actualType !== upload.expectedContentType ||
        !BODY_PHOTO_ALLOWED_CONTENT_TYPES[actualType]
    ) {
        throw new ApiError(422, 'Uploaded body photo metadata does not match the upload intent');
    }

    if (
        !Number.isSafeInteger(head.contentLength) ||
        head.contentLength < 1 ||
        head.contentLength > BODY_PHOTO_MAX_SIZE_BYTES ||
        head.contentLength !== upload.expectedSize
    ) {
        throw new ApiError(422, 'Uploaded body photo size does not match allowed policy');
    }

    const headerBytes = await r2Storage.getObjectBytes({
        key: upload.objectKey,
        start: 0,
        end: 15,
    });
    if (!matchesJpegOrPngMagicBytes(headerBytes, upload.expectedContentType)) {
        throw new ApiError(422, 'Uploaded file content is not a valid JPEG or PNG image');
    }

    return {
        contentType: actualType,
        size: head.contentLength,
        etag: head.etag || `"verified-${upload.uploadId}"`,
    };
};

const formatConfirmedResponse = async (upload) => {
    const preview = await signPrivateR2ImageUrl({
        key: upload.objectKey,
        expectedPrefix: BODY_PHOTO_KEY_PREFIX,
    });
    return {
        uploadId: upload.uploadId,
        photoType: upload.photoType,
        status: 'confirmed',
        contentType: upload.actualContentType ?? upload.expectedContentType,
        size: upload.actualSize ?? upload.expectedSize,
        confirmedAt: upload.confirmedAt,
        previewUrl: preview.url,
        previewUrlExpiresAt: preview.expiresAt,
    };
};

const markBodyPhotoPendingExpired = async (uploadId) => {
    await ProspectBodyPhotoUpload.updateOne(
        { uploadId, status: 'pending' },
        { $set: { status: 'expired' } }
    );
};

export const confirmBodyPhotoUpload = async ({ invitation, uploadId }) => {
    const upload = await ProspectBodyPhotoUpload.findOne({ uploadId });
    if (!upload) {
        throw new ApiError(404, 'Body photo upload intent not found');
    }
    if (String(upload.invitationId) !== String(invitation._id)) {
        throw new ApiError(403, 'Body photo upload does not belong to this invitation');
    }

    const now = new Date();
    if (upload.status === 'replaced') {
        throw new ApiError(409, 'Body photo upload has been replaced by a newer upload');
    }
    if (upload.status === 'rejected') {
        throw new ApiError(409, 'Body photo upload is no longer valid');
    }
    if (['attached', 'promotion_in_progress', 'promoted', 'failed'].includes(upload.status)) {
        throw new ApiError(409, 'Body photo upload has already been submitted');
    }
    if (upload.status === 'expired') {
        throw new ApiError(410, 'Body photo upload intent has expired');
    }
    if (upload.status === 'confirmed') {
        if (upload.consumeExpiresAt && upload.consumeExpiresAt.getTime() <= now.getTime()) {
            await ProspectBodyPhotoUpload.updateOne(
                { _id: upload._id, status: 'confirmed' },
                { $set: { status: 'expired' } }
            );
            throw new ApiError(410, 'Body photo upload has expired');
        }
        return formatConfirmedResponse(upload);
    }

    if (upload.expiresAt.getTime() <= now.getTime()) {
        await markBodyPhotoPendingExpired(upload.uploadId);
        throw new ApiError(410, 'Body photo upload intent has expired');
    }

    const inspected = await inspectBodyPhotoInStorage(upload);

    // Supersede any older active photo in the same slot BEFORE confirming this one.
    const priorActive = await ProspectBodyPhotoUpload.find({
        invitationId: invitation._id,
        photoType: upload.photoType,
        _id: { $ne: upload._id },
        status: { $in: ['pending', 'confirmed'] },
    });
    if (priorActive.length > 0) {
        await ProspectBodyPhotoUpload.updateMany(
            {
                _id: { $in: priorActive.map((doc) => doc._id) },
                status: { $in: ['pending', 'confirmed'] },
            },
            {
                $set: {
                    status: 'replaced',
                    replacedAt: new Date(),
                    replacedByUploadId: upload.uploadId,
                },
            }
        );
        const refreshedPrior = await ProspectBodyPhotoUpload.find({
            _id: { $in: priorActive.map((doc) => doc._id) },
            status: 'replaced',
        });
        await cleanupStagingObjectsBestEffort(refreshedPrior);
    }

    const confirmedAt = new Date();
    const consumeExpiresAt = new Date(confirmedAt.getTime() + BODY_PHOTO_CONFIRMED_TTL_MS);

    let updated;
    try {
        updated = await ProspectBodyPhotoUpload.findOneAndUpdate(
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
    } catch (error) {
        if (error?.code === 11000) {
            throw new ApiError(409, 'Another body photo is already active for this slot; retry upload');
        }
        throw error;
    }

    if (!updated) {
        const fresh = await ProspectBodyPhotoUpload.findOne({ uploadId });
        if (fresh?.status === 'confirmed') {
            return formatConfirmedResponse(fresh);
        }
        if (fresh?.status === 'replaced') {
            throw new ApiError(409, 'Body photo upload has been replaced by a newer upload');
        }
        if (fresh && ['attached', 'promotion_in_progress', 'promoted'].includes(fresh.status)) {
            throw new ApiError(409, 'Body photo upload has already been submitted');
        }
        throw new ApiError(410, 'Body photo upload intent has expired');
    }

    return formatConfirmedResponse(updated);
};

const normalizeRequestedPhotoSlots = (bodyPhotoUploadIds) => {
    if (!bodyPhotoUploadIds || typeof bodyPhotoUploadIds !== 'object') {
        return [];
    }
    const entries = [];
    for (const photoType of BODY_PHOTO_TYPES) {
        const uploadId = bodyPhotoUploadIds[photoType];
        if (uploadId != null && uploadId !== '') {
            entries.push({ photoType, uploadId: String(uploadId).trim() });
        }
    }
    return entries;
};

const assertUploadEligibleForSlot = async ({ upload, invitationId, photoType, now }) => {
    if (!upload) {
        throw new ApiError(404, 'Body photo upload not found');
    }
    if (String(upload.invitationId) !== String(invitationId)) {
        throw new ApiError(403, 'Body photo upload does not belong to this invitation');
    }
    if (upload.photoType !== photoType) {
        throw new ApiError(409, `Body photo upload belongs to slot "${upload.photoType}", not "${photoType}"`);
    }
    if (upload.status === 'replaced') {
        throw new ApiError(409, 'Body photo upload has been replaced by a newer upload');
    }
    if (upload.status === 'rejected') {
        throw new ApiError(409, 'Body photo upload is no longer valid');
    }
    if (['attached', 'promotion_in_progress', 'promoted', 'failed'].includes(upload.status)) {
        throw new ApiError(409, 'Body photo upload has already been used');
    }
    if (upload.status === 'expired') {
        throw new ApiError(410, 'Body photo upload intent has expired');
    }
    if (upload.status === 'pending') {
        if (upload.expiresAt.getTime() <= now.getTime()) {
            await markBodyPhotoPendingExpired(upload.uploadId);
            throw new ApiError(410, 'Body photo upload intent has expired');
        }
        throw new ApiError(409, 'Body photo upload must be confirmed before registration');
    }
    if (upload.consumeExpiresAt && upload.consumeExpiresAt.getTime() <= now.getTime()) {
        await ProspectBodyPhotoUpload.updateOne(
            { _id: upload._id, status: 'confirmed' },
            { $set: { status: 'expired' } }
        );
        throw new ApiError(410, 'Body photo upload has expired');
    }
};

export const assertBodyPhotosConsumableForInvitation = async ({
    invitationId,
    bodyPhotoUploadIds,
}) => {
    const entries = normalizeRequestedPhotoSlots(bodyPhotoUploadIds);
    if (entries.length === 0) return [];

    const now = new Date();
    const docs = await ProspectBodyPhotoUpload.find({
        uploadId: { $in: entries.map((entry) => entry.uploadId) },
    });
    const byId = new Map(docs.map((doc) => [doc.uploadId, doc]));

    for (const { photoType, uploadId } of entries) {
        await assertUploadEligibleForSlot({
            upload: byId.get(uploadId),
            invitationId,
            photoType,
            now,
        });
    }
    return entries;
};

export const releaseClaimedBodyPhotos = async (claimedUploads) => {
    if (!Array.isArray(claimedUploads) || claimedUploads.length === 0) return;
    await Promise.all(
        claimedUploads.map((item) =>
            ProspectBodyPhotoUpload.updateOne(
                {
                    _id: item._id,
                    status: 'attached',
                    ...(item.attachedAt ? { attachedAt: item.attachedAt } : {}),
                },
                {
                    $set: {
                        status: 'confirmed',
                        attachedAt: null,
                        registrationRequestId: null,
                    },
                }
            )
        )
    );
};

export const claimBodyPhotosForRegistration = async ({
    invitationId,
    bodyPhotoUploadIds,
}) => {
    const entries = await assertBodyPhotosConsumableForInvitation({
        invitationId,
        bodyPhotoUploadIds,
    });
    if (entries.length === 0) return [];

    const now = new Date();
    const claimed = [];
    try {
        for (const { photoType, uploadId } of entries) {
            const doc = await ProspectBodyPhotoUpload.findOneAndUpdate(
                {
                    uploadId,
                    invitationId,
                    photoType,
                    status: 'confirmed',
                    $or: [{ consumeExpiresAt: null }, { consumeExpiresAt: { $gt: now } }],
                },
                {
                    $set: {
                        status: 'attached',
                        attachedAt: now,
                    },
                },
                { returnDocument: 'after' }
            );
            if (!doc) {
                throw new ApiError(409, 'Body photo upload is no longer available for registration');
            }
            claimed.push(doc);
        }
        return claimed;
    } catch (error) {
        await releaseClaimedBodyPhotos(claimed).catch(() => {});
        throw error;
    }
};

export const buildRegistrationBodyPhotosSnapshot = (claimedUploads) => {
    const snapshot = {
        front: null,
        back: null,
        leftSide: null,
        rightSide: null,
    };
    for (const doc of claimedUploads ?? []) {
        snapshot[doc.photoType] = {
            uploadId: doc.uploadId,
            photoType: doc.photoType,
            objectKey: doc.objectKey,
            contentType: doc.actualContentType ?? doc.expectedContentType,
            size: doc.actualSize ?? doc.expectedSize,
            originalName: doc.originalName,
            promotedFileId: null,
            promotionStatus: 'pending',
        };
    }
    return snapshot;
};

export const linkClaimedBodyPhotosToRequest = async ({
    claimedUploads,
    registrationRequestId,
}) => {
    if (!Array.isArray(claimedUploads) || claimedUploads.length === 0) return;
    await ProspectBodyPhotoUpload.updateMany(
        {
            _id: { $in: claimedUploads.map((item) => item._id) },
            status: 'attached',
        },
        {
            $set: {
                registrationRequestId,
            },
        }
    );
};

const promotionRetryError = (clientId, detail = 'Body photo promotion failed') =>
    new ApiError(
        503,
        'Client was approved, but body photos could not be promoted to Client Files. Retry approval to finish setup.',
        [
            {
                field: 'bodyPhotos',
                message: detail,
                code: 'BODY_PHOTO_PROMOTION_RETRYABLE',
                clientId: clientId ? String(clientId) : undefined,
            },
        ]
    );

const buildPromotionClaimFilter = (requestId, now) => {
    const staleThreshold = new Date(now.getTime() - BODY_PHOTO_PROMOTION_CLAIM_TTL_MS);
    return {
        _id: requestId,
        $or: [
            { bodyPhotoPromotionClaimedAt: null },
            { bodyPhotoPromotionClaimedAt: { $exists: false } },
            { bodyPhotoPromotionClaimedAt: { $lte: staleThreshold } },
        ],
    };
};

const acquirePromotionLock = async (requestId, clientId) => {
    for (let attempt = 0; attempt <= BODY_PHOTO_PROMOTION_WAIT_ATTEMPTS; attempt += 1) {
        const now = new Date();
        const claimed = await ClientRegistrationRequest.findOneAndUpdate(
            buildPromotionClaimFilter(requestId, now),
            { $set: { bodyPhotoPromotionClaimedAt: now } },
            { returnDocument: 'after' }
        );
        if (claimed) return now;

        if (attempt < BODY_PHOTO_PROMOTION_WAIT_ATTEMPTS) {
            await sleep(BODY_PHOTO_PROMOTION_WAIT_MS);
        }
    }
    throw promotionRetryError(clientId, 'Concurrent body photo promotion is in progress; retry');
};

const releasePromotionLock = async (requestId, claimedAt) => {
    if (!requestId || !claimedAt) return;
    await ClientRegistrationRequest.updateOne(
        { _id: requestId, bodyPhotoPromotionClaimedAt: claimedAt },
        { $set: { bodyPhotoPromotionClaimedAt: null } }
    ).catch(() => {});
};

const ensurePhotosFolderForClient = async ({ request, trainerId, clientId }) => {
    if (request.photosFolderId) {
        const linked = await ClientFolder.findOne({
            _id: request.photosFolderId,
            trainer: trainerId,
            client: clientId,
            ...activeFolderFilter(),
        });
        if (linked) return linked;
    }

    const existing = await ClientFolder.findOne({
        trainer: trainerId,
        client: clientId,
        parent: null,
        name: PHOTOS_FOLDER_NAME,
        ...activeFolderFilter(),
    }).sort({ createdAt: 1, _id: 1 });
    if (existing) {
        await ClientRegistrationRequest.updateOne(
            { _id: request._id },
            { $set: { photosFolderId: existing._id } }
        );
        return existing;
    }

    const created = await ClientFolder.create({
        trainer: trainerId,
        client: clientId,
        parent: null,
        name: PHOTOS_FOLDER_NAME,
    });
    await ClientRegistrationRequest.updateOne(
        { _id: request._id },
        { $set: { photosFolderId: created._id } }
    );
    return created;
};

const destinationMatchesBodyPhoto = (actual, photo) =>
    Boolean(
        actual &&
            actual.key === photo.destinationKey &&
            actual.metadata?.['object-type'] !== 'deletion-tombstone' &&
            actual.metadata?.['promotion-operation-id'] === photo.promotionId &&
            actual.metadata?.['file-id'] === String(photo.targetFileId) &&
            normalizeMimeType(actual.contentType) === photo.expectedContentType &&
            actual.contentLength === (photo.actualSize ?? photo.expectedSize)
    );

const promoteSingleBodyPhoto = async ({
    photo,
    trainerId,
    clientId,
    photosFolder,
    registrationRequestId,
}) => {
    if (photo.status === 'rejected') {
        throw new ApiError(409, 'Rejected body photo cannot be promoted');
    }

    // Already promoted and File record verified -> idempotent skip
    if (photo.status === 'promoted' && photo.targetFileId) {
        const existingFile = await ClientFile.findOne({
            _id: photo.targetFileId,
            trainer: trainerId,
            client: clientId,
            status: 'uploaded',
        }).select('_id storageKey');
        if (existingFile && existingFile.storageKey === photo.destinationKey) {
            await ClientRegistrationRequest.updateOne(
                { _id: registrationRequestId },
                {
                    $set: {
                        [`bodyPhotos.${photo.photoType}.promotedFileId`]: existingFile._id,
                        [`bodyPhotos.${photo.photoType}.promotionStatus`]: 'promoted',
                    },
                }
            );
            return {
                photoType: photo.photoType,
                fileId: String(existingFile._id),
                folderId: String(photosFolder._id),
                status: 'promoted',
            };
        }
    }

    // Step 1: Durably allocate deterministic IDs and key BEFORE touching R2.
    if (!photo.targetFileId) {
        photo.targetFileId = new mongoose.Types.ObjectId();
    }
    if (!photo.promotionId) {
        photo.promotionId = randomUUID();
    }
    if (!photo.destinationKey) {
        photo.destinationKey = `client-files/${trainerId}/${clientId}/${photo.targetFileId}/${photo.promotionId}`;
    }
    photo.clientId = clientId;
    photo.photosFolderId = photosFolder._id;
    photo.status = 'promotion_in_progress';
    photo.failureCategory = null;
    await photo.save();

    await ClientRegistrationRequest.updateOne(
        { _id: registrationRequestId },
        { $set: { [`bodyPhotos.${photo.photoType}.promotionStatus`]: 'in_progress' } }
    );

    try {
        // Step 2: Reconcile or perform conditional R2 copy.
        let head = null;
        try {
            head = await r2Storage.headObject({ key: photo.destinationKey });
        } catch (error) {
            if (error?.statusCode !== 404) {
                throw error;
            }
        }

        if (!head) {
            const sourceEtag = photo.actualEtag || `"verified-${photo.uploadId}"`;
            try {
                await r2Storage.copyBodyPhotoForPromotion({
                    sourceKey: photo.objectKey,
                    destinationKey: photo.destinationKey,
                    sourceEtag,
                    uploadId: photo.uploadId,
                    promotionOperationId: photo.promotionId,
                    trainerId: String(trainerId),
                    clientId: String(clientId),
                    fileId: String(photo.targetFileId),
                    photoType: photo.photoType,
                    contentType: photo.expectedContentType,
                });
            } catch (copyErr) {
                if (copyErr?.r2Outcome !== 'precondition_failed') {
                    throw copyErr;
                }
            }
            head = await r2Storage.headObject({ key: photo.destinationKey });
        }

        if (!destinationMatchesBodyPhoto(head, photo)) {
            throw new ApiError(409, 'Promoted R2 body photo verification failed');
        }

        // Step 3: Persist normal ClientFile inside Photos folder idempotently.
        let file = await ClientFile.findOne({
            _id: photo.targetFileId,
            trainer: trainerId,
            client: clientId,
        });
        if (!file) {
            try {
                file = await ClientFile.create({
                    _id: photo.targetFileId,
                    trainer: trainerId,
                    client: clientId,
                    folder: photosFolder._id,
                    name: buildPromotedFileName(photo.photoType, photo.expectedContentType),
                    originalName: photo.originalName,
                    storageKey: photo.destinationKey,
                    mimeType: photo.expectedContentType,
                    size: photo.actualSize ?? photo.expectedSize,
                    category: 'image',
                    status: 'uploaded',
                    photoType: photo.photoType,
                });
            } catch (createErr) {
                if (createErr?.code === 11000) {
                    file = await ClientFile.findOne({
                        _id: photo.targetFileId,
                        trainer: trainerId,
                        client: clientId,
                    });
                }
                if (!file) {
                    throw createErr;
                }
            }
        } else if (file.status !== 'uploaded' || file.storageKey !== photo.destinationKey) {
            file.folder = photosFolder._id;
            file.storageKey = photo.destinationKey;
            file.status = 'uploaded';
            file.photoType = photo.photoType;
            await file.save();
        }

        // Step 4: Mark durable promotion completion in DB BEFORE cleaning staged object.
        photo.status = 'promoted';
        photo.promotedAt = new Date();
        photo.failureCategory = null;
        await photo.save();

        await ClientRegistrationRequest.updateOne(
            { _id: registrationRequestId },
            {
                $set: {
                    [`bodyPhotos.${photo.photoType}.promotedFileId`]: file._id,
                    [`bodyPhotos.${photo.photoType}.promotionStatus`]: 'promoted',
                },
            }
        );

        // Step 5: Best-effort delete original staged object only after permanent record & R2 object exist.
        await cleanupStagingObjectBestEffort(photo);

        return {
            photoType: photo.photoType,
            fileId: String(file._id),
            folderId: String(photosFolder._id),
            status: 'promoted',
        };
    } catch (error) {
        photo.status = 'failed';
        photo.failureCategory =
            error instanceof ApiError
                ? `PROMOTION_FAILED_${error.statusCode}`
                : 'PROMOTION_FAILED';
        await photo.save().catch(() => {});

        await ClientRegistrationRequest.updateOne(
            { _id: registrationRequestId },
            { $set: { [`bodyPhotos.${photo.photoType}.promotionStatus`]: 'failed' } }
        ).catch(() => {});

        throw promotionRetryError(
            clientId,
            error?.message || `Failed to promote ${photo.photoType} body photo`
        );
    }
};

/**
 * Promote all attached body photos for an approved registration request into
 * Client Files -> Photos. Idempotent and safe under concurrent retries.
 */
export const promoteRegistrationBodyPhotosToClientFiles = async ({
    request,
    user,
}) => {
    const photos = await ProspectBodyPhotoUpload.find({
        registrationRequestId: request._id,
        status: { $in: ['attached', 'promotion_in_progress', 'promoted', 'failed'] },
    });

    if (photos.length === 0) {
        return {
            photosFolderId: request.photosFolderId ? String(request.photosFolderId) : null,
            promotedCount: 0,
            files: [],
        };
    }

    const sorted = [...photos].sort(
        (a, b) =>
            ALL_BODY_PHOTO_TYPES.indexOf(a.photoType) - ALL_BODY_PHOTO_TYPES.indexOf(b.photoType)
    );

    // Fast path when every attached photo is already promoted and backed by ClientFile
    if (sorted.every((photo) => photo.status === 'promoted' && photo.targetFileId)) {
        const existingFiles = await ClientFile.find({
            _id: { $in: sorted.map((photo) => photo.targetFileId) },
            trainer: request.trainerId,
            client: user._id,
            status: 'uploaded',
        }).select('_id folder photoType storageKey');
        const byId = new Map(existingFiles.map((file) => [String(file._id), file]));
        const allValid = sorted.every((photo) => {
            const file = byId.get(String(photo.targetFileId));
            return file && file.storageKey === photo.destinationKey;
        });
        if (allValid) {
            return {
                photosFolderId: request.photosFolderId
                    ? String(request.photosFolderId)
                    : String(existingFiles[0]?.folder ?? ''),
                promotedCount: sorted.length,
                files: sorted.map((photo) => ({
                    photoType: photo.photoType,
                    fileId: String(photo.targetFileId),
                    folderId: String(byId.get(String(photo.targetFileId))?.folder ?? request.photosFolderId),
                    status: 'promoted',
                })),
            };
        }
    }

    const lockClaimedAt = await acquirePromotionLock(request._id, user._id);
    try {
        const freshRequest =
            (await ClientRegistrationRequest.findById(request._id)) || request;
        const photosFolder = await ensurePhotosFolderForClient({
            request: freshRequest,
            trainerId: request.trainerId,
            clientId: user._id,
        });

        const promotedFiles = [];
        for (const photo of sorted) {
            const res = await promoteSingleBodyPhoto({
                photo,
                trainerId: request.trainerId,
                clientId: user._id,
                photosFolder,
                registrationRequestId: request._id,
            });
            promotedFiles.push(res);
        }

        return {
            photosFolderId: String(photosFolder._id),
            promotedCount: promotedFiles.length,
            files: promotedFiles,
        };
    } finally {
        await releasePromotionLock(request._id, lockClaimedAt);
    }
};

/**
 * Mark attached body photos as rejected and safely clean up staged R2 objects.
 */
export const rejectAndCleanupRegistrationBodyPhotos = async (registrationRequestId) => {
    const now = new Date();
    const attached = await ProspectBodyPhotoUpload.find({
        registrationRequestId,
        status: { $in: ['attached', 'failed'] },
        promotedAt: null,
    });
    if (attached.length === 0) return { rejectedCount: 0, cleanedCount: 0 };

    await ProspectBodyPhotoUpload.updateMany(
        {
            _id: { $in: attached.map((item) => item._id) },
            status: { $in: ['attached', 'failed'] },
            promotedAt: null,
        },
        {
            $set: {
                status: 'rejected',
                rejectedAt: now,
            },
        }
    );

    const updated = await ProspectBodyPhotoUpload.find({
        _id: { $in: attached.map((item) => item._id) },
        status: 'rejected',
        promotedAt: null,
    });
    const cleanResults = await Promise.all(
        updated.map((item) => cleanupStagingObjectBestEffort(item))
    );
    return {
        rejectedCount: updated.length,
        cleanedCount: cleanResults.filter(Boolean).length,
    };
};

/**
 * Invalidate and clean up unattached body photos when an invitation is revoked/reissued.
 */
export const cleanupRevokedInvitationBodyPhotos = async (invitationId) => {
    const now = new Date();
    const unattached = await ProspectBodyPhotoUpload.find({
        invitationId,
        status: { $in: ['pending', 'confirmed'] },
        promotedAt: null,
    });
    if (unattached.length === 0) return { rejectedCount: 0, cleanedCount: 0 };

    await ProspectBodyPhotoUpload.updateMany(
        {
            _id: { $in: unattached.map((item) => item._id) },
            status: { $in: ['pending', 'confirmed'] },
            promotedAt: null,
        },
        {
            $set: {
                status: 'rejected',
                rejectedAt: now,
            },
        }
    );

    const updated = await ProspectBodyPhotoUpload.find({
        _id: { $in: unattached.map((item) => item._id) },
        status: 'rejected',
        promotedAt: null,
    });
    const cleanResults = await Promise.all(
        updated.map((item) => cleanupStagingObjectBestEffort(item))
    );
    return {
        rejectedCount: updated.length,
        cleanedCount: cleanResults.filter(Boolean).length,
    };
};

/**
 * Bounded sweep helper for expired / replaced / rejected staged body photos.
 * Never deletes promoted photos or active uploads.
 */
export const cleanupAbandonedBodyPhotoUploads = async ({ limit = 100 } = {}) => {
    const now = new Date();
    await ProspectBodyPhotoUpload.updateMany(
        { status: 'pending', expiresAt: { $lte: now }, promotedAt: null },
        { $set: { status: 'expired' } }
    );
    await ProspectBodyPhotoUpload.updateMany(
        {
            status: 'confirmed',
            consumeExpiresAt: { $ne: null, $lte: now },
            promotedAt: null,
        },
        { $set: { status: 'expired' } }
    );

    const candidates = await ProspectBodyPhotoUpload.find({
        status: { $in: ['expired', 'replaced', 'rejected'] },
        promotedAt: null,
        stagingCleanedAt: null,
    })
        .sort({ updatedAt: 1 })
        .limit(limit);

    const results = await Promise.all(
        candidates.map((item) => cleanupStagingObjectBestEffort(item))
    );
    return {
        scanned: candidates.length,
        cleaned: results.filter(Boolean).length,
    };
};

/**
 * Build public sanitized `bodyPhotos` object for registration request details.
 */
export const formatRegistrationRequestBodyPhotos = async (requestDoc) => {
    const raw = requestDoc?.bodyPhotos;
    if (!raw) {
        return { front: null, back: null, leftSide: null, rightSide: null };
    }

    const slotsToFormat = raw?.side?.uploadId ? ALL_BODY_PHOTO_TYPES : BODY_PHOTO_TYPES;
    const result = {
        front: null,
        back: null,
        leftSide: null,
        rightSide: null,
        ...(raw?.side?.uploadId ? { side: null } : {}),
    };
    const promotedFileIds = slotsToFormat
        .map((slot) => raw?.[slot]?.promotedFileId)
        .filter(Boolean);
    const promotedFiles =
        promotedFileIds.length > 0
            ? await ClientFile.find({
                  _id: { $in: promotedFileIds },
                  trainer: requestDoc.trainerId,
              })
                  .select('_id storageKey status')
                  .lean()
            : [];
    const promotedById = new Map(promotedFiles.map((file) => [String(file._id), file]));

    await Promise.all(
        slotsToFormat.map(async (slot) => {
            const item = raw?.[slot];
            if (!item || !item.uploadId) return;

            let previewUrl = null;
            let previewUrlExpiresAt = null;
            if (requestDoc.approvalStatus !== 'rejected') {
                const promotedFile = item.promotedFileId
                    ? promotedById.get(String(item.promotedFileId))
                    : null;
                if (promotedFile?.status === 'uploaded' && promotedFile.storageKey) {
                    const signed = await signPrivateR2ImageUrl({
                        key: promotedFile.storageKey,
                        expectedPrefix: 'client-files/',
                    });
                    previewUrl = signed.url;
                    previewUrlExpiresAt = signed.expiresAt;
                } else if (item.objectKey) {
                    const signed = await signPrivateR2ImageUrl({
                        key: item.objectKey,
                        expectedPrefix: BODY_PHOTO_KEY_PREFIX,
                    });
                    previewUrl = signed.url;
                    previewUrlExpiresAt = signed.expiresAt;
                }
            }

            result[slot] = {
                uploadId: item.uploadId,
                photoType: item.photoType,
                contentType: item.contentType,
                size: item.size,
                originalName: item.originalName,
                promotedFileId: item.promotedFileId ? String(item.promotedFileId) : null,
                promotionStatus: item.promotionStatus ?? 'pending',
                previewUrl,
                previewUrlExpiresAt,
            };
        })
    );

    return result;
};
