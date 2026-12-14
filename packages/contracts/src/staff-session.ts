import { z } from 'zod';

/** CAL-PILOT staff session wire contracts (`/calendar-session`). */

export const StaffSessionRequestSchema = z
  .object({ idToken: z.string().min(100).max(20_000) })
  .strict();

export type StaffSessionRequest = z.infer<typeof StaffSessionRequestSchema>;

const StaffSessionRoleSchema = z.enum(['manager', 'front_desk']);

/** GET /calendar-session/client-config */
export const StaffSessionClientConfigResponseSchema = z
  .object({
    apiKey: z.string().min(1),
    authDomain: z.string().min(1),
    projectId: z.string().min(1)
  })
  .strict();

/** GET /calendar-session/me */
export const StaffSessionMeResponseSchema = z
  .object({
    actorId: z.string().min(1),
    actorRole: StaffSessionRoleSchema
  })
  .strict();

/** POST /calendar-session (the session cookie travels in Set-Cookie). */
export const StaffSessionCreateResponseSchema = z
  .object({
    csrfToken: z.string().min(1),
    role: StaffSessionRoleSchema
  })
  .strict();

/** DELETE /calendar-session */
export const StaffSessionDestroyResponseSchema = z
  .object({ signedOut: z.literal(true) })
  .strict();
