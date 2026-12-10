import { Global, Module } from '@nestjs/common';
import { ApplicationSettingsModule } from '../application-settings/application-settings.module';
import { DatabaseModule } from '../../database/database.module';
import { CapabilitiesController } from './capabilities.controller';
import { CapabilityCohortController } from './capability-cohort.controller';
import { CapabilityCohortService } from './capability-cohort.service';

@Global()
@Module({
  imports: [ApplicationSettingsModule, DatabaseModule],
  controllers: [CapabilitiesController, CapabilityCohortController],
  providers: [CapabilityCohortService],
  exports: [CapabilityCohortService],
})
export class CapabilitiesModule {}
