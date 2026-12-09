import { PolicyAcknowledgementService } from './policy-acknowledgement.service';
import { Module, forwardRef } from '@nestjs/common';
import { ProfileController } from './profile.controller';
import { ProfileService } from './profile.service';
import { MalwareScannerService } from './malware-scanner.service';
import { MinorPolicyService } from './minor-policy';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

@Module({
  imports: [DatabaseModule, forwardRef(() => AuthModule)],
  controllers: [ProfileController],
  providers: [ProfileService, MalwareScannerService, PolicyAcknowledgementService, MinorPolicyService],
  exports: [ProfileService, MalwareScannerService, MinorPolicyService],
})
export class ProfileModule {}

