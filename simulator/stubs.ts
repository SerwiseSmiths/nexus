import { NotificationService } from '@/services/notification.service';
import { RealtimeService } from '@/services/realtime.service';
import { TelegramService } from '@/services/telegram.service';

// ---------------------------------------------------------------------------
// Outside world, replaced. Nothing leaves the machine: pushes (FCM), realtime
// (Supabase) and admin alerts (Telegram) are recorded instead of sent, so a
// scenario can check "provider X got the popup push" or "admins were alerted".
// The services are static classes, so swapping their methods here changes
// what every caller in nexus gets.
// ---------------------------------------------------------------------------

export interface RecordedPush {
  at:          Date;
  userId:      string;
  title:       string;
  body:        string;
  complaintId: string | null;
  // The full-screen job popup (data-only `complaint_assigned` push).
  isJobOffer:  boolean;
}

export interface RecordedRealtime {
  at:     Date;
  method: string;
  // provider:{id} channel target, when the call names one.
  providerId: string | null;
}

export interface RecordedAlert {
  at:          Date;
  kind:        string;
  complaintId: string | null;
}

export const recorded = {
  pushes:   [] as RecordedPush[],
  realtime: [] as RecordedRealtime[],
  alerts:   [] as RecordedAlert[],
  reset() {
    this.pushes.length = 0;
    this.realtime.length = 0;
    this.alerts.length = 0;
  },
};

type AnyFn = (...args: unknown[]) => unknown;
const originals = new Map<object, Map<string, AnyFn>>();

function patchAll(target: object, replacement: (name: string) => AnyFn): void {
  const saved = new Map<string, AnyFn>();
  for (const name of Object.getOwnPropertyNames(target)) {
    if (name === 'prototype' || name === 'length' || name === 'name') continue;
    const value = (target as Record<string, unknown>)[name];
    if (typeof value !== 'function') continue;
    saved.set(name, value as AnyFn);
    (target as Record<string, unknown>)[name] = replacement(name);
  }
  originals.set(target, saved);
}

function complaintIdOf(value: unknown): string | null {
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.id === 'string' && 'stage' in v) return v.id;
    if (typeof v.complaintId === 'string') return v.complaintId;
  }
  return null;
}

let installed = false;

export function installStubs(): void {
  if (installed) return;
  installed = true;

  patchAll(NotificationService, (name) => async (...args: unknown[]) => {
    if (name !== 'sendToUser') return undefined;
    const input = (args[0] ?? {}) as {
      userId?: string; title?: string; body?: string; complaintId?: string;
      metadata?: Record<string, unknown>;
    };
    recorded.pushes.push({
      at:          new Date(),
      userId:      input.userId ?? '',
      title:       input.title ?? '',
      body:        input.body ?? '',
      complaintId: input.complaintId ?? null,
      isJobOffer:  input.metadata?.event === 'complaint_assigned',
    });
    return undefined;
  });

  patchAll(RealtimeService, (name) => async (...args: unknown[]) => {
    let providerId: string | null = null;
    if (typeof args[0] === 'string') providerId = args[0];
    else if (args[0] && typeof args[0] === 'object') {
      const c = args[0] as Record<string, unknown>;
      if (typeof c.providerId === 'string') providerId = c.providerId;
    }
    recorded.realtime.push({ at: new Date(), method: name, providerId });
    // isProviderOnline is the only query-style method; nothing is ever "present".
    return name === 'isProviderOnline' ? false : undefined;
  });

  patchAll(TelegramService, (name) => async (...args: unknown[]) => {
    recorded.alerts.push({ at: new Date(), kind: name, complaintId: complaintIdOf(args[0]) });
    return undefined;
  });
}

export function uninstallStubs(): void {
  for (const [target, saved] of originals) {
    for (const [name, fn] of saved) (target as Record<string, unknown>)[name] = fn;
  }
  originals.clear();
  installed = false;
}
