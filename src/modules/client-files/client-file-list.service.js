import mongoose from 'mongoose';
import ClientFile from './client-file.model.js';
import { loadClientForCoachMutation } from '../clients/client.access.js';
import { ApiError } from '../../utils/ApiError.js';
import { toPublicClientFile } from './client-file.presenter.js';
import ClientFolder from './client-folder.model.js';

const LISTABLE_STATUSES = ['pending', 'uploaded'];

/**
 * List files for a trainer-owned client within a folder (or client root).
 * Does not expose storage keys or internal operation identifiers.
 */
export const listClientFiles = async ({
    trainerId,
    clientId,
    folderId = 'root',
    page = 1,
    limit = 50,
    status,
}) => {
    await loadClientForCoachMutation(clientId, trainerId);
    let folderObjectId = null;
    if (folderId !== 'root' && folderId != null) {
        if (!mongoose.isValidObjectId(folderId) || new mongoose.Types.ObjectId(folderId).toString() !== String(folderId)) {
            throw new ApiError(400, 'Invalid folder ID');
        }
        const folder = await ClientFolder.findOne({ _id: folderId, trainer: trainerId, client: clientId });
        if (!folder) throw new ApiError(404, 'Folder not found');
        if (folder.deletionStatus === 'deleting') {
            throw new ApiError(409, 'Folder is being deleted; retry after deletion completes');
        }
        folderObjectId = folderId;
    }
    const statuses = status ? [status] : LISTABLE_STATUSES;
    const filter = {
        trainer: trainerId,
        client: clientId,
        folder: folderObjectId,
        status: { $in: statuses },
    };
    const [files, total] = await Promise.all([
        ClientFile.find(filter)
            .sort({ name: 1, _id: 1 })
            .skip((page - 1) * limit)
            .limit(limit),
        ClientFile.countDocuments(filter),
    ]);
    return {
        files: files.map(toPublicClientFile),
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit) || 0,
        },
    };
};

export default { listClientFiles };