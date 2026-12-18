import { z } from 'zod';
import { parseShopDate } from '../booking/time';

/**
 * Optional field from the LLM. In JSON mode models often send null for
 * "not mentioned", so null is accepted and becomes undefined.
 */
const optional = <T extends z.ZodType>(schema: T) =>
  schema
    .nullish()
    .transform((value) => value ?? undefined)
    .optional();

export const SERVICE_KEYS = ['haircut', 'haircut_beard'] as const;
export type ServiceKey = (typeof SERVICE_KEYS)[number];

/** What the LLM must return for one message (the shape in PLAN.md). Extra keys are dropped. */
export const intentSchema = z.object({
  // Models sometimes leave this out for a bare "Saturday at 6pm": that is "other".
  intent: z
    .enum(['book', 'reschedule', 'cancel', 'my_bookings', 'choose_option', 'other'])
    .nullish()
    .transform((value) => value ?? 'other'),
  date: optional(
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
      .refine((d) => parseShopDate(d) !== null, 'date is not a real calendar date'),
  ),
  time: optional(
    z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:mm (24-hour)'),
  ),
  /** Set only when the customer said it ("9am"), so a bare "9" can mean 21:00. */
  ampm: optional(z.enum(['am', 'pm'])),
  window: optional(z.enum(['morning', 'afternoon', 'evening'])),
  service: optional(z.enum(SERVICE_KEYS)),
  optionNumber: optional(z.number().int().positive()),
});

export type Intent = z.output<typeof intentSchema>;
export type IntentName = Intent['intent'];
