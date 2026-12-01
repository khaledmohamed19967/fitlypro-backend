/**
 * System health reference catalog seed.
 *
 * Usage: node scripts/seed-health-reference-options.mjs development
 *        node scripts/seed-health-reference-options.mjs testing
 *
 * Inserts missing catalog options by (category, code), preserving every existing
 * document. Requires an explicitly selected non-production environment.
 */

import fs from 'node:fs';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';

const TARGETS = {
    development: '.env.development',
    testing: '.env',
};

const upsertOption = async (item) => {
    const result = await HealthReferenceOption.updateOne(
        { category: item.category, code: item.code },
        {
            $setOnInsert: {
                category: item.category,
                code: item.code,
                label: item.label,
                sortOrder: item.sortOrder,
                status: 'active',
            },
        },
        { upsert: true, runValidators: true }
    );

    return result.upsertedCount ? 'created' : 'existing';
};

const main = async () => {
    const target = process.argv[2];
    const envFile = TARGETS[target];
    if (!envFile) {
        throw new Error('Choose an explicit target: development or testing');
    }

    if (!fs.existsSync(envFile)) throw new Error(`Missing target configuration: ${envFile}`);
    const env = dotenv.parse(fs.readFileSync(envFile));
    const dbUrl = env.APP_DB_URL;
    if (!dbUrl) throw new Error(`APP_DB_URL is required in ${envFile}`);

    const parsed = new URL(dbUrl);
    if (/prod/i.test(parsed.hostname) || parsed.hostname.toLowerCase().includes('fitlyprocluster')) {
        throw new Error('Refusing to seed a Production MongoDB host');
    }

    try {
        await mongoose.connect(dbUrl, { serverSelectionTimeoutMS: 10000 });
        const databaseName = mongoose.connection.name;
        const connectedHost = mongoose.connection.host;
        if (!databaseName || /prod/i.test(databaseName) || databaseName !== 'test') {
            throw new Error(`Refusing unexpected database target (database=${databaseName || 'unknown'})`);
        }
        if (/fitlyprocluster/i.test(connectedHost)) {
            throw new Error('Refusing a Production MongoDB host');
        }

        console.log(`Target: ${target}; database: ${databaseName}; host: ${connectedHost}`);
        const stats = { created: 0, existing: 0, errors: [] };

        for (const item of HEALTH_REFERENCE_SEED_OPTIONS) {
            try {
                const outcome = await upsertOption(item);
                stats[outcome] += 1;
            } catch (err) {
                stats.errors.push(`${item.category}/${item.code}: ${err.message}`);
                console.error(`ERROR: ${item.category}/${item.code} — ${err.message}`);
            }
        }

        const total = await HealthReferenceOption.countDocuments();

        console.log('\nSeed summary');
        console.log(`  Created: ${stats.created}`);
        console.log(`  Existing unchanged: ${stats.existing}`);
        console.log(`  Errors: ${stats.errors.length}`);
        console.log(`  Total catalog documents: ${total}`);

        if (stats.errors.length) process.exitCode = 1;
    } finally {
        if (mongoose.connection.readyState) await mongoose.disconnect();
    }
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
