import { ComplaintStage, DutyActor, Role } from '@prisma/client';
import { config } from '@/configs';
import prisma from '@/services/prisma.service';
import { ComplaintService } from '@/services/complaint.service';
import { ProviderDutyService } from '@/services/provider-duty.service';
import { getAssignmentSettings } from '@/services/assignment-ranking.service';
import { runAssignmentSweep } from '@/jobs/assignmentSweep';
import { flushBackgroundTasks } from '@/utils/background';
import { resetAllTestTables } from '@/tests/dbHelpers';
import { createUser } from '@/tests/device/fixtures';
import { groupIdForDeviceKey } from '@/tests/complaint/fixtures';
import type { Scenario, SimComplaint, SimExpect, SimLocation, SimProvider, SimStep } from './scenario';
import { resolveLocation, resolveWorld, type World } from './geo';
import { installStubs, recorded } from './stubs';
import {
  DAY, HOUR, MINUTE,
  formatDuration, installClock, nextIstHour, nextMinuteAfter, now, parseDuration, parseIst,
  parseTimeOrOffset, setNow, uninstallClock,
} from './time';

// ---------------------------------------------------------------------------
// Runs one scenario against the real nexus services on a throwaway local
// database, on simulated time. Everything the assignment code does —
// ranking, offers, expiry, the sweep, the pool, duty, push hours — is the
// production code path; only the clock, the database and the outside world
// (push/realtime/Telegram, see stubs.ts) are virtual.
// ---------------------------------------------------------------------------

export type TimelineKind = 'event' | 'action' | 'note' | 'pass' | 'fail' | 'push' | 'alert' | 'day';

// Machine-readable version of a timeline line, for the GUI's map playback.
export type TimelineEvent =
  | { type: 'raised' | 'completed' | 'waiting' | 'release'; complaint: string; reason?: string }
  | { type: 'offered' | 'accepted' | 'rejected' | 'expired' | 'withdrawn' | 'assigned'; complaint: string; provider: string }
  | { type: 'duty'; provider: string; on: boolean }
  | { type: 'online'; provider: string; on: boolean }
  | { type: 'check'; passed: boolean };

export interface TimelineEntry {
  at:      Date;
  kind:    TimelineKind;
  subject: string;       // complaint or provider name, or ''
  text:    string;
  ev?:     TimelineEvent;
}

export interface ProviderStats {
  name: string; offers: number; accepted: number; rejected: number; missed: number; withdrawn: number;
  onDuty: boolean;
}

export interface ComplaintStats {
  name: string; raisedAt: Date | null; state: string; acceptedBy: string | null; waitMs: number | null; round: number;
  offers: number;
}

export interface ScenarioResult {
  id:         string | undefined;
  name:       string;
  file:       string;
  passed:     boolean;
  checks:     number;
  failures:   string[];
  timeline:   TimelineEntry[];
  providers:  ProviderStats[];
  complaints: ComplaintStats[];
  startedAt:  Date;
  endedAt:    Date;
  runtimeMs:  number;
  world:      World;
}

export interface RunOptions {
  verbose?: boolean;   // include every push / realtime-level detail in the timeline
}

interface ProviderRt {
  name:       string;
  id:         string;
  spec:       SimProvider;
  appOpen:    boolean;
  auto:       { actions: ('accept' | 'reject' | 'ignore')[]; afterMs: number } | null;
  autoNext:   number;
  lastOnDuty: boolean;
}

interface ComplaintRt {
  name: string;
  id:   string | null;
  spec: SimComplaint;
}

type ConfigWithAssignment = { assignment?: Record<string, unknown> };

const SAFETY_TICKS = 20_000;

export async function runScenario(scenario: Scenario, file: string, options: RunOptions = {}): Promise<ScenarioResult> {
  const sim = new Simulation(scenario, file, options);
  return sim.run();
}

class Simulation {
  private readonly start: Date;
  private readonly providers = new Map<string, ProviderRt>();
  private readonly complaints = new Map<string, ComplaintRt>();
  private readonly nameById = new Map<string, string>();
  private readonly timeline: TimelineEntry[] = [];
  private readonly failures: string[] = [];
  private checks = 0;
  private readonly seenLogs = new Set<string>();
  private pushCursor = 0;
  private alertCursor = 0;
  private readonly offerActions = new Map<string, 'accept' | 'reject' | 'ignore'>();
  private lastDay = '';
  private historyCustomer: { id: string; addressId: string } | null = null;
  // Something changed since the last sweep (a step ran) — the next minute's
  // sweep must run. Starts true so a pre-filled pool is picked up.
  private dirty = true;

  constructor(private readonly scenario: Scenario, private readonly file: string, private readonly options: RunOptions) {
    this.start = parseIst(scenario.start);
  }

  // ── Run ───────────────────────────────────────────────────────────────────

  async run(): Promise<ScenarioResult> {
    const t0 = Date.now();
    installStubs();
    recorded.reset();
    const cfg = config as unknown as ConfigWithAssignment;
    const savedAssignment = cfg.assignment;
    cfg.assignment = { ...this.scenario.settings };

    installClock(this.start);
    let stepIndex = -1;
    try {
      await resetAllTestTables();
      await this.setup();
      for (stepIndex = 0; stepIndex < this.scenario.steps.length; stepIndex++) {
        await this.exec(this.scenario.steps[stepIndex]);
      }
    } catch (err) {
      const where = stepIndex >= 0 && stepIndex < this.scenario.steps.length
        ? `step ${stepIndex + 1} (${describeStep(this.scenario.steps[stepIndex])})`
        : 'setup';
      const message = `${where} stopped the scenario: ${(err as Error).message}`;
      this.failures.push(message);
      this.add('fail', '', message);
    } finally {
      await flushBackgroundTasks();
    }

    const endedAt = now();
    const [providers, complaints] = await Promise.all([this.providerStats(), this.complaintStats(endedAt)]);
    uninstallClock();
    cfg.assignment = savedAssignment;

    return {
      id:         this.scenario.id,
      name:       this.scenario.name,
      file:       this.file,
      passed:     this.failures.length === 0,
      checks:     this.checks,
      failures:   this.failures,
      timeline:   this.timeline,
      providers,
      complaints,
      startedAt:  this.start,
      endedAt,
      runtimeMs:  Date.now() - t0,
      world:      resolveWorld(this.scenario),
    };
  }

  // ── Setup: the virtual world at the scenario's start time ─────────────────

  private async setup(): Promise<void> {
    const settings = getAssignmentSettings();
    const windowMs = settings.workloadWindowDays * DAY;

    for (const spec of this.scenario.providers) {
      const user = await createUser(Role.PROVIDER);
      await prisma.user.update({ where: { id: user.id }, data: { firstName: spec.name, isActive: spec.active } });
      const address = await this.createAddress(user.id, spec.location, 'Provider Home');
      const groupIds = await Promise.all(spec.skills.map((k) => groupIdForDeviceKey(k)));

      await prisma.providerProfile.create({
        data: {
          userId:                  user.id,
          skillGroups:             { connect: [...new Set(groupIds)].map((id) => ({ id })) },
          isOnDuty:                spec.onDuty,
          dutyChangedAt:           this.start,
          currentAddressId:        address?.id ?? null,
          lastSeenAt:              spec.online ? this.start : null,
          consecutiveMissedOffers: spec.missedOffers,
        },
      });

      // Days worked = distinct IST days with duty in the window; today counts
      // when they're on duty now.
      if (spec.onDuty) {
        await prisma.providerDutySession.create({ data: { providerId: user.id, startedAt: this.start, startedBy: DutyActor.AUTO } });
      }
      const pastDays = spec.history.daysWorked - (spec.onDuty ? 1 : 0);
      for (let d = 1; d <= pastDays; d++) {
        const startedAt = new Date(this.start.getTime() - d * DAY);
        await prisma.providerDutySession.create({
          data: { providerId: user.id, startedAt, endedAt: new Date(startedAt.getTime() + HOUR), startedBy: DutyActor.AUTO, endedBy: DutyActor.AUTO },
        });
      }

      // Jobs accepted in the window (closed). The most recent one was
      // `lastJobHoursAgo` (default 24h) ago.
      const lastAgoMs = (spec.history.lastJobHoursAgo ?? 24) * HOUR;
      for (let j = 0; j < spec.history.jobs; j++) {
        const acceptedAt = new Date(this.start.getTime() - Math.min(lastAgoMs + j * 10 * MINUTE, windowMs - MINUTE));
        await this.createJob(user.id, groupIds[0], ComplaintStage.COMPLETED, acceptedAt);
      }
      // Open (accepted, unfinished) jobs — accepted long ago, so they only
      // count toward the open-job cap, not jobs per day.
      for (let j = 0; j < spec.openJobs; j++) {
        await this.createJob(user.id, groupIds[0], ComplaintStage.IN_PROGRESS, new Date(this.start.getTime() - 30 * DAY));
      }

      const auto = spec.autoRespond === undefined
        ? null
        : typeof spec.autoRespond === 'string'
          ? { actions: [spec.autoRespond], afterMs: MINUTE }
          : {
              actions: Array.isArray(spec.autoRespond.action) ? spec.autoRespond.action : [spec.autoRespond.action],
              afterMs: spec.autoRespond.afterMinutes * MINUTE,
            };

      this.providers.set(spec.name, {
        name: spec.name, id: user.id, spec, appOpen: spec.online, auto, autoNext: 0, lastOnDuty: spec.onDuty,
      });
      this.nameById.set(user.id, spec.name);
    }

    for (const spec of this.scenario.complaints) {
      const rt: ComplaintRt = { name: spec.name, id: null, spec };
      this.complaints.set(spec.name, rt);
      if (spec.raisedAt) {
        const raisedAt = parseTimeOrOffset(spec.raisedAt, this.start);
        if (raisedAt.getTime() > this.start.getTime()) {
          throw new Error(`complaint ${spec.name}: raisedAt is after the scenario start — use a raise: step instead`);
        }
        await this.createComplaint(rt, raisedAt);
        for (const providerName of spec.declinedBy) {
          await prisma.complaintRejection.create({
            data: { complaintId: rt.id!, providerId: this.provider(providerName).id, round: 1 },
          });
        }
        const declined = spec.declinedBy.length ? `, already declined by ${spec.declinedBy.join(', ')}` : '';
        this.add('note', spec.name, `in the pool since ${formatDuration(this.start.getTime() - raisedAt.getTime())} before start${declined}`);
      }
    }
    await this.poll();
  }

  private async createAddress(userId: string, location: SimLocation, label: string) {
    const point = this.resolveLocation(location);
    if (!point) return null;
    return prisma.address.create({
      data: {
        userId, houseNo: '1', societyName: label,
        latitude: point.lat ?? null, longitude: point.lng ?? null, city: point.city ?? null,
      },
    });
  }

  private resolveLocation(location: SimLocation) {
    return resolveLocation(location, this.scenario.center);
  }

  private async createJob(providerId: string, groupId: string | undefined, stage: ComplaintStage, acceptedAt: Date) {
    if (!this.historyCustomer) {
      const customer = await createUser(Role.CUSTOMER);
      const address = await prisma.address.create({ data: { userId: customer.id, houseNo: '1', societyName: 'History' } });
      this.historyCustomer = { id: customer.id, addressId: address.id };
    }
    await prisma.complaint.create({
      data: {
        userId: this.historyCustomer.id, addressId: this.historyCustomer.addressId, title: 'Earlier job',
        providerId, providerAccepted: true, providerAcceptedAt: acceptedAt, stage,
        groupId: groupId ?? null, createdAt: acceptedAt,
      },
    });
  }

  private async createComplaint(rt: ComplaintRt, raisedAt: Date): Promise<void> {
    const customer = await createUser(Role.CUSTOMER);
    await prisma.user.update({ where: { id: customer.id }, data: { firstName: `customer-${rt.name}` } });
    const address = await this.createAddress(customer.id, rt.spec.location, 'Customer Home')
      ?? await prisma.address.create({ data: { userId: customer.id, houseNo: '1', societyName: 'Customer Home' } });
    const complaint = await prisma.complaint.create({
      data: {
        userId: customer.id, addressId: address.id, title: `${rt.spec.device.replace(/_/g, ' ')} service`,
        groupId: await groupIdForDeviceKey(rt.spec.device),
        requestedDevices: [{ deviceKey: rt.spec.device, quantity: 1 }],
        createdAt: raisedAt,
      },
    });
    await prisma.complaintLog.create({ data: { complaintId: complaint.id, event: 'CREATED' } });
    rt.id = complaint.id;
    this.nameById.set(complaint.id, rt.name);
  }

  // ── Steps ─────────────────────────────────────────────────────────────────

  private async exec(step: SimStep): Promise<void> {
    if (!('expect' in step) && !('note' in step) && !('advance' in step) && !('advanceTo' in step)) this.dirty = true;
    if ('raise' in step) {
      for (const name of Array.isArray(step.raise) ? step.raise : [step.raise]) {
        const rt = this.complaint(name);
        if (rt.id) throw new Error(`complaint ${name} was already raised`);
        await this.createComplaint(rt, now());
        this.add('action', name, `customer raises a complaint (${rt.spec.device.replace(/_/g, ' ')})`, { type: 'raised', complaint: name });
        // What createComplaint does right after saving it.
        await ComplaintService.autoAssignProvider(rt.id!);
        await this.settle();
      }
    } else if ('advance' in step) {
      await this.advanceTo(new Date(now().getTime() + parseDuration(step.advance)));
    } else if ('advanceTo' in step) {
      const target = parseIst(step.advanceTo);
      if (target.getTime() < now().getTime()) throw new Error(`advanceTo ${step.advanceTo} is in the simulated past`);
      await this.advanceTo(target);
    } else if ('accept' in step || 'reject' in step) {
      const accept = 'accept' in step;
      const p = this.provider(accept ? (step as { accept: string }).accept : (step as { reject: string }).reject);
      const offer = await this.pendingOfferOf(p.id);
      if (!offer) throw new Error(`${p.name} has no unanswered offer to ${accept ? 'accept' : 'reject'} (${await this.describeProvider(p)})`);
      this.add('action', p.name, `${accept ? 'taps Accept' : 'taps Reject'} on ${this.nameOf(offer.id)}`);
      if (accept) await ComplaintService.acceptAssignment(offer.id, p.id);
      else await ComplaintService.rejectAssignment(offer.id, p.id);
      await this.settle();
    } else if ('dutyOn' in step || 'dutyOff' in step || 'adminDutyOff' in step) {
      const on = 'dutyOn' in step;
      const admin = 'adminDutyOff' in step;
      const name = on ? (step as { dutyOn: string }).dutyOn : admin ? (step as { adminDutyOff: string }).adminDutyOff : (step as { dutyOff: string }).dutyOff;
      const p = this.provider(name);
      this.add('action', p.name, admin ? 'admin switches them OFF duty in watchtower' : `switches ${on ? 'ON' : 'OFF'} duty`, { type: 'duty', provider: p.name, on });
      await ProviderDutyService.setDuty({ providerId: p.id, isOnDuty: on, actor: admin ? DutyActor.ADMIN : DutyActor.PROVIDER });
      p.lastOnDuty = on;
      await this.settle();
    } else if ('appOpen' in step || 'appClose' in step) {
      const open = 'appOpen' in step;
      const p = this.provider(open ? (step as { appOpen: string }).appOpen : (step as { appClose: string }).appClose);
      p.appOpen = open;
      this.add('action', p.name, open ? 'opens radix (online)' : 'closes radix (offline)', { type: 'online', provider: p.name, on: open });
      await ProviderDutyService.heartbeat(p.id, open);
      await this.settle();
    } else if ('appKilled' in step) {
      // Phone dies / app force-closed: heartbeats just stop, no "offline"
      // beat. nexus notices only when the online window runs out.
      const p = this.provider(step.appKilled);
      p.appOpen = false;
      this.add('action', p.name, 'app killed (no more heartbeats, no offline signal)', { type: 'online', provider: p.name, on: false });
    } else if ('complete' in step) {
      const rt = this.complaint(step.complete);
      if (!rt.id) throw new Error(`complaint ${rt.name} hasn't been raised`);
      const c = await prisma.complaint.findUniqueOrThrow({ where: { id: rt.id } });
      if (!c.providerAccepted || !c.providerId) throw new Error(`${rt.name} has no accepted provider to complete it`);
      await prisma.complaint.update({ where: { id: rt.id }, data: { stage: ComplaintStage.COMPLETED } });
      this.add('action', rt.name, `job completed by ${this.nameOf(c.providerId)}`, { type: 'completed', complaint: rt.name });
      await this.settle();
    } else if ('adminAssign' in step) {
      const rt = this.complaint(step.adminAssign.complaint);
      const p = this.provider(step.adminAssign.provider);
      if (!rt.id) throw new Error(`complaint ${rt.name} hasn't been raised`);
      this.add('action', rt.name, `admin force-assigns it to ${p.name}`);
      await ComplaintService.assignProvider({ complaintId: rt.id, providerId: p.id, force: true, actorRole: Role.ADMIN });
      await this.settle();
    } else if ('sweep' in step) {
      this.add('action', '', 'sweep runs');
      await runAssignmentSweep(now());
      await this.settle();
    } else if ('note' in step) {
      this.add('note', '', step.note);
    } else if ('expect' in step) {
      for (const e of Array.isArray(step.expect) ? step.expect : [step.expect]) await this.check(e);
    }
  }

  // Lets background work (pushes, re-offers) finish, then records what happened.
  private async settle(): Promise<void> {
    await flushBackgroundTasks();
    await this.poll();
  }

  // ── Time ──────────────────────────────────────────────────────────────────
  // The sweep runs on the minute grid, like cron-job.org. Minutes where
  // nothing can change are skipped: the next tick is the earliest of — the
  // next minute (picks up anything just changed), the minute after an offer
  // deadline, a bot's reply time, the push-hours start/end and the daily pool
  // release.

  private async advanceTo(target: Date): Promise<void> {
    const settings = getAssignmentSettings();
    for (let guard = 0; guard < SAFETY_TICKS; guard++) {
      const current = now();
      const candidates: Date[] = [];
      if (this.scenario.cron) {
        if (this.dirty) candidates.push(nextMinuteAfter(current));
        candidates.push(nextIstHour(current, settings.pushHoursStartIst));
        candidates.push(nextIstHour(current, settings.pushHoursEndIst));
        candidates.push(nextIstHour(current, settings.poolReleaseHourIst));
        const deadlines = await prisma.complaint.findMany({
          where:  { providerAccepted: false, providerId: { not: null }, assignmentDeadline: { not: null } },
          select: { assignmentDeadline: true },
        });
        for (const d of deadlines) candidates.push(nextMinuteAfter(d.assignmentDeadline!));
      }
      for (const due of await this.botDueTimes()) candidates.push(due);

      const next = candidates
        .filter((t) => t.getTime() > current.getTime())
        .reduce<Date | null>((min, t) => (!min || t < min ? t : min), null);
      if (!next || next.getTime() > target.getTime()) {
        await this.moveClock(target);
        return;
      }
      await this.tick(next);
    }
    throw new Error('time advance did not settle (too many ticks) — is a bot looping?');
  }

  // Moving time also keeps open apps' heartbeats current — on a real phone
  // radix beats every minute, so an open app is always "seen just now".
  private async moveClock(t: Date): Promise<void> {
    setNow(t);
    const openIds = [...this.providers.values()].filter((p) => p.appOpen).map((p) => p.id);
    if (openIds.length) {
      await prisma.providerProfile.updateMany({ where: { userId: { in: openIds } }, data: { lastSeenAt: t } });
    }
  }

  private async tick(t: Date): Promise<void> {
    await this.moveClock(t);
    await this.runBots(t);
    if (this.scenario.cron) {
      await runAssignmentSweep(t);
    }
    this.dirty = false;
    await this.settle();
  }

  // ── Provider bots (autoRespond) ───────────────────────────────────────────

  private botProviders(): ProviderRt[] {
    return [...this.providers.values()].filter((p) => p.auto);
  }

  private async botOffers() {
    const bots = this.botProviders();
    if (!bots.length) return [];
    const timeoutMs = getAssignmentSettings().offerTimeoutMinutes * MINUTE;
    const rows = await prisma.complaint.findMany({
      where:  { providerId: { in: bots.map((b) => b.id) }, providerAccepted: false, stage: ComplaintStage.ENTRANCE, assignmentDeadline: { not: null } },
      select: { id: true, providerId: true, assignmentDeadline: true },
    });
    return rows.map((r) => {
      const bot = bots.find((b) => b.id === r.providerId)!;
      const offeredAt = new Date(r.assignmentDeadline!.getTime() - timeoutMs);
      const key = `${r.id}@${offeredAt.getTime()}`;
      let action = this.offerActions.get(key);
      if (!action) {
        action = bot.auto!.actions[bot.autoNext % bot.auto!.actions.length];
        bot.autoNext += 1;
        this.offerActions.set(key, action);
      }
      return { complaintId: r.id, bot, action, due: new Date(offeredAt.getTime() + bot.auto!.afterMs) };
    });
  }

  private async botDueTimes(): Promise<Date[]> {
    return (await this.botOffers()).filter((o) => o.action !== 'ignore').map((o) => o.due);
  }

  private async runBots(t: Date): Promise<void> {
    for (const offer of await this.botOffers()) {
      if (offer.action === 'ignore' || offer.due.getTime() > t.getTime()) continue;
      this.add('action', offer.bot.name, `${offer.action === 'accept' ? 'taps Accept' : 'taps Reject'} on ${this.nameOf(offer.complaintId)} (bot)`);
      try {
        if (offer.action === 'accept') await ComplaintService.acceptAssignment(offer.complaintId, offer.bot.id);
        else await ComplaintService.rejectAssignment(offer.complaintId, offer.bot.id);
      } catch (err) {
        this.add('note', offer.bot.name, `answer refused: ${(err as Error).message}`);
      }
      await flushBackgroundTasks();
    }
  }

  // ── Recording what happened ───────────────────────────────────────────────

  private add(kind: TimelineKind, subject: string, text: string, ev?: TimelineEvent): void {
    const at = now();
    const istDay = new Date(at.getTime() + 5.5 * HOUR).toISOString().slice(0, 10);
    if (istDay !== this.lastDay) {
      this.lastDay = istDay;
      this.timeline.push({ at, kind: 'day', subject: '', text: istDay });
    }
    this.timeline.push({ at, kind, subject, text, ev });
  }

  private async poll(): Promise<void> {
    const ids = [...this.complaints.values()].map((c) => c.id).filter((id): id is string => !!id);
    if (ids.length) {
      const logs = await prisma.complaintLog.findMany({
        where:   { complaintId: { in: ids } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      for (const log of logs) {
        if (this.seenLogs.has(log.id)) continue;
        this.seenLogs.add(log.id);
        const meta = (log.metadata ?? {}) as Record<string, unknown>;
        const text = this.describeLog(log.event, meta, log.actorId);
        if (text) this.add('event', this.nameOf(log.complaintId), text, this.logEvent(log.event, this.nameOf(log.complaintId), meta, log.actorId));
      }
    }

    // Duty changes nexus made on its own (3 missed offers in a row).
    const profiles = await prisma.providerProfile.findMany({
      where:  { userId: { in: [...this.providers.values()].map((p) => p.id) } },
      select: { userId: true, isOnDuty: true },
    });
    for (const profile of profiles) {
      const p = this.providers.get(this.nameOf(profile.userId));
      if (!p || p.lastOnDuty === profile.isOnDuty) continue;
      p.lastOnDuty = profile.isOnDuty;
      this.add('event', p.name, profile.isOnDuty ? 'is now ON duty' : 'was switched OFF duty automatically (missed offers in a row)', { type: 'duty', provider: p.name, on: profile.isOnDuty });
    }

    for (; this.pushCursor < recorded.pushes.length; this.pushCursor++) {
      const push = recorded.pushes[this.pushCursor];
      const who = this.nameById.get(push.userId);
      const toProvider = !!who && this.providers.has(who);
      if (push.isJobOffer) {
        if (this.options.verbose) this.add('push', who ?? '?', `📲 job popup push (${this.nameOf(push.complaintId ?? '')})`);
      } else if (toProvider) {
        this.add('push', who!, `📲 push: "${push.title}"`);
      } else if (this.options.verbose) {
        this.add('push', who ?? 'customer', `📲 push to customer: "${push.title}"`);
      }
    }
    for (; this.alertCursor < recorded.alerts.length; this.alertCursor++) {
      const alert = recorded.alerts[this.alertCursor];
      if (alert.kind === 'notifyNoProviderMatch') {
        this.add('alert', this.nameOf(alert.complaintId ?? ''), '🚨 Telegram alert to admins: no provider available');
      } else if (this.options.verbose) {
        this.add('alert', this.nameOf(alert.complaintId ?? ''), `Telegram: ${alert.kind}`);
      }
    }
  }

  private logEvent(event: string, complaint: string, meta: Record<string, unknown>, actorId: string | null): TimelineEvent | undefined {
    const who = (id: unknown) => (typeof id === 'string' ? this.nameOf(id) : '?');
    switch (event) {
      case 'PROVIDER_ASSIGNED':          return { type: meta.forced ? 'assigned' : 'offered', complaint, provider: who(meta.providerId) };
      case 'PROVIDER_ACCEPTED':          return { type: 'accepted', complaint, provider: who(actorId) };
      case 'PROVIDER_REJECTED':          return { type: 'rejected', complaint, provider: who(actorId) };
      case 'ASSIGNMENT_OFFER_EXPIRED':   return { type: 'expired', complaint, provider: who(meta.providerId) };
      case 'ASSIGNMENT_OFFER_WITHDRAWN': return { type: 'withdrawn', complaint, provider: who(meta.providerId) };
      case 'ASSIGNMENT_WAITING':         return { type: 'waiting', complaint, reason: typeof meta.reason === 'string' ? meta.reason : undefined };
      case 'ASSIGNMENT_ROUND_STARTED':   return { type: 'release', complaint };
      default:                           return undefined;
    }
  }

  private describeLog(event: string, meta: Record<string, unknown>, actorId: string | null): string | null {
    const who = (id: unknown) => (typeof id === 'string' ? this.nameOf(id) : '?');
    switch (event) {
      case 'CREATED':
        return null; // the raise action already says so
      case 'PROVIDER_ASSIGNED': {
        if (meta.forced) return `👮 assigned to ${who(meta.providerId)} by admin (no popup, already accepted)`;
        const r = (meta.ranking ?? {}) as Record<string, unknown>;
        const bits: string[] = [];
        if (typeof r.distanceKm === 'number') bits.push(`${r.distanceKm} km`);
        else if (r.matchedBy === 'city') bits.push('same city');
        else if (r.matchedBy === 'no-location') bits.push('no location');
        if (typeof r.jobsPerDay === 'number') bits.push(`${r.jobsPerDay} jobs/day`);
        if (typeof r.openJobs === 'number') bits.push(`${r.openJobs} open`);
        if (typeof r.candidateCount === 'number') bits.push(`${r.candidateCount} candidate${r.candidateCount === 1 ? '' : 's'}`);
        if (r.declinedBefore) bits.push('declined it before');
        if (r.viaPool) bits.push('pool');
        if (typeof r.round === 'number' && r.round > 1) bits.push(`round ${r.round}`);
        const channel = r.onlineOnly ? 'in-app (app open, after hours)' : 'push + in-app';
        return `📨 offered to ${who(meta.providerId)} — ${channel}${bits.length ? ` · ${bits.join(', ')}` : ''}`;
      }
      case 'PROVIDER_ACCEPTED':
        return `✅ ${who(actorId)} accepted`;
      case 'PROVIDER_REJECTED':
        return `❌ ${who(actorId)} rejected`;
      case 'ASSIGNMENT_OFFER_EXPIRED':
        return `⌛ ${who(meta.providerId)} didn't answer in time — offer taken back`;
      case 'ASSIGNMENT_OFFER_WITHDRAWN':
        return `↩️  offer withdrawn from ${who(meta.providerId)} (went off duty, no penalty)`;
      case 'ASSIGNMENT_WAITING':
        return meta.reason === 'providers-busy'
          ? '⏳ waiting in the pool — eligible providers are busy with other offers'
          : '⏳ waiting in the pool — no eligible provider (off duty / offline / out of range / at job limit / declined)';
      case 'ASSIGNMENT_ROUND_STARTED':
        return `🌅 daily release: round ${meta.round} — earlier decliners can be offered it again (ranked last)`;
      case 'STAGE_CHANGED':
        return `stage → ${String(meta.toStage ?? '')}`;
      default:
        return this.options.verbose ? event : null;
    }
  }

  // ── Expectations ──────────────────────────────────────────────────────────

  private async check(e: SimExpect): Promise<void> {
    if ('complaint' in e) return this.checkComplaint(e);
    if ('provider' in e) return this.checkProvider(e);
    return this.checkGlobal(e);
  }

  private pass(subject: string, text: string): void {
    this.checks += 1;
    this.add('pass', subject, `✔ ${text}`, { type: 'check', passed: true });
  }

  private fail(subject: string, text: string): void {
    this.checks += 1;
    const message = `${subject ? subject + ': ' : ''}${text}`;
    this.failures.push(`[${formatShort(now())}] ${message}`);
    this.add('fail', subject, `✘ ${text}`, { type: 'check', passed: false });
  }

  private async checkComplaint(e: Extract<SimExpect, { complaint: string }>): Promise<void> {
    const rt = this.complaint(e.complaint);
    if (!rt.id) return this.fail(rt.name, 'expected something, but it has not been raised yet');
    const c = await prisma.complaint.findUniqueOrThrow({ where: { id: rt.id } });
    const state = await this.describeComplaint(rt.id);
    const offers = await this.offerHistory(rt.id);

    if (e.offeredTo !== undefined) {
      const p = this.provider(e.offeredTo);
      if (c.providerId === p.id && !c.providerAccepted) this.pass(rt.name, `offered to ${p.name}`);
      else this.fail(rt.name, `expected an open offer to ${p.name}, but it is ${state}`);
    }
    if (e.assignedTo !== undefined) {
      const p = this.provider(e.assignedTo);
      if (c.providerId === p.id && c.providerAccepted) this.pass(rt.name, `assigned to ${p.name}`);
      else this.fail(rt.name, `expected it accepted by / assigned to ${p.name}, but it is ${state}`);
    }
    if (e.waiting !== undefined) {
      const isWaiting = !c.providerId && c.stage === ComplaintStage.ENTRANCE;
      if (e.waiting === false) {
        if (!isWaiting) this.pass(rt.name, 'not waiting'); else this.fail(rt.name, `expected it not to be waiting, but it is ${state}`);
      } else if (!isWaiting) {
        this.fail(rt.name, `expected it waiting in the pool, but it is ${state}`);
      } else if (e.waiting === true) {
        this.pass(rt.name, 'waiting in the pool');
      } else {
        const reason = await this.waitingReason(rt.id);
        if (reason === e.waiting) this.pass(rt.name, `waiting (${reason})`);
        else this.fail(rt.name, `expected waiting reason "${e.waiting}", got "${reason ?? 'none recorded'}"`);
      }
    }
    if (e.unassigned !== undefined) {
      const isUnassigned = !c.providerId;
      if (isUnassigned === e.unassigned) this.pass(rt.name, e.unassigned ? 'no provider' : 'has a provider');
      else this.fail(rt.name, `expected ${e.unassigned ? 'no provider' : 'a provider'}, but it is ${state}`);
    }
    if (e.round !== undefined) {
      if (c.assignmentRound === e.round) this.pass(rt.name, `round ${e.round}`);
      else this.fail(rt.name, `expected round ${e.round}, but it is in round ${c.assignmentRound}`);
    }
    if (e.offerOrder !== undefined) {
      const actual = offers.map((o) => o.name);
      if (JSON.stringify(actual) === JSON.stringify(e.offerOrder)) this.pass(rt.name, `offer order ${actual.join(' → ') || '(none)'}`);
      else this.fail(rt.name, `expected offer order ${e.offerOrder.join(' → ') || '(none)'}, got ${actual.join(' → ') || '(none)'}`);
    }
    if (e.neverOfferedTo !== undefined) {
      const bad = e.neverOfferedTo.filter((n) => offers.some((o) => o.name === this.provider(n).name));
      if (!bad.length) this.pass(rt.name, `never offered to ${e.neverOfferedTo.join(', ')}`);
      else this.fail(rt.name, `was offered to ${bad.join(', ')} (expected never)`);
    }
    if (e.pushedTo !== undefined) {
      const p = this.provider(e.pushedTo);
      const last = [...recorded.pushes].reverse().find((x) => x.isJobOffer && x.complaintId === rt.id);
      if (last && last.userId === p.id) this.pass(rt.name, `job popup pushed to ${p.name}`);
      else this.fail(rt.name, `expected its latest job popup push to go to ${p.name}, got ${last ? this.nameOf(last.userId) : 'no push'}`);
    }
  }

  private async checkProvider(e: Extract<SimExpect, { provider: string }>): Promise<void> {
    const p = this.provider(e.provider);
    const profile = await prisma.providerProfile.findUniqueOrThrow({ where: { userId: p.id } });
    if (e.onDuty !== undefined) {
      if (profile.isOnDuty === e.onDuty) this.pass(p.name, e.onDuty ? 'on duty' : 'off duty');
      else this.fail(p.name, `expected ${e.onDuty ? 'on' : 'off'} duty, but is ${profile.isOnDuty ? 'on' : 'off'} duty`);
    }
    if (e.online !== undefined) {
      const windowMs = getAssignmentSettings().onlineWindowSeconds * 1000;
      const online = !!profile.lastSeenAt && now().getTime() - profile.lastSeenAt.getTime() <= windowMs;
      if (online === e.online) this.pass(p.name, online ? 'online' : 'offline');
      else this.fail(p.name, `expected ${e.online ? 'online' : 'offline'}, but is ${online ? 'online' : 'offline'}`);
    }
    if (e.missedOffers !== undefined) {
      if (profile.consecutiveMissedOffers === e.missedOffers) this.pass(p.name, `${e.missedOffers} missed offers in a row`);
      else this.fail(p.name, `expected ${e.missedOffers} missed offers in a row, got ${profile.consecutiveMissedOffers}`);
    }
    if (e.pendingOffer !== undefined) {
      const offer = await this.pendingOfferOf(p.id);
      const actual = offer ? this.nameOf(offer.id) : 'none';
      if (actual === e.pendingOffer) this.pass(p.name, `pending offer: ${actual}`);
      else this.fail(p.name, `expected pending offer ${e.pendingOffer}, got ${actual}`);
    }
    if (e.offers !== undefined || e.accepted !== undefined) {
      const stats = (await this.providerStats()).find((s) => s.name === p.name)!;
      if (e.offers !== undefined) {
        if (stats.offers === e.offers) this.pass(p.name, `${e.offers} offers received`);
        else this.fail(p.name, `expected ${e.offers} offers received, got ${stats.offers}`);
      }
      if (e.accepted !== undefined) {
        if (stats.accepted === e.accepted) this.pass(p.name, `${e.accepted} accepted`);
        else this.fail(p.name, `expected ${e.accepted} accepted, got ${stats.accepted}`);
      }
    }
  }

  private async checkGlobal(e: Extract<SimExpect, { telegramAlerts?: number }>): Promise<void> {
    const g = e as { telegramAlerts?: number; waitingCount?: number };
    if (g.telegramAlerts !== undefined) {
      const n = recorded.alerts.filter((a) => a.kind === 'notifyNoProviderMatch').length;
      if (n === g.telegramAlerts) this.pass('', `${n} "no provider" admin alerts`);
      else this.fail('', `expected ${g.telegramAlerts} "no provider" admin alerts, got ${n}`);
    }
    if (g.waitingCount !== undefined) {
      const ids = [...this.complaints.values()].map((c) => c.id).filter((id): id is string => !!id);
      const n = await prisma.complaint.count({ where: { id: { in: ids }, providerId: null, stage: ComplaintStage.ENTRANCE } });
      if (n === g.waitingCount) this.pass('', `${n} complaints waiting in the pool`);
      else this.fail('', `expected ${g.waitingCount} complaints waiting in the pool, got ${n}`);
    }
  }

  // ── Queries / naming ──────────────────────────────────────────────────────

  private provider(name: string): ProviderRt {
    const p = this.providers.get(name);
    if (!p) throw new Error(`unknown provider "${name}" (known: ${[...this.providers.keys()].join(', ') || 'none'})`);
    return p;
  }

  private complaint(name: string): ComplaintRt {
    const c = this.complaints.get(name);
    if (!c) throw new Error(`unknown complaint "${name}" (known: ${[...this.complaints.keys()].join(', ') || 'none'})`);
    return c;
  }

  private nameOf(id: string): string {
    return this.nameById.get(id) ?? id.slice(0, 6);
  }

  private async pendingOfferOf(providerId: string) {
    return prisma.complaint.findFirst({
      where:  { providerId, providerAccepted: false, stage: ComplaintStage.ENTRANCE, isDeleted: false },
      select: { id: true },
    });
  }

  private async offerHistory(complaintId: string) {
    const logs = await prisma.complaintLog.findMany({
      where:   { complaintId, event: 'PROVIDER_ASSIGNED' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return logs
      .map((l) => (l.metadata ?? {}) as Record<string, unknown>)
      .filter((m) => !m.forced && typeof m.providerId === 'string')
      .map((m) => ({ name: this.nameOf(m.providerId as string) }));
  }

  private async waitingReason(complaintId: string): Promise<string | null> {
    const log = await prisma.complaintLog.findFirst({
      where:   { complaintId, event: 'ASSIGNMENT_WAITING' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const reason = (log?.metadata as Record<string, unknown> | null)?.reason;
    return typeof reason === 'string' ? reason : null;
  }

  private async describeComplaint(complaintId: string): Promise<string> {
    const c = await prisma.complaint.findUniqueOrThrow({ where: { id: complaintId } });
    if (c.stage === ComplaintStage.COMPLETED) return 'completed';
    if (c.providerId && c.providerAccepted) return `accepted by ${this.nameOf(c.providerId)}`;
    if (c.providerId) return `offered to ${this.nameOf(c.providerId)}`;
    if (c.waitingSince) return `waiting (${(await this.waitingReason(complaintId)) ?? 'pool'})`;
    return 'unassigned';
  }

  private async describeProvider(p: ProviderRt): Promise<string> {
    const profile = await prisma.providerProfile.findUniqueOrThrow({ where: { userId: p.id } });
    return `${profile.isOnDuty ? 'on' : 'off'} duty, app ${p.appOpen ? 'open' : 'closed'}`;
  }

  // ── Summary stats ─────────────────────────────────────────────────────────

  private async providerStats(): Promise<ProviderStats[]> {
    const ids = [...this.complaints.values()].map((c) => c.id).filter((id): id is string => !!id);
    const logs = ids.length
      ? await prisma.complaintLog.findMany({ where: { complaintId: { in: ids } } })
      : [];
    const out: ProviderStats[] = [];
    for (const p of this.providers.values()) {
      const meta = (l: (typeof logs)[number]) => (l.metadata ?? {}) as Record<string, unknown>;
      const profile = await prisma.providerProfile.findUnique({ where: { userId: p.id }, select: { isOnDuty: true } });
      out.push({
        name:      p.name,
        offers:    logs.filter((l) => l.event === 'PROVIDER_ASSIGNED' && !meta(l).forced && meta(l).providerId === p.id).length,
        accepted:  logs.filter((l) => l.event === 'PROVIDER_ACCEPTED' && l.actorId === p.id).length,
        rejected:  logs.filter((l) => l.event === 'PROVIDER_REJECTED' && l.actorId === p.id).length,
        missed:    logs.filter((l) => l.event === 'ASSIGNMENT_OFFER_EXPIRED' && meta(l).providerId === p.id).length,
        withdrawn: logs.filter((l) => l.event === 'ASSIGNMENT_OFFER_WITHDRAWN' && meta(l).providerId === p.id).length,
        onDuty:    profile?.isOnDuty ?? false,
      });
    }
    return out;
  }

  private async complaintStats(endedAt: Date): Promise<ComplaintStats[]> {
    const out: ComplaintStats[] = [];
    for (const rt of this.complaints.values()) {
      if (!rt.id) {
        out.push({ name: rt.name, raisedAt: null, state: 'never raised', acceptedBy: null, waitMs: null, round: 1, offers: 0 });
        continue;
      }
      const c = await prisma.complaint.findUniqueOrThrow({ where: { id: rt.id } });
      const offers = (await this.offerHistory(rt.id)).length;
      out.push({
        name:       rt.name,
        raisedAt:   c.createdAt,
        state:      await this.describeComplaint(rt.id),
        acceptedBy: c.providerAccepted && c.providerId ? this.nameOf(c.providerId) : null,
        waitMs:     c.providerAcceptedAt ? c.providerAcceptedAt.getTime() - c.createdAt.getTime() : endedAt.getTime() - c.createdAt.getTime(),
        round:      c.assignmentRound,
        offers,
      });
    }
    return out;
  }
}

function formatShort(d: Date): string {
  const ist = new Date(d.getTime() + 5.5 * HOUR);
  return ist.toISOString().slice(5, 16).replace('T', ' ');
}

export function describeStep(step: SimStep): string {
  const [key] = Object.keys(step);
  const value = (step as Record<string, unknown>)[key];
  if (key === 'expect') return 'expect';
  return `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
}
