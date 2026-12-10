import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AdminPersonRemovalController, PublicPersonRemovalController } from './person-removal.controller';
import { PersonRemovalService } from './person-removal.service';

@Module({
  imports: [DatabaseModule],
  controllers: [PublicPersonRemovalController, AdminPersonRemovalController],
  providers: [PersonRemovalService],
})
export class PrivacyRequestsModule {}
