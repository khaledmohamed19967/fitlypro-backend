/**
 * Client folder service integration tests. Run explicitly with:
 * node scripts/test-client-folder-management.mjs --target=testing
 * Uses the designated Testing MongoDB cluster and mocks every R2 deletion.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';
import LegacyUpload from '../src/modules/client-files/legacy-upload.model.js';
import { createLegacyUploadId } from '../src/modules/client-files/legacy-upload.identity.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const createdUsers = [];
const results = [];
const originalDeleteObjects = r2Storage.deleteObjects;
const originalHeadObject = r2Storage.headObject;
const withTimeout = (promise, timeoutMs, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(
        () => reject(new Error(`${label} timed out`)),
        timeoutMs
    )),
]);

const check = async (name, callback) => {
    try {
        await callback();
        results.push({ name, ok: true });
        console.log(`PASS: ${name}`);
    } catch (error) {
        results.push({ name, ok: false });
        console.log(`FAIL: ${name} â€” ${error?.message || 'unexpected error'}`);
    }
};

const expectApiError = async (promise, statusCode) => {
    await assert.rejects(promise, (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.statusCode, statusCode);
        return true;
    });
};

const createUser = async (role, trainer) => {
    const user = await User.create({
        firstName: 'Folder',
        lastName: `${role}-${suffix.slice(0, 8)}`,
        email: `folder-${role}-${crypto.randomUUID()}@example.com`,
        password: 'FolderTestPass123',
        role,
        ...(trainer ? { trainer: trainer._id } : {}),
    });
    createdUsers.push(user._id);
    return user;
};

const createFile = async (trainer, client, folder, tag) => {
    const storageKey = `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`;
    const file = await ClientFile.create({
        trainer: trainer._id,
        client: client._id,
        folder: folder?._id ?? null,
        name: `${tag}.txt`,
        originalName: `${tag}.txt`,
        storageKey,
        mimeType: 'text/plain',
        size: 4,
        category: 'document',
        status: 'uploaded',
    });
    const bucketIdentity = `testing-${suffix}/client-files`;
    await LegacyUpload.create({
        legacyUploadId: createLegacyUploadId({ bucketIdentity, storageKey }), bucketIdentity, storageKey,
        trainerId: trainer._id, clientId: client._id, sourceFileId: file._id,
        folderId: folder?._id ?? null, folderKnown: true, origin: 'backfill',
        sourceUploadStatus: 'uploaded', expiryKnown: false, recordState: 'captured',
    });
    return file;
};

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) {
        throw new Error('Refusing to run without --target=testing');
    }
    if (
        process.env.NODE_ENV === 'production' ||
        process.env.APP_NODE_ENV === 'production' ||
        ['env:production', 'start:production'].includes(process.env.npm_lifecycle_event)
    ) {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) {
        throw new Error('Refusing to run: active Mongo host is not the Testing host');
    }
    const records = await withTimeout(
        dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`),
        8000,
        'Testing cluster DNS check'
    );
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',')
        .map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) {
        throw new Error('Refusing to run: URI hosts do not match the Testing cluster');
    }
}

let trainerA;
let trainerB;
let clientA;
let clientB;
let server;

try {
    await verifyTarget();
    console.log('PASS: Verified designated Testing MongoDB host and explicit test target');
    await mongoose.connect(config.database.url, { serverSelectionTimeoutMS: 10000 });
    await Promise.all([DeletionOperation.createIndexes(), DeletionOperationItem.createIndexes()]);
    console.log('PASS: Connected to designated Testing MongoDB cluster');
    trainerA = await createUser('trainer', null);
    trainerB = await createUser('trainer', null);
    clientA = await createUser('client', trainerA);
    clientB = await createUser('client', trainerA);

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    const apiBase = `http://127.0.0.1:${server.address().port}${config.api.prefix}/client-files`;
    const trainerToken = trainerA.generateAuthToken();
    await check('HTTP routes derive trainer ownership from authenticated user', async () => {
        const spoofed = await fetch(`${apiBase}/clients/${clientA._id}/folders`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${trainerToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name: 'Spoof attempt', trainerId: String(trainerB._id) }),
        });
        assert.equal(spoofed.status, 400);

        const created = await fetch(`${apiBase}/clients/${clientA._id}/folders`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${trainerToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name: 'Authenticated route folder' }),
        });
        assert.equal(created.status, 201);
        const json = await created.json();
        assert.equal(String(json.data.folder.trainer), String(trainerA._id));
        assert.equal(String(json.data.folder.client), String(clientA._id));
    });

    const root = await clientFolderService.createFolder({
        trainerId: trainerA._id,
        clientId: clientA._id,
        name: 'Assessments',
    });
    const child = await clientFolderService.createFolder({
        trainerId: trainerA._id,
        clientId: clientA._id,
        name: '2026',
        parentId: String(root._id),
    });
    const grandchild = await clientFolderService.createFolder({
        trainerId: trainerA._id,
        clientId: clientA._id,
        name: 'January',
        parentId: String(child._id),
    });
    const unrelated = await clientFolderService.createFolder({
        trainerId: trainerA._id,
        clientId: clientA._id,
        name: 'Unrelated',
    });
    const otherClientFolder = await clientFolderService.createFolder({
        trainerId: trainerA._id,
        clientId: clientB._id,
        name: 'Other client',
    });
    const otherTrainerClient = await createUser('client', trainerB);

    await check('Create root and nested folders', async () => {
        assert.equal(String(child.parent), String(root._id));
        assert.equal(String(grandchild.parent), String(child._id));
        assert.equal(root.parent, null);
    });
    await check('List root folders with stable sorting and pagination', async () => {
        const result = await clientFolderService.listFolders({
            trainerId: trainerA._id,
            clientId: clientA._id,
            page: 1,
            limit: 1,
        });
        assert.equal(result.folders.length, 1);
        assert.equal(result.pagination.total, 3);
        assert.equal(result.folders[0].name, 'Assessments');
    });
    await check('List child folders by parent', async () => {
        const result = await clientFolderService.listFolders({
            trainerId: trainerA._id,
            clientId: clientA._id,
            parentId: String(root._id),
        });
        assert.deepEqual(result.folders.map((folder) => String(folder._id)), [String(child._id)]);
    });
    await check('Reject cross-client parent reference', async () => {
        await expectApiError(clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Invalid reference',
            parentId: String(otherClientFolder._id),
        }), 404);
    });
    await check('Reject cross-trainer client access', async () => {
        await expectApiError(clientFolderService.listFolders({
            trainerId: trainerB._id,
            clientId: clientA._id,
        }), 403);
    });
    await check('Another client folder cannot be renamed, moved, or deleted', async () => {
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(otherClientFolder._id),
            name: 'Unauthorized rename',
        }), 404);
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(otherClientFolder._id),
            parentId: null,
        }), 404);
        await expectApiError(clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(otherClientFolder._id),
        }), 404);
        assert.ok(await ClientFolder.exists({ _id: otherClientFolder._id }));
    });
    await check('Rename folder', async () => {
        const renamed = await clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(unrelated._id),
            name: 'Renamed',
        });
        assert.equal(renamed.name, 'Renamed');
    });
    await check('Move to another parent and back to root', async () => {
        const moved = await clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(unrelated._id),
            parentId: String(root._id),
        });
        assert.equal(String(moved.parent), String(root._id));
        const toRoot = await clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(unrelated._id),
            parentId: null,
        });
        assert.equal(toRoot.parent, null);
    });
    await check('Reject moving a folder into itself', async () => {
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(root._id),
            parentId: String(root._id),
        }), 400);
    });
    await check('Reject moving a folder into a descendant', async () => {
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(child._id),
            parentId: String(grandchild._id),
        }), 400);
    });

    const targetFiles = await Promise.all([
        createFile(trainerA, clientA, root, 'root-file'),
        createFile(trainerA, clientA, child, 'child-file'),
        createFile(trainerA, clientA, grandchild, 'grandchild-file'),
    ]);
    const unrelatedFile = await createFile(trainerA, clientA, unrelated, 'unrelated-file');
    const rootLevelFile = await createFile(trainerA, clientA, null, 'root-level-file');
    let callCount = 0;
    const mockR2Objects = new Set(targetFiles.map((file) => file.storageKey));
    const requestedKeys = [];
    r2Storage.headObject = async ({ key }) => {
        if (mockR2Objects.has(key)) return { key, contentLength: 4 };
        throw new ApiError(404, 'R2 object not found');
    };
    r2Storage.deleteObjects = async ({ keys }) => {
        callCount += 1;
        requestedKeys.push(...keys);
        keys.forEach((key) => mockR2Objects.delete(key));
        return {
            complete: true,
            deleted: keys.length,
            failed: 0,
            objects: keys.map((key) => ({ key, deleted: true })),
        };
    };

    await check('Legacy R2 deletion failure preserves folder and file metadata', async () => {
        r2Storage.deleteObjects = async () => { throw new Error('mock storage failure'); };
        await expectApiError(clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(root._id),
        }), 503);
        assert.equal(await ClientFolder.countDocuments({ _id: { $in: [root._id, child._id, grandchild._id] } }), 3);
        assert.equal(await ClientFile.countDocuments({ _id: { $in: targetFiles.map((file) => file._id) } }), 3);
        assert.equal(mockR2Objects.size, 3);
    });
    await check('Partial or unconfirmed R2 results preserve all metadata', async () => {
        let partialCalls = 0;
        r2Storage.deleteObjects = async ({ keys }) => {
            const confirmed = partialCalls++ === 0;
            if (confirmed) mockR2Objects.delete(keys[0]);
            return {
                complete: confirmed,
                deleted: confirmed ? 1 : 0,
                failed: confirmed ? 0 : 1,
                objects: keys.map((key) => ({ key, deleted: confirmed })),
            };
        };
        await expectApiError(clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(root._id),
        }), 503);
        assert.equal(await ClientFolder.countDocuments({ _id: { $in: [root._id, child._id, grandchild._id] } }), 3);
        assert.equal(await ClientFile.countDocuments({ _id: { $in: targetFiles.map((file) => file._id) } }), 3);
        assert.equal(mockR2Objects.size, 2);
        assert.equal(await ClientFolder.countDocuments({
            _id: { $in: [root._id, child._id, grandchild._id] },
            deletionStatus: 'deleting',
        }), 3);
        const visibleForRetry = await clientFolderService.listFolders({
            trainerId: trainerA._id,
            clientId: clientA._id,
        });
        assert.equal(
            visibleForRetry.folders.some((folder) => String(folder._id) === String(root._id)),
            false,
            'deletion-fenced folders are hidden from browse listings',
        );
        assert.equal((await ClientFolder.findById(root._id)).deletionStatus, 'deleting');
    });
    await check('Missing, duplicate, and unconfirmed results retain retryable metadata', async () => {
        for (const response of [
            { complete: true, objects: [] },
            { complete: true, objects: [{ key: targetFiles[0].storageKey, deleted: true }, { key: targetFiles[0].storageKey, deleted: true }] },
            { complete: false, objects: targetFiles.map((file) => ({ key: file.storageKey, deleted: false, outcome: 'unconfirmed' })) },
        ]) {
            r2Storage.deleteObjects = async () => response;
            await expectApiError(clientFolderService.deleteFolder({
                trainerId: trainerA._id,
                clientId: clientA._id,
                folderId: String(root._id),
            }), 503);
            assert.equal(await ClientFolder.countDocuments({
                _id: { $in: [root._id, child._id, grandchild._id] },
                deletionStatus: 'deleting',
            }), 3);
            assert.equal(await ClientFile.countDocuments({ _id: { $in: targetFiles.map((file) => file._id) } }), 3);
        }
        assert.equal(mockR2Objects.size, 2);
    });
    await check('Recursive deletion removes multiple levels and only associated files', async () => {
        callCount = 0;
        requestedKeys.length = 0;
        r2Storage.deleteObjects = async ({ keys }) => {
            callCount += 1;
            requestedKeys.push(...keys);
            keys.forEach((key) => mockR2Objects.delete(key));
            return {
                complete: true,
                deleted: keys.length,
                failed: 0,
                objects: keys.map((key) => ({ key, deleted: true })),
            };
        };
        const result = await clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(root._id),
        });
        assert.equal(result.complete, true);
        assert.equal(result.foldersDeleted, 3);
        assert.equal(result.filesDeleted, 3);
        assert.equal(result.objectsDeleted, 3);
        assert.equal(callCount, 2);
        const targetKeys = new Set(targetFiles.map((file) => file.storageKey));
        assert.ok(requestedKeys.every((key) => targetKeys.has(key)));
        assert.equal(await DeletionOperationItem.countDocuments({
            destinationKey: { $in: [...targetKeys] },
            state: { $in: ['verified', 'legacy_deleted'] },
        }), 3);
        assert.equal(mockR2Objects.size, 0);
        assert.equal(await ClientFolder.countDocuments({ _id: { $in: [root._id, child._id, grandchild._id] } }), 0);
        assert.equal(await ClientFile.countDocuments({ _id: { $in: targetFiles.map((file) => file._id) } }), 0);
        assert.ok(await ClientFolder.exists({ _id: unrelated._id }));
        assert.ok(await ClientFile.exists({ _id: unrelatedFile._id }));
        assert.ok(await ClientFile.exists({ _id: rootLevelFile._id }));
        assert.ok(await ClientFolder.exists({ _id: otherClientFolder._id }));
        assert.ok(await User.exists({ _id: otherTrainerClient._id }));
    });

    await check('Transaction unavailable fails before any R2 call', async () => {
        const transactionRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'No transaction',
        });
        const transactionFile = await createFile(trainerA, clientA, transactionRoot, 'no-transaction');
        const originalGetClient = mongoose.connection.getClient;
        const beforeCalls = callCount;
        mongoose.connection.getClient = () => ({ topology: { description: { type: 'Single' } } });
        try {
            await expectApiError(clientFolderService.deleteFolder({
                trainerId: trainerA._id,
                clientId: clientA._id,
                folderId: String(transactionRoot._id),
            }), 503);
        } finally {
            mongoose.connection.getClient = originalGetClient;
        }
        assert.equal(callCount, beforeCalls);
        assert.equal(await ClientFolder.exists({ _id: transactionRoot._id, deletionStatus: 'active' }) !== null, true);
        assert.ok(await ClientFile.exists({ _id: transactionFile._id }));
    });

    await check('Transaction start failure preserves active metadata and avoids R2', async () => {
        const transactionRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Session start failure',
        });
        const transactionFile = await createFile(trainerA, clientA, transactionRoot, 'session-failure');
        const originalStartSession = mongoose.startSession;
        const beforeCalls = callCount;
        mongoose.startSession = async () => { throw new Error('mock session start failure'); };
        try {
            await expectApiError(clientFolderService.deleteFolder({
                trainerId: trainerA._id,
                clientId: clientA._id,
                folderId: String(transactionRoot._id),
            }), 503);
        } finally {
            mongoose.startSession = originalStartSession;
        }
        assert.equal(callCount, beforeCalls);
        assert.ok(await ClientFolder.exists({ _id: transactionRoot._id, deletionStatus: 'active' }));
        assert.ok(await ClientFile.exists({ _id: transactionFile._id }));
    });

    await check('Mongo transaction failure after R2 success retains deleting metadata for retry', async () => {
        const transactionRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Metadata transaction failure',
        });
        const transactionFile = await createFile(trainerA, clientA, transactionRoot, 'metadata-failure');
        mockR2Objects.add(transactionFile.storageKey);
        const originalDeleteMany = ClientFolder.deleteMany;
        r2Storage.deleteObjects = async ({ keys }) => {
            keys.forEach((key) => mockR2Objects.delete(key));
            return {
                complete: true,
                deleted: keys.length,
                failed: 0,
                objects: keys.map((key) => ({ key, deleted: true })),
            };
        };
        ClientFolder.deleteMany = async () => { throw new Error('mock metadata deletion failure'); };
        try {
            await expectApiError(clientFolderService.deleteFolder({
                trainerId: trainerA._id,
                clientId: clientA._id,
                folderId: String(transactionRoot._id),
            }), 503);
        } finally {
            ClientFolder.deleteMany = originalDeleteMany;
        }
        assert.equal(mockR2Objects.has(transactionFile.storageKey), false);
        assert.ok(await ClientFolder.exists({ _id: transactionRoot._id, deletionStatus: 'deleting' }));
        assert.ok(await ClientFile.exists({ _id: transactionFile._id }));

        await clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(transactionRoot._id),
        });
        assert.equal(await ClientFolder.exists({ _id: transactionRoot._id }), null);
        assert.equal(await ClientFile.exists({ _id: transactionFile._id }), null);
    });

    await check('Deletion claim blocks concurrent create, rename, and move across instances', async () => {
        const deletingRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Concurrent deletion',
        });
        const childToMove = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Child during delete',
            parentId: String(deletingRoot._id),
        });
        await createFile(trainerA, clientA, deletingRoot, 'concurrent-delete');
        let releaseFirstR2Call;
        let firstR2Started;
        const firstStarted = new Promise((resolve) => { firstR2Started = resolve; });
        const holdFirst = new Promise((resolve) => { releaseFirstR2Call = resolve; });
        let concurrentCalls = 0;
        r2Storage.deleteObjects = async ({ keys }) => {
            concurrentCalls += 1;
            if (concurrentCalls === 1) {
                firstR2Started();
                await holdFirst;
            }
            keys.forEach((key) => mockR2Objects.delete(key));
            return {
                complete: true,
                deleted: keys.length,
                failed: 0,
                objects: keys.map((key) => ({ key, deleted: true })),
            };
        };
        const firstDelete = clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(deletingRoot._id),
        });
        try {
        await firstStarted;
        const claimedRoot = await ClientFolder.findById(deletingRoot._id).select('deletionStatus');
        assert.equal(claimedRoot.deletionStatus, 'deleting');
        const duringDeletion = await clientFolderService.listFolders({
            trainerId: trainerA._id,
            clientId: clientA._id,
        });
            assert.equal(
                duringDeletion.folders.some((folder) => String(folder._id) === String(deletingRoot._id)),
                false,
                'deletion-fenced folders are hidden from browse listings',
            );
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(deletingRoot._id),
            name: 'Concurrent rename rejected',
        }), 409);
        await expectApiError(clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Concurrent child rejected',
            parentId: String(deletingRoot._id),
        }), 409);
        console.log('PASS: Creating under a deleting subtree is blocked');
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(childToMove._id),
            parentId: null,
        }), 409);
        console.log('PASS: Moving out of a deleting subtree is blocked');
        await expectApiError(clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(unrelated._id),
            parentId: String(deletingRoot._id),
        }), 409);
        console.log('PASS: Moving into a deleting subtree is blocked');

        await expectApiError(clientFolderService.deleteFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(deletingRoot._id),
        }), 409);
        releaseFirstR2Call();
        await firstDelete;
        assert.equal(await ClientFolder.exists({ _id: deletingRoot._id }), null);
        assert.equal(await ClientFolder.exists({ _id: childToMove._id }), null);
        } finally {
            releaseFirstR2Call();
        }
    });

    await check('Expired deletion lease cannot commit stale item state; retry reconciles it', async () => {
        const staleRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id, clientId: clientA._id, name: 'Stale worker',
        });
        const staleFile = await createFile(trainerA, clientA, staleRoot, 'stale-worker');
        mockR2Objects.add(staleFile.storageKey);
        let releaseRequest;
        let notifyRequest;
        const requestStarted = new Promise((resolve) => { notifyRequest = resolve; });
        const requestGate = new Promise((resolve) => { releaseRequest = resolve; });
        r2Storage.deleteObjects = async ({ keys }) => {
            notifyRequest();
            await requestGate;
            keys.forEach((key) => mockR2Objects.delete(key));
            return { complete: true, deleted: keys.length, failed: 0, objects: keys.map((key) => ({ key, deleted: true })) };
        };
        const staleWork = clientFolderService.deleteFolder({
            trainerId: trainerA._id, clientId: clientA._id, folderId: String(staleRoot._id),
        });
        try {
            await requestStarted;
            const operation = await DeletionOperation.findOne({ rootFolder: staleRoot._id, active: true }).select('+leaseToken');
            operation.leaseToken = crypto.randomUUID();
            operation.leaseUntil = new Date(Date.now() + 60_000);
            operation.version += 1;
            await operation.save();
            releaseRequest();
            await expectApiError(staleWork, 409);
            assert.ok(await ClientFolder.exists({ _id: staleRoot._id, deletionStatus: 'deleting' }));
            assert.ok(await ClientFile.exists({ _id: staleFile._id }));

            operation.leaseUntil = new Date(Date.now() - 1);
            await operation.save();
            r2Storage.deleteObjects = async ({ keys }) => {
                keys.forEach((key) => mockR2Objects.delete(key));
                return { complete: true, deleted: keys.length, failed: 0, objects: keys.map((key) => ({ key, deleted: true })) };
            };
            const recovered = await clientFolderService.deleteFolder({
                trainerId: trainerA._id, clientId: clientA._id, folderId: String(staleRoot._id),
            });
            assert.equal(recovered.complete, true);
            assert.equal(await ClientFolder.exists({ _id: staleRoot._id }), null);
            assert.equal(await ClientFile.exists({ _id: staleFile._id }), null);
        } finally {
            releaseRequest();
        }
    });

    await check('Empty folder deletion completes without storage work', async () => {
        const empty = await clientFolderService.createFolder({
            trainerId: trainerA._id, clientId: clientA._id, name: 'Empty folder',
        });
        let storageCalls = 0;
        r2Storage.deleteObjects = async () => { storageCalls += 1; throw new Error('unexpected storage request'); };
        const result = await clientFolderService.deleteFolder({
            trainerId: trainerA._id, clientId: clientA._id, folderId: String(empty._id),
        });
        assert.equal(result.complete, true);
        assert.equal(result.objectsDeleted, 0);
        assert.equal(storageCalls, 0);
        assert.equal(await ClientFolder.exists({ _id: empty._id }), null);
    });

    await check('Deletion progress is bounded and continuations resume the same operation', async () => {
        const largeRoot = await clientFolderService.createFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            name: 'Bounded deletion',
        });
        const largeFiles = Array.from({ length: config.clientFiles.deletionBatchSize + 2 }, (_, index) => ({
            trainer: trainerA._id,
            client: clientA._id,
            folder: largeRoot._id,
            name: `batch-${index}.txt`,
            originalName: `batch-${index}.txt`,
            storageKey: `client-files/${trainerA._id}/${clientA._id}/${crypto.randomUUID()}`,
            mimeType: 'text/plain',
            size: 4,
            category: 'document',
            status: 'uploaded',
        }));
        const insertedFiles = await ClientFile.insertMany(largeFiles);
        insertedFiles.forEach((file) => mockR2Objects.add(file.storageKey));
        const bucketIdentity = `testing-${suffix}/client-files`;
        await LegacyUpload.insertMany(insertedFiles.map((file) => ({
            legacyUploadId: createLegacyUploadId({ bucketIdentity, storageKey: file.storageKey }), bucketIdentity,
            storageKey: file.storageKey, trainerId: trainerA._id, clientId: clientA._id,
            sourceFileId: file._id, folderId: largeRoot._id, folderKnown: true,
            origin: 'backfill', sourceUploadStatus: 'uploaded', expiryKnown: false, recordState: 'captured',
        })));
        const batchSizes = [];
        r2Storage.deleteObjects = async ({ keys }) => {
            batchSizes.push(keys.length);
            keys.forEach((key) => mockR2Objects.delete(key));
            return {
                complete: true,
                deleted: keys.length,
                failed: 0,
                objects: keys.map((key) => ({ key, deleted: true })),
            };
        };
        const firstResponse = await fetch(`${apiBase}/clients/${clientA._id}/folders/${largeRoot._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${trainerToken}` },
        });
        assert.equal(firstResponse.status, 202);
        const first = (await firstResponse.json()).data;
        assert.equal(first.complete, false);
        assert.equal(first.continuationRequired, true);
        assert.equal(first.processedItems, config.clientFiles.deletionBatchSize);
        assert.equal(first.remainingItems, 2);
        assert.ok(await ClientFolder.exists({ _id: largeRoot._id, deletionStatus: 'deleting' }));
        assert.equal(await ClientFile.countDocuments({ folder: largeRoot._id }), largeFiles.length);

        const secondResponse = await fetch(`${apiBase}/clients/${clientA._id}/folders/${largeRoot._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${trainerToken}` },
        });
        assert.equal(secondResponse.status, 200);
        const second = (await secondResponse.json()).data;
        assert.equal(second.operationId, first.operationId);
        assert.equal(second.complete, true);
        assert.equal(second.filesDeleted, largeFiles.length);
        assert.equal(batchSizes.length, largeFiles.length);
        assert.ok(batchSizes.every((size) => size === 1));
        assert.equal(await ClientFile.countDocuments({ folder: largeRoot._id }), 0);
        assert.equal(await ClientFolder.exists({ _id: largeRoot._id }), null);
    });

    await check('Legacy folders without deletion state remain visible and mutable', async () => {
        const legacyFolderId = new mongoose.Types.ObjectId();
        await ClientFolder.collection.insertOne({
            _id: legacyFolderId,
            trainer: trainerA._id,
            client: clientA._id,
            name: 'Legacy folder',
            parent: null,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const listing = await clientFolderService.listFolders({
            trainerId: trainerA._id,
            clientId: clientA._id,
        });
        assert.ok(listing.folders.some((folder) => String(folder._id) === String(legacyFolderId)));
        const renamed = await clientFolderService.updateFolder({
            trainerId: trainerA._id,
            clientId: clientA._id,
            folderId: String(legacyFolderId),
            name: 'Legacy renamed',
        });
        assert.equal(renamed.name, 'Legacy renamed');
    });
} finally {
    r2Storage.deleteObjects = originalDeleteObjects;
    r2Storage.headObject = originalHeadObject;
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    if (mongoose.connection.readyState === 1) {
        // Trainer IDs were createdUsers too; remove client-owned fixture docs.
        const userIds = [...createdUsers];
        await ClientFile.deleteMany({ client: { $in: userIds } });
        await ClientFolder.deleteMany({ client: { $in: userIds } });
        await User.deleteMany({ _id: { $in: userIds } });
        const [remainingFiles, remainingFolders, remainingUsers] = await Promise.all([
            ClientFile.countDocuments({ client: { $in: userIds } }),
            ClientFolder.countDocuments({ client: { $in: userIds } }),
            User.countDocuments({ _id: { $in: userIds } }),
        ]);
        if (remainingFiles || remainingFolders || remainingUsers) {
            throw new Error('Testing database fixture cleanup was incomplete');
        }
        console.log('PASS: Testing database fixtures cleaned');
        await mongoose.disconnect();
    } else if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect().catch(() => {});
    }
}

const failed = results.filter((result) => !result.ok);
console.log(`Total: ${results.length}, Passed: ${results.length - failed.length}, Failed: ${failed.length}`);
process.exit(failed.length ? 1 : 0);

