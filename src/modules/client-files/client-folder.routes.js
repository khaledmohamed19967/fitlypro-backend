import express from 'express';
import { authorize, protect } from '../../middlewares/auth.middleware.js';
import { validate, validateParams, validateQuery } from '../../middlewares/validate.js';
import {
    createFolder,
    deleteFolder,
    listFolders,
    updateFolder,
} from './client-folder.controller.js';
import {
    validateClientFolderParams,
    validateCreateClientFolderBody,
    validateListClientFoldersQuery,
    validateUpdateClientFolderBody,
} from './client-folder.validator.js';
import { createUploadIntent, confirmUpload } from './client-upload.controller.js';
import {
    validateClientUploadParams,
    validateConfirmClientUploadBody,
    validateCreateClientUploadBody,
} from './client-upload.validator.js';
import { createDownloadUrl, deleteFile, listFiles, moveFile } from './client-file.controller.js';
import {
    validateClientFileParams,
    validateClientFileResourceParams,
    validateListClientFilesQuery,
    validateMoveClientFileBody,
} from './client-file.validator.js';

const router = express.Router();

router.use(protect, authorize('trainer'));

router.post(
    '/clients/:clientId/uploads',
    validateParams(validateClientUploadParams),
    validate(validateCreateClientUploadBody),
    createUploadIntent
);
router.post(
    '/clients/:clientId/uploads/:fileId/confirm',
    validateParams(validateClientUploadParams),
    validate(validateConfirmClientUploadBody),
    confirmUpload
);

router.get(
    '/clients/:clientId/files',
    validateParams(validateClientFileParams),
    validateQuery(validateListClientFilesQuery),
    listFiles
);
router.get(
    '/clients/:clientId/files/:fileId/download-url',
    validateParams(validateClientFileResourceParams),
    createDownloadUrl
);
router.patch(
    '/clients/:clientId/files/:fileId',
    validateParams(validateClientFileResourceParams),
    validate(validateMoveClientFileBody),
    moveFile
);
router.delete(
    '/clients/:clientId/files/:fileId',
    validateParams(validateClientFileResourceParams),
    deleteFile
);

router.get(
    '/clients/:clientId/folders',
    validateParams(validateClientFolderParams),
    validateQuery(validateListClientFoldersQuery),
    listFolders
);
router.post(
    '/clients/:clientId/folders',
    validateParams(validateClientFolderParams),
    validate(validateCreateClientFolderBody),
    createFolder
);
router.patch(
    '/clients/:clientId/folders/:folderId',
    validateParams(validateClientFolderParams),
    validate(validateUpdateClientFolderBody),
    updateFolder
);
router.delete(
    '/clients/:clientId/folders/:folderId',
    validateParams(validateClientFolderParams),
    deleteFolder
);

export default router;
