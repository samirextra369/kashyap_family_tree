import { ChatMediaService } from './chat-media.service';
import { ChatCallsService } from './chat-calls.service';
import { ChatAttachmentUploadsService } from './chat-attachment-uploads.service';
import { ChatAttachmentsService } from './chat-attachments.service';
import { ProfileModule } from '../profile/profile.module';
import { Module } from '@nestjs/common';
import { GenealogyModule } from '../genealogy/genealogy.module';
import { ChatGateway } from './chat.gateway';
import { ChatEvents } from './chat-events';
import { ChatEventsSubscriber } from './chat-events-subscriber';
import { ChatService } from './chat.service';
import { ChatController } from './chat.controller';

@Module({
  imports: [GenealogyModule, ProfileModule],
  controllers: [ChatController],
  providers: [ChatService, ChatEvents, ChatEventsSubscriber, ChatGateway, ChatAttachmentsService, ChatAttachmentUploadsService, ChatCallsService, ChatMediaService],
  exports: [ChatService],
})
export class ChatModule {}

