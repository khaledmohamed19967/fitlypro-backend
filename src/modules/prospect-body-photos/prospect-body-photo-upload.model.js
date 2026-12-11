import mongoose from 'mongoose';
import {
    ALL_BODY_PHOTO_TYPES,
    BODY_PHOTO_ALLOWED_MIME_VALUES,
    BODY_PHOTO_KEY_PREFIX,
    BODY_PHOTO_MAX_SIZE_BYTES,
    BODY_PHOTO_UPLOAD_STATUSES,
} from './prospect-body-photo.constants.js';
import { UUID_PATTERN } from '../avatars/avatar-upload.model.js';

const prospectBodyPhotoUploadSchema = new mongoose.Schema(
    {
        uploadId: {
            type: String,
            required: true,
            immutable: true,
            match: UUID_PATTERN,
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            immutable: true,
        },
        invitationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientProspectInvitation',
            required: true,
            immutable: true,
        },
        photoType: {
            type: String,
            required: true,
            immutable: true,
            enum: ALL_BODY_PHOTO_TYPES,
        },
        originalName: {
            type: String,
            required: true,
            immutable: true,
            trim: true,
            minlength: 1,
            maxlength: 255,
        },
        objectKey: {
            type: String,
            required: true,
            immutable: true,
        },
        expectedContentType: {
            type: String,
            required: true,
            immutable: true,
            enum: BODY_PHOTO_ALLOWED_MIME_VALUES,
        },
        expectedSize: {
            type: Number,
            required: true,
            immutable: true,
            min: 1,
            max: BODY_PHOTO_MAX_SIZE_BYTES,
            validate: {
                validator: Number.isSafeInteger,
                message: 'Body photo size must be a safe integer',
            },
        },
        actualContentType: {
            type: String,
            default: null,
        },
        actualSize: {
            type: Number,
            default: null,
            min: 1,
            max: BODY_PHOTO_MAX_SIZE_BYTES,
            validate: {
                validator(value) {
                    return value == null || Number.isSafeInteger(value);
                },
                message: 'Actual body photo size must be a safe integer',
            },
        },
        actualEtag: {
            type: String,
            default: null,
        },
        status: {
            type: String,
            required: true,
            enum: BODY_PHOTO_UPLOAD_STATUSES,
            default: 'pending',
        },
        issuedAt: {
            type: Date,
            required: true,
            immutable: true,
        },
        expiresAt: {
            type: Date,
            required: true,
            immutable: true,
        },
        confirmedAt: {
            type: Date,
            default: null,
        },
        consumeExpiresAt: {
            type: Date,
            default: null,
        },
        replacedAt: {
            type: Date,
            default: null,
        },
        replacedByUploadId: {
            type: String,
            default: null,
        },
        attachedAt: {
            type: Date,
            default: null,
        },
        registrationRequestId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientRegistrationRequest',
            default: null,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        photosFolderId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFolder',
            default: null,
        },
        targetFileId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFile',
            default: null,
        },
        promotionId: {
            type: String,
            default: null,
            match: UUID_PATTERN,
        },
        destinationKey: {
            type: String,
            default: null,
        },
        promotedAt: {
            type: Date,
            default: null,
        },
        rejectedAt: {
            type: Date,
            default: null,
        },
        stagingCleanedAt: {
            type: Date,
            default: null,
        },
        failureCategory: {
            type: String,
            default: null,
            maxlength: 100,
        },
    },
    {
        timestamps: true,
        versionKey: false,
        toJSON: {
            transform(_doc, ret) {
                delete ret.objectKey;
                delete ret.destinationKey;
                return ret;
            },
        },
    }
);

prospectBodyPhotoUploadSchema.pre('validate', function validateBodyPhotoKey() {
    if (this.invitationId && this.photoType && this.uploadId) {
        const expectedPrefix = `${BODY_PHOTO_KEY_PREFIX}${this.invitationId}/${this.photoType}/${this.uploadId}.`;
        if (!this.objectKey || !this.objectKey.startsWith(expectedPrefix)) {
            this.invalidate(
                'objectKey',
                'Body photo object key does not match invitation and photo type scope'
            );
        }
    }
    if (this.expiresAt && this.issuedAt && this.expiresAt <= this.issuedAt) {
        this.invalidate('expiresAt', 'Upload expiry must be after issuance');
    }
});

prospectBodyPhotoUploadSchema.index(
    { uploadId: 1 },
    { unique: true, name: 'prospectBodyPhoto_uploadId_unique' }
);
prospectBodyPhotoUploadSchema.index(
    { objectKey: 1 },
    { unique: true, name: 'prospectBodyPhoto_objectKey_unique' }
);
prospectBodyPhotoUploadSchema.index(
    { invitationId: 1, photoType: 1 },
    {
        unique: true,
        partialFilterExpression: { status: 'confirmed' },
        name: 'prospectBodyPhoto_one_confirmed_per_slot',
    }
);
prospectBodyPhotoUploadSchema.index(
    { registrationRequestId: 1, photoType: 1 },
    {
        unique: true,
        partialFilterExpression: {
            registrationRequestId: { $type: 'objectId' },
        },
        name: 'prospectBodyPhoto_one_per_request_slot',
    }
);
prospectBodyPhotoUploadSchema.index(
    { status: 1, expiresAt: 1 },
    { name: 'prospectBodyPhoto_status_expiresAt' }
);
prospectBodyPhotoUploadSchema.index(
    { status: 1, stagingCleanedAt: 1 },
    { name: 'prospectBodyPhoto_cleanup_lookup' }
);

const ProspectBodyPhotoUpload =
    mongoose.models.ProspectBodyPhotoUpload ||
    mongoose.model('ProspectBodyPhotoUpload', prospectBodyPhotoUploadSchema);

export default ProspectBodyPhotoUpload;
