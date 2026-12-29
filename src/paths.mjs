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
// 测试/演练可把能力目录指向临时副本，避免向真实 capabilities/ 写入。
export const CAPABILITIES_DIR = process.env.CAPCLOUD_CAPABILITIES_DIR
  ? path.resolve(process.env.CAPCLOUD_CAPABILITIES_DIR)
  : path.join(ROOT, 'capabilities');
export const DB_PATH = path.join(DATA_DIR, 'capcloud.db');
