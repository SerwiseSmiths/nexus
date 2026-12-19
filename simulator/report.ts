import path from 'path';
import type { ScenarioResult, TimelineEntry } from './engine';
import { formatDuration, formatIst, formatIstTime } from './time';

// ---------------------------------------------------------------------------
// Turning a ScenarioResult into something people read: a console timeline,
// summary tables, and a Markdown report to attach to a ticket.
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR && !process.argv.includes('--no-color');
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  dim:    paint('2'),
  bold:   paint('1'),
  red:    paint('31'),
  green:  paint('32'),
  yellow: paint('33'),
  blue:   paint('34'),
  cyan:   paint('36'),
  grey:   paint('90'),
};

function subjectWidth(entries: TimelineEntry[]): number {
  return Math.min(14, Math.max(6, ...entries.map((e) => e.subject.length)));
}

export function formatTimeline(result: ScenarioResult): string {
  const width = subjectWidth(result.timeline);
  const lines: string[] = [];
  for (const e of result.timeline) {
    if (e.kind === 'day') {
      lines.push(c.bold(c.blue(`── ${formatIst(e.at).slice(0, 14)} ${'─'.repeat(40)}`)));
      continue;
    }
    const time = c.grey(formatIstTime(e.at));
    const subject = e.subject.padEnd(width);
    let text = e.text;
    if (e.kind === 'action') text = c.cyan(`▶ ${text}`);
    else if (e.kind === 'note') text = c.dim(`# ${text}`);
    else if (e.kind === 'pass') text = c.green(text);
    else if (e.kind === 'fail') text = c.red(c.bold(text));
    else if (e.kind === 'alert') text = c.yellow(text);
    else if (e.kind === 'push') text = c.dim(text);
    lines.push(`  ${time}  ${c.bold(subject)}  ${text}`);
  }
  return lines.join('\n');
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => '  ' + cells.map((cell, i) => cell.padEnd(widths[i])).join('  ');
  return [c.bold(line(headers)), ...rows.map(line)].join('\n');
}

export function formatSummary(result: ScenarioResult): string {
  const parts: string[] = [];
  if (result.providers.length) {
    parts.push(table(
      ['provider', 'offers', 'accepted', 'rejected', 'missed', 'withdrawn', 'duty now'],
      result.providers.map((p) => [p.name, String(p.offers), String(p.accepted), String(p.rejected), String(p.missed), String(p.withdrawn), p.onDuty ? 'on' : 'off']),
    ));
  }
  if (result.complaints.length) {
    parts.push(table(
      ['complaint', 'state', 'offers', 'round', 'raised → accepted (or now)'],
      result.complaints.map((x) => [x.name, x.state, String(x.offers), String(x.round), x.waitMs === null ? '-' : formatDuration(x.waitMs)]),
    ));
  }
  return parts.join('\n\n');
}

export function formatHeadline(result: ScenarioResult): string {
  const mark = result.passed ? c.green('✔ PASS') : c.red('✘ FAIL');
  const id = result.id ? `${result.id}  ` : '';
  const meta = c.grey(`(${result.checks} checks, ${(result.runtimeMs / 1000).toFixed(1)}s · ${path.basename(result.file)})`);
  return `${mark}  ${c.bold(id + result.name)} ${meta}`;
}

export function formatFull(result: ScenarioResult): string {
  const out = [
    formatHeadline(result),
    c.grey(`  simulated ${formatIst(result.startedAt)} → ${formatIst(result.endedAt)} IST`),
    '',
    formatTimeline(result),
    '',
    formatSummary(result),
  ];
  if (result.failures.length) {
    out.push('', c.red(c.bold('  Failures:')), ...result.failures.map((f) => c.red(`  - ${f}`)));
  }
  return out.join('\n');
}

export function toMarkdown(result: ScenarioResult): string {
  const lines: string[] = [];
  lines.push(`# ${result.id ? result.id + ' — ' : ''}${result.name}`, '');
  lines.push(`**Result:** ${result.passed ? '✅ PASS' : '❌ FAIL'} · ${result.checks} checks · scenario \`${path.basename(result.file)}\``);
  lines.push(`**Simulated time:** ${formatIst(result.startedAt)} → ${formatIst(result.endedAt)} IST`, '');
  if (result.failures.length) {
    lines.push('## Failures', '', ...result.failures.map((f) => `- ${f}`), '');
  }
  lines.push('## Timeline', '', '| Time (IST) | Who | What |', '|---|---|---|');
  for (const e of result.timeline) {
    if (e.kind === 'day') {
      lines.push(`| **${formatIst(e.at).slice(0, 14)}** | | |`);
      continue;
    }
    const what = e.kind === 'action' ? `▶ ${e.text}` : e.kind === 'note' ? `_${e.text}_` : e.text;
    lines.push(`| ${formatIstTime(e.at)} | ${e.subject} | ${what.replace(/\|/g, '\\|')} |`);
  }
  lines.push('', '## Providers', '', '| Provider | Offers | Accepted | Rejected | Missed | Withdrawn | Duty now |', '|---|---|---|---|---|---|---|');
  for (const p of result.providers) lines.push(`| ${p.name} | ${p.offers} | ${p.accepted} | ${p.rejected} | ${p.missed} | ${p.withdrawn} | ${p.onDuty ? 'on' : 'off'} |`);
  lines.push('', '## Complaints', '', '| Complaint | State | Offers | Round | Raised → accepted (or end) |', '|---|---|---|---|---|');
  for (const x of result.complaints) lines.push(`| ${x.name} | ${x.state} | ${x.offers} | ${x.round} | ${x.waitMs === null ? '-' : formatDuration(x.waitMs)} |`);
  lines.push('');
  return lines.join('\n');
}
