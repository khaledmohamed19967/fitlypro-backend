/**
 * Non-destructive canonical injury catalog migration.
 *
 * - Inserts missing canonical body-area codes, including `foot`
 * - Updates canonical labels to the Client Assessment labels
 * - Remaps laterality IDs on clients and registration requests
 * - Keeps unmapped values such as `chest` and `abdomen`
 * - Deactivates obsolete catalog rows without deleting them
 * - Does not rewrite assessment snapshots
 *
 * Usage:
 *   node scripts/migrate-canonical-injury-options.mjs --dry-run
 *   node scripts/migrate-canonical-injury-options.mjs --execute --confirm-write
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import User from '../src/modules/users/user.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import {
    CANONICAL_INJURY_CATALOG_OPTIONS,
    LEGACY_BODY_AREA_CODES,
    mapLegacyBodyAreaCode,
} from '../src/modules/health-reference/canonical-injury-options.js';

const parseArgs = (argv) => {
    const options = { dryRun: true, confirmWrite: false };
    for (const arg of argv) {
        if (arg === '--dry-run') {
            options.dryRun = true;
            continue;
        }
        if (arg === '--execute') {
            options.dryRun = false;
            continue;
        }
        if (arg === '--confirm-write') {
            options.confirmWrite = true;
            continue;
        }
        if (arg.startsWith('--')) {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!options.dryRun && !options.confirmWrite) {
        throw new Error('Write mode requires --execute --confirm-write');
    }
    return options;
};

const uniqueIds = (ids) => {
    const seen = new Set();
    const out = [];
    for (const id of ids) {
        const key = String(id);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
};

const remapIds = (ids, catalogById, canonicalIdByCode, report) => {
    const next = [];
    for (const rawId of ids ?? []) {
        const id = String(rawId);
        const row = catalogById.get(id);
        if (!row) {
            report.unknownIds.push(id);
            next.push(id);
            continue;
        }
        const canonicalCode = mapLegacyBodyAreaCode(row.code);
        if (!canonicalCode) {
            report.preservedUnmapped.push({ id, code: row.code });
            next.push(id);
            continue;
        }
        const canonicalId = canonicalIdByCode.get(canonicalCode);
        if (!canonicalId) {
            report.missingCanonical.push(canonicalCode);
            next.push(id);
            continue;
        }
        if (canonicalId !== id) {
            report.remapped.push({ from: row.code, to: canonicalCode });
        }
        next.push(canonicalId);
    }
    return uniqueIds(next);
};

const { dryRun } = parseArgs(process.argv.slice(2));

if (!process.env.APP_DB_URL) {
    throw new Error('APP_DB_URL is required');
}

await mongoose.connect(process.env.APP_DB_URL, { serverSelectionTimeoutMS: 15000 });

const report = {
    dryRun,
    database: mongoose.connection.name,
    host: mongoose.connection.host,
    createdCanonical: [],
    updatedCanonical: [],
    remapped: [],
    preservedUnmapped: [],
    unknownIds: [],
    missingCanonical: [],
    deactivated: [],
    clientsUpdated: 0,
    requestsUpdated: 0,
};

try {
    for (const item of CANONICAL_INJURY_CATALOG_OPTIONS) {
        const existing = await HealthReferenceOption.findOne({
            category: 'body_area',
            code: item.code,
        });
        if (!existing) {
            report.createdCanonical.push(item.code);
            if (!dryRun) {
                await HealthReferenceOption.create({
                    category: 'body_area',
                    code: item.code,
                    label: item.label,
                    sortOrder: item.sortOrder,
                    status: 'active',
                });
            }
            continue;
        }
        if (
            existing.label !== item.label ||
            existing.sortOrder !== item.sortOrder ||
            existing.status !== 'active'
        ) {
            report.updatedCanonical.push(item.code);
            if (!dryRun) {
                existing.label = item.label;
                existing.sortOrder = item.sortOrder;
                existing.status = 'active';
                await existing.save();
            }
        }
    }

    const catalog = await HealthReferenceOption.find({ category: 'body_area' }).lean();
    const catalogById = new Map(catalog.map((row) => [String(row._id), row]));
    const canonicalIdByCode = new Map();
    for (const row of catalog) {
        if (CANONICAL_INJURY_CATALOG_OPTIONS.some((item) => item.code === row.code)) {
            canonicalIdByCode.set(row.code, String(row._id));
        }
    }
    if (dryRun) {
        for (const item of CANONICAL_INJURY_CATALOG_OPTIONS) {
            if (!canonicalIdByCode.has(item.code)) {
                canonicalIdByCode.set(item.code, `dry-run:${item.code}`);
            }
        }
    }

    const clients = await User.find({
        role: 'client',
        'injuryAreaOptionIds.0': { $exists: true },
    });
    for (const client of clients) {
        const before = (client.injuryAreaOptionIds ?? []).map(String);
        const after = remapIds(before, catalogById, canonicalIdByCode, report);
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            report.clientsUpdated += 1;
            if (!dryRun) {
                client.injuryAreaOptionIds = after.map((id) =>
                    id.startsWith('dry-run:') ? id : new mongoose.Types.ObjectId(id)
                );
                await client.save();
            }
        }
    }

    const requests = await ClientRegistrationRequest.find({
        'injuryAreaOptionIds.0': { $exists: true },
    });
    for (const request of requests) {
        const before = (request.injuryAreaOptionIds ?? []).map(String);
        const after = remapIds(before, catalogById, canonicalIdByCode, report);
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            report.requestsUpdated += 1;
            if (!dryRun) {
                request.injuryAreaOptionIds = after.map(
                    (id) => new mongoose.Types.ObjectId(id)
                );
                await request.save();
            }
        }
    }

    for (const code of LEGACY_BODY_AREA_CODES) {
        const row = catalog.find((item) => item.code === code);
        if (!row || row.status === 'inactive') continue;
        report.deactivated.push(code);
        if (!dryRun) {
            await HealthReferenceOption.updateOne(
                { _id: row._id },
                { $set: { status: 'inactive' } }
            );
        }
    }

    console.log(JSON.stringify(report, null, 2));
} finally {
    await mongoose.disconnect();
}
