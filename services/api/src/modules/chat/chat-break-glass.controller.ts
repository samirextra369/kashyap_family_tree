import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { ChatBreakGlassEnabledGuard } from './chat-break-glass.guard';
import { ChatBreakGlassService } from './chat-break-glass.service';

/** MSG-08 break-glass. Every response is private and uncached; message content only leaves via `:id/messages`. */
@Controller('admin/chat/break-glass')
@UseGuards(ChatBreakGlassEnabledGuard, JwtAuthGuard, RolesGuard)
export class ChatBreakGlassController {
  constructor(private readonly breakGlass: ChatBreakGlassService) {}

  @Post() @Header('Cache-Control', 'private, no-store') @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  create(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) { return this.breakGlass.create(user, body); }

  @Get() @Header('Cache-Control', 'private, no-store') @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  list(@Query('status') status?: string) { return this.breakGlass.list(status); }

  @Get(':id') @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  detail(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) { return this.breakGlass.detail(user, id); }

  @Post(':id/approve') @HttpCode(200) @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN)
  approve(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) { return this.breakGlass.approve(user, id); }

  @Post(':id/deny') @HttpCode(200) @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN)
  deny(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) { return this.breakGlass.deny(user, id); }

  @Get(':id/messages') @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  messages(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Query('afterSequence') after?: string, @Query('limit') limit?: string) {
    return this.breakGlass.readMessages(user, id, after, limit);
  }

  @Post(':id/close') @HttpCode(200) @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN)
  close(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) { return this.breakGlass.close(user, id); }
}
