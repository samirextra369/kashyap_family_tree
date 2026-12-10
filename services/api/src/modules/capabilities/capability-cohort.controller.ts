import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard } from '../auth';
import { CapabilityCohortService } from './capability-cohort.service';

/** Super Admin only (enforced in the service against current DB authority, not the token). */
@ApiTags('Capability cohorts')
@Controller('admin/capability-cohorts')
@UseGuards(JwtAuthGuard)
export class CapabilityCohortController {
  constructor(private readonly service: CapabilityCohortService) {}

  @Header('Cache-Control', 'private, no-store') @Get() list(@CurrentUser() u: AuthenticatedUser) { return this.service.list(u.id); }

  @Header('Cache-Control', 'private, no-store') @Post() create(@CurrentUser() u: AuthenticatedUser, @Body() body: unknown) { return this.service.createCohort(u.id, body); }

  @Header('Cache-Control', 'private, no-store') @Delete(':key') @HttpCode(204)
  remove(@CurrentUser() u: AuthenticatedUser, @Param('key') key: string) { return this.service.deleteCohort(u.id, key); }

  @Header('Cache-Control', 'private, no-store') @Put(':key/members/:userId') @HttpCode(204)
  addMember(@CurrentUser() u: AuthenticatedUser, @Param('key') key: string, @Param('userId') userId: string) {
    return this.service.addMember(u.id, key, userId);
  }

  @Header('Cache-Control', 'private, no-store') @Delete(':key/members/:userId') @HttpCode(204)
  removeMember(@CurrentUser() u: AuthenticatedUser, @Param('key') key: string, @Param('userId') userId: string) {
    return this.service.removeMember(u.id, key, userId);
  }

  @Header('Cache-Control', 'private, no-store') @Put('rollouts/:capability')
  setRollout(@CurrentUser() u: AuthenticatedUser, @Param('capability') capability: string, @Body() body: unknown) {
    return this.service.setRollout(u.id, capability, body);
  }
}
