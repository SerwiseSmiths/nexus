import { NotificationType, DeviceApp } from '@prisma/client';

// ---------------------------------------------------------------------------
// Service input interfaces
// ---------------------------------------------------------------------------

export interface SendNotificationInput {
  userId:       string;
  title:        string;
  body:         string;
  type?:        NotificationType;
  complaintId?: string;
  metadata?:    Record<string, unknown>;
  // Send as a data-only FCM message (no top-level `notification` field) so
  // the client's background message handler always runs — even when the app
  // is backgrounded/killed — instead of the OS auto-rendering a tray
  // notification and skipping our JS. Required for client-driven UI like a
  // full-screen incoming-job intent. title/body are passed through in `data`
  // instead, so the client can render its own notification.
  dataOnly?:    boolean;
  // How long FCM may hold the message for an offline phone before dropping
  // it (android.ttl / apns-expiration). Unset = FCM's default of 4 weeks,
  // which is wrong for anything time-limited: a job offer that reaches a
  // phone after it expired rings for a job that's already gone.
  ttlSeconds?:  number;
}

// A data-only signal for the app's own code, never shown to the user and not
// stored as a Notification row (it isn't something to list in the app's
// notification screen) — e.g. "close the job-offer alert for this complaint".
export interface SendSilentDataInput {
  userId:      string;
  app:         DeviceApp;
  data:        Record<string, string>;
  ttlSeconds?: number;
}

export interface RegisterDeviceTokenInput {
  userId:   string;
  token:    string;
  platform: 'ANDROID' | 'IOS';
  app:      DeviceApp;
}

// ---------------------------------------------------------------------------
// Request body interfaces
// ---------------------------------------------------------------------------

export interface RegisterDeviceTokenBody {
  token:    string;
  platform: string;
}

export interface SendNotificationBody {
  userId:    string;
  title:     string;
  body:      string;
  type?:     string;
  metadata?: Record<string, unknown>;
}
