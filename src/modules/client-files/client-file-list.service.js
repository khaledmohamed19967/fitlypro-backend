import mongoose from 'mongoose';
import config from '../../config/index.js';
import ClientFile from './client-file.model.js';
import { loadClientForCoachMutation } from '../clients/client.access.js';
import { ApiError } from '../../utils/ApiError.js';
import { toPublicClientFileListItem } from './client-file.presenter.js';
import ClientFolder from './client-folder.model.js';
import PromotionOperation from './promotion-operation.model.js';
import UploadAttempt from './upload-attempt.model.js';
import { isR2Configured } from '../../integrations/cloudflare-r2/r2.client.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { findActiveDeletingFileIds } from './client-deletion.helpers.js';
import { CLIENT_FILE_STATUSES } from './client-files.constants.js';

const LISTABLE_STATUSES = CLIENT_FILE_STATUSES;
const MAX_S3_KEY_BYTES = 1024;
const PREVIEW_SIGN_CONCURRENCY = 20;
const UNRESOLVED_PROMOTION_STATES = Object.freeze([
    'allocated',
    'copying',
    'outcome_unknown',
    'verified',
]);
const ACTIVE_ATTEMPT_CONFIRM_STATES = Object.freeze([
    'object_verified',
    'promotion_pending',
]);

const hasSafeOwnedStorageKey = (storageKey, trainerId, clientId) => {
    if (!trainerId || !clientId || typeof storageKey !== 'string') {
        return false;
    }

    const scopePrefix = `client-files/${String(trainerId)}/${String(clientId)}/`;
    if (!storageKey.startsWith(scopePrefix)) {
        return false;
    }

    const suffix = storageKey.slice(scopePrefix.length);
    if (
        suffix.length === 0 ||
        Buffer.byteLength(storageKey, 'utf8') > MAX_S3_KEY_BYTES ||
        storageKey.startsWith('/') ||
        storageKey.includes('://') ||
        storageKey.includes('\\') ||
        storageKey.includes('//') ||
        /[\u0000-\u001f\u007f]/.test(storageKey) ||
        storageKey.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
        return false;
    }

    return true;
};

/**
 * Determine whether a persisted ClientFile is eligible for an ephemeral listing preview URL.
 */
export const isEligibleForListingPreview = (file, { trainerId, clientId }) =>
    Boolean(
        file &&
        file.category === 'image' &&
        file.status === 'uploaded' &&
        hasSafeOwnedStorageKey(file.storageKey, trainerId, clientId)
    );

const mapWithConcurrency = async (items, concurrency, worker) => {
    if (items.length === 0) return [];
    const results = new Array(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);

    const runWorker = async () => {
        while (nextIndex < items.length) {
            const currentIndex = nextIndex;
            nextIndex += 1;
            results[currentIndex] = await worker(items[currentIndex], currentIndex);
        }
    };

    await Promise.all(Array.from({ length: workerCount }, runWorker));
    return results;
};

const buildListingPreviews = async (
    files,
    { trainerId, clientId, isR2ConfiguredFn, generatePresignedGetUrlFn }
) => {
    const previews = new Array(files.length).fill(null);
    const eligibleIndices = [];

    for (let index = 0; index < files.length; index += 1) {
        if (isEligibleForListingPreview(files[index], { trainerId, clientId })) {
            eligibleIndices.push(index);
        }
    }

    if (eligibleIndices.length === 0 || !isR2ConfiguredFn()) {
        return previews;
    }

    const expiresIn = config.clientFiles.uploadUrlExpiresIn;
    await mapWithConcurrency(eligibleIndices, PREVIEW_SIGN_CONCURRENCY, async (fileIndex) => {
        const file = files[fileIndex];
        try {
            const signed = await generatePresignedGetUrlFn({
                key: file.storageKey,
                expiresIn,
            });
            if (signed?.url && signed?.expiresAt) {
                previews[fileIndex] = {
                    previewUrl: signed.url,
                    previewUrlExpiresAt: signed.expiresAt,
                };
            }
        } catch (error) {
            console.error('Client file listing preview signing failed', {
                fileId: file?._id ? String(file._id) : null,
                statusCode: error?.statusCode ?? null,
                errorName: error?.name ?? 'Error',
                r2Operation: error?.r2Operation ?? null,
                r2Outcome: error?.r2Outcome ?? null,
            });
        }
    });

    return previews;
};

/**
 * Derive non-breaking uploadState from persisted ClientFile, PromotionOperation, and UploadAttempt state.
 * Missing expiration timestamps are handled conservatively as `intent_open` (never silently `expired`).
 */
export const deriveUploadState = (
    file,
    {
        hasUnresolvedPromotion = false,
        hasActiveAttemptClaim = false,
        attemptExpiresAt = null,
        now = new Date(),
    } = {}
) => {
    if (file?.status === 'uploaded') return 'uploaded';
    if (file?.status === 'failed') return 'failed';

    if (hasUnresolvedPromotion || hasActiveAttemptClaim) {
        return 'confirming';
    }

    const rawExpiry = file?.uploadExpiresAt ?? attemptExpiresAt ?? null;
    if (!rawExpiry) {
        return 'intent_open';
    }

    const expiryMs = new Date(rawExpiry).getTime();
    if (!Number.isFinite(expiryMs)) {
        return 'intent_open';
    }

    return expiryMs > now.getTime() ? 'intent_open' : 'expired';
};

export const resolveListingUploadStates = async (
    files,
    { trainerId, clientId, now = new Date() }
) => {
    const pendingIds = files
        .filter((file) => file.status === 'pending')
        .map((file) => file._id);

    if (pendingIds.length === 0) {
        return files.map((file) => deriveUploadState(file, { now }));
    }

    const [promotions, attempts] = await Promise.all([
        PromotionOperation.find({
            file: { $in: pendingIds },
            trainer: trainerId,
            client: clientId,
            $or: [
                { active: true },
                { state: { $in: UNRESOLVED_PROMOTION_STATES } },
            ],
        })
            .select('file state active')
            .lean(),
        UploadAttempt.find({
            file: { $in: pendingIds },
            trainer: trainerId,
            client: clientId,
        })
            .select('file state claimUntil expiresAt createdAt')
            .sort({ createdAt: -1 })
            .lean(),
    ]);

    const unresolvedPromotionFiles = new Set(
        promotions.map((promotion) => String(promotion.file))
    );
    const activeClaimFiles = new Set();
    const attemptExpiryByFile = new Map();

    for (const attempt of attempts) {
        const key = String(attempt.file);
        if (
            (attempt.claimUntil && new Date(attempt.claimUntil).getTime() > now.getTime()) ||
            ACTIVE_ATTEMPT_CONFIRM_STATES.includes(attempt.state)
        ) {
            activeClaimFiles.add(key);
        }
        if (!attemptExpiryByFile.has(key) && attempt.expiresAt) {
            attemptExpiryByFile.set(key, attempt.expiresAt);
        }
    }

    return files.map((file) => {
        const key = String(file._id);
        return deriveUploadState(file, {
            hasUnresolvedPromotion: unresolvedPromotionFiles.has(key),
            hasActiveAttemptClaim: activeClaimFiles.has(key),
            attemptExpiresAt: attemptExpiryByFile.get(key) ?? null,
            now,
        });
    });
};

/**
 * List files for a trainer-owned client within a folder (or client root).
 * Does not expose storage keys or internal operation identifiers.
 * Attaches ephemeral preview URLs post-pagination for eligible uploaded images.
 */
export const listClientFiles = async (
    {
        trainerId,
        clientId,
        folderId = 'root',
        page = 1,
        limit = 50,
        status,
    },
    dependencies = {}
) => {
    await loadClientForCoachMutation(clientId, trainerId);
    let folderObjectId = null;
    if (folderId !== 'root' && folderId != null) {
        if (!mongoose.isValidObjectId(folderId) || new mongoose.Types.ObjectId(folderId).toString() !== String(folderId)) {
            throw new ApiError(400, 'Invalid folder ID');
        }
        const folder = await ClientFolder.findOne({ _id: folderId, trainer: trainerId, client: clientId });
        if (!folder) throw new ApiError(404, 'Folder not found');
        if (folder.deletionStatus === 'deleting') {
            throw new ApiError(409, 'Folder is being deleted; retry after deletion completes');
        }
        folderObjectId = folderId;
    }
    const findDeletingIdsFn =
        dependencies.findActiveDeletingFileIds ?? findActiveDeletingFileIds;
    const deletingFileIds = await findDeletingIdsFn({ trainerId, clientId });

    const statuses = status ? [status] : LISTABLE_STATUSES;
    const filter = {
        trainer: trainerId,
        client: clientId,
        folder: folderObjectId,
        status: { $in: statuses },
        ...(deletingFileIds.length > 0 ? { _id: { $nin: deletingFileIds } } : {}),
    };
    const [files, total] = await Promise.all([
        ClientFile.find(filter)
            .sort({ name: 1, _id: 1 })
            .skip((page - 1) * limit)
            .limit(limit),
        ClientFile.countDocuments(filter),
    ]);

    const [previews, uploadStates] = await Promise.all([
        buildListingPreviews(files, {
            trainerId,
            clientId,
            isR2ConfiguredFn: dependencies.isR2Configured ?? isR2Configured,
            generatePresignedGetUrlFn:
                dependencies.generatePresignedGetUrl ??
                ((...args) => r2Storage.generatePresignedGetUrl(...args)),
        }),
        (dependencies.resolveListingUploadStates ?? resolveListingUploadStates)(files, {
            trainerId,
            clientId,
            now: dependencies.now,
        }),
    ]);

    return {
        files: files.map((file, index) =>
            toPublicClientFileListItem(file, previews[index], uploadStates[index])
        ),
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit) || 0,
        },
    };
};

export default { listClientFiles, isEligibleForListingPreview, deriveUploadState };