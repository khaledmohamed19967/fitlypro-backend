import mongoose from 'mongoose';
import {
    AVATAR_ALLOWED_MIME_VALUES,
    AVATAR_KEY_PREFIX,
    AVATAR_MAX_SIZE_BYTES,
    AVATAR_UPLOAD_SCOPES,
    AVATAR_UPLOAD_SCOPE_VALUES,
    AVATAR_UPLOAD_STATUSES,
} from './avatar-upload.constants.js';

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const avatarUploadSchema = new mongoose.Schema(
    {
        uploadId: {
            type: String,
            required: true,
            immutable: true,
            match: UUID_PATTERN,
        },
        scope: {
            type: String,
            required: true,
            immutable: true,
            enum: AVATAR_UPLOAD_SCOPE_VALUES,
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
            default: null,
            immutable: true,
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
            enum: AVATAR_ALLOWED_MIME_VALUES,
        },
        expectedSize: {
            type: Number,
            required: true,
            immutable: true,
            min: 1,
            max: AVATAR_MAX_SIZE_BYTES,
            validate: {
                validator: Number.isSafeInteger,
                message: 'Avatar size must be a safe integer',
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
            max: AVATAR_MAX_SIZE_BYTES,
            validate: {
                validator(value) {
                    return value == null || Number.isSafeInteger(value);
                },
                message: 'Actual avatar size must be a safe integer',
            },
        },
        actualEtag: {
            type: String,
            default: null,
        },
        status: {
            type: String,
            required: true,
            enum: AVATAR_UPLOAD_STATUSES,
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
        consumedAt: {
            type: Date,
            default: null,
        },
        consumedByUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        consumedByRegistrationRequestId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientRegistrationRequest',
            default: null,
        },
    },
    {
        timestamps: true,
        versionKey: false,
        toJSON: {
            transform(_doc, ret) {
                delete ret.objectKey;
                return ret;
            },
        },
    }
);

avatarUploadSchema.pre('validate', function validateAvatarScopeAndKey() {
    if (this.scope === AVATAR_UPLOAD_SCOPES.PROSPECT_REGISTRATION) {
        if (!this.invitationId) {
            this.invalidate(
                'invitationId',
                'Prospect avatar upload requires an invitation ID'
            );
        }
        const expectedPrefix = `${AVATAR_KEY_PREFIX}prospect/${this.invitationId}/${this.uploadId}.`;
        if (!this.objectKey || !this.objectKey.startsWith(expectedPrefix)) {
            this.invalidate(
                'objectKey',
                'Prospect avatar object key does not match invitation scope'
            );
        }
    } else if (this.scope === AVATAR_UPLOAD_SCOPES.TRAINER_CLIENT_CREATE) {
        if (this.invitationId != null) {
            this.invalidate(
                'invitationId',
                'Trainer avatar upload cannot include an invitation ID'
            );
        }
        const expectedPrefix = `${AVATAR_KEY_PREFIX}trainer/${this.trainerId}/${this.uploadId}.`;
        if (!this.objectKey || !this.objectKey.startsWith(expectedPrefix)) {
            this.invalidate(
                'objectKey',
                'Trainer avatar object key does not match trainer scope'
            );
        }
    } else if (this.scope === AVATAR_UPLOAD_SCOPES.TRAINER_SELF) {
        if (this.invitationId != null) {
            this.invalidate(
                'invitationId',
                'Coach avatar upload cannot include an invitation ID'
            );
        }
        const expectedPrefix = `${AVATAR_KEY_PREFIX}self/${this.trainerId}/${this.uploadId}.`;
        if (!this.objectKey || !this.objectKey.startsWith(expectedPrefix)) {
            this.invalidate(
                'objectKey',
                'Coach avatar object key does not match trainer self scope'
            );
        }
    }

    if (this.expiresAt && this.issuedAt && this.expiresAt <= this.issuedAt) {
        this.invalidate('expiresAt', 'Upload expiry must be after issuance');
    }
});

avatarUploadSchema.index(
    { uploadId: 1 },
    { unique: true, name: 'avatarUpload_uploadId_unique' }
);
avatarUploadSchema.index(
    { objectKey: 1 },
    { unique: true, name: 'avatarUpload_objectKey_unique' }
);
avatarUploadSchema.index(
    { scope: 1, trainerId: 1, status: 1, expiresAt: 1 },
    { name: 'avatarUpload_trainer_scope_status_exp' }
);
avatarUploadSchema.index(
    { scope: 1, invitationId: 1, status: 1, expiresAt: 1 },
    { name: 'avatarUpload_invitation_scope_status_exp' }
);
avatarUploadSchema.index(
    { status: 1, expiresAt: 1 },
    { name: 'avatarUpload_status_expiresAt' }
);

const AvatarUpload =
    mongoose.models.AvatarUpload ||
    mongoose.model('AvatarUpload', avatarUploadSchema);

export default AvatarUpload;
export { UUID_PATTERN };
