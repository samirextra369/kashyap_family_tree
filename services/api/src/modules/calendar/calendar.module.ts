import { CalendarRecurrenceService } from './calendar-recurrence.service';
import { CalendarRecurrenceController } from './calendar-recurrence.controller';
import { ApplicationSettingsModule } from '../application-settings/application-settings.module';
import { CalendarAudienceReresolveService } from './calendar-audience-reresolve.service';
import { CalendarAudienceService } from './calendar-audience.service';
import { Module } from '@nestjs/common';
import { GenealogyModule } from '../genealogy/genealogy.module';
import { BirthdayService } from './birthday.service';
import { LifeController } from './life.controller';
import { DatabaseModule } from '../../database/database.module';
import { CalendarService } from './calendar.service';
import { CalendarDeliveryService } from './calendar-delivery.service';
import { CalendarController } from './calendar.controller';

@Module({
  imports: [DatabaseModule, ApplicationSettingsModule, GenealogyModule],
  controllers: [CalendarController, CalendarRecurrenceController, LifeController],
  providers: [CalendarRecurrenceService, CalendarService, CalendarDeliveryService, CalendarAudienceService, CalendarAudienceReresolveService, BirthdayService],
  exports: [CalendarService],
})
export class CalendarModule {}
