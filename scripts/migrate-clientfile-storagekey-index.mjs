import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import { DATABASE_CONNECTION_OPTIONS } from '../src/config/database.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const COLLECTION = 'clientfiles';
const NEW_INDEX_NAME = 'storageKey_string_unique';
const NEW_INDEX_KEY = { storageKey: 1 };
const NEW_INDEX_OPTIONS = {
    unique: true,
    name: NEW_INDEX_NAME,
    partialFilterExpression: { storageKey: { $type: 'string' } },
};
const OLD_INDEX_NAME = 'storageKey_1_unique';

const valueAfter = (name) => {
    const prefix = `${name}=`;
    return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
};
const target = valueAfter('--target');
const confirmDbName = valueAfter('--confirm-db-name');
const execute = process.argv.includes('--execute');

const verifyTarget = async () => {
    if (target !== 'testing') {
        throw new Error('Specify --target=testing; this migration targets the Testing database only');
    }
    if (!config.database.url) throw new Error('Database URL is not configured');
    const uri = new URL(config.database.url);
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
        throw new Error('Refusing Testing target while production mode is active');
    }
    if (uri.hostname.toLowerCase() !== TESTING_HOST) {
        throw new Error('Refusing: configured host is not the designated Testing MongoDB host');
    }
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expectedHosts = new Set(records.map((r) => r.name.toLowerCase().replace(/\.$/, '')));
    const actualHosts = (uri.searchParams.get('hosts') || '')
        .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (actualHosts.some((h) => !expectedHosts.has(h.split(':')[0]))) {
        throw new Error('Refusing: URI hosts do not match the Testing cluster');
    }
    const configuredDbName = uri.pathname.replace(/^\//, '') || 'test';
    if (!confirmDbName || confirmDbName !== configuredDbName) {
        throw new Error(`Pass --confirm-db-name=${configuredDbName} to confirm the target database`);
    }
    return { uri, databaseName: configuredDbName, expectedHosts };
};

const indexMatchesExpected = (actual) => {
    const keyEqual = JSON.stringify(actual.key) === JSON.stringify(NEW_INDEX_KEY);
    const uniqueEqual = Boolean(actual.unique) === true;
    const pfeEqual = JSON.stringify(actual.partialFilterExpression) ===
        JSON.stringify(NEW_INDEX_OPTIONS.partialFilterExpression);
    return actual.name === NEW_INDEX_NAME && keyEqual && uniqueEqual && pfeEqual;
};

const main = async () => {
    const verified = await verifyTarget();
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    await mongoose.connect(verified.uri.toString(), {
        ...DATABASE_CONNECTION_OPTIONS,
        serverSelectionTimeoutMS: 10000,
    });
    if (mongoose.connection.name !== verified.databaseName) {
        throw new Error(`Connected database ${mongoose.connection.name} does not match verified target ${verified.databaseName}`);
    }
    if (!verified.expectedHosts.has(mongoose.connection.host.toLowerCase().replace(/\.$/, ''))) {
        throw new Error('Connected host does not match the verified Testing cluster');
    }
    console.log(`Target verified: database=${mongoose.connection.name} host=${mongoose.connection.host} dryRun=${!execute}`);

    const collection = mongoose.connection.db.collection(COLLECTION);
    const exists = await mongoose.connection.db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
    if (!exists) {
        console.log(`Collection ${COLLECTION} does not exist; nothing to migrate.`);
        await mongoose.disconnect();
        return;
    }

    const actualIndexes = await collection.listIndexes().toArray();
    const oldIndex = actualIndexes.find((i) => i.name === OLD_INDEX_NAME);
    const newIndex = actualIndexes.find((i) => i.name === NEW_INDEX_NAME);

    console.log(`Old index '${OLD_INDEX_NAME}': ${oldIndex ? 'present' : 'absent'}`);
    console.log(`New index '${NEW_INDEX_NAME}': ${newIndex ? 'present' : 'absent'}`);

    if (!newIndex) {
        if (execute) {
            await collection.createIndex(NEW_INDEX_KEY, NEW_INDEX_OPTIONS);
            console.log(`Created index '${NEW_INDEX_NAME}'.`);
        } else {
            console.log(`[dry-run] Would create index '${NEW_INDEX_NAME}' with options:`,
                JSON.stringify(NEW_INDEX_OPTIONS));
        }
    } else {
        if (indexMatchesExpected(newIndex)) {
            console.log(`Index '${NEW_INDEX_NAME}' already matches the intended partial unique definition.`);
        } else {
            throw new Error(`Index '${NEW_INDEX_NAME}' exists but does not match the intended definition. Aborting.`);
        }
    }

    const verifyIndexes = await collection.listIndexes().toArray();
    const verifiedNew = verifyIndexes.find((i) => i.name === NEW_INDEX_NAME);
    if (!verifiedNew || !indexMatchesExpected(verifiedNew)) {
        throw new Error(`Post-creation verification failed for '${NEW_INDEX_NAME}'. Aborting before any drop.`);
    }
    console.log(`Verified '${NEW_INDEX_NAME}': unique=${verifiedNew.unique} key=`,
        JSON.stringify(verifiedNew.key),
        `partialFilterExpression=`, JSON.stringify(verifiedNew.partialFilterExpression ?? null));

    if (oldIndex) {
        if (execute) {
            await collection.dropIndex(OLD_INDEX_NAME);
            console.log(`Dropped old index '${OLD_INDEX_NAME}'.`);
        } else {
            console.log(`[dry-run] Would drop old index '${OLD_INDEX_NAME}'.`);
        }
    } else {
        console.log(`Old index '${OLD_INDEX_NAME}' already absent; nothing to drop.`);
    }

    const finalIndexes = await collection.listIndexes().toArray();
    const finalNew = finalIndexes.find((i) => i.name === NEW_INDEX_NAME);
    const finalOld = finalIndexes.find((i) => i.name === OLD_INDEX_NAME);
    console.log('\nFinal index state on clientfiles:');
    for (const index of finalIndexes) {
        console.log(`  ${index.name}: unique=${Boolean(index.unique)} key=`,
            JSON.stringify(index.key),
            `partialFilterExpression=`, JSON.stringify(index.partialFilterExpression ?? null));
    }
    if (!finalNew || !indexMatchesExpected(finalNew)) {
        throw new Error('Final state check failed: intended partial unique index is missing or incorrect.');
    }
    if (execute && finalOld) {
        throw new Error('Final state check failed: old full-unique index was not removed.');
    }
    if (!execute && finalOld) {
        console.log('\nDry-run complete: old index would be removed on --execute.');
    } else {
        console.log('\nMigration verified: partial unique storageKey index is in place; old full-unique index removed.');
    }
};

try {
    await main();
} catch (error) {
    console.error(`Migration failed: ${error?.message || 'unknown error'}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState) await mongoose.disconnect();
}
