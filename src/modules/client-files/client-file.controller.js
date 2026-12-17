import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { listClientFiles } from './client-file-list.service.js';
import { createFileDownloadUrl } from './client-file-download.service.js';
import { deleteClientFile } from './client-file-delete.service.js';
import { moveClientFile } from './client-file-move.service.js';

export const listFiles = asyncHandler(async (req, res) => {
    const result = await listClientFiles({
        ...req.query,
        trainerId: req.user.id,
        clientId: req.params.clientId,
    });
    res.set('Cache-Control', 'private, no-store');
    res.status(200).json(new ApiResponse(200, result, 'Files retrieved successfully'));
});

export const createDownloadUrl = asyncHandler(async (req, res) => {
    const result = await createFileDownloadUrl({
        trainerId: req.user.id,
        clientId: req.params.clientId,
        fileId: req.params.fileId,
    });
    res.status(200).json(new ApiResponse(200, result, 'Download URL created successfully'));
});

export const moveFile = asyncHandler(async (req, res) => {
    const result = await moveClientFile({
        trainerId: req.user.id,
        clientId: req.params.clientId,
        fileId: req.params.fileId,
        folderId: req.body.folderId,
    });
    res.status(200).json(new ApiResponse(200, result, 'File moved successfully'));
});

export const deleteFile = asyncHandler(async (req, res) => {
    const result = await deleteClientFile({
        trainerId: req.user.id,
        clientId: req.params.clientId,
        fileId: req.params.fileId,
    });
    const statusCode = result.complete === false ? 202 : 200;
    const message = result.complete === false
        ? 'File deletion is in progress; repeat this DELETE request to continue'
        : 'File deleted successfully';
    res.status(statusCode).json(new ApiResponse(statusCode, result, message));
});