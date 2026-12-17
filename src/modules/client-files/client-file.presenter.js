/** Client-facing file metadata (never includes storage keys or internal operation ids). */
export const toPublicClientFile = (file) => ({
    id: String(file._id),
    name: file.name,
    originalName: file.originalName,
    mimeType: file.mimeType,
    size: file.size,
    category: file.category,
    status: file.status,
    folderId: file.folder ? String(file.folder) : null,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
    ...(file.uploadExpiresAt ? { uploadExpiresAt: file.uploadExpiresAt } : {}),
    ...(file.photoType ? { photoType: file.photoType } : {}),
});

const fallbackUploadState = (file) => {
    if (file?.status === 'uploaded') return 'uploaded';
    if (file?.status === 'failed') return 'failed';
    const expiryMs = file?.uploadExpiresAt ? new Date(file.uploadExpiresAt).getTime() : NaN;
    if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
        return 'expired';
    }
    return 'intent_open';
};

/** Client-facing file list item with ephemeral preview URL fields and derived uploadState (never exposes internal keys). */
export const toPublicClientFileListItem = (file, preview = null, uploadState = null) => ({
    ...toPublicClientFile(file),
    uploadState: uploadState ?? fallbackUploadState(file),
    previewUrl: preview?.previewUrl ?? preview?.url ?? null,
    previewUrlExpiresAt: preview?.previewUrlExpiresAt ?? preview?.expiresAt ?? null,
});

export default { toPublicClientFile, toPublicClientFileListItem };