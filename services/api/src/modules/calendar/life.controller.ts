import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard } from '../auth';
import { BirthdayService } from './birthday.service';

/** R1-8 / LIFE-01: read-only upcoming family birthdays for the signed-in member. */
@Controller('life')
@UseGuards(JwtAuthGuard)
export class LifeController {
  constructor(private readonly birthdays: BirthdayService) {}
  @Get('birthdays/upcoming')
  upcoming(@CurrentUser() user: AuthenticatedUser, @Query('days') days?: string) {
    return this.birthdays.upcoming(user, days);
  }
}
