import { CURSOR_LEASE_MS } from './notification.constants.js';

const leaseAvailableFilter = (now) => ({
    $or: [
        { lockedUntil: { $lte: now } },
        { lockedUntil: null },
        { lockedUntil: { $exists: false } },
        { owner: null },
    ],
});

export const acquireCursorLease = async (
    Model,
    key,
    owner,
    now = new Date(),
    leaseMs = CURSOR_LEASE_MS
) => {
    const lockedUntil = new Date(now.getTime() + leaseMs);
    try {
        const doc = await Model.findOneAndUpdate(
            {
                key,
                ...leaseAvailableFilter(now),
            },
            {
                $set: { owner, lockedUntil },
                $setOnInsert: { key },
            },
            { upsert: true, returnDocument: 'after' }
        );
        return doc?.owner === owner ? doc : null;
    } catch (error) {
        if (error?.code === 11000) return null;
        throw error;
    }
};

export const holdsCursorLease = async (Model, key, owner, now = new Date()) => {
    const doc = await Model.findOne({
        key,
        owner,
        lockedUntil: { $gt: now },
    })
        .select('_id')
        .lean();
    return Boolean(doc);
};

export const saveOwnedCursor = async (Model, key, owner, fields, now = new Date()) => {
    const result = await Model.updateOne(
        { key, owner, lockedUntil: { $gt: now } },
        { $set: fields }
    );
    return result.matchedCount === 1;
};

export const releaseCursorLease = (Model, key, owner) =>
    Model.updateOne(
        { key, owner },
        { $set: { owner: null, lockedUntil: new Date(0) } }
    );
