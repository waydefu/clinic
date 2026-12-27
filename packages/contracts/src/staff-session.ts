import { z } from 'zod';

/** CAL-PILOT staff session wire contracts (`/calendar-session`). */

export const StaffSessionRequestSchema = z
  .object({ idToken: z.string().min(100).max(20_000) })
  .strict();

export type StaffSessionRequest = z.infer<typeof StaffSessionRequestSchema>;

// Mirrors the staff subset of `packages/domain/src/roles.ts`; `system_admin`
// is the maintainer (MAINTAINER-ROLE-2026-12-15).
const StaffSessionRoleSchema = z.enum([
  'manager',
  'front_desk',
  'system_admin'
]);

/** GET /calendar-session/client-config */
export const StaffSessionClientConfigResponseSchema = z
  .object({
    apiKey: z.string().min(1),
    authDomain: z.string().min(1),
    projectId: z.string().min(1),
    // Whether signing in still sets up and asks for the Firebase second factor
    // (STAFF-STEP-UP-2026-12-17). Absent, from an older API, means `firebase`.
    loginSecondFactor: z.enum(['firebase', 'none']).optional()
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
