import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import clientUploadService from './client-upload.service.js';

export const createUploadIntent = asyncHandler(async (req, res) => {
    const result = await clientUploadService.createUploadIntent({
        ...req.body,
        trainerId: req.user.id,
        clientId: req.params.clientId,
    });
    res.status(201).json(new ApiResponse(201, result, 'Upload intent created successfully'));
});

export const confirmUpload = asyncHandler(async (req, res) => {
    const result = await clientUploadService.confirmUpload({
        trainerId: req.user.id,
        clientId: req.params.clientId,
        fileId: req.params.fileId,
    });
    res.status(200).json(new ApiResponse(200, result, 'Upload confirmed successfully'));
});
