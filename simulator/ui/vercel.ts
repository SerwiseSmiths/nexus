import path from 'path';
import { prepareSimEnv } from '../env';

// ---------------------------------------------------------------------------
// Simulator GUI, hosted on Vercel (shared link for testers). Bundled into a
// single function by simulator/deploy/build.mjs. Needs, in the Vercel
// project's env:
//   SIM_DATABASE_URL  — a DEDICATED database whose name contains "sim"
//                       (wiped on every run; never dev/prod)
//   SIM_UI_PASSWORD   — shared password (browser asks for it; any user name)
// Read-only: cases can be built, run and downloaded, not saved.
// ---------------------------------------------------------------------------

const root = process.cwd();
process.env.SIM_SCENARIO_DIR = path.join(root, 'simulator', 'scenarios');

const db = prepareSimEnv({ push: false, allowRemote: true });

if (!process.env.SIM_UI_PASSWORD) {
  throw new Error('SIM_UI_PASSWORD must be set for the hosted simulator');
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createSimApp } = require('./app') as typeof import('./app');

export default createSimApp({
  dbLabel:   `${db.dbName} (shared test database)`,
  publicDir: path.join(root, 'simulator', 'ui', 'public'),
  readOnly:  true,
  hosted:    true,
  password:  process.env.SIM_UI_PASSWORD,
});
