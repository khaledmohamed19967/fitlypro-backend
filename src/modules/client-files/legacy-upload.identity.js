import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { LEGACY_UPLOAD_FINDING_SCHEMA_VERSION } from './client-files-legacy.constants.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const encodeParts = (parts) => parts.map((part) => {
    const value = Buffer.from(String(part), 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
});

export const getBucketIdentity = (r2Config) => {
    if (!r2Config?.accountId || !r2Config?.bucketName) {
        throw new Error('R2 account and bucket identity are required for legacy key identity');
    }
    return `${r2Config.accountId.trim()}/${r2Config.bucketName.trim()}`;
};

export const createLegacyUploadId = ({ bucketIdentity, storageKey }) => {
    if (typeof bucketIdentity !== 'string' || !bucketIdentity || typeof storageKey !== 'string' || !storageKey) {
        throw new TypeError('Bucket identity and exact storage key are required');
    }
    const parts = encodeParts(['legacy-upload-v1', bucketIdentity, storageKey]);
    return `sha256:${sha256(Buffer.concat(parts))}`;
};

export const createLegacyFindingId = ({ bucketIdentity, sourceFileId, findingCode }) => {
    if (!bucketIdentity || sourceFileId == null || !findingCode) {
        throw new TypeError('Bucket identity, source file ID, and finding code are required');
    }
    const parts = encodeParts([
        'legacy-upload-finding',
        String(LEGACY_UPLOAD_FINDING_SCHEMA_VERSION),
        bucketIdentity,
        String(sourceFileId),
        findingCode,
    ]);
    return `sha256:${sha256(Buffer.concat(parts))}`;
};

export const isValidScalarObjectId = (value) =>
    value != null && mongoose.Types.ObjectId.isValid(value) &&
    new mongoose.Types.ObjectId(value).toString() === String(value);

export const validateExactLegacyStorageKey = (key) => {
    if (typeof key !== 'string' || key.length === 0) return 'missing_storage_key';
    if (Buffer.byteLength(key, 'utf8') > 1024 || /[\u0000-\u001f\u007f]/.test(key)) {
        return 'malformed_storage_key';
    }
    return null;
};

export const fingerprintFindingVariant = (variant) =>
    sha256(Buffer.from(JSON.stringify(variant), 'utf8'));
