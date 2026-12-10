import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { RetentionService, RetentionStatusDto } from './retention.service';

@Controller('admin/retention')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  /** Latest dry-run and purge counts per category. Counts only: no rows, no ids. */
  @Get('status')
  @Header('Cache-Control', 'private, no-store')
  status(): Promise<RetentionStatusDto> {
    return this.retention.status();
  }
}
