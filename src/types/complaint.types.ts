import { z } from 'zod';
import { ComplaintStage, Role } from '@prisma/client';

// ---------------------------------------------------------------------------
// Zod request schemas
// ---------------------------------------------------------------------------

// What the customer asks for at creation time — device *type* + quantity, no
// pre-existing Device row required. Actual Device rows get created/linked
// later, once a provider identifies each physical unit on-site (see
// LinkDeviceSchema / ComplaintService.linkDevice).
const RequestedDeviceSchema = z.object({
  deviceKey: z.string().min(1, 'deviceKey is required'),
  quantity:  z.number().int().min(1, 'Quantity must be at least 1').default(1),
});

export const CreateComplaintSchema = z.object({
  title:            z.string().min(1, 'Title is required').max(200, 'Title must be 200 characters or fewer'),
  notes:            z.string().optional(),
  addressId:        z.string().uuid('Invalid address ID'),
  requestedDevices: z.array(RequestedDeviceSchema).min(1, 'At least one device is required'),
  // Only read when the caller is ADMIN — identifies which customer the ticket is
  // raised for, since an admin isn't the complaint's owner the way a customer is.
  customerId: z.string().uuid('Invalid customer ID').optional(),
});

export const UpdateStageSchema = z.object({
  stage:           z.nativeEnum(ComplaintStage, { error: 'Please select a valid stage' }),
  rejectionReason: z.string().optional(),
});

export const AssignProviderSchema = z.object({
  providerId: z.string().uuid('Invalid provider ID'),
  // Force assignment (admin only — the route is ADMIN-gated): the job is
  // treated as already accepted, so the provider gets no accept/reject popup
  // and can't decline it. Default false = the normal accept/reject flow.
  force: z.boolean().optional().default(false),
});

// Money is Float rupees (see PAYMENT_AUDIT_TODO D1) — anything finer than a
// paisa would leave wallet balances off whole paise once credited.
const wholePaise = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

export const AddQuoteSchema = z.object({
  items: z.array(z.object({
    partId:    z.string().optional(),       // Strapi documentId (from catalogue)
    name:      z.string().min(1, 'Item name is required'),
    unitPrice: z.number().min(0, 'Unit price cannot be negative')
      .refine(wholePaise, 'Unit price can have at most 2 decimal places'),
    quantity:  z.number().int().min(1, 'Quantity must be at least 1').default(1),
    // For a catalogue item (partId set): overrides the CMS price with this
    // exact value instead of re-resolving it from the CMS — a manual backup
    // for when the real cost ran higher than the listed catalogue price.
    // Admin-only (403 for a provider). Custom items (no partId) are admin-only too.
    priceOverridden: z.boolean().optional(),
    // What the provider actually earns from this line item (per unit) — the
    // rest of unitPrice is the company's (parts cost + margin). Required for
    // a custom item (no partId), where there's no CMS-defined split to fall
    // back on — the admin enters price and labour separately. Ignored for a
    // catalogue item, whose labour is always resolved server-side from the
    // provider's tier pricing (or the part's own default) — see addQuote.
    labour: z.number().min(0, 'Labour cannot be negative')
      .refine(wholePaise, 'Labour can have at most 2 decimal places').optional(),
  })).min(1, 'At least one item is required'),
  notes: z.string().optional(),
});

export const RespondToQuoteSchema = z.object({
  approved:        z.boolean({ error: 'Please specify whether the quote is approved' }),
  rejectionReason: z.string().optional(),
});

// A provider identifies physical units on-site — each item either points at
// a device the customer already owns (deviceId), or describes a brand-new
// one to create (deviceKey + metadata), but never both.
const LinkDeviceItemSchema = z.object({
  deviceId:  z.string().uuid('Invalid device ID').optional(),
  deviceKey: z.string().min(1, 'deviceKey is required').optional(),
  metadata:  z.record(z.string(), z.unknown()).optional(),
  imageUrl:  z.string().optional(),
}).refine(
  (item) => Boolean(item.deviceId) !== Boolean(item.deviceKey),
  { message: 'Each device must have either deviceId (existing device) or deviceKey (new device), not both' },
);

export const LinkDeviceSchema = z.object({
  devices: z.array(LinkDeviceItemSchema).min(1, 'At least one device is required'),
});

export const ValidateQrSchema = z.object({
  token: z.string().min(1, 'Token is required'),
});

export const ReopenComplaintSchema = z.object({
  title:     z.string().min(1, 'Title is required').max(200, 'Title must be 200 characters or fewer').optional(),
  notes:     z.string().optional(),
  addressId: z.string().uuid('Invalid address ID').optional(),
});

// Provider-initiated settlement is CASH only. WALLET would debit the
// customer's Serwise wallet on the provider's say-so, with no action from the
// customer — wallet payments must be confirmed from the serwise app instead.
export const CompletePaymentSchema = z.object({
  method: z.enum(['CASH'], 'Please choose a payment method: CASH'),
  // What the provider was told to collect. Refused if it's no longer what's
  // remaining (the customer paid part from their wallet in the meantime).
  amount: z.number().positive().optional(),
});

// Customer pays (part of) a finished job from their Serwise wallet.
// idempotencyKey: a retry with the same key never charges twice.
export const PayFromWalletSchema = z.object({
  amount: z
    .number({ error: 'Enter an amount' })
    .positive('Enter an amount greater than ₹0')
    .max(1_00_000, 'Amount cannot exceed ₹1,00,000')
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Amount can have at most 2 decimal places'),
  idempotencyKey: z.string().min(8).max(100),
});

// Admin records a full-quote cash payment from watchtower. `collectedBy`:
//   COMPANY  — customer paid us directly (e.g. at the office)
//   PROVIDER — provider collected it on-site but didn't mark it in radix;
//              settles exactly like the provider's own Cash Collect
export const RecordCashPaymentSchema = z.object({
  collectedBy: z.enum(['COMPANY', 'PROVIDER'], 'collectedBy must be COMPANY or PROVIDER').default('COMPANY'),
  note:        z.string().trim().max(500, 'Note must be 500 characters or fewer').optional(),
  amount:      z.number().positive().optional(), // as in CompletePaymentSchema
});

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------

export type RequestedDevice       = z.infer<typeof RequestedDeviceSchema>;
export type CreateComplaintDto    = z.infer<typeof CreateComplaintSchema>;
export type UpdateStageDto        = z.infer<typeof UpdateStageSchema>;
export type AssignProviderDto     = z.infer<typeof AssignProviderSchema>;
export type AddQuoteDto           = z.infer<typeof AddQuoteSchema>;
export type RespondToQuoteDto     = z.infer<typeof RespondToQuoteSchema>;
export type LinkDeviceItemDto     = z.infer<typeof LinkDeviceItemSchema>;
export type LinkDeviceDto         = z.infer<typeof LinkDeviceSchema>;
export type ValidateQrDto         = z.infer<typeof ValidateQrSchema>;
export type ReopenComplaintDto    = z.infer<typeof ReopenComplaintSchema>;
export type CompletePaymentDto    = z.infer<typeof CompletePaymentSchema>;
export type RecordCashPaymentDto  = z.infer<typeof RecordCashPaymentSchema>;
export type PayFromWalletDto      = z.infer<typeof PayFromWalletSchema>;

// ---------------------------------------------------------------------------
// Request body interfaces (what controllers receive from req.body)
// ---------------------------------------------------------------------------

export interface CreateComplaintBody extends CreateComplaintDto {}
export interface UpdateStageBody     extends UpdateStageDto {}
export interface AssignProviderBody  extends AssignProviderDto {}
export interface AddQuoteBody        extends AddQuoteDto {}
export interface RespondToQuoteBody  extends RespondToQuoteDto {}
export interface LinkDeviceBody      extends LinkDeviceDto {}
export interface ValidateQrBody      extends ValidateQrDto {}
export interface ReopenComplaintBody    extends ReopenComplaintDto {}
export interface CompletePaymentBody   extends CompletePaymentDto {}
export interface RecordCashPaymentBody extends RecordCashPaymentDto {}
export interface PayFromWalletBody     extends PayFromWalletDto {}

// ---------------------------------------------------------------------------
// Service input interfaces (controller → service)
// ---------------------------------------------------------------------------

export interface CreateComplaintInput extends CreateComplaintDto {
  userId: string;
}

export interface UpdateStageInput extends UpdateStageDto {
  complaintId:   string;
  updatedById:   string;
  requesterRole: Role;
}

export interface AssignProviderInput extends Omit<AssignProviderDto, 'force'> {
  // Optional here — internal auto-assign callers never force.
  force?:       boolean;
  complaintId: string;
  // Who triggered this assignment — an admin via the API, or omitted when
  // the system auto-assigned (createComplaint, rejectAssignment's
  // reassignment, the assignment-deadline sweep). Recorded on the
  // complaint's audit log (see ComplaintService.logComplaintEvent).
  actorId?:   string;
  actorRole?: Role;
  // Auto-assignment only: write only while the complaint has no provider, so
  // concurrent dispatches can't double-assign (see assignProvider).
  onlyIfUnassigned?: boolean;
  // Auto-assignment only: why this provider was picked, stored on the
  // PROVIDER_ASSIGNED audit-log row (assignment-ranking.service.ts).
  ranking?: AssignmentRanking;
}

// Why auto-assignment picked a provider — stored on the PROVIDER_ASSIGNED
// audit-log row (assignment-ranking.service.ts). A type alias, not an
// interface, so it stays assignable to Prisma's JSON input type.
export type AssignmentRanking = {
  candidateCount: number;
  /** Complaint.assignmentRound the offer was made in. */
  round:          number;
  /** The provider declined this complaint in an earlier round. */
  declinedBefore: boolean;
  jobsInWindow:   number;
  daysWorked:     number;
  jobsPerDay:     number;
  openJobs:       number;
  distanceKm:     number | null;
  matchedBy:      'distance' | 'city' | 'no-location';
  /** Offered by the pool dispatcher (matchPool) rather than on creation/reject. */
  viaPool?:       boolean;
  /** Made outside the push hours, so only providers with the app open were considered. */
  onlineOnly:     boolean;
};

export interface AddQuoteInput extends AddQuoteDto {
  complaintId: string;
  // The provider's own id, or the admin's id when submitting on the
  // provider's behalf from watchtower (see `asAdmin`).
  requesterId: string;
  // True when an ADMIN is entering the quote on the assigned provider's
  // behalf from watchtower — skips the providerId ownership filter (an
  // admin isn't the complaint's provider) but still requires a provider to
  // already be assigned, since a quote is inherently that provider's estimate.
  asAdmin?: boolean;
}

export interface RespondToQuoteInput extends RespondToQuoteDto {
  complaintId: string;
  userId:      string;
  // True when an ADMIN is acting on the customer's behalf from watchtower —
  // skips the userId ownership filter (admin isn't the complaint's customer)
  // but rejectedBy still records the real actor (the admin), not the customer.
  asAdmin?:    boolean;
}

export interface LinkDeviceInput extends LinkDeviceDto {
  complaintId:   string;
  requesterId:   string;
  requesterRole: Role;
}

export interface ValidateQrInput extends ValidateQrDto {
  complaintId: string;
  providerId:  string;
}

export interface ReopenComplaintInput {
  complaintId: string;
  userId:      string;
  // True when an ADMIN is reopening on the customer's behalf from watchtower —
  // skips the userId ownership filter and reopens as the original complaint's
  // owner rather than the admin.
  asAdmin?:    boolean;
  title?:      string;
  notes?:      string;
  addressId?:  string;
}

export interface CompletePaymentInput extends CompletePaymentDto {
  complaintId: string;
  providerId:  string;
}

export interface PayFromWalletInput extends PayFromWalletDto {
  complaintId: string;
  userId:      string;
}

export interface PayFromWalletResult {
  paid:          number; // this payment, rupees
  walletPaid:    number; // everything paid from the wallet so far
  totalAmount:   number;
  remaining:     number;
  walletBalance: number;
  completed:     boolean;
}

export interface RecordCashPaymentInput extends RecordCashPaymentDto {
  complaintId: string;
  adminId:     string;
}

// Called from the Razorpay `qr_code.credited` webhook once the customer has
// actually paid the provider's on-screen QR.
export interface SettleViaUpiQrInput {
  complaintId:       string;
  qrId:              string;
  razorpayPaymentId: string;
  amountPaidPaise:   number;
}

export interface ComplaintPaymentQr {
  qrId:         string;
  amount:       number;        // rupees — what's remaining after any wallet payment
  imageUrl:     string;
  imageContent: string | null; // raw UPI string if Razorpay returned one
  expiresAt:    string;        // ISO
}
