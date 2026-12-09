import { Module } from '@nestjs/common';
import { ApplicationSettingsModule } from '../application-settings/application-settings.module';
import { CapabilitiesController } from './capabilities.controller';

@Module({
  imports: [ApplicationSettingsModule],
  controllers: [CapabilitiesController],
})
export class CapabilitiesModule {}
