/**
 * Loads backend/.env into process.env.
 *
 * Imported FIRST by the CLI and the server, because ESM evaluates imports
 * before module bodies: anything that reads process.env at module scope (the
 * server's PORT, for one) must find the file already loaded.
 *
 * Node 22 reads .env natively, so there is no dotenv dependency. A missing
 * file is not an error - the defaults in code still apply.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');

if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (err) {
    console.warn(`Could not read .env: ${err.message}`);
  }
}

export const ENV_FILE = envFile;

/** Kept so newer modules can call loadEnv(); the file is already loaded above. */
export function loadEnv() {
  return ENV_FILE;
}
