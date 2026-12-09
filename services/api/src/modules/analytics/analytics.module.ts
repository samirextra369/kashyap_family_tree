import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsExceptionFilter } from './analytics-exception.filter';
import { AnalyticsService } from './analytics.service';

@Global()
@Module({
  imports: [DatabaseModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService, AnalyticsExceptionFilter],
  exports: [AnalyticsService, AnalyticsExceptionFilter],
})
export class AnalyticsModule {}
