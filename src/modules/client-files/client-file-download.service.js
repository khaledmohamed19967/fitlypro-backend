import mongoose from 'mongoose';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { loadClientForCoachMutation } from '../clients/client.access.js';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import { hasActiveFileDeletion } from './client-deletion.helpers.js';

/**
 * Resolve a file the trainer may download. Logical deletion is defined by MongoDB
 * metadata absence plus tombstone/object-type checks — not physical R2 absence.
 */
export const assertDownloadableClientFile = async ({ trainerId, clientId, fileId }) => {
    if (!mongoose.isValidObjectId(fileId) || new mongoose.Types.ObjectId(fileId).toString() !== String(fileId)) {
        throw new ApiError(400, 'Invalid file ID');
    }
    await loadClientForCoachMutation(clientId, trainerId);
    const file = await ClientFile.findOne({ _id: fileId, trainer: trainerId, client: clientId });
    if (!file || file.status !== 'uploaded' || !file.storageKey) {
        throw new ApiError(404, 'File not found');
    }
    if (await hasActiveFileDeletion({ trainerId, clientId, fileId: file._id })) {
        throw new ApiError(404, 'File not found');
    }
    if (file.folder) {
        const folder = await ClientFolder.findOne({
            _id: file.folder,
            trainer: trainerId,
            client: clientId,
        });
        if (!folder || folder.deletionStatus === 'deleting') {
            throw new ApiError(404, 'File not found');
        }
    }
    let head;
    try {
        head = await r2Storage.headObject({ key: file.storageKey });
    } catch (error) {
        if (error?.statusCode === 404) throw new ApiError(404, 'File not found');
        throw error;
    }
    if (head.metadata?.['object-type'] === 'deletion-tombstone') {
        throw new ApiError(404, 'File not found');
    }
    if (head.key !== file.storageKey) {
        throw new ApiError(404, 'File not found');
    }
    return { file, head };
};

/**
 * Issue a short-lived download URL only when logical access checks pass.
 */
export const createFileDownloadUrl = async ({ trainerId, clientId, fileId }) => {
    const { file } = await assertDownloadableClientFile({ trainerId, clientId, fileId });
    const signed = await r2Storage.generatePresignedGetUrl({
        key: file.storageKey,
        expiresIn: config.clientFiles.uploadUrlExpiresIn,
    });
    return {
        fileId: String(file._id),
        expiresIn: signed.expiresIn,
        expiresAt: signed.expiresAt,
        downloadUrl: signed.url,
    };
};

export default { assertDownloadableClientFile, createFileDownloadUrl };