import { z } from 'zod';

/**
 * Staff step-up wire contracts (STAFF-STEP-UP-2026-12-17). Every response is
 * served `no-store`. The authenticator secret appears only in the enrollment
 * start response.
 */

const CodeSchema = z.string().regex(/^[0-9]{6}$/);
// The one-time permit is handed over in person by the owner.
const PermitSchema = z.string().regex(/^[A-Za-z0-9]{16,64}$/);

/** POST /staff-step-up/enrollment/start */
export const StaffStepUpEnrollStartRequestSchema = z
  .object({ permit: PermitSchema })
  .strict();

export const StaffStepUpEnrollStartResponseSchema = z
  .object({
    secret: z.string().regex(/^[A-Z2-7]{32}$/),
    otpauthUri: z.string().min(1).max(400),
    expiresAt: z.string().min(1)
  })
  .strict();

/** POST /staff-step-up/enrollment/confirm */
export const StaffStepUpEnrollConfirmRequestSchema = z
  .object({ permit: PermitSchema, code: CodeSchema })
  .strict();

export const StaffStepUpEnrollConfirmResponseSchema = z
  .object({ enrolled: z.literal(true) })
  .strict();

/** POST /staff-step-up/verify */
export const StaffStepUpVerifyRequestSchema = z
  .object({ code: CodeSchema })
  .strict();

/** GET /staff-step-up, and the answer to verify and end. */
export const StaffStepUpStatusResponseSchema = z
  .object({
    mode: z.enum(['firebase', 'server']),
    enrolled: z.boolean(),
    verifiedUntil: z.string().min(1).nullable()
  })
  .strict();

export type StaffStepUpStatusResponse = z.infer<
  typeof StaffStepUpStatusResponseSchema
>;
