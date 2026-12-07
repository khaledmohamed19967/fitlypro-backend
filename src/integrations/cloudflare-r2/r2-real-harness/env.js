import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * Load the repository Testing `.env` explicitly (not `.env.production`).
 * Does not import application `config/index.js`.
 *
 * @param {{ override?: boolean }} [options]
 * @returns {{ loaded: boolean, path: string }}
 */
export const loadTestingDotenv = (options = {}) => {
    const envPath = join(repoRoot(), '.env');
    if (!existsSync(envPath)) {
        throw new Error(
            'Testing .env file is missing at repository root; create it with R2_TEST_* variables'
        );
    }
    const result = dotenv.config({
        path: envPath,
        override: options.override === true,
    });
    if (result.error) {
        throw new Error(`Failed to load Testing .env: ${result.error.message}`);
    }
    return { loaded: true, path: envPath };
};

export const testingDotenvPath = () => join(repoRoot(), '.env');