import dotenv from 'dotenv';

const productionScripts = new Set(['env:production', 'start:production']);
const useProductionEnv =
    productionScripts.has(process.env.npm_lifecycle_event) ||
    process.env.NODE_ENV === 'production' ||
    process.env.APP_NODE_ENV === 'production';

dotenv.config({
    path: useProductionEnv ? '.env.production' : '.env',
    override: useProductionEnv,
});
/**
 * Normalize a URL: trim, remove trailing slashes.
 */
const normalizeUrl = (url) => (url ? url.trim().replace(/\/+$/, '') : '');

/**
 * Parse CORS_ORIGIN into a string, array of origins, or true for allow-all.
 */
const parseCorsOrigin = (value) => {
    if (!value || value === '*') {
        return '*';
    }
    const origins = value.split(',').map((o) => o.trim()).filter(Boolean);
    return origins.length === 1 ? origins[0] : origins;
};

const PRODUCTION_API_URL = 'https://fitlypro-backend.netlify.app';

const port = Number(process.env.PORT || process.env.APP_PORT) || 8000;
const apiPrefix = process.env.API_PREFIX || '/api/v1';
const env = process.env.NODE_ENV || process.env.APP_NODE_ENV || 'development';
const readPositiveInteger = (value, fallback) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

// Public base URL (scheme + host, no trailing slash)
const apiBaseUrl =
    normalizeUrl(process.env.API_URL) ||
    (env === 'production' ? PRODUCTION_API_URL : `http://localhost:${port}`);

/**
 * Application configuration object
 */
const config = {
    // Server
    port,
    env,
    trustProxy: process.env.TRUST_PROXY === 'true',

    // Database
    database: {
        url: process.env.APP_DB_URL,
    },

    // JWT (for future authentication)
    jwt: {
        secret: process.env.JWT_SECRET || 'your-secret-key-change-in-production',
        expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    },

    // API
    api: {
        prefix: apiPrefix.startsWith('/') ? apiPrefix : `/${apiPrefix}`,
        baseUrl: apiBaseUrl,
        /** Full public API root, e.g. https://api.yourdomain.com/api/v1 */
        get publicUrl() {
            return apiBaseUrl ? `${apiBaseUrl}${this.prefix}` : '';
        },
    },

    // CORS — comma-separated origins in production, e.g. https://app.yourdomain.com,https://www.yourdomain.com
    cors: {
        origin: parseCorsOrigin(process.env.CORS_ORIGIN),
    },

    // Client-facing web app (invitation / prospect-register links)
    // Prefer CLIENT_APP_URL (documented); NUXT_CLIENT_APP_URL kept as alias.
    clientApp: {
        url:
            normalizeUrl(process.env.CLIENT_APP_URL) ||
            normalizeUrl(process.env.NUXT_CLIENT_APP_URL) ||
            (env === 'production' ? 'https://fitlyflow.com' : 'http://localhost:3000'),
    },

    // Client invitation password-setup tokens
    clientInvitation: {
        expiresIn: process.env.INVITATION_EXPIRES_IN || '7d',
    },

    // Coach-initiated prospect registration invitations (Phase 1+)
    clientProspectInvitation: {
        expiresIn: process.env.PROSPECT_INVITATION_EXPIRES_IN || '7d',
    },

    // Contact Us — public landing form notifications
    // Provider: `resend` (HTTP) when RESEND_API_KEY + CONTACT_EMAIL_FROM are set.
    // Without credentials, messages are still stored; emailStatus becomes `skipped`.
    email: {
        provider: String(process.env.EMAIL_PROVIDER || '')
            .trim()
            .toLowerCase() || null,
        resendApiKey: process.env.RESEND_API_KEY
            ? String(process.env.RESEND_API_KEY).trim()
            : null,
        from: process.env.CONTACT_EMAIL_FROM
            ? String(process.env.CONTACT_EMAIL_FROM).trim()
            : null,
        supportInbox: process.env.CONTACT_SUPPORT_EMAIL
            ? String(process.env.CONTACT_SUPPORT_EMAIL).trim()
            : 'support@fitlyflow.com',
    },

    firebase: {
        projectId: process.env.FIREBASE_PROJECT_ID?.trim() || null,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL?.trim() || null,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n') || null,
        serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || null,
        deviceTokenEncryptionKey: process.env.FCM_TOKEN_ENCRYPTION_KEY?.trim() || null,
    },

    // Optional Cloudflare R2 storage integration (credentials remain server-side).
    r2: {
        accountId: process.env.R2_ACCOUNT_ID?.trim() || null,
        accessKeyId: process.env.R2_ACCESS_KEY_ID?.trim() || null,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY?.trim() || null,
        bucketName: process.env.R2_BUCKET_NAME?.trim() || null,
        endpoint: process.env.R2_ENDPOINT?.trim() || null,
        region: process.env.R2_REGION?.trim() || 'auto',
        presignedUrlExpiresIn: readPositiveInteger(
            process.env.R2_PRESIGNED_URL_EXPIRES_IN,
            900
        ),
        presignedUrlMaxExpiresIn: Math.min(
            readPositiveInteger(process.env.R2_PRESIGNED_URL_MAX_EXPIRES_IN, 3600),
            604800
        ),
    },

    // Direct client-file uploads are size-checked again with HeadObject.
    clientFiles: {
        maxUploadSizeBytes: readPositiveInteger(
            process.env.CLIENT_FILES_MAX_UPLOAD_SIZE_BYTES,
            25 * 1024 * 1024
        ),
        uploadUrlExpiresIn: Math.min(
            readPositiveInteger(process.env.CLIENT_FILES_UPLOAD_URL_EXPIRES_IN, 300),
            600
        ),
        deletionBatchSize: Math.min(
            readPositiveInteger(process.env.CLIENT_FILES_DELETION_BATCH_SIZE, 5),
            10
        ),
    },

    notifications: {
        cronSecret: process.env.CRON_SECRET?.trim() || null,
        clientPushDeliveryEnabled:
            String(process.env.CLIENT_PUSH_DELIVERY_ENABLED || '')
                .trim()
                .toLowerCase() === 'true',
        outboxBatchSize: readPositiveInteger(
            process.env.NOTIFICATION_OUTBOX_BATCH_SIZE,
            25
        ),
        outboxDrainTimeBudgetMs: readPositiveInteger(
            process.env.NOTIFICATION_OUTBOX_DRAIN_BUDGET_MS,
            20 * 1000
        ),
    },

    contact: {
        ipHashSalt:
            process.env.CONTACT_IP_HASH_SALT ||
            process.env.JWT_SECRET ||
            'fitlyflow-contact',
    },
};

export default config;
