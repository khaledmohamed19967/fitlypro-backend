import clientService from './client.service.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    applyLocaleResponseHeaders,
    getRequestLocale,
} from '../health-reference/health-reference.locale.js';
import { AVATAR_UPLOAD_SCOPES } from '../avatars/avatar-upload.constants.js';
import {
    confirmAvatarUpload,
    createTrainerAvatarUploadIntent,
} from '../avatars/avatar-upload.service.js';

/**
 * Client Controller
 * Handles HTTP requests and sends responses
 */

/**
 * @desc    Create a new client
 * @route   POST /api/v1/clients
 * @access  Private (Trainer only)
 */
export const createClient = asyncHandler(async (req, res) => {
    // req.user is set by auth middleware
    const trainerId = req.user.id;

    const locale = getRequestLocale(req);
    const client = await clientService.createClient(req.body, trainerId, locale);

    applyLocaleResponseHeaders(res, locale);
    res.status(201).json(
        new ApiResponse(201, client, 'Client created successfully')
    );
});

/**
 * @desc    Get all clients for logged-in trainer
 * @route   GET /api/v1/clients
 * @access  Private (Trainer only)
 */
export const getMyClients = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const {
        page = 1,
        limit = 10,
        status,
        search,
        packageDuration,
        subscriptionExpiry,
        needsAttention,
    } = req.query;

    const statusFilter =
        status === 'active' || status === 'inactive' ? status : undefined;

    const allowedPackageDurations = new Set([
        '1_month',
        '3_months',
        '6_months',
        '12_months',
        'ongoing',
    ]);
    const packageDurationFilter =
        packageDuration &&
        allowedPackageDurations.has(String(packageDuration))
            ? String(packageDuration)
            : undefined;

    const allowedSubscriptionExpiry = new Set([
        'expiring_soon',
        'expires_today',
        'recently_expired',
        'expired',
        'active',
    ]);
    const subscriptionExpiryFilter =
        subscriptionExpiry &&
        allowedSubscriptionExpiry.has(String(subscriptionExpiry))
            ? String(subscriptionExpiry)
            : undefined;

    const needsAttentionFilter =
        needsAttention === true ||
        needsAttention === 'true' ||
        needsAttention === '1';

    const result = await clientService.listTrainerClients(trainerId, {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        search: search ? String(search).trim() : undefined,
        status: search ? undefined : statusFilter,
        packageDuration: search ? undefined : packageDurationFilter,
        subscriptionExpiry: subscriptionExpiryFilter,
        needsAttention: needsAttentionFilter || undefined,
    });

    res.status(200).json(
        new ApiResponse(200, result, 'Clients retrieved successfully')
    );
});

/**
 * @desc    Get client by ID
 * @route   GET /api/v1/clients/:id
 * @access  Private (Trainer only - must own the client)
 */
export const getClientById = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const locale = getRequestLocale(req);
    const client = await clientService.getClientById(clientId, trainerId, locale);

    applyLocaleResponseHeaders(res, locale);
    res.status(200).json(
        new ApiResponse(200, client, 'Client retrieved successfully')
    );
});

/**
 * @desc    Update client
 * @route   PUT /api/v1/clients/:id
 * @access  Private (Trainer only - must own the client)
 */
export const updateClient = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const locale = getRequestLocale(req);
    const client = await clientService.updateClient(
        clientId,
        req.body,
        trainerId,
        locale
    );

    applyLocaleResponseHeaders(res, locale);
    res.status(200).json(
        new ApiResponse(200, client, 'Client updated successfully')
    );
});

/**
 * @desc    Update client coaching package / fitness fields
 * @route   PUT /api/v1/clients/:id/plan
 * @access  Private (Trainer only - must own the client)
 */
export const updateClientPlan = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const locale = getRequestLocale(req);
    const client = await clientService.updateClientPlan(
        clientId,
        req.body,
        trainerId,
        locale
    );

    applyLocaleResponseHeaders(res, locale);
    res.status(200).json(
        new ApiResponse(200, client, 'Client plan updated successfully')
    );
});

/**
 * @desc    Delete client (soft delete)
 * @route   DELETE /api/v1/clients/:id
 * @access  Private (Trainer only - must own the client)
 */
export const deleteClient = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    await clientService.deleteClient(clientId, trainerId);

    res.status(200).json(
        new ApiResponse(200, null, 'Client deactivated successfully')
    );
});

/**
 * @desc    Reactivate a deactivated client
 * @route   POST /api/v1/clients/:id/reactivate
 * @access  Private (Trainer only - must own the client)
 */
export const reactivateClient = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const locale = getRequestLocale(req);
    const client = await clientService.reactivateClient(clientId, trainerId, locale);

    applyLocaleResponseHeaders(res, locale);
    res.status(200).json(
        new ApiResponse(200, client, 'Client reactivated successfully')
    );
});

/**
 * @desc    Add progress note to client
 * @route   POST /api/v1/clients/:id/progress
 * @access  Private (Trainer only - must own the client)
 */
export const addProgressNote = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;
    const clientId = req.params.id;

    const client = await clientService.addProgressNote(
        clientId,
        req.body,
        trainerId
    );

    res.status(200).json(
        new ApiResponse(200, client, 'Progress note added successfully')
    );
});

/**
 * @desc    Get trainer statistics
 * @route   GET /api/v1/clients/stats
 * @access  Private (Trainer only)
 */
export const getTrainerStats = asyncHandler(async (req, res) => {
    const trainerId = req.user.id;

    const stats = await clientService.getTrainerStats(trainerId);

    res.status(200).json(
        new ApiResponse(200, stats, 'Statistics retrieved successfully')
    );
});

/**
 * @desc    Create presigned upload intent for a new client avatar
 * @route   POST /api/v1/clients/avatar-upload-intents
 * @access  Private (Trainer only)
 */
export const createClientAvatarUploadIntent = asyncHandler(async (req, res) => {
    const result = await createTrainerAvatarUploadIntent({
        trainerId: req.user.id,
        fileName: req.body.fileName,
        contentType: req.body.contentType,
        size: req.body.size,
    });

    res.status(201).json(
        new ApiResponse(201, result, 'Avatar upload intent created successfully')
    );
});

/**
 * @desc    Confirm uploaded client avatar in R2
 * @route   POST /api/v1/clients/avatar-upload-intents/:uploadId/confirm
 * @access  Private (Trainer only)
 */
export const confirmClientAvatarUpload = asyncHandler(async (req, res) => {
    const result = await confirmAvatarUpload({
        uploadId: req.params.uploadId,
        scope: AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE,
        trainerId: req.user.id,
    });

    res.status(200).json(
        new ApiResponse(200, result, 'Avatar upload confirmed successfully')
    );
});
