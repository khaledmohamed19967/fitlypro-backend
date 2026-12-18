import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const decodeDeviceTokenEncryptionKey = (encoded = config.firebase.deviceTokenEncryptionKey) => {
    const value = typeof encoded === 'string' ? encoded.trim() : '';
    if (!value || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
        throw new ApiError(503, 'Device token storage is not configured');
    }

    const key = Buffer.from(value, 'base64');
    if (key.length !== 32) {
        throw new ApiError(503, 'Device token storage is not configured');
    }
    return key;
};

export const hashDeviceToken = (token) =>
    createHash('sha256').update(token, 'utf8').digest('hex');

export const encryptDeviceToken = (token) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', decodeDeviceTokenEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return {
        tokenHash: hashDeviceToken(token),
        encryptedToken: ciphertext.toString('base64'),
        tokenIv: iv.toString('base64'),
        tokenAuthTag: cipher.getAuthTag().toString('base64'),
    };
};

export const decryptDeviceToken = (record) => {
    const decipher = createDecipheriv(
        'aes-256-gcm',
        decodeDeviceTokenEncryptionKey(),
        Buffer.from(record.tokenIv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(record.tokenAuthTag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(record.encryptedToken, 'base64')),
        decipher.final(),
    ]).toString('utf8');
};
