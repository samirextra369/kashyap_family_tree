/**
 * Dev-only password-less login. Enabled only when AUTH_DEV_LOGIN_ENABLED=true AND
 * NODE_ENV is development or test. Enabling it in any other environment is a
 * startup error, so a misconfigured deploy fails loudly instead of opening a door.
 */
const ALLOWED_ENVS = ['development', 'test'];

export function devLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AUTH_DEV_LOGIN_ENABLED !== 'true') return false;
  if (!ALLOWED_ENVS.includes(env.NODE_ENV || '')) {
    throw new Error('AUTH_DEV_LOGIN_ENABLED is only allowed when NODE_ENV is development or test');
  }
  return true;
}
