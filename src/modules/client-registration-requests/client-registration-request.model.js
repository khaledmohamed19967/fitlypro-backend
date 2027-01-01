import mongoose from 'mongoose';
import { CLIENT_REGISTRATION_REQUEST_STATUSES } from './client-registration-request.constants.js';
import { ALL_BODY_PHOTO_TYPES } from '../prospect-body-photos/prospect-body-photo.constants.js';
import {
    NUTRITION_LIST_ITEM_MAX_LENGTH,
    NUTRITION_LIST_MAX_ITEMS,
} from '../nutrition-profiles/nutrition-profile.constants.js';

/**
 * Prospect-submitted registration payload awaiting coach approval.
 * Mirrors Add Client fields except password (never collected at this stage).
 * Approving the request creates the client User. Rejection does not.
 */
const objectIdArray = {
    type: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'HealthReferenceOption',
        },
    ],
    default: [],
};

const bodyPhotoSlotSchema = new mongoose.Schema(
    {
        uploadId: {
            type: String,
            required: true,
        },
        photoType: {
            type: String,
            enum: ALL_BODY_PHOTO_TYPES,
            required: true,
        },
        objectKey: {
            type: String,
            required: true,
            select: false,
        },
        contentType: {
            type: String,
            enum: ['image/jpeg', 'image/png'],
            required: true,
        },
        size: {
            type: Number,
            required: true,
        },
        originalName: {
            type: String,
            required: true,
        },
        promotedFileId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFile',
            default: null,
        },
        promotionStatus: {
            type: String,
            enum: ['pending', 'in_progress', 'promoted', 'failed'],
            default: 'pending',
        },
    },
    { _id: false }
);

const clientRegistrationRequestSchema = new mongoose.Schema(
    {
        invitationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientProspectInvitation',
            required: [true, 'Invitation ID is required'],
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Trainer ID is required'],
            index: true,
        },

        // --- Personal (Add Client) ---
        firstName: {
            type: String,
            required: [true, 'First name is required'],
            trim: true,
            minlength: [2, 'First name must be at least 2 characters'],
            maxlength: [50, 'First name cannot exceed 50 characters'],
        },
        lastName: {
            type: String,
            required: [true, 'Last name is required'],
            trim: true,
            minlength: [2, 'Last name must be at least 2 characters'],
            maxlength: [50, 'Last name cannot exceed 50 characters'],
        },
        email: {
            type: String,
            required: [true, 'Email is required'],
            lowercase: true,
            trim: true,
        },
        /**
         * Optional phone: legacy digits-only OR structured E.164 (`+…`).
         * phoneCountryIso / phoneCountryCode set only for structured writes.
         */
        phone: {
            type: String,
            trim: true,
            validate: {
                validator(value) {
                    if (value == null || value === '') return true;
                    return (
                        /^[0-9]{10,15}$/.test(value) ||
                        /^\+[1-9]\d{6,14}$/.test(value)
                    );
                },
                message: 'Please provide a valid phone number',
            },
        },
        phoneCountryIso: {
            type: String,
            trim: true,
            uppercase: true,
            default: null,
            validate: {
                validator(value) {
                    if (value == null || value === '') return true;
                    return /^[A-Z]{2}$/.test(value);
                },
                message: 'Phone country must be an ISO 3166-1 alpha-2 code',
            },
        },
        phoneCountryCode: {
            type: String,
            trim: true,
            default: null,
            validate: {
                validator(value) {
                    if (value == null || value === '') return true;
                    return /^\+[1-9]\d{0,3}$/.test(value);
                },
                message: 'Phone country code must look like +20',
            },
        },
        dateOfBirth: {
            type: Date,
        },
        gender: {
            type: String,
            enum: ['male', 'female', 'other'],
        },
        avatarKey: {
            type: String,
            default: null,
            select: false,
            validate: {
                validator(value) {
                    if (value == null || value === '') return true;
                    return /^profile-avatars\/prospect\/[a-f0-9]{24}\/[0-9a-f-]{36}\.(jpg|png)$/i.test(
                        value
                    );
                },
                message: 'Invalid prospect avatar storage reference',
            },
        },

        // --- Fitness ---
        primaryFitnessGoal: {
            type: String,
            required: [true, 'Primary fitness goal is required'],
            enum: [
                'weight_loss',
                'muscle_gain',
                'general_fitness',
                'endurance',
                'strength',
                'flexibility',
                'sports_performance',
                'rehabilitation',
            ],
        },
        currentWeight: {
            type: Number,
            min: [20, 'Current weight must be at least 20 kg'],
            max: [300, 'Current weight cannot exceed 300 kg'],
        },
        targetWeight: {
            type: Number,
            min: [20, 'Target weight must be at least 20 kg'],
            max: [300, 'Target weight cannot exceed 300 kg'],
        },
        height: {
            type: Number,
            min: [50, 'Height must be at least 50 cm'],
            max: [250, 'Height cannot exceed 250 cm'],
        },
        experienceLevel: {
            type: String,
            enum: ['beginner', 'intermediate', 'advanced', 'expert'],
        },

        // --- Program ---
        programType: {
            type: String,
            enum: [
                'personal_training',
                'group_training',
                'online_coaching',
                'nutrition_only',
                'hybrid',
            ],
        },
        sessionsPerWeek: {
            type: Number,
            min: [1, 'Sessions per week must be at least 1'],
            max: [7, 'Sessions per week cannot exceed 7'],
        },
        startDate: {
            type: Date,
        },
        packageDuration: {
            type: String,
            enum: ['1_month', '3_months', '6_months', '12_months', 'ongoing'],
        },
        endDate: {
            type: Date,
        },

        // --- Additional / health ---
        additionalNotes: {
            type: String,
            maxlength: [1000, 'Additional notes cannot exceed 1000 characters'],
        },
        medicalConditions: {
            type: String,
            maxlength: [500, 'Medical conditions cannot exceed 500 characters'],
        },
        medicalConditionOptionIds: objectIdArray,
        medicalConditionOther: {
            type: String,
            trim: true,
            maxlength: [500, 'Medical condition details cannot exceed 500 characters'],
            default: null,
        },
        injuries: {
            type: String,
            maxlength: [500, 'Injuries cannot exceed 500 characters'],
        },
        injuryAreaOptionIds: objectIdArray,
        injuryDetails: {
            type: String,
            trim: true,
            maxlength: [500, 'Injury details cannot exceed 500 characters'],
            default: null,
        },
        allergyOptionIds: objectIdArray,
        allergies: {
            type: [String],
            default: [],
            validate: {
                validator(arr) {
                    return (
                        Array.isArray(arr) &&
                        arr.length <= NUTRITION_LIST_MAX_ITEMS &&
                        arr.every(
                            (s) =>
                                typeof s === 'string' &&
                                s.trim().length > 0 &&
                                s.trim().length <= NUTRITION_LIST_ITEM_MAX_LENGTH
                        )
                    );
                },
                message: `Each allergy must be a string up to ${NUTRITION_LIST_ITEM_MAX_LENGTH} characters`,
            },
        },
        dietaryRestrictionOptionIds: objectIdArray,

        // --- Approval workflow ---
        approvalStatus: {
            type: String,
            required: true,
            enum: {
                values: CLIENT_REGISTRATION_REQUEST_STATUSES,
                message: 'Status must be pending, approved, or rejected',
            },
            default: 'pending',
            index: true,
        },
        /** Set when coach approves and User is created (Phase 3+). */
        createdUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        /**
         * Password invitation created for this approval.
         * Coordinates concurrent approvals so only one createInvitation runs.
         */
        passwordInvitationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientInvitation',
            default: null,
        },
        /**
         * Short-lived claim while invitation creation is in progress.
         * Cleared on success/failure; stale claims are reclaimable.
         */
        passwordInvitationClaimedAt: {
            type: Date,
            default: null,
        },
        reviewedAt: {
            type: Date,
            default: null,
        },
        reviewedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        rejectionReason: {
            type: String,
            trim: true,
            maxlength: [500, 'Rejection reason cannot exceed 500 characters'],
            default: null,
        },
        photosFolderId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFolder',
            default: null,
        },
        bodyPhotoPromotionClaimedAt: {
            type: Date,
            default: null,
        },
        bodyPhotos: {
            front: { type: bodyPhotoSlotSchema, default: null },
            back: { type: bodyPhotoSlotSchema, default: null },
            leftSide: { type: bodyPhotoSlotSchema, default: null },
            rightSide: { type: bodyPhotoSlotSchema, default: null },
            side: { type: bodyPhotoSlotSchema, default: null },
        },
    },
    {
        timestamps: true,
        toJSON: {
            virtuals: true,
            transform(_doc, ret) {
                if (ret && typeof ret === 'object') {
                    delete ret.avatarKey;
                    if (ret.bodyPhotos && typeof ret.bodyPhotos === 'object') {
                        for (const slot of ALL_BODY_PHOTO_TYPES) {
                            if (ret.bodyPhotos[slot] && typeof ret.bodyPhotos[slot] === 'object') {
                                delete ret.bodyPhotos[slot].objectKey;
                            }
                        }
                    }
                }
                return ret;
            },
        },
        toObject: { virtuals: true },
    }
);

clientRegistrationRequestSchema.index({
    trainerId: 1,
    approvalStatus: 1,
    createdAt: -1,
});
clientRegistrationRequestSchema.index(
    { invitationId: 1 },
    { unique: true }
);

const ClientRegistrationRequest = mongoose.model(
    'ClientRegistrationRequest',
    clientRegistrationRequestSchema
);

export default ClientRegistrationRequest;
