// Builds the hosted simulator GUI into nexus/.sim-deploy/ (gitignored), ready
// for `vercel deploy --prod` from that folder. Usage (from nexus/):
//   node simulator/deploy/build.mjs
//   cd .sim-deploy && npx vercel deploy --prod --yes --scope devops-serwises-projects
// Full steps: simulator/README.md §3c.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const nexus = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = path.join(nexus, '.sim-deploy');

// Fresh build, but keep the Vercel project link (.vercel/).
mkdirSync(out, { recursive: true });
for (const entry of readdirSync(out)) {
  if (entry !== '.vercel') rmSync(path.join(out, entry), { recursive: true, force: true });
}

// 1. One bundle for the function. esbuild follows the "@/..." tsconfig paths;
//    npm packages stay external and are installed by Vercel from package.json.
const esbuild = spawnSync('npx', [
  '--yes', 'esbuild@0.25.0',
  'simulator/ui/vercel.ts',
  '--bundle', '--platform=node', '--target=node20', '--format=cjs',
  '--packages=external', '--sourcemap=inline',
  `--outfile=${path.join(out, 'api', 'index.js')}`,
], { cwd: nexus, stdio: 'inherit', shell: process.platform === 'win32' });
if (esbuild.status !== 0) process.exit(esbuild.status ?? 1);

// 2. Files the function reads at runtime.
cpSync(path.join(nexus, 'simulator', 'ui', 'public'), path.join(out, 'simulator', 'ui', 'public'), { recursive: true });
cpSync(path.join(nexus, 'simulator', 'scenarios'), path.join(out, 'simulator', 'scenarios'), { recursive: true });
cpSync(path.join(nexus, 'prisma', 'schema.prisma'), path.join(out, 'prisma', 'schema.prisma'));

// 3. Same dependencies as nexus (the bundled nexus code requires them).
const pkg = JSON.parse(readFileSync(path.join(nexus, 'package.json'), 'utf8'));
writeFileSync(path.join(out, 'package.json'), JSON.stringify({
  name: 'assignment-simulator',
  private: true,
  packageManager: pkg.packageManager,
  // + the simulator's own runtime packages (dev-only in nexus itself).
  dependencies: {
    ...pkg.dependencies,
    '@sinonjs/fake-timers': pkg.devDependencies['@sinonjs/fake-timers'],
    yaml: pkg.devDependencies.yaml,
  },
  devDependencies: { prisma: pkg.devDependencies.prisma },
}, null, 2));
for (const f of ['.yarnrc.yml']) if (existsSync(path.join(nexus, f))) cpSync(path.join(nexus, f), path.join(out, f));
mkdirSync(path.join(out, 'public'), { recursive: true });
writeFileSync(path.join(out, 'public', '.keep'), '');

// 4. Vercel: one function next to the database (Neon ap-southeast-1 → sin1),
//    every path routed to it (it serves the page and the API, behind a password).
writeFileSync(path.join(out, 'vercel.json'), JSON.stringify({
  framework: null,
  installCommand: 'npm install --no-audit --no-fund --legacy-peer-deps',
  buildCommand: 'DATABASE_URL=postgresql://u:p@localhost:5432/x DIRECT_URL=postgresql://u:p@localhost:5432/x npx prisma generate',
  outputDirectory: 'public',
  regions: ['sin1'],
  functions: {
    'api/index.js': { includeFiles: 'simulator/**', maxDuration: 60, memory: 1024 },
  },
  rewrites: [{ source: '/(.*)', destination: '/api' }],
}, null, 2));
writeFileSync(path.join(out, '.vercelignore'), 'node_modules\n');
// nexus is installed with yarn, which tolerates baileys' optional jimp peer
// mismatch; npm needs this for every install Vercel runs (build and function).
writeFileSync(path.join(out, '.npmrc'), 'legacy-peer-deps=true\n');

console.log(`\nBuilt ${path.relative(process.cwd(), out)} — deploy with:\n  cd .sim-deploy && npx vercel deploy --prod --yes --scope devops-serwises-projects\n`);
