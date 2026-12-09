import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { loadClientForCoachMutation } from '../clients/client.access.js';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import { CLIENT_FILE_EXTENSIONS_BY_MIME, CLIENT_FILE_MIME_TYPES } from './client-files.constants.js';
import {
    assertClientFilesTransactionSupport,
    runClientFilesTransaction,
    touchClientFolderForMutation,
} from './client-folder.service.js';
import { hasActiveFileDeletion } from './client-deletion.helpers.js';
import { toPublicClientFile } from './client-file.presenter.js';

const activeFolderFilter = {
    $or: [{ deletionStatus: 'active' }, { deletionStatus: { $exists: false } }],
};

const sanitizeFileName = (input, mimeType) => {
    if (typeof input !== 'string') throw new ApiError(400, 'Invalid file name');
    let name = input.normalize('NFC').replace(/[\\/]+/g, '/').split('/').pop();
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!name || name.length > 255 || name === '.' || name === '..') {
        throw new ApiError(400, 'Invalid file name');
    }
    const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    if (!CLIENT_FILE_EXTENSIONS_BY_MIME[mimeType]?.includes(extension)) {
        throw new ApiError(400, 'File extension does not match its MIME type');
    }
    return name;
};

const safeFile = (file) => toPublicClientFile(file);

const assertFolderOwnedAndActive = async ({ folderId, trainerId, clientId, session }) => {
    if (folderId == null) return null;
    if (!mongoose.isValidObjectId(folderId) || new mongoose.Types.ObjectId(folderId).toString() !== String(folderId)) {
        throw new ApiError(400, 'Invalid folder ID');
    }
    let query = ClientFolder.findOne({ _id: folderId, trainer: trainerId, client: clientId });
    if (session) query = query.session(session);
    const folder = await query;
    if (!folder) throw new ApiError(404, 'Folder not found');
    if (folder.deletionStatus === 'deleting') {
        throw new ApiError(409, 'Folder is being deleted; retry after deletion completes');
    }
    return folder;
};

const UNRESOLVED_PROMOTION_STATES = Object.freeze([
    'allocated',
    'copying',
    'outcome_unknown',
    'verified',
]);

const assertPendingNameAvailable = async ({ trainerId, clientId, folderId, name, session }) => {
    const now = new Date();
    let query = ClientFile.findOne({ trainer: trainerId, client: clientId, folder: folderId, name, status: 'pending' });
    if (session) query = query.session(session);
    const existing = await query;
    if (!existing) return;
    if (!existing.uploadExpiresAt || existing.uploadExpiresAt.getTime() > now.getTime()) {
        throw new ApiError(409, 'A pending upload with this file name already exists');
    }

    if (await hasActiveFileDeletion({ trainerId, clientId, fileId: existing._id, session })) {
        throw new ApiError(409, 'A pending upload with this file name is currently being deleted');
    }

    const crossScopePromotion = await PromotionOperation.exists({
        file: existing._id,
        $or: [{ trainer: { $ne: trainerId } }, { client: { $ne: clientId } }],
    }).session(session);
    if (crossScopePromotion) {
        throw new ApiError(409, 'Existing upload promotion state is inconsistent');
    }

    const unresolvedPromotion = await PromotionOperation.exists({
        file: existing._id,
        trainer: trainerId,
        client: clientId,
        $or: [
            { active: true },
            { state: { $in: UNRESOLVED_PROMOTION_STATES } },
        ],
    }).session(session);
    if (unresolvedPromotion) {
        throw new ApiError(409, 'An existing upload promotion is in progress or unresolved');
    }

    const crossScopeAttempt = await UploadAttempt.exists({
        file: existing._id,
        $or: [{ trainer: { $ne: trainerId } }, { client: { $ne: clientId } }],
    }).session(session);
    if (crossScopeAttempt) {
        throw new ApiError(409, 'Existing upload attempt ownership is inconsistent');
    }

    const blockingAttempt = await UploadAttempt.exists({
        file: existing._id,
        trainer: trainerId,
        client: clientId,
        $or: [
            { deletionOperationId: { $ne: null } },
            { claimUntil: { $gt: now } },
            { state: { $in: ['object_verified', 'promotion_pending'] } },
            {
                state: 'outcome_unknown',
                failureCategory: { $ne: 'STAGING_MISSING_AFTER_EXPIRY' },
            },
        ],
    }).session(session);
    if (blockingAttempt) {
        throw new ApiError(409, 'A pending upload with this file name still has an active or ambiguous operation');
    }

    const result = await ClientFile.updateOne(
        { _id: existing._id, status: 'pending', uploadExpiresAt: { $lte: now } },
        { $set: { status: 'failed' } },
        { session }
    );
    if (result.modifiedCount !== 1) throw new ApiError(409, 'A pending upload with this file name already exists');
};

const createUploadIntent = async ({ trainerId, clientId, folderId = null, fileName, mimeType, size }) => {
    await loadClientForCoachMutation(clientId, trainerId);
    if (!Number.isSafeInteger(size) || size < 1 || size > config.clientFiles.maxUploadSizeBytes) {
        throw new ApiError(400, `File size must be between 1 and ${config.clientFiles.maxUploadSizeBytes} bytes`);
    }
    const category = CLIENT_FILE_MIME_TYPES[mimeType];
    if (!category) throw new ApiError(400, 'File type is not supported');
    const safeName = sanitizeFileName(fileName, mimeType);
    await assertFolderOwnedAndActive({ folderId, trainerId, clientId });
    const fileId = new mongoose.Types.ObjectId();
    const uploadAttemptId = randomUUID();
    const stagingKey = `client-file-staging/${trainerId}/${clientId}/${uploadAttemptId}`;
    const issuedAt = new Date();
    // Signing is local SDK work, but it must happen outside MongoDB transactions.
    // If the transaction later fails, the URL is never returned and expires unused.
    const signed = await r2Storage.generatePresignedStagingPutUrl({
        trainerId: String(trainerId),
        clientId: String(clientId),
        uploadAttemptId,
        contentType: mimeType,
        expiresIn: config.clientFiles.uploadUrlExpiresIn,
    });
    const expiresAt = new Date(signed.expiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= issuedAt) {
        throw new ApiError(502, 'Could not create a valid staging upload URL');
    }
    assertClientFilesTransactionSupport();
    let fileResult;
    try {
        await runClientFilesTransaction(async (session) => {
            await loadClientForCoachMutation(clientId, trainerId, { session });
            const folder = await assertFolderOwnedAndActive({ folderId, trainerId, clientId, session });
            if (folder) {
                await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
            }
            await assertPendingNameAvailable({ trainerId, clientId, folderId: folder?._id ?? null, name: safeName, session });
            const [file] = await ClientFile.create([{
                _id: fileId,
                trainer: trainerId,
                client: clientId,
                folder: folder?._id ?? null,
                name: safeName,
                originalName: safeName,
                storageKey: null,
                mimeType,
                size,
                category,
                status: 'pending',
                uploadExpiresAt: expiresAt,
            }], { session });
            await UploadAttempt.create([{
                uploadAttemptId,
                trainer: trainerId,
                client: clientId,
                file: file._id,
                folder: folder?._id ?? null,
                stagingKey,
                expectedMimeType: mimeType,
                expectedSize: size,
                signedMetadata: { uploadAttemptId },
                state: 'issued',
                issuedAt,
                expiresAt,
            }], { session });
            fileResult = file;
        }, 'Could not create an upload intent; reload and retry');
    } catch (error) {
        if (error?.code === 11000) throw new ApiError(409, 'A pending upload with this file name already exists');
        throw error;
    }
    return {
        file: safeFile(fileResult),
        uploadUrl: signed.url,
        requiredHeaders: signed.headers,
        expiresIn: signed.expiresIn,
        expiresAt: signed.expiresAt,
    };
};

const idString = (value) => String(value?._id ?? value);
const expectedStagingKey = (attempt) =>
    `client-file-staging/${idString(attempt.trainer)}/${idString(attempt.client)}/${attempt.uploadAttemptId}`;
const promotionMetadata = (attempt, operation) => ({
    objectType: 'promoted-file',
    uploadAttemptId: attempt.uploadAttemptId,
    promotionOperationId: operation.promotionOperationId,
    fileId: idString(attempt.file),
});
const metadataMatches = (actual, expected) =>
    actual?.metadata?.['object-type'] === expected.objectType &&
    actual?.metadata?.['upload-attempt-id'] === expected.uploadAttemptId &&
    actual?.metadata?.['promotion-operation-id'] === expected.promotionOperationId &&
    actual?.metadata?.['file-id'] === expected.fileId;
const isDeletionTombstoneObject = (actual) =>
    actual?.metadata?.['object-type'] === 'deletion-tombstone';

const destinationMatches = (actual, operation) =>
    !isDeletionTombstoneObject(actual) &&
    actual?.key === operation.destinationKey &&
    actual.contentType === operation.expectedContentType &&
    actual.contentLength === operation.expectedContentLength &&
    metadataMatches(actual, operation.expectedMetadata);

const assertPromotionNotDeletionFenced = (operation) => {
    if (operation.state === 'destination_fenced') {
        throw new ApiError(409, 'Promotion destination was fenced by deletion');
    }
    if (!operation.active && operation.state !== 'verified') {
        throw new ApiError(409, 'Promotion operation is no longer active');
    }
};

const markAttemptUnknown = async ({ attemptId, trainerId, clientId, fileId, category }) => {
    try {
        await runClientFilesTransaction(async (session) => {
            const attempt = await UploadAttempt.findOne({
                _id: attemptId, trainer: trainerId, client: clientId, file: fileId,
            }).session(session);
            if (!attempt || ['promoted', 'failed', 'expired', 'source_mismatch'].includes(attempt.state)) return;
            if (attempt.state !== 'outcome_unknown') attempt.transitionTo('outcome_unknown');
            attempt.failureCategory = category;
            attempt.recoveryCount += 1;
            attempt.lastReconciledAt = new Date();
            attempt.claimToken = null;
            attempt.claimUntil = null;
            await attempt.save({ session });
        }, 'Could not save upload recovery state');
    } catch { /* The durable prior state remains conservative and recoverable. */ }
};

const verifyStage = async (attempt) => {
    if (attempt.stagingKey !== expectedStagingKey(attempt) || !attempt.stagingKey.startsWith('client-file-staging/')) {
        throw new ApiError(409, 'Upload attempt has an invalid staging scope');
    }
    const actual = await r2Storage.headObject({ key: attempt.stagingKey });
    if (actual.key !== attempt.stagingKey ||
        actual.metadata?.['upload-attempt-id'] !== attempt.uploadAttemptId ||
        actual.contentType !== attempt.expectedMimeType ||
        actual.contentLength !== attempt.expectedSize ||
        typeof actual.etag !== 'string' || !actual.etag) {
        const error = new ApiError(422, 'Staged object metadata does not match the upload intent');
        error.definitiveStageMismatch = true;
        throw error;
    }
    if (attempt.sourceEtag && attempt.sourceEtag !== actual.etag) {
        const error = new ApiError(409, 'Staged object changed after verification');
        error.definitiveStageMismatch = true;
        throw error;
    }
    return actual;
};

const persistStageVerificationAndAllocate = async ({ attemptId, trainerId, clientId, fileId, claimToken, actual }) => {
    let operationId;
    await runClientFilesTransaction(async (session) => {
        const file = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId }).session(session);
        if (!file) throw new ApiError(404, 'File not found');
        if (file.status !== 'pending' || file.storageKey) throw new ApiError(409, 'Upload is no longer confirmable');
        const attempt = await UploadAttempt.findOne({
            _id: attemptId, trainer: trainerId, client: clientId, file: fileId,
        }).select('+claimToken').session(session);
        if (!attempt || attempt.claimToken !== claimToken || attempt.state === 'promoted') {
            throw new ApiError(409, 'Upload confirmation claim changed; retry');
        }
        if (attempt.deletionOperationId) {
            throw new ApiError(409, 'Upload attempt is claimed for deletion');
        }
        if (idString(file.folder) !== idString(attempt.folder) || file.mimeType !== attempt.expectedMimeType || file.size !== attempt.expectedSize) {
            throw new ApiError(409, 'Upload intent metadata is inconsistent');
        }
        const folder = await assertFolderOwnedAndActive({ folderId: file.folder, trainerId, clientId, session });
        if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
        if (attempt.sourceEtag && attempt.sourceEtag !== actual.etag) throw new ApiError(409, 'Staged object changed during confirmation');
        attempt.sourceEtag = actual.etag;
        if (attempt.state === 'issued' || attempt.state === 'outcome_unknown' || attempt.state === 'object_verified') {
            attempt.transitionTo('promotion_pending');
        }
        attempt.verifiedAt ??= new Date();
        attempt.claimToken = null;
        attempt.claimUntil = null;
        await attempt.save({ session });
        operationId = randomUUID();
        const destinationKey = `client-files/${trainerId}/${clientId}/${fileId}/${operationId}`;
        const expectedMetadata = {
            objectType: 'promoted-file',
            uploadAttemptId: attempt.uploadAttemptId,
            promotionOperationId: operationId,
            fileId: String(fileId),
        };
        await PromotionOperation.create([{
            promotionOperationId: operationId,
            uploadAttempt: attempt._id,
            uploadAttemptId: attempt.uploadAttemptId,
            file: file._id,
            trainer: trainerId,
            client: clientId,
            folder: file.folder,
            sourceKey: attempt.stagingKey,
            sourceEtag: actual.etag,
            destinationKey,
            expectedMetadata,
            expectedContentType: attempt.expectedMimeType,
            expectedContentLength: attempt.expectedSize,
            state: 'allocated',
            active: true,
        }], { session });
    }, 'Could not allocate the promotion operation; retry confirmation');
    return PromotionOperation.findOne({ promotionOperationId: operationId, trainer: trainerId, client: clientId, file: fileId });
};

const finalizePromotion = async ({ operationId, trainerId, clientId, fileId, actual }) => {
    let finalFile;
    let alreadyConfirmed = false;
    await runClientFilesTransaction(async (session) => {
        const operation = await PromotionOperation.findOne({
            promotionOperationId: operationId, trainer: trainerId, client: clientId, file: fileId,
        }).session(session);
        if (!operation) throw new ApiError(404, 'Promotion operation not found');
        assertPromotionNotDeletionFenced(operation);
        if (!destinationMatches(actual, operation)) {
            throw new ApiError(409, 'Promotion destination verification failed');
        }
        const attempt = await UploadAttempt.findOne({
            _id: operation.uploadAttempt, uploadAttemptId: operation.uploadAttemptId,
            trainer: trainerId, client: clientId, file: fileId,
        }).session(session);
        const file = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId }).session(session);
        if (!attempt || !file) throw new ApiError(404, 'Upload record not found');
        if (attempt.deletionOperationId) throw new ApiError(409, 'Upload attempt is claimed for deletion');
        if (operation.state === 'verified' && file.status === 'uploaded' && file.storageKey === operation.destinationKey) {
            finalFile = file;
            alreadyConfirmed = true;
            return;
        }
        if (!['copying', 'outcome_unknown'].includes(operation.state)) throw new ApiError(409, 'Promotion is not ready to finalize');
        if (file.status !== 'pending' || (file.storageKey && file.storageKey !== operation.destinationKey)) {
            throw new ApiError(409, 'File state changed during promotion');
        }
        if (idString(file.folder) !== idString(operation.folder) || idString(attempt.folder) !== idString(operation.folder)) {
            throw new ApiError(409, 'Folder association changed during promotion');
        }
        const folder = await assertFolderOwnedAndActive({ folderId: file.folder, trainerId, clientId, session });
        if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
        file.storageKey = operation.destinationKey;
        file.status = 'uploaded';
        finalFile = await file.save({ session });
        operation.transitionTo('verified');
        operation.active = false;
        operation.leaseToken = null;
        operation.leaseUntil = null;
        operation.verifiedMetadata = {
            ...operation.expectedMetadata,
            contentType: actual.contentType,
            contentLength: actual.contentLength,
            etag: actual.etag,
        };
        operation.verifiedAt = new Date();
        operation.lastReconciledAt = new Date();
        await operation.save({ session });
        if (attempt.state !== 'promoted') {
            if (!['promotion_pending', 'outcome_unknown'].includes(attempt.state)) throw new ApiError(409, 'Upload attempt is not ready to finalize');
            attempt.transitionTo('promoted');
        }
        attempt.claimToken = null;
        attempt.claimUntil = null;
        attempt.failureCategory = null;
        attempt.lastReconciledAt = new Date();
        await attempt.save({ session });
    }, 'Could not finalize the verified promotion; retry confirmation to reconcile');
    return { file: safeFile(finalFile), alreadyConfirmed };
};

const fencePromotionAfterDeletion = async ({ operationId, trainerId, clientId, fileId }) => {
    await runClientFilesTransaction(async (session) => {
        const operation = await PromotionOperation.findOne({
            _id: operationId, trainer: trainerId, client: clientId, file: fileId,
        }).session(session);
        if (!operation || operation.state === 'destination_fenced') return;
        operation.transitionTo('destination_fenced');
        operation.active = false;
        operation.leaseToken = null;
        operation.leaseUntil = null;
        await operation.save({ session });
    }, 'Could not fence promotion after deletion');
};

const reconcilePromotion = async ({ operation, trainerId, clientId, fileId }) => {
    const latest = await PromotionOperation.findOne({
        _id: operation._id, trainer: trainerId, client: clientId, file: fileId,
    });
    if (!latest) throw new ApiError(409, 'Promotion operation is missing');
    if (latest.state === 'destination_fenced' || !latest.active) {
        throw new ApiError(409, 'Promotion destination was fenced by deletion');
    }
    let actual;
    try {
        actual = await r2Storage.headObject({ key: latest.destinationKey });
    } catch (error) {
        if (error?.statusCode === 404) throw new ApiError(409, 'Promotion outcome is unresolved; retry confirmation later');
        throw error;
    }
    if (isDeletionTombstoneObject(actual)) {
        throw new ApiError(409, 'Promotion destination is tombstoned');
    }
    const fileExists = await ClientFile.exists({ _id: fileId, trainer: trainerId, client: clientId });
    if (!fileExists) {
        await fencePromotionAfterDeletion({ operationId: latest._id, trainer: trainerId, clientId, fileId });
        throw new ApiError(404, 'File not found');
    }
    if (!destinationMatches(actual, latest)) {
        throw new ApiError(409, 'Promotion destination is occupied by an unverified object; manual reconciliation is required');
    }
    return finalizePromotion({ operationId: latest.promotionOperationId, trainerId, clientId, fileId, actual });
};

const dispatchPromotion = async ({ operation, trainerId, clientId, fileId }) => {
    const leaseToken = randomUUID();
    let claimed;
    await runClientFilesTransaction(async (session) => {
        const current = await PromotionOperation.findOne({
            _id: operation._id, state: 'allocated', active: true, version: operation.version,
        }).session(session);
        if (!current) throw new ApiError(409, 'Promotion is already being processed; retry confirmation');
        const attempt = await UploadAttempt.findOne({
            uploadAttemptId: current.uploadAttemptId, trainer: trainerId, client: clientId, file: fileId,
        }).session(session);
        const file = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId }).session(session);
        if (!attempt || !file) throw new ApiError(409, 'Upload attempt is missing');
        if (attempt.deletionOperationId) throw new ApiError(409, 'Upload attempt is claimed for deletion');
        assertPromotionNotDeletionFenced(current);
        if (file.status !== 'pending' || idString(file.folder) !== idString(current.folder)) throw new ApiError(409, 'File state changed before promotion');
        const folder = await assertFolderOwnedAndActive({ folderId: file.folder, trainerId, clientId, session });
        if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
        current.transitionTo('copying');
        current.leaseToken = leaseToken;
        current.leaseUntil = new Date(Date.now() + 60_000);
        current.attemptCount += 1;
        await current.save({ session });
        claimed = current;
    }, 'Could not claim the promotion operation; retry confirmation');

    try {
        await r2Storage.copyObjectForPromotion({
            sourceKey: claimed.sourceKey,
            destinationKey: claimed.destinationKey,
            sourceEtag: claimed.sourceEtag,
            uploadAttemptId: claimed.uploadAttemptId,
            promotionOperationId: claimed.promotionOperationId,
            fileId: String(claimed.file),
            contentType: claimed.expectedContentType,
        });
    } catch (error) {
        // 412 does not identify which condition failed. Reconcile only by exact destination metadata.
        try {
            const result = await reconcilePromotion({ operation: claimed, trainerId, clientId, fileId });
            return result;
        } catch (headError) {
            await markPromotionUnknown({ operationId: claimed._id, trainerId, clientId, fileId, category: error?.r2Outcome === 'precondition_failed' ? 'COPY_PRECONDITION_UNRESOLVED' : 'COPY_OUTCOME_UNKNOWN' });
            if (error?.r2Outcome === 'precondition_failed') throw new ApiError(409, 'Promotion condition could not be reconciled; the destination will not be reused');
            throw headError.statusCode === 409 ? headError : new ApiError(503, 'Promotion outcome is unknown; retry confirmation later');
        }
    }
    try {
        return await reconcilePromotion({ operation: claimed, trainerId, clientId, fileId });
    } catch (error) {
        await markPromotionUnknown({ operationId: claimed._id, trainerId, clientId, fileId, category: 'DESTINATION_VERIFICATION_UNRESOLVED' });
        throw error;
    }
};

const markPromotionUnknown = async ({ operationId, trainerId, clientId, fileId, category }) => {
    try {
        await runClientFilesTransaction(async (session) => {
            const operation = await PromotionOperation.findOne({ _id: operationId, trainer: trainerId, client: clientId, file: fileId }).session(session);
            if (!operation || !['copying', 'allocated', 'outcome_unknown'].includes(operation.state)) return;
            if (operation.state !== 'outcome_unknown') operation.transitionTo('outcome_unknown');
            operation.failureCategory = category;
            operation.lastReconciledAt = new Date();
            operation.leaseToken = null;
            operation.leaseUntil = null;
            await operation.save({ session });
            const attempt = await UploadAttempt.findOne({ uploadAttemptId: operation.uploadAttemptId, trainer: trainerId, client: clientId, file: fileId }).session(session);
            if (!attempt || ['promoted', 'failed', 'expired', 'source_mismatch'].includes(attempt.state)) return;
            if (attempt.state !== 'outcome_unknown') attempt.transitionTo('outcome_unknown');
            if (attempt) {
                attempt.failureCategory = category;
                attempt.lastReconciledAt = new Date();
                await attempt.save({ session });
            }
        }, 'Could not persist promotion recovery state');
    } catch { /* The durable copying state is treated as ambiguous on the next request. */ }
};

const confirmStagedUpload = async ({ trainerId, clientId, file, fileId }) => {
    assertClientFilesTransactionSupport();
    let attempt;
    let activeOperation = await PromotionOperation.findOne({ trainer: trainerId, client: clientId, file: fileId, active: true }).sort({ createdAt: -1 });
    if (activeOperation) {
        if (activeOperation.state === 'destination_fenced' || !activeOperation.active) {
            throw new ApiError(409, 'Promotion destination was fenced by deletion');
        }
        if (activeOperation.state === 'verified') {
            const current = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId });
            if (current?.status === 'uploaded' && current.storageKey === activeOperation.destinationKey) {
                return { file: safeFile(current), alreadyConfirmed: true };
            }
            throw new ApiError(409, 'Verified promotion is inconsistent with file metadata');
        }
        if (activeOperation.state === 'allocated') return dispatchPromotion({ operation: activeOperation, trainerId, clientId, fileId });
        // A request that may already have reached R2 is never repeated, including after lease expiry.
        return reconcilePromotion({ operation: activeOperation, trainerId, clientId, fileId });
    }

    const claimToken = randomUUID();
    await runClientFilesTransaction(async (session) => {
        await loadClientForCoachMutation(clientId, trainerId, { session });
        const currentFile = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId, status: 'pending', storageKey: null }).session(session);
        if (!currentFile) throw new ApiError(409, 'Upload is no longer confirmable');
        const current = await UploadAttempt.findOne({ trainer: trainerId, client: clientId, file: fileId }).select('+claimToken').session(session);
        if (!current) throw new ApiError(409, 'Staged upload attempt was not found');
        if (current.deletionOperationId) throw new ApiError(409, 'Upload attempt is claimed for deletion');
        if (!['issued', 'outcome_unknown', 'object_verified'].includes(current.state)) throw new ApiError(409, 'Upload attempt is not eligible for confirmation');
        if (current.claimToken && current.claimUntil && current.claimUntil > new Date()) throw new ApiError(409, 'Upload confirmation is already in progress');
        if (current.stagingKey !== expectedStagingKey(current) || idString(current.folder) !== idString(currentFile.folder)) {
            throw new ApiError(409, 'Upload attempt scope is inconsistent');
        }
        const folder = await assertFolderOwnedAndActive({ folderId: currentFile.folder, trainerId, clientId, session });
        if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
        const result = await UploadAttempt.updateOne(
            { _id: current._id, version: current.version, $or: [{ claimUntil: null }, { claimUntil: { $lte: new Date() } }] },
            { $set: { claimToken, claimUntil: new Date(Date.now() + 60_000) }, $inc: { version: 1 } },
            { session }
        );
        if (result.modifiedCount !== 1) throw new ApiError(409, 'Upload confirmation is already in progress');
        attempt = current;
    }, 'Could not claim upload confirmation; retry later');
    attempt.claimToken = claimToken;

    let actual;
    try {
        actual = await verifyStage(attempt);
    } catch (error) {
        if (error?.statusCode === 404) {
            await runClientFilesTransaction(async (session) => {
                const current = await UploadAttempt.findOne({ _id: attempt._id, trainer: trainerId, client: clientId, file: fileId }).select('+claimToken').session(session);
                if (!current || current.claimToken !== claimToken) return;
                // Expiry is not a write fence. Keep the attempt recoverable because an accepted PUT may still finish.
                if (current.expiresAt <= new Date() && current.state === 'issued') {
                    current.transitionTo('outcome_unknown');
                    current.failureCategory = 'STAGING_MISSING_AFTER_EXPIRY';
                }
                current.claimToken = null;
                current.claimUntil = null;
                current.lastReconciledAt = new Date();
                current.recoveryCount += 1;
                await current.save({ session });
            }, 'Could not release upload confirmation claim');
            throw new ApiError(409, 'Staged object was not found; upload may still be completed before expiry');
        }
        if (error?.definitiveStageMismatch) {
            await runClientFilesTransaction(async (session) => {
                const current = await UploadAttempt.findById(attempt._id).session(session);
                if (current && ['issued', 'outcome_unknown'].includes(current.state)) current.transitionTo('failed');
                if (current) { current.failureCategory = 'STAGING_METADATA_MISMATCH'; current.claimToken = null; current.claimUntil = null; await current.save({ session }); }
                await ClientFile.updateOne({ _id: fileId, trainer: trainerId, client: clientId, status: 'pending', storageKey: null }, { $set: { status: 'failed' } }, { session });
            }, 'Could not record invalid staged object');
            throw error;
        }
        await markAttemptUnknown({ attemptId: attempt._id, trainerId, clientId, fileId, category: 'STAGING_HEAD_UNKNOWN' });
        throw error;
    }

    const operation = await persistStageVerificationAndAllocate({ attemptId: attempt._id, trainerId, clientId, fileId, claimToken, actual });
    return dispatchPromotion({ operation, trainerId, clientId, fileId });
};

const confirmLegacyUpload = async ({ trainerId, clientId, fileId, file }) => {
    await assertFolderOwnedAndActive({ folderId: file.folder, trainerId, clientId });
    if (await hasActiveFileDeletion({ trainerId, clientId, fileId: file._id })) {
        throw new ApiError(409, 'File is being deleted; retry after deletion completes');
    }
    let actual;
    try { actual = await r2Storage.headObject({ key: file.storageKey }); }
    catch (error) {
        if (error?.statusCode === 404) throw new ApiError(409, 'Uploaded object was not found; upload it before confirmation');
        throw error;
    }
    const matches = actual.key === file.storageKey && actual.contentType === file.mimeType && actual.contentLength === file.size;
    if (!matches) {
        await runClientFilesTransaction(async (session) => {
            const current = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId, status: 'pending' }).session(session);
            if (!current) return;
            const folder = await assertFolderOwnedAndActive({ folderId: current.folder, trainerId, clientId, session });
            if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
            if (await hasActiveFileDeletion({ trainerId, clientId, fileId: current._id, session })) {
                throw new ApiError(409, 'File is being deleted; retry after deletion completes');
            }
            current.status = 'failed';
            await current.save({ session });
        }, 'Could not reject the upload; retry confirmation');
        throw new ApiError(422, 'Uploaded object metadata does not match the upload intent');
    }
    let confirmed;
    await runClientFilesTransaction(async (session) => {
        const current = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId }).session(session);
        if (!current) throw new ApiError(404, 'File not found');
        if (current.status === 'uploaded') { confirmed = current; return; }
        if (current.status !== 'pending') throw new ApiError(409, 'Only pending uploads can be confirmed');
        const folder = await assertFolderOwnedAndActive({ folderId: current.folder, trainerId, clientId, session });
        if (folder) await touchClientFolderForMutation({ folderId: folder._id, trainerId, clientId, session });
        if (await hasActiveFileDeletion({ trainerId, clientId, fileId: current._id, session })) {
            throw new ApiError(409, 'File is being deleted; retry after deletion completes');
        }
        current.status = 'uploaded';
        confirmed = await current.save({ session });
    }, 'Could not confirm the upload; reload and retry');
    return { file: safeFile(confirmed), alreadyConfirmed: confirmed.status === 'uploaded' && file.status === 'uploaded' };
};

const confirmUpload = async ({ trainerId, clientId, fileId }) => {
    await loadClientForCoachMutation(clientId, trainerId);
    if (!mongoose.isValidObjectId(fileId) || new mongoose.Types.ObjectId(fileId).toString() !== String(fileId)) throw new ApiError(400, 'Invalid file ID');
    const file = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId });
    if (!file) throw new ApiError(404, 'File not found');
    if (file.status === 'uploaded') return { file: safeFile(file), alreadyConfirmed: true };
    if (file.status !== 'pending') throw new ApiError(409, 'Only pending uploads can be confirmed');
    if (file.storageKey) return confirmLegacyUpload({ trainerId, clientId, fileId, file });
    return confirmStagedUpload({ trainerId, clientId, file, fileId });
};

export { assertPromotionNotDeletionFenced, destinationMatches, isDeletionTombstoneObject };

export default { createUploadIntent, confirmUpload };
