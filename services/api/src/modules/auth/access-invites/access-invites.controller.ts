import { Body, Controller, Get, HttpCode, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { CurrentUser, AuthenticatedUser } from '../decorators/current-user.decorator';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import {
  AccessInviteListResponseDto,
  AccessInviteReceiptDto,
  IssueAccessInviteDto,
  ListMyAccessInvitesQueryDto,
  RevokeAccessInviteResponseDto,
} from './access-invites.dto';
import { AccessInvitesService, InviteQuotaExceededException } from './access-invites.service';

@Controller('auth/access-invites')
@UseGuards(JwtAuthGuard)
export class AccessInvitesController {
  constructor(private readonly invites: AccessInvitesService) {}

  @Post()
  // Tests drive many requests from 127.0.0.1; mirror AppConfig's test exemption while keeping 20/min in runtime.
  @Throttle({ default: { limit: () => (process.env.NODE_ENV === 'test' && !process.env.THROTTLE_LIMIT ? 1_000_000 : 20), ttl: 60_000 } })
  async issue(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() body: IssueAccessInviteDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessInviteReceiptDto> {
    try {
      return await this.invites.issue(actor, body);
    } catch (error) {
      if (error instanceof InviteQuotaExceededException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }

  @Get('mine')
  mine(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: ListMyAccessInvitesQueryDto,
  ): Promise<AccessInviteListResponseDto> {
    return this.invites.mine(actor, query);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  revoke(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<RevokeAccessInviteResponseDto> {
    return this.invites.revoke(actor, id);
  }
}
