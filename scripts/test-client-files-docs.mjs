import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const apiDocs = await readFile(new URL('../docs/client-files/CLIENT_FILES_API.md', import.meta.url), 'utf8');
for (const fragment of [
    'POST /clients/:clientId/uploads',
    'POST /clients/:clientId/uploads/:fileId/confirm',
    'GET /clients/:clientId/files/:fileId/download-url',
    'continuationRequired',
    'requiredHeaders',
]) {
    assert.ok(apiDocs.includes(fragment), `CLIENT_FILES_API.md must document ${fragment}`);
}
assert.ok(apiDocs.includes('never') || apiDocs.includes('never**'), 'API doc must state storage keys are not exposed');

const docs = await readFile(new URL('../docs/storage/CLOUDFLARE_R2.md', import.meta.url), 'utf8');
const storage = await readFile(new URL('../src/integrations/cloudflare-r2/r2.storage.js', import.meta.url), 'utf8');
const corsExample = docs.match(/```json\s*([\s\S]*?)```/);
assert.ok(corsExample, 'R2 docs must include a JSON CORS example');
const cors = JSON.parse(corsExample[1]);
assert.ok(Array.isArray(cors) && cors.length === 1);
assert.deepEqual(cors[0].AllowedMethods, ['PUT']);
assert.ok(cors[0].AllowedOrigins.some((origin) => origin.includes('<your-frontend-origin>')));
const allowed = new Set(cors[0].AllowedHeaders.map((header) => header.toLowerCase()));
for (const header of ['content-type', 'if-none-match', 'x-amz-meta-upload-attempt-id']) {
    assert.ok(allowed.has(header), `CORS example must allow ${header}`);
}
for (const header of ['content-type', 'if-none-match', 'x-amz-meta-upload-attempt-id']) {
    assert.ok(storage.toLowerCase().includes(header), `Signer must bind ${header}`);
}
assert.ok(Number.isInteger(cors[0].MaxAgeSeconds) && cors[0].MaxAgeSeconds > 0);
assert.equal('ExposeHeaders' in cors[0], false, 'No exposed response headers are needed by the current browser flow');
console.log('PASS: documented CORS example matches the staging signer and exposes no unnecessary response headers');
