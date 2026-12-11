import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { PushReceiptReport, PushReceiptReportService } from './push-receipt-report.service';

@Controller('notifications/receipts')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class PushReceiptReportController {
  constructor(private readonly report: PushReceiptReportService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  summary(@Query('from') from?: string, @Query('to') to?: string): Promise<PushReceiptReport> {
    return this.report.report(from, to);
  }
}
