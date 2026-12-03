import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import config from '../../config/index.js';

let cachedMessaging = null;
let initializationAttempted = false;

const readServiceAccount = () => {
    if (config.firebase.serviceAccountJson) {
        try {
            return JSON.parse(config.firebase.serviceAccountJson);
        } catch {
            throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON');
        }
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

export const getFirebaseMessaging = () => {
    if (cachedMessaging) return cachedMessaging;
    if (initializationAttempted) return null;
    initializationAttempted = true;

    const serviceAccount = readServiceAccount();
    if (!serviceAccount) return null;

    const projectId = serviceAccount.project_id || serviceAccount.projectId;
    const app = getApps().find((candidate) => candidate.name === 'fitlyflow-fcm') ||
        initializeApp(
            {
                credential: cert(serviceAccount),
                projectId,
            },
            'fitlyflow-fcm'
        );
    cachedMessaging = getMessaging(app);
    return cachedMessaging;
};

export const isFirebaseConfigured = () => Boolean(readServiceAccount());

