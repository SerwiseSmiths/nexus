/* eslint-disable no-console */
import fs from 'fs';
import path from 'path';
import { randomUUID, timingSafeEqual } from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { listScenarioFiles, ScenarioSchema, scenarioDir, type Scenario } from '../scenario';
import { resolveWorld } from '../geo';

// ---------------------------------------------------------------------------
// The simulator GUI's web app. Two hosts:
//   - local:  ui/server.ts  (`yarn sim:ui`, http://localhost:4600) — can save cases
//   - hosted: ui/vercel.ts  (Vercel, shared link for testers) — password,
//             read-only (Vercel's disk can't be written; cases are downloaded
//             as YAML instead), and runs are serialised across instances with
//             a lease row in the simulator's own database.
// The engine is required lazily: nexus reads DATABASE_URL on first use, so
// the host must call prepareSimEnv() first.
// ---------------------------------------------------------------------------

export interface SimAppOptions {
  dbLabel:   string;
  publicDir: string;
  readOnly:  boolean;
  password?: string;       // HTTP Basic auth (any user name) when set
  hosted:    boolean;
}

interface Parsed { ok: boolean; scenario?: Scenario; raw?: unknown; errors: string[] }

function validate(raw: unknown): Parsed {
  const parsed = ScenarioSchema.safeParse(raw);
  if (parsed.success) return { ok: true, scenario: parsed.data, raw, errors: [] };
  return {
    ok: false, raw,
    errors: parsed.error.issues.map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`),
  };
}

function fromBody(body: { yaml?: unknown; scenario?: unknown }): Parsed {
  if (typeof body.yaml === 'string') {
    try {
      return validate(parseYaml(body.yaml));
    } catch (err) {
      return { ok: false, errors: [`YAML: ${(err as Error).message}`] };
    }
  }
  if (body.scenario && typeof body.scenario === 'object') return validate(body.scenario);
  return { ok: false, errors: ['Send { yaml } or { scenario }'] };
}

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

export function createSimApp(options: SimAppOptions): express.Express {
  const { runScenario } = require('../engine') as typeof import('../engine');
  const prisma = (require('@/services/prisma.service') as typeof import('@/services/prisma.service')).default;

  // ── One run at a time ────────────────────────────────────────────────────
  // In-process queue, plus (hosted) a lease row in the database so two
  // serverless instances never run at once — every run wipes the database.
  let queue: Promise<unknown> = Promise.resolve();
  let leaseTableReady = false;
  async function withDbLease<T>(fn: () => Promise<T>): Promise<T> {
    if (!options.hosted) return fn();
    if (!leaseTableReady) {
      await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "SimRunLease" (id int PRIMARY KEY, holder text NOT NULL, until timestamptz NOT NULL)');
      leaseTableReady = true;
    }
    const me = randomUUID();
    const deadline = Date.now() + 90_000;
    for (;;) {
      const got = await prisma.$queryRawUnsafe<{ holder: string }[]>(
        `INSERT INTO "SimRunLease" (id, holder, until) VALUES (1, $1, now() + interval '120 seconds')
         ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
         WHERE "SimRunLease".until < now() RETURNING holder`, me);
      if (got.length && got[0].holder === me) break;
      if (Date.now() > deadline) throw httpError(503, 'The simulator is busy with other testers\' runs — try again in a minute.');
      await new Promise((r) => setTimeout(r, 400));
    }
    try {
      return await fn();
    } finally {
      await prisma.$executeRawUnsafe('DELETE FROM "SimRunLease" WHERE id = 1 AND holder = $1', me).catch(() => undefined);
    }
  }
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(() => withDbLease(fn), () => withDbLease(fn));
    queue = run.catch(() => undefined);
    return run;
  }

  interface LastResult { passed: boolean; checks: number; at: string }
  const lastResults = new Map<string, LastResult>();
  const rel = (file: string) => path.relative(scenarioDir(), file).replace(/\\/g, '/');

  // A path inside simulator/scenarios ending in .yaml/.yml — never anywhere else.
  function scenarioPath(relPath: unknown): string {
    if (typeof relPath !== 'string' || !/^[\w./-]+\.ya?ml$/i.test(relPath) || relPath.includes('..')) {
      throw httpError(400, 'File must be a .yaml path inside simulator/scenarios, e.g. z-team/z01-my-case.yaml');
    }
    const dir = scenarioDir();
    const full = path.resolve(dir, relPath);
    if (!full.startsWith(dir + path.sep)) throw httpError(400, 'Path escapes simulator/scenarios');
    return full;
  }

  const app = express();
  app.disable('x-powered-by');

  // ── Password (hosted) ────────────────────────────────────────────────────
  if (options.password) {
    const expected = Buffer.from(options.password);
    app.use((req: Request, res: Response, next: NextFunction) => {
      const header = req.headers.authorization ?? '';
      const [scheme, encoded] = header.split(' ');
      if (scheme === 'Basic' && encoded) {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const given = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
        if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
      }
      res.setHeader('WWW-Authenticate', 'Basic realm="Serwise assignment simulator", charset="UTF-8"');
      res.status(401).send('Password required');
    });
  }

  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(options.publicDir));

  const handle = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
    async (req: Request, res: Response) => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent) res.json(out);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 500;
        if (status === 500) console.error(err);
        res.status(status).json({ error: (err as Error).message });
      }
    };

  app.get('/api/info', handle(() => ({
    db: options.dbLabel, readOnly: options.readOnly, hosted: options.hosted, scenarioDir: 'nexus/simulator/scenarios',
  })));

  app.get('/api/scenarios', handle(() => listScenarioFiles().map((file) => {
    const r = rel(file);
    const folder = r.includes('/') ? r.split('/')[0] : '';
    try {
      const p = validate(parseYaml(fs.readFileSync(file, 'utf8')));
      if (!p.ok || !p.scenario) return { file: r, folder, name: path.basename(file), errors: p.errors };
      const s = p.scenario;
      return { file: r, folder, id: s.id, name: s.name, tags: s.tags, description: s.description, last: lastResults.get(r) ?? null };
    } catch (err) {
      return { file: r, folder, name: path.basename(file), errors: [(err as Error).message] };
    }
  })));

  app.get('/api/scenario', handle((req) => {
    const full = scenarioPath(req.query.file);
    if (!fs.existsSync(full)) throw httpError(404, 'Not found');
    const yaml = fs.readFileSync(full, 'utf8');
    const p = fromBody({ yaml });
    return { file: rel(full), yaml, raw: p.raw ?? null, ok: p.ok, errors: p.errors, world: p.scenario ? resolveWorld(p.scenario) : null };
  }));

  app.post('/api/parse', handle((req) => {
    const p = fromBody(req.body);
    return { ok: p.ok, errors: p.errors, raw: p.raw ?? null, world: p.scenario ? resolveWorld(p.scenario) : null };
  }));

  app.post('/api/stringify', handle((req) => {
    const p = fromBody(req.body);
    return { ok: p.ok, errors: p.errors, yaml: stringifyYaml(req.body.scenario ?? p.raw, { lineWidth: 0 }) };
  }));

  app.post('/api/run', handle(async (req, res) => {
    const p = fromBody(req.body);
    if (!p.ok || !p.scenario) {
      res.status(400).json({ error: 'The case has errors', errors: p.errors });
      return undefined;
    }
    const label = typeof req.body.file === 'string' ? req.body.file : 'unsaved case';
    const result = await exclusive(() => runScenario(p.scenario!, label));
    if (typeof req.body.file === 'string') {
      lastResults.set(req.body.file, { passed: result.passed, checks: result.checks, at: new Date().toISOString() });
    }
    return result;
  }));

  app.post('/api/save', handle((req) => {
    if (options.readOnly) throw httpError(403, 'This shared simulator is read-only — use "Download .yaml" and add the file to nexus/simulator/scenarios/z-team/ in the repo.');
    const full = scenarioPath(req.body.file);
    const p = fromBody(req.body);
    if (!p.ok || !p.scenario) throw httpError(400, `Not saved — the case has errors:\n${p.errors.join('\n')}`);
    if (fs.existsSync(full) && !req.body.overwrite) throw httpError(409, `${rel(full)} already exists`);
    const clash = listScenarioFiles()
      .filter((f) => path.resolve(f) !== full)
      .find((f) => {
        try {
          return (parseYaml(fs.readFileSync(f, 'utf8')) as { id?: string })?.id === p.scenario!.id && !!p.scenario!.id;
        } catch {
          return false;
        }
      });
    if (clash) throw httpError(409, `ID ${p.scenario.id} is already used by ${rel(clash)}`);
    const yaml = typeof req.body.yaml === 'string' ? req.body.yaml : stringifyYaml(req.body.scenario, { lineWidth: 0 });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, yaml);
    return { file: rel(full) };
  }));

  return app;
}
