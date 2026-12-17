import config from '../config/index.js';
import { isR2Configured } from '../integrations/cloudflare-r2/r2.client.js';
import r2Storage from '../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from './ApiError.js';

const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const JPEG_PNG_CONTENT_TYPES = Object.freeze({
    'image/jpeg': Object.freeze(['jpg', 'jpeg']),
    'image/png': Object.freeze(['png']),
});

export const JPEG_PNG_MIME_VALUES = Object.freeze(
    Object.keys(JPEG_PNG_CONTENT_TYPES)
);

export const normalizeMimeType = (value) =>
    String(value || '')
        .split(';')[0]
        .trim()
        .toLowerCase();

export const sanitizeImageFileName = (
    input,
    contentType,
    allowedExtensionsByMime = JPEG_PNG_CONTENT_TYPES
) => {
    if (typeof input !== 'string') {
        throw new ApiError(400, 'Invalid file name');
    }
    let name = input.normalize('NFC').replace(/[\\/]+/g, '/').split('/').pop();
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!name || name.length > 255 || name === '.' || name === '..') {
        throw new ApiError(400, 'Invalid file name');
    }
    const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    const allowedExtensions = allowedExtensionsByMime[contentType];
    if (!allowedExtensions || !allowedExtensions.includes(extension)) {
        throw new ApiError(400, 'File extension does not match its content type');
    }
    return name;
};

export const matchesJpegOrPngMagicBytes = (bytes, expectedContentType) => {
    if (!Buffer.isBuffer(bytes)) return false;
    if (expectedContentType === 'image/jpeg') {
        return (
            bytes.length >= 3 &&
            bytes[0] === 0xff &&
            bytes[1] === 0xd8 &&
            bytes[2] === 0xff
        );
    }
    if (expectedContentType === 'image/png') {
        return (
            bytes.length >= PNG_MAGIC_BYTES.length &&
            PNG_MAGIC_BYTES.every((byte, index) => bytes[index] === byte)
        );
    }
    return false;
};

export const signPrivateR2ImageUrl = async ({
    key,
    expectedPrefix,
    expiresIn = config.clientFiles?.uploadUrlExpiresIn || 300,
}) => {
    if (!key || typeof key !== 'string' || (expectedPrefix && !key.startsWith(expectedPrefix))) {
        return { url: null, expiresAt: null };
    }
    if (!isR2Configured()) {
        return { url: null, expiresAt: null };
    }
    try {
        const signed = await r2Storage.generatePresignedGetUrl({
            key,
            expiresIn,
        });
        return {
            url: signed.url ?? null,
            expiresAt: signed.expiresAt ?? null,
        };
    } catch {
        return { url: null, expiresAt: null };
    }
};
