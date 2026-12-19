/* eslint-disable no-console */
import fs from 'fs';
import path from 'path';
import { findScenarioFiles, listScenarioFiles, loadScenarioFile, type LoadedScenario } from './scenario';
import { c, formatFull, formatHeadline, toMarkdown } from './report';
import { writeCatalog } from './catalog';
import { prepareSimEnv, ROOT, type SimDb } from './env';

// ---------------------------------------------------------------------------
// Complaint-assignment simulator — CLI.
//
//   yarn sim                      run every scenario, summary (+ timeline of failures)
//   yarn sim A-03                 run one by id / file name / path, full timeline
//   yarn sim pool --verbose       every matching scenario, with every push
//   yarn sim --tag push-hours     only scenarios with that tag
//   yarn sim --list               list scenarios
//   yarn sim --md                 also write Markdown reports to simulator/reports/
//   yarn sim:catalog              regenerate docs/testing/assignment-test-cases.md
//
// Uses a throwaway LOCAL Postgres database (default nexus_sim), wiped before
// every scenario. Guide: simulator/README.md.
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !['--tag', '--md-dir'].includes(args[i - 1] ?? ''));

function fail(message: string): never {
  console.error(c.red(message));
  process.exit(2);
}

// ── Catalog / list need no database ────────────────────────────────────────

if (flag('--catalog')) {
  const out = writeCatalog();
  console.log(`Wrote ${path.relative(process.cwd(), out)}`);
  process.exit(0);
}

let files: string[];
if (positional.length) {
  files = [...new Set(positional.flatMap((q) => findScenarioFiles(q)))];
  if (!files.length) fail(`No scenario matches ${positional.join(', ')} — try: yarn sim --list`);
} else {
  files = listScenarioFiles();
}

let loaded: LoadedScenario[];
try {
  loaded = files.map((f) => loadScenarioFile(f));
} catch (err) {
  fail((err as Error).message);
}
const tag = option('--tag');
if (tag) loaded = loaded.filter((l) => l.scenario.tags.includes(tag));
if (!loaded.length) fail('No scenarios to run.');

if (flag('--list')) {
  for (const { scenario, file } of loaded) {
    console.log(`${(scenario.id ?? '').padEnd(6)} ${scenario.name}  ${c.grey(`[${scenario.tags.join(', ')}] ${path.relative(ROOT, file)}`)}`);
  }
  process.exit(0);
}

// ── Database: local only, never a shared one ───────────────────────────────

let db: SimDb;
try {
  db = prepareSimEnv({ push: !flag('--no-push'), debug: flag('--debug') });
} catch (err) {
  fail((err as Error).message);
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  // Imported only now: nexus reads DATABASE_URL / LOG_LEVEL on first use.
  const { runScenario } = require('./engine') as typeof import('./engine');
  const prisma = (require('@/services/prisma.service') as typeof import('@/services/prisma.service')).default;

  const single = positional.length > 0;
  const verbose = flag('--verbose');
  const writeMd = flag('--md');
  const mdDir = path.resolve(ROOT, option('--md-dir') ?? 'simulator/reports');
  if (writeMd) fs.mkdirSync(mdDir, { recursive: true });

  let failed = 0;
  const failedResults = [];
  console.log(c.grey(`Simulating ${loaded.length} scenario${loaded.length === 1 ? '' : 's'} on ${db.host}/${db.dbName}\n`));
  for (const { scenario, file } of loaded) {
    const result = await runScenario(scenario, file, { verbose });
    if (!result.passed) failed += 1;
    if (single) console.log(formatFull(result) + '\n');
    else {
      console.log(formatHeadline(result));
      if (!result.passed) failedResults.push(result);
    }
    if (writeMd) {
      const name = `${(result.id ?? path.basename(file, path.extname(file))).replace(/[^a-z0-9-_]/gi, '_')}.md`;
      fs.writeFileSync(path.join(mdDir, name), toMarkdown(result));
    }
  }

  for (const result of failedResults) console.log('\n' + formatFull(result));

  const total = loaded.length;
  console.log('\n' + (failed
    ? c.red(c.bold(`${failed} of ${total} scenario${total === 1 ? '' : 's'} FAILED`))
    : c.green(c.bold(`All ${total} scenario${total === 1 ? '' : 's'} passed`))));
  if (writeMd) console.log(c.grey(`Markdown reports: ${path.relative(process.cwd(), mdDir)}`));
  await prisma.$disconnect();
  return failed ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(2);
  });
