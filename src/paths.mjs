import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
const dataOverride = process.env.CAPCLOUD_DATA_DIR;
if (process.env.CAPCLOUD_TEST_MODE === '1' && !dataOverride) {
  throw new Error('CAPCLOUD_TEST_MODE requires an explicit CAPCLOUD_DATA_DIR; refusing to fall back to production data');
}
export const DATA_DIR = dataOverride ? path.resolve(dataOverride) : path.join(ROOT, 'data');
export const KNOWLEDGE_DIR = path.join(DATA_DIR, 'knowledge');
export const RESULTS_DIR = path.join(DATA_DIR, 'results');
export const CAPABILITIES_DIR = path.join(ROOT, 'capabilities');
export const DB_PATH = path.join(DATA_DIR, 'capcloud.db');
