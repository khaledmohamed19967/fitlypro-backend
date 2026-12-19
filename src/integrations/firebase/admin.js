import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';

const APP_NAME = 'fitlyflow-fcm';

let cachedMessaging = null;
let testMessaging = null;

const REQUIRED_SERVICE_ACCOUNT_FIELDS = ['project_id', 'client_email', 'private_key'];

const emptyRequiredFieldReport = () =>
    Object.fromEntries(
        REQUIRED_SERVICE_ACCOUNT_FIELDS.map((field) => [
            field,
            { exists: false, nonEmptyString: false },
        ])
    );

const inspectRequiredFields = (parsed) => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return emptyRequiredFieldReport();
    }

    return Object.fromEntries(
        REQUIRED_SERVICE_ACCOUNT_FIELDS.map((field) => {
            const value = parsed[field];
            return [
                field,
                {
                    exists: Object.prototype.hasOwnProperty.call(parsed, field),
                    nonEmptyString: typeof value === 'string' && Boolean(value.trim()),
                },
            ];
        })
    );
};

const readServiceAccount = () => {
    const raw = config.firebase.serviceAccountJson;
    if (raw) {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new ApiError(503, 'Firebase service account JSON is invalid');
        }

        if (
            !parsed ||
            typeof parsed.project_id !== 'string' ||
            !parsed.project_id.trim() ||
            typeof parsed.client_email !== 'string' ||
            !parsed.client_email.trim() ||
            typeof parsed.private_key !== 'string' ||
            !parsed.private_key.trim()
        ) {
            throw new ApiError(503, 'Firebase service account is incomplete');
        }

        return parsed;
    }

    if (config.firebase.projectId && config.firebase.clientEmail && config.firebase.privateKey) {
        return {
            projectId: config.firebase.projectId,
            clientEmail: config.firebase.clientEmail,
            privateKey: config.firebase.privateKey,
        };
    }

    return null;
};

const initializeFirebaseMessaging = () => {
    if (cachedMessaging) return cachedMessaging;

    const serviceAccount = readServiceAccount();
    if (!serviceAccount) {
        throw new ApiError(503, 'Push notifications are not configured');
    }

    const existing = getApps().find((app) => app.name === APP_NAME);
    const app =
        existing ||
        initializeApp(
            {
                credential: cert(serviceAccount),
                projectId: serviceAccount.project_id || serviceAccount.projectId,
            },
            APP_NAME
        );

    cachedMessaging = getMessaging(app);
    return cachedMessaging;
};

const classifyFirebaseConfigError = (error) => {
    if (error?.statusCode !== 503) return 'init_failed';
    if (error.message === 'Firebase service account JSON is invalid') return 'invalid_json';
    if (error.message === 'Firebase service account is incomplete') return 'incomplete';
    if (error.message === 'Push notifications are not configured') return 'missing';
    return 'configuration';
};

export const isFirebaseConfigured = () => {
    try {
        return Boolean(readServiceAccount());
    } catch {
        return false;
    }
};

/**
 * Return the single Firebase Messaging client.
 * Tests may inject a mock with setFirebaseMessagingForTests.
 * Does not send messages.
 */
export const getFirebaseMessaging = () => {
    if (testMessaging) return testMessaging;
    return initializeFirebaseMessaging();
};

/**
 * Safe runtime diagnostic. Reports only presence, parse, field, and init status.
 * Never returns credential values and never sends an FCM message.
 */
export const inspectFirebaseConfiguration = () => {
    const rawEnv = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const runtimeJson = config.firebase.serviceAccountJson;
    const report = {
        serviceAccountJsonExists: typeof rawEnv === 'string',
        serviceAccountJsonNonEmpty: Boolean(runtimeJson),
        parsesAsJson: false,
        requiredFields: emptyRequiredFieldReport(),
        initializationSucceeded: false,
        messagingAvailable: false,
        errorCode: null,
    };

    if (runtimeJson) {
        try {
            const parsed = JSON.parse(runtimeJson);
            report.parsesAsJson = true;
            report.requiredFields = inspectRequiredFields(parsed);
        } catch {
            report.parsesAsJson = false;
        }
    }

    try {
        const messaging = initializeFirebaseMessaging();
        report.initializationSucceeded = Boolean(messaging);
        report.messagingAvailable = Boolean(messaging);
    } catch (error) {
        report.initializationSucceeded = false;
        report.messagingAvailable = false;
        report.errorCode = classifyFirebaseConfigError(error);
    }

    return report;
};

export const setFirebaseMessagingForTests = (messaging) => {
    testMessaging = messaging;
};

export const resetFirebaseMessagingForTests = () => {
    testMessaging = null;
};
