/**
 * Public surface of the auth module (E0-4). Other modules import auth ONLY from here:
 *   import { JwtAuthGuard, CurrentUser, AuthenticatedUser, member } from '../auth';
 * Keep this thin: request-time guards, decorators and policies. Never export services or providers.
 */
export { JwtAuthGuard } from './guards/jwt-auth.guard';
export { OptionalJwtAuthGuard } from './guards/optional-jwt-auth.guard';
export { RolesGuard } from './guards/roles.guard';
export { BranchGuard } from './guards/branch.guard';
export { Roles, ROLES_KEY } from './decorators/roles.decorator';
export { CurrentUser } from './decorators/current-user.decorator';
export type { AuthenticatedUser, UserRoleAssignment } from './decorators/current-user.decorator';
export { member, globalAdmin, canModerate, branchAccess } from './membership.policy';
export { PRIVILEGED_ROLES, PRIVILEGED_SESSION_MAX_AGE_MS, privilegedSessionExpired } from './privileged-session.policy';
