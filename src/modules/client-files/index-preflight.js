const stableValue = (value) => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
    }
    return value;
};

const stableJson = (value) => JSON.stringify(stableValue(value));
const sameKeyPattern = (left = {}, right = {}) => stableJson(Object.entries(left)) === stableJson(Object.entries(right));
const comparableOptions = (options = {}) => Object.fromEntries(
    ['unique', 'sparse', 'partialFilterExpression', 'collation', 'expireAfterSeconds', 'hidden']
        .filter((key) => options[key] !== undefined)
        .map((key) => [key, options[key]])
);

const duplicateGroups = async (collection, fields, indexOptions) => {
    const match = { ...(indexOptions.partialFilterExpression ?? {}) };
    if (indexOptions.sparse) {
        match.$or = fields.map((field) => ({ [field]: { $exists: true } }));
    }
    const groupId = Object.fromEntries(fields.map((field) => [field, `$${field}`]));
    const pipeline = [
        ...(Object.keys(match).length ? [{ $match: match }] : []),
        { $group: { _id: groupId, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $facet: { summary: [{ $count: 'groups' }], samples: [{ $limit: 20 }] } },
    ];
    const [result = {}] = await collection.aggregate(pipeline, {
        ...(indexOptions.collation ? { collation: indexOptions.collation } : {}),
    }).toArray();
    return {
        groupCount: result.summary?.[0]?.groups ?? 0,
        samples: result.samples ?? [],
    };
};

export const inspectClientFilesIndexes = async ({ connection, models }) => {
    const collections = [];
    let allCollectionsExist = true;
    let allIndexesMatch = true;
    let noConflicts = true;
    let noDuplicates = true;
    let noBlockingDataIssues = true;
    const dataChecks = [];

    for (const model of models) {
        const collectionName = model.collection.collectionName;
        const exists = await connection.db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
        const actualIndexes = exists
            ? await connection.db.collection(collectionName).listIndexes().toArray()
            : [];
        const expectedIndexes = model.schema.indexes().map(([key, options]) => ({ key, options }));
        const indexes = [];

        for (const expected of expectedIndexes) {
            const actualByName = actualIndexes.find((index) => index.name === expected.options.name);
            const actualByKey = actualIndexes.filter((index) => sameKeyPattern(index.key, expected.key));
            const exact = actualByName && sameKeyPattern(actualByName.key, expected.key) &&
                stableJson(comparableOptions(actualByName)) === stableJson(comparableOptions(expected.options));
            const conflicts = actualIndexes.filter((index) =>
                (index.name === expected.options.name && !sameKeyPattern(index.key, expected.key)) ||
                (sameKeyPattern(index.key, expected.key) &&
                    stableJson(comparableOptions(index)) !== stableJson(comparableOptions(expected.options)))
            ).map(({ name, key, unique, sparse, partialFilterExpression, collation }) => ({
                name, key, unique: Boolean(unique), sparse: Boolean(sparse),
                partialFilterExpression: partialFilterExpression ?? null,
                collation: collation ?? null,
            }));
            const duplicates = expected.options.unique && exists
                ? await duplicateGroups(connection.db.collection(collectionName), Object.keys(expected.key), expected.options)
                : { groupCount: 0, samples: [] };
            const valid = Boolean(exact) && conflicts.length === 0 && duplicates.groupCount === 0;
            if (!valid) allIndexesMatch = false;
            if (conflicts.length) noConflicts = false;
            if (duplicates.groupCount) noDuplicates = false;
            indexes.push({
                name: expected.options.name,
                key: expected.key,
                unique: Boolean(expected.options.unique),
                sparse: Boolean(expected.options.sparse),
                partialFilterExpression: expected.options.partialFilterExpression ?? null,
                collation: expected.options.collation ?? null,
                presentExactly: Boolean(exact),
                actualSameKeyIndexes: actualByKey.map(({ name, unique, sparse, partialFilterExpression, collation }) => ({
                    name, unique: Boolean(unique), sparse: Boolean(sparse),
                    partialFilterExpression: partialFilterExpression ?? null,
                    collation: collation ?? null,
                })),
                conflicts,
                duplicateGroups: duplicates.groupCount,
                duplicateSamples: duplicates.samples,
                valid,
            });
        }

        if (!exists) {
            allCollectionsExist = false;
            allIndexesMatch = false;
        }
        if (exists && model.modelName === 'ClientFile') {
            const [pendingNameReport = {}] = await connection.db.collection(collectionName).aggregate([
                { $match: { status: 'pending' } },
                { $group: {
                    _id: { trainer: '$trainer', client: '$client', folder: '$folder', name: '$name' },
                    count: { $sum: 1 },
                    fileIds: { $push: '$_id' },
                } },
                { $match: { count: { $gt: 1 } } },
                { $facet: { summary: [{ $count: 'groups' }], samples: [{ $limit: 20 }] } },
            ]).toArray();
            dataChecks.push({
                name: 'duplicate_pending_file_names_in_owner_folder_scope',
                blocking: true,
                duplicateGroups: pendingNameReport.summary?.[0]?.groups ?? 0,
                samples: pendingNameReport.samples ?? [],
            });
            if ((pendingNameReport.summary?.[0]?.groups ?? 0) > 0) noBlockingDataIssues = false;
        }
        collections.push({
            name: collectionName,
            exists,
            unexpectedIndexes: actualIndexes.filter((actual) =>
                actual.name !== '_id_' && !expectedIndexes.some((expected) =>
                    actual.name === expected.options.name && sameKeyPattern(actual.key, expected.key)
                )
            ).map(({ name, key, unique, sparse, partialFilterExpression, collation }) => ({
                name, key, unique: Boolean(unique), sparse: Boolean(sparse),
                partialFilterExpression: partialFilterExpression ?? null,
                collation: collation ?? null,
            })),
            indexes,
        });
    }

    return {
        target: { databaseName: connection.name, host: connection.host },
        readOnly: true,
        collections,
        dataChecks,
        ready: allCollectionsExist && allIndexesMatch && noConflicts && noDuplicates && noBlockingDataIssues,
    };
};

export default inspectClientFilesIndexes;
