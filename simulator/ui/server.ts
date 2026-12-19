/* eslint-disable no-console */
import path from 'path';
import { prepareSimEnv } from '../env';

// ---------------------------------------------------------------------------
// Simulator GUI, local — `yarn sim:ui`, then open http://localhost:4600.
// Binds to 127.0.0.1 only and uses the simulator's own local database
// (env.ts). Cases can be saved into simulator/scenarios. The hosted, shared
// copy is ui/vercel.ts (see simulator/README.md §3c).
// ---------------------------------------------------------------------------

const PORT = Number(process.env.SIM_UI_PORT ?? 4600);

let dbLabel: string;
try {
  const db = prepareSimEnv({ push: !process.argv.includes('--no-push'), debug: process.argv.includes('--debug') });
  dbLabel = `${db.host}/${db.dbName}`;
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}

// Loaded only now: nexus reads DATABASE_URL on first use.
const { createSimApp } = require('./app') as typeof import('./app');
const app = createSimApp({ dbLabel, publicDir: path.join(__dirname, 'public'), readOnly: false, hosted: false });

app.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Complaint assignment simulator — GUI\n  → http://localhost:${PORT}\n  database: ${dbLabel} (local, wiped on every run)\n`);
});
