import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { AnalyticsDailySummaryDto, Role } from '@kashyap/contracts';
import { JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { AnalyticsService } from './analytics.service';

@Controller('analytics')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('daily')
  @Header('Cache-Control', 'private, no-store')
  daily(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<AnalyticsDailySummaryDto> {
    return this.analytics.dailySummary(from, to);
  }
}
