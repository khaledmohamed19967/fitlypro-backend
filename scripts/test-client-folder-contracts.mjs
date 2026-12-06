import assert from 'node:assert/strict';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import clientFolderService, {
    __testables as folderServiceTestables,
} from '../src/modules/client-files/client-folder.service.js';
import {
    validateCreateClientFolderBody,
    validateListClientFoldersQuery,
    validateUpdateClientFolderBody,
} from '../src/modules/client-files/client-folder.validator.js';
import { ApiError } from '../src/utils/ApiError.js';

const originalDeleteObjects = r2Storage.deleteObjects;
const originalHeadObject = r2Storage.headObject;
const keyA = 'client-files/trainer/client/a';
const keyB = 'client-files/trainer/client/b';
const files = [{ storageKey: keyA }, { storageKey: keyB }];
let headReportsPresent = true;

const validate = (schema, value) => schema.validate(value, {
    abortEarly: false,
    stripUnknown: true,
});

assert.equal(validate(validateCreateClientFolderBody, { name: '  Plan  ' }).error, undefined);
assert.equal(validate(validateCreateClientFolderBody, { name: '   ' }).error !== undefined, true);
assert.equal(validate(validateUpdateClientFolderBody, { parentId: null }).error, undefined);
assert.equal(validate(validateUpdateClientFolderBody, {}).error !== undefined, true);
assert.equal(validate(validateUpdateClientFolderBody, { trainer: 'spoofed' }).error !== undefined, true);
assert.equal(validate(validateCreateClientFolderBody, { name: 'Folder', trainerId: 'spoofed' }).error !== undefined, true);
assert.equal(validate(validateListClientFoldersQuery, { parentId: 'root', page: '2' }).error, undefined);
console.log('PASS: Folder body and listing query validation');

try {
    r2Storage.headObject = async ({ key }) => {
        if (headReportsPresent) return { key };
        throw new ApiError(404, 'R2 object not found');
    };
    let calls = 0;
    r2Storage.deleteObjects = async ({ keys }) => {
        calls += 1;
        return {
            complete: true,
            deleted: keys.length,
            failed: 0,
            objects: keys.map((key) => ({ key, deleted: true })),
        };
    };
    assert.equal(await folderServiceTestables.deleteR2Objects(files), 2);
    assert.equal(await folderServiceTestables.deleteR2Objects(files), 2);
    assert.equal(calls, 2);
    console.log('PASS: Confirmed R2 deletions and safe manual retry contract');

    r2Storage.deleteObjects = async ({ keys }) => ({
        complete: false,
        deleted: 1,
        failed: keys.length - 1,
        objects: keys.map((key, index) => ({
            key,
            deleted: index === 0,
            outcome: index === 0 ? undefined : 'unconfirmed',
        })),
    });
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) =>
        error instanceof ApiError && error.statusCode === 502
    );
    console.log('PASS: Explicit partial and unconfirmed results rejected');

    r2Storage.deleteObjects = async ({ keys }) => ({
        complete: false,
        deleted: 0,
        failed: keys.length,
        objects: keys.map((key) => ({
            key,
            deleted: false,
            outcome: 'unconfirmed',
            code: 'ACCESS_DENIED',
        })),
    });
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) =>
        error instanceof ApiError && error.statusCode === 502
    );
    console.log('PASS: Explicit per-key R2 errors remain unconfirmed while objects exist');

    r2Storage.deleteObjects = async () => ({ complete: true, objects: [] });
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) =>
        error instanceof ApiError && error.statusCode === 502
    );
    console.log('PASS: Missing per-object results rejected');

    r2Storage.deleteObjects = async ({ keys }) => ({
        complete: true,
        objects: [
            { key: keys[0], deleted: true },
            { key: keys[0], deleted: true },
        ],
    });
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) =>
        error instanceof ApiError && error.statusCode === 502
    );
    console.log('PASS: Duplicate or mismatched per-object results rejected');

    r2Storage.deleteObjects = async () => { throw new Error('ambiguous provider result'); };
    headReportsPresent = false;
    assert.equal(await folderServiceTestables.deleteR2Objects(files), 2);
    console.log('PASS: HeadObject confirms objects absent after ambiguous R2 error');
    headReportsPresent = true;

    r2Storage.deleteObjects = async ({ keys }) => ({
        complete: false,
        deleted: keys.length,
        failed: 0,
        objects: keys.map((key) => ({ key, deleted: true })),
    });
    headReportsPresent = false;
    assert.equal(await folderServiceTestables.deleteR2Objects(files), 2);
    console.log('PASS: Incomplete batch envelope is reconciled only after HeadObject confirms absence');
    headReportsPresent = true;

    r2Storage.deleteObjects = async () => { throw new Error('ambiguous provider result'); };
    r2Storage.headObject = async () => { throw new ApiError(502, 'R2 unavailable'); };
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) =>
        error instanceof ApiError && error.statusCode === 502
    );
    console.log('PASS: HeadObject provider failure leaves deletion unconfirmed');
    r2Storage.headObject = async ({ key }) => ({ key });

    const sizes = [];
    r2Storage.deleteObjects = async ({ keys }) => {
        sizes.push(keys.length);
        return {
            complete: true,
            deleted: keys.length,
            failed: 0,
            objects: keys.map((key) => ({ key, deleted: true })),
        };
    };
    const largeFileSet = Array.from({ length: 1001 }, (_, index) => ({
        storageKey: `client-files/trainer/client/object-${index}`,
    }));
    assert.equal(await folderServiceTestables.deleteR2Objects(largeFileSet), 1001);
    assert.deepEqual(sizes, [1000, 1]);
    console.log('PASS: R2 deletion batches respect the 1,000-key limit');

    r2Storage.deleteObjects = async () => { throw new Error('provider internals'); };
    await assert.rejects(folderServiceTestables.deleteR2Objects(files), (error) => {
        assert.equal(error.statusCode, 502);
        assert.equal(error.message.includes('provider internals'), false);
        return true;
    });
    console.log('PASS: Storage failure is sanitized and does not leak provider details');
} finally {
    r2Storage.deleteObjects = originalDeleteObjects;
    r2Storage.headObject = originalHeadObject;
}

assert.equal(typeof clientFolderService.deleteFolder, 'function');
