import fs from 'node:fs';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

const readMongoTarget = (file) => {
    const values = dotenv.parse(fs.readFileSync(file));
    if (!values.APP_DB_URL) throw new Error(`APP_DB_URL is missing from ${file}`);
    const url = new URL(values.APP_DB_URL);
    const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'test';
    return { uri: values.APP_DB_URL, hostname: url.hostname.toLowerCase(), database };
};

/** Connect only to the explicitly configured Testing target after safety checks. */
export const connectTestingTarget = async (target) => {
    if (target !== 'testing') {
        throw new Error('An explicit --target testing is required for exercise imports');
    }

    const testing = readMongoTarget('.env');
    const production = readMongoTarget('.env.production');
    if (testing.database !== 'test') {
        throw new Error(`Refusing unexpected Testing database name: ${testing.database}`);
    }
    if (/prod/i.test(testing.hostname) || testing.hostname === production.hostname) {
        throw new Error('Refusing a Production or Production-shared MongoDB host');
    }
    if (testing.hostname === production.hostname && testing.database === production.database) {
        throw new Error('Refusing a MongoDB target shared with Production');
    }

    await mongoose.connect(testing.uri, { serverSelectionTimeoutMS: 10000 });
    const connectedDatabase = mongoose.connection.name;
    const connectedHost = mongoose.connection.host.toLowerCase();
    if (connectedDatabase !== 'test' || /prod/i.test(connectedDatabase)) {
        await mongoose.disconnect();
        throw new Error(`Refusing unexpected connected database: ${connectedDatabase || 'unknown'}`);
    }
    if (connectedHost === production.hostname || /fitlyprocluster/i.test(connectedHost)) {
        await mongoose.disconnect();
        throw new Error('Refusing a Production or Production-shared MongoDB host');
    }

    console.log(`Connected Testing database: ${connectedDatabase}`);
    return mongoose.connection;
};
