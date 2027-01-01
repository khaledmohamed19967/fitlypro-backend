/**
 * System health reference catalog seed.
 *
 * Usage: node scripts/seed-health-reference-options.mjs development
 *        node scripts/seed-health-reference-options.mjs testing
 *
 * Allergy rows are upserted by (category, code): existing ObjectIds are preserved,
 * labels/sortOrder/status are updated, and obsolete allergy codes are deactivated
 * without deletion. Medical condition rows follow the same safe approach: upserted
 * by (category, code) with labels/sortOrder/status updated, and obsolete medical
 * condition codes are deactivated without deletion. Other categories remain
 * insert-only. Requires an explicitly selected non-production environment.
 */

import fs from 'node:fs';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';
import { CANONICAL_ALLERGY_CODE_SET } from '../src/modules/health-reference/canonical-allergy-options.js';

const TARGETS = {
    development: '.env.development',
    testing: '.env',
};

const upsertOption = async (item) => {
    const updatableCategories = new Set(['allergy', 'medical_condition']);
    if (updatableCategories.has(item.category)) {
        const result = await HealthReferenceOption.updateOne(
            { category: item.category, code: item.code },
            {
                $set: {
                    label: item.label,
                    sortOrder: item.sortOrder,
                    status: 'active',
                },
                $setOnInsert: {
                    category: item.category,
                    code: item.code,
                },
            },
            { upsert: true, runValidators: true }
        );

        if (result.upsertedCount) return 'created';
        if (result.modifiedCount) return 'updated';
        return 'existing';
    }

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

const deactivateObsoleteAllergyOptions = async () => {
    const result = await HealthReferenceOption.updateMany(
        {
            category: 'allergy',
            code: { $nin: [...CANONICAL_ALLERGY_CODE_SET] },
            status: 'active',
        },
        { $set: { status: 'inactive' } }
    );
    return result.modifiedCount ?? 0;
};

const deactivateObsoleteMedicalConditionOptions = async () => {
    const canonicalMedicalConditionCodes = new Set(
        HEALTH_REFERENCE_SEED_OPTIONS
            .filter((item) => item.category === 'medical_condition')
            .map((item) => item.code)
    );
    const result = await HealthReferenceOption.updateMany(
        {
            category: 'medical_condition',
            code: { $nin: [...canonicalMedicalConditionCodes] },
            status: 'active',
        },
        { $set: { status: 'inactive' } }
    );
    return result.modifiedCount ?? 0;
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
        const stats = { created: 0, updated: 0, existing: 0, deactivated: 0, errors: [] };

        for (const item of HEALTH_REFERENCE_SEED_OPTIONS) {
            try {
                const outcome = await upsertOption(item);
                stats[outcome] += 1;
            } catch (err) {
                stats.errors.push(`${item.category}/${item.code}: ${err.message}`);
                console.error(`ERROR: ${item.category}/${item.code} — ${err.message}`);
            }
        }

        try {
            stats.deactivated = await deactivateObsoleteAllergyOptions();
        } catch (err) {
            stats.errors.push(`allergy/obsolete: ${err.message}`);
            console.error(`ERROR: allergy/obsolete — ${err.message}`);
        }

        try {
            stats.deactivatedMedicalConditions = await deactivateObsoleteMedicalConditionOptions();
        } catch (err) {
            stats.errors.push(`medical_condition/obsolete: ${err.message}`);
            console.error(`ERROR: medical_condition/obsolete — ${err.message}`);
        }

        const total = await HealthReferenceOption.countDocuments();
        const activeAllergies = await HealthReferenceOption.find({
            category: 'allergy',
            status: 'active',
        })
            .sort({ sortOrder: 1, label: 1 })
            .select('code label sortOrder')
            .lean();

        const activeMedicalConditions = await HealthReferenceOption.find({
            category: 'medical_condition',
            status: 'active',
        })
            .sort({ sortOrder: 1, label: 1 })
            .select('code label sortOrder')
            .lean();

        console.log('\nSeed summary');
        console.log(`  Created: ${stats.created}`);
        console.log(`  Updated: ${stats.updated}`);
        console.log(`  Existing unchanged: ${stats.existing}`);
        console.log(`  Obsolete allergies deactivated: ${stats.deactivated}`);
        console.log(`  Obsolete medical conditions deactivated: ${stats.deactivatedMedicalConditions}`);
        console.log(`  Errors: ${stats.errors.length}`);
        console.log(`  Total catalog documents: ${total}`);
        console.log('  Active allergy options:');
        for (const row of activeAllergies) {
            console.log(`    ${row.code} — ${row.label}`);
        }
        console.log('  Active medical condition options:');
        for (const row of activeMedicalConditions) {
            console.log(`    ${row.code} — ${row.label}`);
        }

        if (stats.errors.length) process.exitCode = 1;
    } finally {
        if (mongoose.connection.readyState) await mongoose.disconnect();
    }
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
