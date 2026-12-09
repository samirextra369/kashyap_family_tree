import { EmailAuthController } from './email/email-auth.controller';
import { EmailAuthService } from './email/email-auth.service';
import { BrevoEmailProvider, CaptureEmailProvider, EmailProvider } from './email/email-provider';
import { SessionManagementController } from './session-management.controller';
import { SessionManagementService } from './session-management.service';
import { MfaService } from './mfa.service';
import { MfaController } from './mfa.controller';
import { Module, Global, forwardRef } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtStrategy } from './guards/jwt.strategy';
import { OtpIngressGuard } from './guards/otp-ingress.guard';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { BranchGuard } from './guards/branch.guard';
import { SMS_PROVIDER } from './sms/sms-provider.interface';
import { TestSmsProviderAdapter } from './sms/test-sms-provider.adapter';
import { SparrowSmsProviderAdapter } from './sms/sparrow-sms-provider.adapter';
import {
  getJwtSecret,
  JWT_ACCESS_EXPIRY,
  JWT_ISSUER,
  JWT_AUDIENCE,
  JWT_ALGORITHM,
} from './auth.constants';
import { DevLoginController } from './dev/dev-login.controller';
import { DevLoginService } from './dev/dev-login.service';
import { AccessInvitesController } from './access-invites/access-invites.controller';
import { AccessInvitesService } from './access-invites/access-invites.service';
import { AccessInviteImportService } from './access-invites/access-invite-import.service';
import { ProfileModule } from '../profile/profile.module';

const isProd = process.env.NODE_ENV === 'production';

@Global()
@Module({
  imports: [
    forwardRef(() => ProfileModule),
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: getJwtSecret(),
        signOptions: {
          expiresIn: JWT_ACCESS_EXPIRY,
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
          algorithm: JWT_ALGORITHM,
        },
        verifyOptions: {
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
          algorithms: [JWT_ALGORITHM],
        },
      }),
    }),
  ],
  controllers: [
    EmailAuthController,
    DevLoginController,
    AuthController,
    MfaController,
    SessionManagementController,
    AccessInvitesController,
  ],
  providers: [
    EmailAuthService,
    DevLoginService,
    AccessInvitesService,
    AccessInviteImportService,
    { provide: EmailProvider, useClass: ['development', 'test'].includes(process.env.NODE_ENV || '') && process.env.EMAIL_PROVIDER === 'capture' ? CaptureEmailProvider : BrevoEmailProvider },
    SessionManagementService,
    AuthService,
    OtpIngressGuard,
    MfaService,
    JwtStrategy,
    JwtAuthGuard,
    RolesGuard,
    BranchGuard,
    SparrowSmsProviderAdapter,
    ...(isProd ? [] : [TestSmsProviderAdapter]),
    {
      provide: SMS_PROVIDER,
      useExisting: isProd ? SparrowSmsProviderAdapter : TestSmsProviderAdapter,
    },
  ],
  exports: [
    EmailProvider,
    AuthService,
    MfaService,
    JwtStrategy,
    JwtModule,
    PassportModule,
    JwtAuthGuard,
    RolesGuard,
    BranchGuard,
    SMS_PROVIDER,
    ...(isProd ? [] : [TestSmsProviderAdapter]),
  ],
})
export class AuthModule {}

