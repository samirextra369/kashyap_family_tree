/**
 * Legacy pilot allowlist gate. Used only when AUTH_ACCESS_INVITES_ENFORCED is off;
 * when enforcement is enabled, access_invites is authoritative and this is bypassed.
 */
export const emailPilotEnabled = (): boolean => process.env.AUTH_EMAIL_PILOT_ENABLED === 'true';

export function pilotEmailInvited(normalizedEmail: string): boolean {
  if (!emailPilotEnabled()) return true;
  return (process.env.AUTH_EMAIL_PILOT_ALLOWLIST ?? '').split(',')
    .some(entry => entry.trim().toLowerCase() === normalizedEmail);
}
