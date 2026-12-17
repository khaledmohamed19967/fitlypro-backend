import mongoose from 'mongoose';
import {
    LEGACY_UPLOAD_ORIGINS,
    LEGACY_UPLOAD_PROTOCOL,
    LEGACY_UPLOAD_RECORD_STATES,
} from './client-files-legacy.constants.js';
import { createLegacyUploadId } from './legacy-upload.identity.js';

const legacyUploadSchema = new mongoose.Schema({
    legacyUploadId: { type: String, required: true, immutable: true },
    bucketIdentity: { type: String, required: true, immutable: true },
    storageKey: { type: String, required: true, immutable: true, validate: {
        validator(value) {
            return typeof value === 'string' && value.length > 0 &&
                this.legacyUploadId === createLegacyUploadId({ bucketIdentity: this.bucketIdentity, storageKey: value });
        },
        message: 'Legacy key identity must match the exact bucket and storage key',
    } },
    trainerId: { type: mongoose.Schema.Types.ObjectId, default: null },
    clientId: { type: mongoose.Schema.Types.ObjectId, default: null },
    sourceFileId: { type: mongoose.Schema.Types.ObjectId, default: null },
    folderId: { type: mongoose.Schema.Types.ObjectId, default: null },
    folderKnown: { type: Boolean, required: true, default: false },
    origin: { type: String, enum: LEGACY_UPLOAD_ORIGINS, required: true },
    protocol: { type: String, enum: [LEGACY_UPLOAD_PROTOCOL], required: true, default: LEGACY_UPLOAD_PROTOCOL },
    sourceUploadStatus: { type: String, enum: ['pending', 'uploaded', 'failed'], default: null },
    issuedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    expiryKnown: { type: Boolean, required: true, default: false },
    sourceCreatedAt: { type: Date, default: null },
    sourceUpdatedAt: { type: Date, default: null },
    recordState: { type: String, enum: LEGACY_UPLOAD_RECORD_STATES, required: true },
}, { timestamps: true, versionKey: false });

legacyUploadSchema.index({ legacyUploadId: 1 }, { unique: true, name: 'legacyUploadId_unique' });
legacyUploadSchema.index({ storageKey: 1 }, { unique: true, name: 'legacy_storageKey_unique' });
legacyUploadSchema.index({ trainerId: 1, clientId: 1, folderId: 1 }, { name: 'legacy_owner_folder' });
legacyUploadSchema.index(
    { sourceFileId: 1 },
    { unique: true, partialFilterExpression: { sourceFileId: { $type: 'objectId' } }, name: 'legacy_sourceFileId_unique' }
);

const LegacyUpload = mongoose.models.LegacyUpload || mongoose.model('LegacyUpload', legacyUploadSchema);
export default LegacyUpload;
