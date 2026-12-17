import User from '../users/user.model.js';
import userService from '../users/user.service.js';
import { checkEmailUnique, checkUserActive } from '../users/user.helpers.js';
import { verifyPassword, findUserForAuth, findUserByIdWithPassword } from './auth.helpers.js';
import { resolvePublicRegistrationRole } from './auth.registration-role.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    attachSignedAvatarToProfile,
    clearTrainerSelfAvatar,
    confirmAndAssignTrainerSelfAvatar,
    createTrainerSelfAvatarUploadIntent,
} from '../avatars/avatar-upload.service.js';

// =========================================================================
// Service Methods
// =========================================================================

/**
 * Register a new user (public self-registration).
 * Allowed roles: client (default) or trainer. Input "coach" maps to trainer.
 * Admin and other privilege fields are never accepted from the client.
 */
const register = async (userData) => {
    // 1. Validate uniqueness
    await checkEmailUnique(userData.email);

    // 2. Resolve role server-side (do not persist arbitrary client-supplied roles)
    const role = resolvePublicRegistrationRole(userData.role);

    const user = await User.create({
        firstName: userData.firstName,
        lastName: userData.lastName,
        email: userData.email,
        password: userData.password,
        phone: userData.phone,
        phoneCountryIso: userData.phoneCountryIso,
        phoneCountryCode: userData.phoneCountryCode,
        dateOfBirth: userData.dateOfBirth,
        gender: userData.gender,
        role,
    });

    // 3. Generate token
    const token = user.generateAuthToken();

    return {
        user: user.getPublicProfile(),
        token,
    };
};

/**
 * Login user
 */
const login = async (email, password) => {
    // 1. Find user (delegated to user service)
    const user = await findUserForAuth(email);

    // 2. Check status (delegated to user service)
    checkUserActive(user);

    // 3. Verify credentials
    await verifyPassword(user, password);

    // 4. Generate token
    const token = user.generateAuthToken();
    const publicUser = await attachSignedAvatarToProfile(
        user.getPublicProfile(),
        user.avatarKey
    );

    return {
        user: publicUser,
        token,
    };
};

/**
 * Get current user profile
 */
const getProfile = async (userId) => {
    const user = await User.findById(userId).select('+avatarKey -__v');
    if (!user) {
        throw new ApiError(404, 'User not found');
    }
    return attachSignedAvatarToProfile(user.getPublicProfile(), user.avatarKey);
};

/**
 * Update current user profile fields
 */
const updateProfile = async (userId, updateData) => {
    const payload = {};
    if (updateData.firstName !== undefined) payload.firstName = updateData.firstName;
    if (updateData.lastName !== undefined) payload.lastName = updateData.lastName;
    if (updateData.email !== undefined) payload.email = updateData.email;

    /**
     * Joi empty-phone contract sets `phone` to undefined while keeping the own key.
     * Detect clear via hasOwnProperty so `phone: '' | null | undefined` all clear.
     */
    const phoneSubmitted = Object.prototype.hasOwnProperty.call(updateData, 'phone');
    const clearPhone = phoneSubmitted && (updateData.phone === '' || updateData.phone == null);

    if (phoneSubmitted && !clearPhone) {
        payload.phone = updateData.phone;
        if (updateData.phoneCountryIso !== undefined) {
            payload.phoneCountryIso = updateData.phoneCountryIso;
        }
        if (updateData.phoneCountryCode !== undefined) {
            payload.phoneCountryCode = updateData.phoneCountryCode;
        }
    }

    if (updateData.email) {
        await checkEmailUnique(updateData.email, userId);
    }

    const user = await User.findById(userId).select('+avatarKey');
    if (!user) {
        throw new ApiError(404, 'User not found');
    }

    Object.assign(user, payload);
    if (clearPhone) {
        // Assigning undefined → Mongoose $unset on save (do not persist null placeholders).
        user.phone = undefined;
        user.phoneCountryIso = undefined;
        user.phoneCountryCode = undefined;
    } else if (
        phoneSubmitted &&
        updateData.phoneCountryIso === undefined &&
        updateData.phoneCountryCode === undefined
    ) {
        /**
         * Legacy-only phone write: validated body has phone but cleared country
         * fields (undefined). Object.assign skips those keys, so stale ISO/code
         * must be $unset explicitly.
         */
        user.phoneCountryIso = undefined;
        user.phoneCountryCode = undefined;
    }
    await user.save();

    return attachSignedAvatarToProfile(user.getPublicProfile(), user.avatarKey);
};

/**
 * Update user password
 */
const createSelfAvatarUploadIntent = async (trainerId, body) =>
    createTrainerSelfAvatarUploadIntent({
        trainerId,
        fileName: body.fileName,
        contentType: body.contentType,
        size: body.size,
    });

const confirmSelfAvatarUpload = async (trainerId, uploadId) =>
    confirmAndAssignTrainerSelfAvatar({ trainerId, uploadId });

const clearSelfAvatar = async (trainerId) => clearTrainerSelfAvatar({ trainerId });

const updatePassword = async (userId, currentPassword, newPassword) => {
    // 1. Find user with password
    const user = await findUserByIdWithPassword(userId);

    // 2. Verify current password
    await verifyPassword(user, currentPassword, 'Current password is incorrect');

    // 3. Update password
    user.password = newPassword;
    await user.save();

    return {
        message: 'Password updated successfully',
    };
};

export default {
    register,
    login,
    getProfile,
    updateProfile,
    updatePassword,
    createSelfAvatarUploadIntent,
    confirmSelfAvatarUpload,
    clearSelfAvatar,
};
