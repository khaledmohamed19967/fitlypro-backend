export const CLIENT_FILE_CATEGORIES = Object.freeze([
    'image',
    'pdf',
    'document',
]);

export const CLIENT_FILE_STATUSES = Object.freeze([
    'pending',
    'uploaded',
    'failed',
]);

export const CLIENT_FILE_MIME_TYPES = Object.freeze({
    'image/jpeg': 'image',
    'image/png': 'image',
    'image/webp': 'image',
    'application/pdf': 'pdf',
    'application/msword': 'document',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
    'application/vnd.ms-excel': 'document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
    'application/vnd.ms-powerpoint': 'document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
    'text/plain': 'document',
    'text/csv': 'document',
});

export const CLIENT_FILE_EXTENSIONS_BY_MIME = Object.freeze({
    'image/jpeg': Object.freeze(['jpg', 'jpeg']),
    'image/png': Object.freeze(['png']),
    'image/webp': Object.freeze(['webp']),
    'application/pdf': Object.freeze(['pdf']),
    'application/msword': Object.freeze(['doc']),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': Object.freeze(['docx']),
    'application/vnd.ms-excel': Object.freeze(['xls']),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': Object.freeze(['xlsx']),
    'application/vnd.ms-powerpoint': Object.freeze(['ppt']),
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': Object.freeze(['pptx']),
    'text/plain': Object.freeze(['txt']),
    'text/csv': Object.freeze(['csv']),
});
