import { PolicyAcknowledgementService } from './policy-acknowledgement.service';
import { Module, forwardRef } from '@nestjs/common';
import { ProfileController } from './profile.controller';
import { AccountDeletionService } from './account-deletion.service';
import { ProfileService } from './profile.service';
import { ProfileExportService } from './profile-export.service';
import { MalwareScannerService } from './malware-scanner.service';
import { MinorPolicyService } from './minor-policy';
import { AuthModule } from '../auth/auth.module';
import { ApplicationSettingsModule } from '../application-settings/application-settings.module';
import { DatabaseModule } from '../../database/database.module';

@Module({
  imports: [DatabaseModule, ApplicationSettingsModule, forwardRef(() => AuthModule)],
  controllers: [ProfileController],
  providers: [ProfileService, AccountDeletionService, ProfileExportService, MalwareScannerService, PolicyAcknowledgementService, MinorPolicyService],
  exports: [ProfileService, AccountDeletionService, MalwareScannerService, MinorPolicyService],
})
export class ProfileModule {}

