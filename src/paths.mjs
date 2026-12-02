import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const KNOWLEDGE_DIR = path.join(DATA_DIR, 'knowledge');
export const RESULTS_DIR = path.join(DATA_DIR, 'results');
export const CAPABILITIES_DIR = path.join(ROOT, 'capabilities');
export const DB_PATH = path.join(DATA_DIR, 'capcloud.db');
