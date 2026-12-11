import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { NotificationInboxService, ReceiptAppState } from './notification-inbox.service';
import { NotificationFollowsService } from './notification-follows.service';

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly inbox:NotificationInboxService,private readonly follows:NotificationFollowsService){}
  @Get() list(@CurrentUser() user:AuthenticatedUser,@Query('limit') limit?:string,@Query('cursor') cursor?:string) {
    return this.inbox.list(user.id,limit,cursor);
  }
  @Get('preferences') preferences(@CurrentUser() user:AuthenticatedUser) {return this.inbox.preferences(user.id);}
  @Patch('preferences') update(@CurrentUser() user:AuthenticatedUser,@Body() body:Record<string,unknown>) {
    return this.inbox.updatePreferences(user.id,body);
  }
  @Get('follows') listFollows(@CurrentUser() user:AuthenticatedUser) {return this.follows.list(user);}
  @Post('follows') follow(@CurrentUser() user:AuthenticatedUser,@Body() body:unknown) {return this.follows.create(user,body);}
  @Delete('follows/:id') unfollow(@CurrentUser() user:AuthenticatedUser,@Param('id') id:string) {return this.follows.remove(user,id);}
  @Post('read-all') readAll(@CurrentUser() user:AuthenticatedUser) {return this.inbox.markAllRead(user.id);}
  @Post(':id/read') read(@CurrentUser() user:AuthenticatedUser,@Param('id') id:string) {
    return this.inbox.markRead(user.id,id);
  }
  @Post(':id/unread') unread(@CurrentUser() user:AuthenticatedUser,@Param('id') id:string) {
    return this.inbox.markUnread(user.id,id);
  }
  /** NTF-09: `:intentId` is the opaque deliveryId carried in the push data payload. Body is optional. */
  @Post(':intentId/received')
  @Throttle({ default: { limit: () => (process.env.NODE_ENV === 'test' && !process.env.THROTTLE_LIMIT ? 1_000_000 : 60), ttl: 60_000 } })
  received(@CurrentUser() user:AuthenticatedUser,@Param('intentId') intentId:string,@Body() body?:unknown) {
    const raw=(body as {appState?:unknown}|undefined)?.appState;
    if (raw!==undefined && raw!=='foreground' && raw!=='background' && raw!=='opened') throw new BadRequestException('INVALID_APP_STATE');
    return this.inbox.recordDeviceReceipt(user.id,intentId,raw as ReceiptAppState|undefined);
  }
}
