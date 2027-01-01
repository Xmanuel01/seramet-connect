import { z } from "zod";

const id = z.string().trim().min(1).max(120);
const boundedText = z.string().trim().max(280);
const serviceMode = z.enum(["QR_TABLE", "PICKUP", "DIRECT_DELIVERY", "WEB_ORDER", "KIOSK"]);

export const createGuestSessionSchema = z
  .object({
    sessionType: z.enum(["WEB", "QR", "KIOSK", "PORTAL", "RESERVATION"]),
    qrToken: z.string().trim().min(24).max(256).optional(),
  })
  .strict();

export const guestGiftCardPaymentSchema = z
  .object({
    trackingToken: z.string().trim().min(24).max(256),
    paymentMethodId: id,
    instrumentToken: z.string().trim().min(12).max(256),
    amountMinor: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(12).max(160),
  })
  .strict();

export const guestMembershipLinkSchema = z
  .object({
    memberToken: z.string().trim().min(24).max(256),
  })
  .strict();

export const guestLoyaltyRedemptionSchema = z
  .object({
    trackingToken: z.string().trim().min(24).max(256),
    paymentMethodId: id,
    rewardId: id,
    idempotencyKey: z.string().trim().min(12).max(160),
  })
  .strict();

export const guestFeedbackSchema = z
  .object({
    trackingToken: z.string().trim().min(24).max(256),
    categoryId: id,
    surveyType: z.enum(["GENERAL", "NPS", "CSAT"]),
    rating: z.number().int().min(0).max(10),
    comment: z.string().trim().max(1000).optional(),
  })
  .strict();

export const guestCartSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            itemId: id,
            quantity: z.number().int().min(1).max(50),
            modifierIds: z.array(id).max(20).optional(),
            specialRequest: boundedText.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    serviceMode,
    deliveryZoneId: id.optional(),
    scheduledFor: z.string().datetime({ offset: true }).optional(),
    voucherCode: z.string().trim().min(3).max(128).optional(),
    tipMinor: z.number().int().min(0).max(100_000_000).optional(),
  })
  .strict();

export const submitGuestOrderSchema = z
  .object({
    quoteId: id,
    idempotencyKey: z.string().trim().min(12).max(160),
    customerName: z.string().trim().min(1).max(120).optional(),
    contactPhone: z.string().trim().min(5).max(40).optional(),
    deliveryAddress: z.string().trim().min(5).max(500).optional(),
    deliveryInstructions: boundedText.optional(),
  })
  .strict();

export const reservationAvailabilitySchema = z
  .object({
    startsAt: z.string().datetime({ offset: true }),
    partySize: z.number().int().min(1).max(100),
    durationMinutes: z.number().int().min(15).max(720).optional(),
    areaPreference: z.string().trim().max(120).optional(),
  })
  .strict();

export const createReservationSchema = reservationAvailabilitySchema
  .extend({
    guestName: z.string().trim().min(1).max(120),
    contactPhone: z.string().trim().min(5).max(40).optional(),
    contactEmail: z.string().trim().email().max(254).optional(),
    notes: boundedText.optional(),
    idempotencyKey: z.string().trim().min(12).max(160),
  })
  .strict();

export const modifyReservationSchema = z
  .object({
    startsAt: z.string().datetime({ offset: true }).optional(),
    partySize: z.number().int().min(1).max(100).optional(),
    durationMinutes: z.number().int().min(15).max(720).optional(),
    notes: boundedText.optional(),
  })
  .strict();

export const waitlistSchema = z
  .object({
    guestName: z.string().trim().min(1).max(120),
    contactPhone: z.string().trim().min(5).max(40).optional(),
    partySize: z.number().int().min(1).max(100),
    areaPreference: z.string().trim().max(120).optional(),
  })
  .strict();

export const serviceRequestSchema = z
  .object({
    requestType: z.enum(["CALL_WAITER", "REQUEST_WATER", "REQUEST_BILL", "NEED_ASSISTANCE"]),
    note: boundedText.optional(),
  })
  .strict();

export const reviewGuestOrderSchema = z
  .object({
    branchId: id,
    orderId: id,
    decision: z.enum(["PREVIEW", "ACCEPT", "REJECT"]),
    items: guestCartSchema.shape.items.optional(),
    orderHash: z.string().min(1).max(128),
    priceHash: z.string().min(1).max(128).optional(),
    reason: z.string().trim().min(1).max(500),
    idempotencyKey: z.string().min(12).max(160),
  })
  .strict();

const webName = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, "Web names need at least 2 characters")
  .max(60, "Web names can be at most 60 characters")
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "Web names can use only letters, numbers and single hyphens",
  );
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : null));
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour times such as 08:00");
const weekday = z.enum([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

const openingHours = z.partialRecord(weekday, z.tuple([clockTime, clockTime]));
const closesAfterOpening = (hours: Partial<Record<string, [string, string]>>) =>
  Object.values(hours).every((window) => !window || window[0] < window[1]);

export const publicProfileSettingsSchema = z
  .object({
    branchId: id,
    restaurantSlug: webName,
    branchSlug: webName,
    publicName: z.string().trim().min(1, "Public name is required").max(120),
    description: optionalText(500),
    address: z.string().trim().min(1, "Address is required").max(240),
    phone: optionalText(40),
    email: z
      .union([z.literal(""), z.string().trim().email("Enter a valid email address").max(160)])
      .optional()
      .transform((value) => (value ? value : null)),
    status: z.enum(["OPEN", "CLOSED", "ORDERING_PAUSED", "RESERVATIONS_ONLY", "COMING_SOON"]),
    serviceModes: z
      .array(serviceMode)
      .max(5)
      .transform((modes) => Array.from(new Set(modes))),
    operatingHours: openingHours.refine(closesAfterOpening, {
      message: "Each day must close after it opens",
    }),
    orderingEnabled: z.boolean(),
    reservationsEnabled: z.boolean(),
    publiclyEnabled: z.boolean(),
    minimumOrderMinor: z.number().int().min(0).max(1_000_000_000),
  })
  .strict();

export type PublicProfileSettingsInput = z.infer<typeof publicProfileSettingsSchema>;
