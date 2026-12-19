import fs from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Scenario files (simulator/scenarios/*.yaml) — the format the team writes.
// Full reference: simulator/README.md.
// ---------------------------------------------------------------------------

const DEVICE_KEYS = ['master_purifier', 'air_conditioner', 'fridge', 'washing_machine', 'geyser'] as const;
export type SimDeviceKey = (typeof DEVICE_KEYS)[number];

// Where something is. Offsets are kilometres from the scenario's `center`.
//   { north: 5 }            5 km north of center (same city as center)
//   { south: 3, east: 2 }   any mix of north/south/east/west
//   { lat: 23.1, lng: 72.6, city: Ahmedabad }
//   { city: Surat }         city only, no map pin (tests the city fallback)
//   none                    no address at all
const OffsetSchema = z.object({
  north: z.number().optional(),
  south: z.number().optional(),
  east:  z.number().optional(),
  west:  z.number().optional(),
  city:  z.string().optional(),
}).strict();
const PointSchema = z.object({ lat: z.number(), lng: z.number(), city: z.string().optional() }).strict();
const CityOnlySchema = z.object({ city: z.string() }).strict();
const LocationSchema = z.union([z.literal('none'), PointSchema, CityOnlySchema, OffsetSchema]);
export type SimLocation = z.infer<typeof LocationSchema>;

const ResponseAction = z.enum(['accept', 'reject', 'ignore']);
// A provider "bot": answers every offer it gets on its own.
//   autoRespond: accept                                   accept after 1 minute
//   autoRespond: { action: reject, afterMinutes: 2 }
//   autoRespond: { action: [accept, ignore], afterMinutes: 1 }   cycles per offer
const AutoRespondSchema = z.union([
  ResponseAction,
  z.object({
    action:       z.union([ResponseAction, z.array(ResponseAction).min(1)]),
    afterMinutes: z.number().min(0).default(1),
  }).strict(),
]);

const ProviderSchema = z.object({
  name:         z.string().regex(/^[a-z][a-z0-9_-]*$/i, 'use letters, digits, - or _'),
  skills:       z.array(z.enum(DEVICE_KEYS)).default(['air_conditioner']),
  location:     LocationSchema.default({}),
  onDuty:       z.boolean().default(true),
  // radix open on the phone (sends heartbeats). Only matters outside push hours.
  online:       z.boolean().default(true),
  active:       z.boolean().default(true),
  // Work done in the workload window (default last 7 days), for the
  // jobs-per-day ranking. daysWorked includes today when on duty.
  history: z.object({
    jobs:            z.number().int().min(0).default(0),
    daysWorked:      z.number().int().min(1).default(1),
    lastJobHoursAgo: z.number().min(0).optional(),
  }).strict().default({ jobs: 0, daysWorked: 1 }),
  // Accepted, unfinished jobs right now (counts toward the open-job cap).
  openJobs:     z.number().int().min(0).default(0),
  missedOffers: z.number().int().min(0).default(0),
  autoRespond:  AutoRespondSchema.optional(),
}).strict();
export type SimProvider = z.infer<typeof ProviderSchema>;

const ComplaintSchema = z.object({
  name:       z.string().regex(/^[a-z][a-z0-9_-]*$/i, 'use letters, digits, - or _'),
  device:     z.enum(DEVICE_KEYS).default('air_conditioner'),
  location:   LocationSchema.default({}),
  // Already raised before the scenario starts (sits in the pool, not offered
  // yet): absolute time or relative to start, e.g. "-10h". Omit = raised by a
  // `raise:` step.
  raisedAt:   z.string().optional(),
  // Providers who declined it in an earlier round (with raisedAt).
  declinedBy: z.array(z.string()).default([]),
}).strict();
export type SimComplaint = z.infer<typeof ComplaintSchema>;

const ComplaintExpectSchema = z.object({
  complaint:    z.string(),
  offeredTo:    z.string().optional(),          // unanswered offer held by this provider
  assignedTo:   z.string().optional(),          // accepted by (or force-assigned to) this provider
  waiting:      z.union([z.boolean(), z.enum(['no-provider', 'providers-busy'])]).optional(),
  unassigned:   z.boolean().optional(),         // no provider at all (offered or accepted)
  round:        z.number().int().optional(),
  offerOrder:   z.array(z.string()).optional(), // everyone offered so far, in order
  neverOfferedTo: z.array(z.string()).optional(),
  pushedTo:     z.string().optional(),          // its latest offer went out as a push to this provider
}).strict();

const ProviderExpectSchema = z.object({
  provider:     z.string(),
  onDuty:       z.boolean().optional(),
  online:       z.boolean().optional(),
  missedOffers: z.number().int().optional(),
  pendingOffer: z.union([z.string(), z.literal('none')]).optional(),
  offers:       z.number().int().optional(),    // offers received so far
  accepted:     z.number().int().optional(),
}).strict();

const GlobalExpectSchema = z.object({
  telegramAlerts: z.number().int().optional(),  // "no provider" admin alerts so far
  waitingCount:   z.number().int().optional(),  // complaints waiting in the pool now
}).strict();

const ExpectSchema = z.union([ComplaintExpectSchema, ProviderExpectSchema, GlobalExpectSchema]);
export type SimExpect = z.infer<typeof ExpectSchema>;

const StepSchema = z.union([
  z.object({ raise:      z.union([z.string(), z.array(z.string())]) }).strict(),
  z.object({ advance:    z.string() }).strict(),
  z.object({ advanceTo:  z.string() }).strict(),
  z.object({ accept:     z.string() }).strict(),   // provider name — answers their pending offer
  z.object({ reject:     z.string() }).strict(),
  z.object({ dutyOn:     z.string() }).strict(),
  z.object({ dutyOff:    z.string() }).strict(),
  z.object({ adminDutyOff: z.string() }).strict(),
  z.object({ appOpen:    z.string() }).strict(),
  z.object({ appClose:   z.string() }).strict(),
  z.object({ appKilled:  z.string() }).strict(),   // heartbeats stop without an "offline" beat
  z.object({ complete:   z.string() }).strict(),   // complaint name — job finished
  z.object({ adminAssign: z.object({ complaint: z.string(), provider: z.string() }).strict() }).strict(),
  z.object({ sweep:      z.literal(true) }).strict(),
  z.object({ note:       z.string() }).strict(),
  z.object({ expect:     z.union([ExpectSchema, z.array(ExpectSchema)]) }).strict(),
]);
export type SimStep = z.infer<typeof StepSchema>;

const SettingsSchema = z.object({
  maxDistanceKm:             z.number().optional(),
  maxOpenJobs:               z.number().optional(),
  offerTimeoutMinutes:       z.number().optional(),
  workloadWindowDays:        z.number().optional(),
  missedOffersBeforeOffDuty: z.number().optional(),
  waitingMaxAgeDays:         z.number().optional(),
  poolReleaseHourIst:        z.number().optional(),
  poolMinRoundMinutes:       z.number().optional(),
  pushHoursStartIst:         z.number().optional(),
  pushHoursEndIst:           z.number().optional(),
  onlineWindowSeconds:       z.number().optional(),
}).strict();
export type SimSettings = z.infer<typeof SettingsSchema>;

export const ScenarioSchema = z.object({
  id:          z.string().optional(),            // e.g. "A-03" — shown in reports and the catalog
  name:        z.string(),
  description: z.string().optional(),
  tags:        z.array(z.string()).default([]),
  start:       z.string(),                        // IST, "2026-12-15 10:00"
  center:      PointSchema.extend({ city: z.string() }).default({ lat: 23.0225, lng: 72.5714, city: 'Ahmedabad' }),
  settings:    SettingsSchema.default({}),
  // The every-minute sweep (cron-job.org in production). Off = only explicit
  // `sweep: true` steps run it.
  cron:        z.boolean().default(true),
  providers:   z.array(ProviderSchema).default([]),
  complaints:  z.array(ComplaintSchema).default([]),
  steps:       z.array(StepSchema).min(1),
}).strict().superRefine((s, ctx) => {
  const providers = new Set(s.providers.map((p) => p.name));
  const complaints = new Set(s.complaints.map((c) => c.name));
  if (providers.size !== s.providers.length) ctx.addIssue({ code: 'custom', message: 'duplicate provider name' });
  if (complaints.size !== s.complaints.length) ctx.addIssue({ code: 'custom', message: 'duplicate complaint name' });
  for (const c of s.complaints) {
    for (const p of c.declinedBy) {
      if (!providers.has(p)) ctx.addIssue({ code: 'custom', message: `complaint ${c.name}: declinedBy unknown provider "${p}"` });
    }
    if (c.declinedBy.length > 0 && !c.raisedAt) {
      ctx.addIssue({ code: 'custom', message: `complaint ${c.name}: declinedBy needs raisedAt (it was declined before the scenario starts)` });
    }
  }
});
export type Scenario = z.infer<typeof ScenarioSchema>;

export interface LoadedScenario {
  file:     string;
  scenario: Scenario;
}

// SIM_SCENARIO_DIR overrides it for the hosted (bundled) GUI, where
// __dirname is the bundle's folder rather than simulator/.
export function scenarioDir(): string {
  return process.env.SIM_SCENARIO_DIR ?? path.resolve(__dirname, 'scenarios');
}

export function loadScenarioFile(file: string): LoadedScenario {
  const raw = parseYaml(fs.readFileSync(file, 'utf8'));
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`)
      .join('\n');
    throw new Error(`Invalid scenario ${path.relative(process.cwd(), file)}:\n${issues}`);
  }
  return { file, scenario: parsed.data };
}

// Every *.yaml / *.yml under simulator/scenarios (recursively), sorted by path.
export function listScenarioFiles(dir: string = scenarioDir()): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listScenarioFiles(full));
    else if (/\.ya?ml$/i.test(entry.name)) out.push(full);
  }
  return out.sort();
}

// A file path, an id or id prefix ("A-03", "A-", "f"), a folder
// ("e-pool"), or part of a file name ("expiry").
export function findScenarioFiles(query: string): string[] {
  if (fs.existsSync(query) && fs.statSync(query).isFile()) return [path.resolve(query)];
  const all = listScenarioFiles();
  const q = query.toLowerCase().replace(/\\/g, '/');
  const byId = all.filter((f) => {
    try {
      const id = loadScenarioFile(f).scenario.id?.toLowerCase();
      return !!id && (id === q || id.startsWith(q.endsWith('-') ? q : `${q}-`) || id.startsWith(q) && /^[a-z]-?\d*$/.test(q));
    } catch {
      return false;
    }
  });
  if (byId.length) return byId;
  return all.filter((f) => path.relative(scenarioDir(), f).toLowerCase().replace(/\\/g, '/').includes(q));
}
