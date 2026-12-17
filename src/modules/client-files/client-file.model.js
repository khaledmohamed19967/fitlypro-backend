import mongoose from 'mongoose';
import {
    CLIENT_FILE_CATEGORIES,
    CLIENT_FILE_MIME_TYPES,
    CLIENT_FILE_STATUSES,
} from './client-files.constants.js';

const clientFileSchema = new mongoose.Schema(
    {
        trainer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Trainer is required'],
        },
        client: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Client is required'],
        },
        folder: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFolder',
            default: null,
        },
        name: {
            type: String,
            required: [true, 'File name is required'],
            trim: true,
            minlength: [1, 'File name cannot be empty'],
            maxlength: [255, 'File name cannot exceed 255 characters'],
        },
        originalName: {
            type: String,
            required: [true, 'Original filename is required'],
            trim: true,
            minlength: [1, 'Original filename cannot be empty'],
        },
        storageKey: {
            type: String,
            default: null,
            validate: {
                validator(value) {
                    if (value == null) return this.status !== 'uploaded';
                    if (!this.trainer || !this.client) return false;
                    const scope = `client-files/${this.trainer}/${this.client}/`;
                    const objectName = value.slice(scope.length);
                    return (
                        value.startsWith(scope) &&
                        objectName.length > 0 &&
                        !value.includes('://') &&
                        !value.includes('\\')
                    );
                },
                message: 'Uploaded files require a private permanent key scoped to this trainer and client',
            },
        },
        mimeType: {
            type: String,
            required: [true, 'MIME type is required'],
            enum: {
                values: Object.keys(CLIENT_FILE_MIME_TYPES),
                message: 'MIME type is not supported',
            },
        },
        size: {
            type: Number,
            required: [true, 'File size is required'],
            min: [1, 'File size must be greater than zero'],
            validate: {
                validator: Number.isSafeInteger,
                message: 'File size must be a safe whole number of bytes',
            },
        },
        category: {
            type: String,
            required: [true, 'File category is required'],
            enum: {
                values: CLIENT_FILE_CATEGORIES,
                message: 'File category is not supported',
            },
        },
        status: {
            type: String,
            required: [true, 'Upload status is required'],
            enum: {
                values: CLIENT_FILE_STATUSES,
                message: 'Upload status must be pending, uploaded, or failed',
            },
            default: 'pending',
        },
        uploadExpiresAt: {
            type: Date,
            default: null,
        },
        photoType: {
            type: String,
            enum: ['front', 'back', 'leftSide', 'rightSide', 'side'],
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: {
            transform(_document, result) {
                delete result.storageKey;
                return result;
            },
        },
    }
);

clientFileSchema.pre('validate', function validateCategoryMatchesMimeType() {
    const expectedCategory = CLIENT_FILE_MIME_TYPES[this.mimeType];
    if (expectedCategory && this.category !== expectedCategory) {
        this.invalidate('category', 'File category does not match its MIME type');
    }
});

clientFileSchema.index(
    { storageKey: 1 },
    {
        unique: true,
        name: 'storageKey_string_unique',
        partialFilterExpression: { storageKey: { $type: 'string' } },
    }
);
clientFileSchema.index(
    { trainer: 1, client: 1, folder: 1, createdAt: -1 },
    { name: 'trainer_1_client_1_folder_1_createdAt_-1' }
);
clientFileSchema.index(
    { trainer: 1, client: 1, status: 1, createdAt: -1 },
    { name: 'trainer_1_client_1_status_1_createdAt_-1' }
);
clientFileSchema.index(
    { trainer: 1, client: 1, folder: 1, name: 1 },
    {
        unique: true,
        name: 'one_pending_file_name_per_folder',
        partialFilterExpression: { status: 'pending' },
    }
);

const ClientFile = mongoose.model('ClientFile', clientFileSchema);

export default ClientFile;
