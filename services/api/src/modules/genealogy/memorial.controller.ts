import { Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@kashyap/contracts';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { MemorialDto, MemorialService } from './memorial.service';
import type { ViewerContext } from './privacy/privacy-engine.service';

@ApiTags('Genealogy')
@Controller('genealogy/people/:id/memorial')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MemorialController {
  constructor(private readonly memorials: MemorialService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser): Promise<MemorialDto> {
    const branchIds = user.branchIds || [];
    const viewer: ViewerContext = {
      userId: user.id,
      personId: user.personId,
      roles: user.roles,
      roleAssignments: user.roleAssignments,
      branchId: branchIds[0],
      branchIds,
      isVerifiedMember:
        user.roles.includes(Role.VERIFIED_MEMBER) || user.roles.includes(Role.SUPER_ADMIN) || user.roles.includes(Role.BRANCH_ADMIN),
    };
    return this.memorials.getMemorial(id, viewer);
  }

  @Post('verify-tithi')
  @HttpCode(204)
  @Roles(Role.BRANCH_ADMIN, Role.BRANCH_VERIFIER, Role.SUPER_ADMIN)
  async verifyTithi(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.memorials.verifyDeathTithi(id, user);
  }
}
