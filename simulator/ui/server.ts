/* eslint-disable no-console */
import fs from 'fs';
import path from 'path';
import express, { type Request, type Response } from 'express';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { prepareSimEnv } from '../env';
import { listScenarioFiles, ScenarioSchema, SCENARIO_DIR, type Scenario } from '../scenario';
import { resolveWorld } from '../geo';
import { writeCatalog } from '../catalog';

// ---------------------------------------------------------------------------
// Simulator GUI — `yarn sim:ui`, then open http://localhost:4600
// A local web app over the same engine as `yarn sim`: browse and run cases,
// watch them on a map, and build/edit cases with forms. Binds to 127.0.0.1
// only; uses the simulator's own local database (see env.ts).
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
const { runScenario } = require('../engine') as typeof import('../engine');

// One scenario at a time — the engine owns the clock and wipes the database.
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

interface LastResult { passed: boolean; checks: number; at: string }
const lastResults = new Map<string, LastResult>();

const rel = (file: string) => path.relative(SCENARIO_DIR, file).replace(/\\/g, '/');

// A path inside simulator/scenarios ending in .yaml/.yml — never anywhere else.
function scenarioPath(relPath: unknown): string {
  if (typeof relPath !== 'string' || !/^[\w./-]+\.ya?ml$/i.test(relPath) || relPath.includes('..')) {
    throw Object.assign(new Error('File must be a .yaml path inside simulator/scenarios, e.g. z-team/z01-my-case.yaml'), { status: 400 });
  }
  const full = path.resolve(SCENARIO_DIR, relPath);
  if (!full.startsWith(SCENARIO_DIR + path.sep)) throw Object.assign(new Error('Path escapes simulator/scenarios'), { status: 400 });
  return full;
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

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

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

app.get('/api/info', handle(() => ({ db: dbLabel, scenarioDir: 'nexus/simulator/scenarios' })));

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
  if (!fs.existsSync(full)) throw Object.assign(new Error('Not found'), { status: 404 });
  const yaml = fs.readFileSync(full, 'utf8');
  const p = fromBody({ yaml });
  return { file: rel(full), yaml, raw: p.raw ?? null, ok: p.ok, errors: p.errors, world: p.scenario ? resolveWorld(p.scenario) : null };
}));

// Validate (and get the map) for an unsaved case — YAML text or builder object.
app.post('/api/parse', handle((req) => {
  const p = fromBody(req.body);
  return { ok: p.ok, errors: p.errors, raw: p.raw ?? null, world: p.scenario ? resolveWorld(p.scenario) : null };
}));

// Builder object → YAML text (what Save writes).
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

app.post('/api/run-all', handle(async () => {
  const out = [];
  for (const file of listScenarioFiles()) {
    const r = rel(file);
    const p = fromBody({ yaml: fs.readFileSync(file, 'utf8') });
    if (!p.ok || !p.scenario) {
      out.push({ file: r, name: path.basename(file), passed: false, checks: 0, failures: p.errors });
      continue;
    }
    const result = await exclusive(() => runScenario(p.scenario!, file));
    lastResults.set(r, { passed: result.passed, checks: result.checks, at: new Date().toISOString() });
    out.push({ file: r, id: result.id, name: result.name, passed: result.passed, checks: result.checks, failures: result.failures, runtimeMs: result.runtimeMs });
  }
  return out;
}));

app.post('/api/save', handle((req) => {
  const full = scenarioPath(req.body.file);
  const p = fromBody(req.body);
  if (!p.ok || !p.scenario) throw Object.assign(new Error(`Not saved — the case has errors:\n${p.errors.join('\n')}`), { status: 400 });
  if (fs.existsSync(full) && !req.body.overwrite) {
    throw Object.assign(new Error(`${rel(full)} already exists`), { status: 409 });
  }
  const clash = listScenarioFiles()
    .filter((f) => path.resolve(f) !== full)
    .find((f) => {
      try {
        return (parseYaml(fs.readFileSync(f, 'utf8')) as { id?: string })?.id === p.scenario!.id && !!p.scenario!.id;
      } catch {
        return false;
      }
    });
  if (clash) throw Object.assign(new Error(`ID ${p.scenario.id} is already used by ${rel(clash)}`), { status: 409 });
  const yaml = typeof req.body.yaml === 'string' ? req.body.yaml : stringifyYaml(req.body.scenario, { lineWidth: 0 });
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, yaml);
  return { file: rel(full) };
}));

app.post('/api/catalog', handle(() => ({ file: path.relative(path.resolve(SCENARIO_DIR, '..', '..'), writeCatalog()).replace(/\\/g, '/') })));

app.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Complaint assignment simulator — GUI\n  → http://localhost:${PORT}\n  database: ${dbLabel} (local, wiped on every run)\n`);
});
