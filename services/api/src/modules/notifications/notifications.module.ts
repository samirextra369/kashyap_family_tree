import { Module, forwardRef } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationDispatcherService } from './notification-dispatcher.service';
import { NotificationInboxService } from './notification-inbox.service';
import { NotificationsController } from './notifications.controller';
import { NotificationFollowsService } from './notification-follows.service';
import { GenealogyModule } from '../genealogy/genealogy.module';
import { NotificationBroadcastsService } from './notification-broadcasts.service';
import { NotificationBroadcastsController } from './notification-broadcasts.controller';
import { PushTokensController } from './push-tokens.controller';
import { PushTokensService } from './push-tokens.service';
import { PushDeliveryService } from './push-delivery.service';
import { PushBatchService } from './push-batch.service';
import { FcmPushProvider } from './fcm-push.provider';
import { PushReceiptReportController } from './push-receipt-report.controller';
import { PushReceiptReportService } from './push-receipt-report.service';
import { PUSH_NOTIFICATION_PROVIDER } from './push-provider.interface';

@Module({
  imports: [DatabaseModule, GenealogyModule, forwardRef(() => AuthModule)],
  controllers: [NotificationsController, NotificationBroadcastsController, PushTokensController, PushReceiptReportController],
  providers: [NotificationDispatcherService, NotificationInboxService, NotificationFollowsService, NotificationBroadcastsService, PushTokensService,
    PushDeliveryService, PushBatchService, PushReceiptReportService, {provide:PUSH_NOTIFICATION_PROVIDER,useClass:FcmPushProvider}],
  exports: [NotificationDispatcherService, NotificationInboxService, NotificationFollowsService],
})
export class NotificationsModule {}
