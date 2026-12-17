import { z } from 'zod';

import { IdempotencyKeySchema, UtcIsoTimestampSchema } from './common.js';

export const MAX_ANNOUNCEMENT_TITLE_CHARACTERS = 40;
export const MAX_ANNOUNCEMENT_BODY_CHARACTERS = 200;

const characters = (value: string): number => [...value].length;

/** Control, invisible format and line-separator characters are refused. */
const SINGLE_LINE = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u;
/** The body may also break lines (LF only); every other control stays out. */
const MULTI_LINE =
  /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*(?:\n[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*)*$/u;

/** Plain text, 1 to 40 characters, on one line. Never parsed as HTML. */
export const AnnouncementTitleSchema = z
  .string()
  .trim()
  .min(1)
  .regex(SINGLE_LINE)
  .refine((value) => characters(value) <= MAX_ANNOUNCEMENT_TITLE_CHARACTERS);

/** Plain text, 1 to 200 characters, line breaks allowed. Never parsed as HTML. */
export const AnnouncementBodySchema = z
  .string()
  .trim()
  .min(1)
  .regex(MULTI_LINE)
  .refine((value) => characters(value) <= MAX_ANNOUNCEMENT_BODY_CHARACTERS);

export const AnnouncementStatusSchema = z.enum(['draft', 'published']);

/** What a customer may see: only the published words and when they changed. */
export const AnnouncementPublicResponseSchema = z
  .object({
    announcement: z
      .object({
        title: AnnouncementTitleSchema,
        body: AnnouncementBodySchema,
        updatedAt: UtcIsoTimestampSchema
      })
      .strict()
      .nullable()
  })
  .strict();

/** Staff view. Nothing saved yet reads as an empty draft at revision 0. */
export const AnnouncementDraftResponseSchema = z
  .object({
    status: AnnouncementStatusSchema,
    title: z.string().max(MAX_ANNOUNCEMENT_TITLE_CHARACTERS * 2),
    body: z.string().max(MAX_ANNOUNCEMENT_BODY_CHARACTERS * 2),
    revision: z.number().int().min(0),
    updatedAt: UtcIsoTimestampSchema.nullable()
  })
  .strict();

export const SaveAnnouncementRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedRevision: z.number().int().min(0),
    status: AnnouncementStatusSchema,
    title: AnnouncementTitleSchema,
    body: AnnouncementBodySchema
  })
  .strict();

export type AnnouncementPublicResponse = z.infer<
  typeof AnnouncementPublicResponseSchema
>;
export type AnnouncementDraftResponse = z.infer<
  typeof AnnouncementDraftResponseSchema
>;
export type SaveAnnouncementRequest = z.infer<
  typeof SaveAnnouncementRequestSchema
>;
