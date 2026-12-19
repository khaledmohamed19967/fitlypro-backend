import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';

const APP_NAME = 'fitlyflow-fcm';

let cachedMessaging = null;
let testMessaging = null;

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

export const setFirebaseMessagingForTests = (messaging) => {
    testMessaging = messaging;
};

export const resetFirebaseMessagingForTests = () => {
    testMessaging = null;
};
