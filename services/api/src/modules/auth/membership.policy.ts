import { ForbiddenException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { AuthenticatedUser } from './decorators/current-user.decorator';

/** Membership and role-scope checks shared by every module. */

export function member(user: AuthenticatedUser): void {
  if (!user || !user.roles.some(role => role !== Role.REGISTERED_USER && role !== Role.GUEST)) {
    throw new ForbiddenException('Verified community membership is required');
  }
}

export function globalAdmin(user: AuthenticatedUser): boolean {
  return user.roles.some(r => r === Role.SUPER_ADMIN || r === Role.CENTRAL_ADMIN);
}

export function canModerate(user: AuthenticatedUser, branchId?: string): boolean {
  return globalAdmin(user) || user.roleAssignments.some(a =>
    (a.role === Role.COMMUNITY_MODERATOR && (!a.branchId || a.branchId === branchId)) ||
    (a.role === Role.BRANCH_ADMIN && !!branchId && a.branchId === branchId));
}

export function branchAccess(user: AuthenticatedUser, branchId?: string): void {
  member(user);
  if (branchId && !globalAdmin(user) && !user.branchIds.includes(branchId) && !canModerate(user, branchId)) {
    throw new ForbiddenException('This branch is outside your current membership');
  }
}
