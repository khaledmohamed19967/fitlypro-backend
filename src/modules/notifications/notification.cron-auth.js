import crypto from 'node:crypto';

const readEnvSecret = (name) => {
    const value = process.env[name];
    return typeof value === 'string' ? value.trim() : '';
};

export const resolveNotificationCronAuth = () => {
    const cronSecret = readEnvSecret('CRON_SECRET');
    const legacySecret = readEnvSecret('NOTIFICATION_CRON_SECRET');

    if (legacySecret && cronSecret && legacySecret !== cronSecret) {
        return { status: 'conflict' };
    }
    if (!cronSecret) {
        return { status: 'missing' };
    }
    return { status: 'ok', secret: cronSecret };
};

export const readCronCredential = (req) => {
    const header = req.get('authorization') || '';
    if (header.toLowerCase().startsWith('bearer ')) {
        return header.slice(7).trim();
    }
    return (req.get('x-notification-cron-secret') || '').trim();
};

export const cronSecretsMatch = (provided, expected) => {
    const left = crypto.createHash('sha256').update(String(provided)).digest();
    const right = crypto.createHash('sha256').update(String(expected)).digest();
    return crypto.timingSafeEqual(left, right);
};
