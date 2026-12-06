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
});

export default { toPublicClientFile };