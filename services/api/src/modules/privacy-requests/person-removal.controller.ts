import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@kashyap/contracts';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { PersonRemovalService } from './person-removal.service';

/** Public web form (no sign-in): removal of a living non-member's record (doc 19 §3). */
@Controller('privacy/removal-requests')
export class PublicPersonRemovalController {
  constructor(private readonly removals: PersonRemovalService) {}

  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  submit(@Body() body: unknown) {
    return this.removals.submit(body);
  }
}

@Controller('admin/removal-requests')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminPersonRemovalController {
  constructor(private readonly removals: PersonRemovalService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  list(@Query('status') status?: string) {
    return this.removals.list(status);
  }

  @Post(':id/first-approval')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  firstApprove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() body: unknown) {
    return this.removals.firstApprove(user, id, body);
  }

  @Post(':id/grant')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.SUPER_ADMIN)
  grant(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() body: unknown) {
    return this.removals.grant(user, id, body);
  }

  @Post(':id/decline')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  decline(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() body: unknown) {
    return this.removals.decline(user, id, body);
  }
}
