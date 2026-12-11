/**
 * Public surface of the profile module (E1-2). Other modules import profile ONLY from here.
 * Minor-account policy: inject MinorPolicyService (provided and exported by ProfileModule) and call
 * `assertNotMinor(userId)` before issuing access invites, accepting mutual-consent links, etc.
 */
export { MinorPolicyService, isMinor, minorNotAllowed, todayInNepal, MINOR_NOT_ALLOWED } from './minor-policy';
export { MINOR_MAX_SCOPE, scopeExceeds, minorVisibilityLocked, MINOR_VISIBILITY_LOCKED } from './minor-policy';
export type { MinorPrivacyField } from './minor-policy';
