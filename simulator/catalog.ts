import fs from 'fs';
import path from 'path';
import { listScenarioFiles, loadScenarioFile, type Scenario, type SimExpect, type SimLocation, type SimStep } from './scenario';

// ---------------------------------------------------------------------------
// docs/testing/assignment-test-cases.md is generated from the scenario files
// (yarn sim:catalog) so the written test cases can never drift from what the
// simulator actually runs.
// ---------------------------------------------------------------------------

const OUT = path.resolve(__dirname, '..', 'docs', 'testing', 'assignment-test-cases.md');

function where(loc: SimLocation): string {
  if (loc === 'none') return 'no address';
  if ('lat' in loc) return `pin ${loc.lat}, ${loc.lng}${loc.city ? ` (${loc.city})` : ''}`;
  const o = loc as Record<string, number | string | undefined>;
  const parts = (['north', 'south', 'east', 'west'] as const).filter((k) => o[k] !== undefined).map((k) => `${o[k]} km ${k}`);
  if (!parts.length && o.city) return `${o.city}, no map pin`;
  return parts.length ? parts.join(' + ') + (o.city ? ` (${o.city})` : '') : 'at the centre';
}

function providerLine(s: Scenario['providers'][number]): string {
  const bits = [where(s.location), s.skills.join('/')];
  bits.push(s.onDuty ? 'on duty' : '**off duty**');
  if (!s.online) bits.push('app closed');
  if (!s.active) bits.push('**inactive**');
  if (s.history.jobs) bits.push(`${s.history.jobs} jobs in ${s.history.daysWorked} day(s)`);
  if (s.openJobs) bits.push(`${s.openJobs} open jobs`);
  if (s.missedOffers) bits.push(`${s.missedOffers} missed in a row`);
  if (s.autoRespond) {
    const a = typeof s.autoRespond === 'string' ? s.autoRespond : [s.autoRespond.action].flat().join('→');
    bits.push(`auto-${a}`);
  }
  return `**${s.name}** — ${bits.join(', ')}`;
}

function expectText(e: SimExpect): string {
  if ('complaint' in e) {
    const parts: string[] = [];
    if (e.offeredTo) parts.push(`offered to ${e.offeredTo}`);
    if (e.assignedTo) parts.push(`assigned to ${e.assignedTo}`);
    if (e.waiting !== undefined) parts.push(e.waiting === true ? 'waiting in the pool' : e.waiting === false ? 'not waiting' : `waiting (${e.waiting})`);
    if (e.unassigned !== undefined) parts.push(e.unassigned ? 'has no provider' : 'has a provider');
    if (e.round !== undefined) parts.push(`in round ${e.round}`);
    if (e.offerOrder) parts.push(`offered in order ${e.offerOrder.join(' → ') || '(none)'}`);
    if (e.neverOfferedTo) parts.push(`never offered to ${e.neverOfferedTo.join(', ')}`);
    if (e.pushedTo) parts.push(`popup pushed to ${e.pushedTo}`);
    return `${e.complaint}: ${parts.join('; ')}`;
  }
  if ('provider' in e) {
    const parts: string[] = [];
    if (e.onDuty !== undefined) parts.push(e.onDuty ? 'on duty' : 'off duty');
    if (e.online !== undefined) parts.push(e.online ? 'online' : 'offline');
    if (e.missedOffers !== undefined) parts.push(`${e.missedOffers} missed in a row`);
    if (e.pendingOffer !== undefined) parts.push(`pending offer: ${e.pendingOffer}`);
    if (e.offers !== undefined) parts.push(`${e.offers} offers received`);
    if (e.accepted !== undefined) parts.push(`${e.accepted} accepted`);
    return `${e.provider}: ${parts.join('; ')}`;
  }
  const g = e as { telegramAlerts?: number; waitingCount?: number };
  const parts: string[] = [];
  if (g.telegramAlerts !== undefined) parts.push(`${g.telegramAlerts} admin "no provider" alert(s)`);
  if (g.waitingCount !== undefined) parts.push(`${g.waitingCount} complaint(s) waiting`);
  return parts.join('; ');
}

function stepText(step: SimStep): string {
  if ('raise' in step) return `Customer raises ${[step.raise].flat().join(', ')}`;
  if ('advance' in step) return `Wait ${step.advance}`;
  if ('advanceTo' in step) return `Wait until ${step.advanceTo}`;
  if ('accept' in step) return `${step.accept} accepts`;
  if ('reject' in step) return `${step.reject} rejects`;
  if ('dutyOn' in step) return `${step.dutyOn} switches ON duty`;
  if ('dutyOff' in step) return `${step.dutyOff} switches OFF duty`;
  if ('adminDutyOff' in step) return `Admin switches ${step.adminDutyOff} off duty`;
  if ('appOpen' in step) return `${step.appOpen} opens the app`;
  if ('appClose' in step) return `${step.appClose} closes the app`;
  if ('appKilled' in step) return `${step.appKilled}'s phone dies / app is force-closed (no offline signal)`;
  if ('complete' in step) return `${step.complete} is completed`;
  if ('adminAssign' in step) return `Admin force-assigns ${step.adminAssign.complaint} to ${step.adminAssign.provider}`;
  if ('sweep' in step) return 'Sweep runs';
  if ('note' in step) return `_${step.note}_`;
  return `**Expect:** ${[step.expect].flat().map(expectText).join(' · ')}`;
}

export function writeCatalog(): string {
  const scenarios = listScenarioFiles().map((f) => loadScenarioFile(f));
  const lines: string[] = [];
  lines.push(
    '# Complaint assignment — test cases',
    '',
    '> **Generated** from `nexus/simulator/scenarios/*.yaml` by `yarn sim:catalog` — do not edit by hand.',
    '> Each case runs automatically: `yarn sim <ID>` shows its timeline, `yarn sim` runs them all.',
    '> How the cases fit into testing overall: `docs/testing/assignment-test-plan.md`.',
    '',
    `${scenarios.length} cases. Times are IST. Distances are from the customer unless stated.`,
    '',
    '| ID | Case | Tags |',
    '|---|---|---|',
    ...scenarios.map(({ scenario: s }) => `| ${s.id ?? '-'} | [${s.name}](#${anchor(s)}) | ${s.tags.join(', ')} |`),
    '',
  );
  for (const { scenario: s, file } of scenarios) {
    lines.push('---', '', `## ${s.id ? s.id + ' — ' : ''}${s.name}`, '');
    if (s.description) lines.push(s.description.trim(), '');
    lines.push(`File: \`simulator/scenarios/${path.relative(path.resolve(__dirname, 'scenarios'), file).replace(/\\/g, '/')}\` · starts ${s.start}`, '');
    if (Object.keys(s.settings).length) {
      lines.push(`Settings: ${Object.entries(s.settings).map(([k, v]) => `${k}=${v}`).join(', ')}`, '');
    }
    if (s.providers.length) {
      lines.push('**Providers**', '', ...s.providers.map((p) => `- ${providerLine(p)}`), '');
    }
    if (s.complaints.length) {
      lines.push('**Complaints**', '', ...s.complaints.map((x) => {
        const bits = [x.device.replace(/_/g, ' '), where(x.location)];
        if (x.raisedAt) bits.push(`already in the pool (raised ${x.raisedAt})`);
        if (x.declinedBy.length) bits.push(`declined earlier by ${x.declinedBy.join(', ')}`);
        return `- **${x.name}** — ${bits.join(', ')}`;
      }), '');
    }
    lines.push('**Steps**', '', ...s.steps.map((st, i) => `${i + 1}. ${stepText(st)}`), '');
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, lines.join('\n'));
  return OUT;
}

function anchor(s: Scenario): string {
  return `${s.id ? s.id + ' — ' : ''}${s.name}`
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s/g, '-');
}
