import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import clientFolderService from './client-folder.service.js';

export const listFolders = asyncHandler(async (req, res) => {
    const result = await clientFolderService.listFolders({
        ...req.query,
        trainerId: req.user.id,
        clientId: req.params.clientId,
    });
    res.status(200).json(new ApiResponse(200, result, 'Folders retrieved successfully'));
});

export const createFolder = asyncHandler(async (req, res) => {
    const folder = await clientFolderService.createFolder({
        ...req.body,
        trainerId: req.user.id,
        clientId: req.params.clientId,
    });
    res.status(201).json(new ApiResponse(201, { folder }, 'Folder created successfully'));
});

export const updateFolder = asyncHandler(async (req, res) => {
    const folder = await clientFolderService.updateFolder({
        ...req.body,
        trainerId: req.user.id,
        clientId: req.params.clientId,
        folderId: req.params.folderId,
    });
    res.status(200).json(new ApiResponse(200, { folder }, 'Folder updated successfully'));
});

export const deleteFolder = asyncHandler(async (req, res) => {
    const result = await clientFolderService.deleteFolder({
        trainerId: req.user.id,
        clientId: req.params.clientId,
        folderId: req.params.folderId,
    });
    const statusCode = result.complete === false ? 202 : 200;
    const message = result.complete === false
        ? 'Folder deletion is in progress; repeat this DELETE request to continue'
        : 'Folder and its contents deleted successfully';
    res.status(statusCode).json(new ApiResponse(statusCode, result, message));
});
