# FitlyFlow Firebase Cloud Messaging

## Firebase Console setup

1. Create or select the Firebase project used by the FitlyFlow Web App.
2. Register the deployed Nuxt origin as a Firebase authorized domain and enable the Firebase Cloud Messaging API for the project.
3. In Project settings, register a Web App and copy its public web config values.
4. In Project settings → Cloud Messaging, generate a Web Push certificate key pair. Use its public VAPID key in the Nuxt public configuration.
5. Create a service account for the backend with permission to send Firebase Cloud Messaging messages. Keep its private key server-side.
6. Set the environment variables below in the Nuxt deployment and backend Vercel project. Serve the Nuxt application over HTTPS in deployed environments.
7. Configure the backend Vercel project for Node.js 22 or newer; the selected Firebase Admin SDK requires Node.js 22+.

## Environment variables

Nuxt public runtime configuration (safe to expose in the browser):

- `NUXT_PUBLIC_FIREBASE_API_KEY`
- `NUXT_PUBLIC_FIREBASE_AUTH_DOMAIN`
- `NUXT_PUBLIC_FIREBASE_PROJECT_ID`
- `NUXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`
- `NUXT_PUBLIC_FIREBASE_APP_ID`
- `NUXT_PUBLIC_FIREBASE_VAPID_KEY`

Backend server-only configuration. Use either the three individual variables or the JSON alternative:

- `FIREBASE_PROJECT_ID`
- `FIREBASE_CLIENT_EMAIL`
- `FIREBASE_PRIVATE_KEY` (PEM text; escaped `\\n` is accepted)
- `FIREBASE_SERVICE_ACCOUNT_JSON` (alternative containing the complete service-account JSON)
- `FCM_TOKEN_ENCRYPTION_KEY` (base64 encoding of exactly 32 random bytes; keep stable because existing device tokens are encrypted with it)

Never put service-account values or the token encryption key in a `NUXT_PUBLIC_*` variable or commit them to the repository. Missing Admin credentials leave notification sending disabled without preventing normal backend startup. Registration additionally requires the encryption key; without it the API returns 503 rather than persisting raw device tokens.

## API

All routes are under the configured API prefix and require the existing bearer-token authentication:

- `POST /notifications/devices` — body `{ "token": "...", "platform": "web" }`
- `DELETE /notifications/devices` — body `{ "token": "..." }`
- `GET /notifications/devices` — returns platform and timestamps only, never token material
- `POST /notifications/test` — sends a test to the authenticated user's devices and is disabled in production

Token ownership comes from the authenticated user. Registering the same browser token under another account transfers its single database record to that account. Tokens are stored encrypted with AES-256-GCM and indexed by a one-way SHA-256 digest. Keep `FCM_TOKEN_ENCRYPTION_KEY` stable; users can re-register devices after a deliberate key rotation.

## Frontend and worker

The current local Nuxt repository contains both trainer routes and client-facing routes; no separate Client PWA repository was present in the inspected sibling workspaces. The Nuxt application uses its existing generated Workbox worker. It imports `public/firebase-messaging-sw.js` for background handling, while `/firebase-messaging-config.js` serves only the public runtime config to that worker. The application requests permission only from the notification preference control on trainer Settings or client home. The FCM sender uses data-only messages so the service worker displays one background notification and foreground messages use the app toast.

## Verification boundaries

Automated local checks cover configuration absence, token encryption round-trip, URL allowlisting, and request validation. They do not verify authenticated MongoDB writes, Vercel environment configuration, browser permission UX, real FCM delivery, notification click behavior on a device, or production deployment. Those require a configured non-production Firebase project and supported HTTPS browsers.
