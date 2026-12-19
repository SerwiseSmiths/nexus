import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import dotenv from 'dotenv';

// ---------------------------------------------------------------------------
// Points nexus at the simulator's own LOCAL database before any nexus module
// is loaded (Prisma reads DATABASE_URL on first use). Shared by the CLI
// (cli.ts) and the GUI server (ui/server.ts).
// ---------------------------------------------------------------------------

export const ROOT = path.resolve(__dirname, '..');

export interface SimDb {
  url:    string;
  host:   string;
  dbName: string;
}

// `allowRemote` is only for the hosted GUI (SIM_HOSTED): a dedicated remote
// database whose name contains "sim" (never "test", never dev/prod).
export function prepareSimEnv(options: { push: boolean; debug?: boolean; allowRemote?: boolean }): SimDb {
  const envSim = path.join(ROOT, '.env.sim');
  if (fs.existsSync(envSim)) {
    const parsed = dotenv.parse(fs.readFileSync(envSim));
    if (parsed.SIM_DATABASE_URL && !process.env.SIM_DATABASE_URL) process.env.SIM_DATABASE_URL = parsed.SIM_DATABASE_URL;
  }
  const url = process.env.SIM_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/nexus_sim?schema=public';
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('SIM_DATABASE_URL is not a valid URL');
  }
  const dbName = parsedUrl.pathname.replace(/^\//, '');
  const isLocal = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedUrl.hostname);
  if (isLocal ? !/(sim|test)/i.test(dbName) : !(options.allowRemote && /sim/i.test(dbName))) {
    throw new Error(`Refusing to run: the simulator wipes its database, so it must be a LOCAL database whose name contains "sim" or "test" (got ${parsedUrl.hostname}/${dbName}).`);
  }
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
  process.env.NODE_ENV = 'test';
  if (!options.debug) process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';

  // Keep the simulator database's tables in step with prisma/schema.prisma
  // (creates the database on first run).
  if (options.push) {
    const push = spawnSync('npx prisma db push --skip-generate --accept-data-loss', {
      cwd: ROOT, shell: true, encoding: 'utf8', env: { ...process.env },
    });
    if (push.status !== 0) {
      throw new Error(`Could not prepare the simulator database ${dbName} on ${parsedUrl.host}.\n` +
        `Is Postgres running locally, and are the credentials right? Set SIM_DATABASE_URL in nexus/.env.sim.\n\n` +
        (push.stdout + push.stderr).trim().split('\n').slice(-8).join('\n'));
    }
  }
  return { url, host: parsedUrl.host, dbName };
}
