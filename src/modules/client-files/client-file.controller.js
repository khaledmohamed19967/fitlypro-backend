import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { listClientFiles } from './client-file-list.service.js';
import { createFileDownloadUrl } from './client-file-download.service.js';

export const listFiles = asyncHandler(async (req, res) => {
    const result = await listClientFiles({
        ...req.query,
        trainerId: req.user.id,
        clientId: req.params.clientId,
    });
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