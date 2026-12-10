import { PolicyAcknowledgementService } from './policy-acknowledgement.service';
import { Header } from '@nestjs/common';
import { allowedFields } from '../../common/validation/request-fields';
import {
  Controller,
  Get,
  Patch,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { Response } from 'express';
import {
  UpdateProfileDto,
  CompletePersonalProfileDto,
  PrivacySettingsDto,
  NotificationPreferencesDto,
  UserSessionDto,
  UserProfileDetailDto,
  DeleteAccountResponseDto,
  Role,
} from '@kashyap/contracts';
import { ProfileService } from './profile.service';
import { ProfileExportService, AccountDataExport } from './profile-export.service';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';

@Controller(['me', 'profile'])
export class ProfileController {
  constructor(private readonly profileService: ProfileService, private readonly policies:PolicyAcknowledgementService, private readonly exports:ProfileExportService) {}

  @Get('policies')
  @Header('Cache-Control','private, no-store')
  @UseGuards(JwtAuthGuard)
  policyStatus(@CurrentUser() user:AuthenticatedUser){return this.policies.list(user.id);}

  @Post('policies/acknowledgements')
  @Header('Cache-Control','private, no-store')
  @UseGuards(JwtAuthGuard)
  acknowledgePolicy(@CurrentUser() user:AuthenticatedUser,@Body() body:any){return this.policies.accept(user.id,body);}

  @Get(['', 'me'])
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  async getMe(@CurrentUser() user: AuthenticatedUser): Promise<UserProfileDetailDto> {
    return this.profileService.getMe(user.id);
  }

  /** R1-1 self-service export of the member's own data (doc 19 §3). */
  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Disposition', 'attachment; filename="kashyap-account-export.json"')
  @UseGuards(JwtAuthGuard)
  exportMyData(@CurrentUser() user: AuthenticatedUser): Promise<AccountDataExport> {
    return this.exports.exportAccount(user.id);
  }

  @Post('onboarding')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  completePersonalProfile(@CurrentUser() user: AuthenticatedUser, @Body() body: CompletePersonalProfileDto) {
    return this.profileService.completePersonalProfile(user.id, body);
  }

  @Patch(['profile', ''])
  @UseGuards(JwtAuthGuard)
  async updateProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
  ): Promise<UserProfileDetailDto> {
    return this.profileService.updateProfile(user.id, dto);
  }

  @Post('claim-evidence')
  @Header('Cache-Control','private, no-store')
  @UseGuards(JwtAuthGuard)
  uploadClaimEvidence(@CurrentUser() user:AuthenticatedUser,@Body() body:any){return this.profileService.uploadClaimEvidence(user.id,body);}

  @Post('photo')
  @UseGuards(JwtAuthGuard)
  async uploadPhoto(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { mimeType: string; dataBase64: string; crop?: unknown },
  ) {
    allowedFields(body,['mimeType','dataBase64','crop']);
    return this.profileService.uploadPhoto(user.id, body.mimeType, body.dataBase64, body.crop);
  }

  @Get('media/:assetId/processing')
  @UseGuards(JwtAuthGuard)
  imageProcessing(@CurrentUser() user:AuthenticatedUser,@Param('assetId') id:string){return this.profileService.imageProcessing(id,user);}

  @Post('media/:assetId/retry')
  @UseGuards(JwtAuthGuard)
  retryImage(@CurrentUser() user:AuthenticatedUser,@Param('assetId') id:string){return this.profileService.imageProcessing(id,user,true);}

  @Delete('photo')
  @UseGuards(JwtAuthGuard)
  removePhoto(@CurrentUser() user:AuthenticatedUser){return this.profileService.removePhoto(user.id);}

  @Get('privacy')
  @UseGuards(JwtAuthGuard)
  async getPrivacy(@CurrentUser() user: AuthenticatedUser): Promise<PrivacySettingsDto> {
    const profile = await this.profileService.getMe(user.id);
    return profile.privacy;
  }

  @Put('privacy')
  @UseGuards(JwtAuthGuard)
  async updatePrivacy(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PrivacySettingsDto,
  ): Promise<PrivacySettingsDto> {
    return this.profileService.updatePrivacySettings(user.id, dto);
  }

  @Post('privacy/review-acknowledgement')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  acknowledgePrivacyReview(@CurrentUser() user: AuthenticatedUser) {
    return this.profileService.acknowledgeAdultPrivacyPrompt(user.id);
  }

  @Get('preferences')
  @UseGuards(JwtAuthGuard)
  async getPreferences(@CurrentUser() user: AuthenticatedUser): Promise<NotificationPreferencesDto> {
    const profile = await this.profileService.getMe(user.id);
    return profile.preferences || {
      pushEnabled: true,
      smsEnabled: true,
      emailEnabled: true,
      familyEventsEnabled: true,
      juthoAlertsEnabled: true,
      communityPostsEnabled: true,
    };
  }

  @Put('preferences')
  @UseGuards(JwtAuthGuard)
  async updatePreferences(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: NotificationPreferencesDto,
  ): Promise<NotificationPreferencesDto> {
    return this.profileService.updateNotificationPreferences(user.id, dto);
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard)
  async getSessions(@CurrentUser() user: AuthenticatedUser): Promise<UserSessionDto[]> {
    return this.profileService.getSessions(user.id);
  }

  @Delete('sessions/:id')
  @UseGuards(JwtAuthGuard)
  async revokeSession(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') sessionId: string,
  ): Promise<{ success: boolean }> {
    return this.profileService.revokeSession(user.id, sessionId);
  }

  @Post('delete-challenge')
  @UseGuards(JwtAuthGuard)
  async requestDeleteChallenge(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ challengeId: string; expiresAt: string; cooldownSeconds: number; otp?: string }> {
    return this.profileService.requestAccountDeletionChallenge(user.id);
  }

  @Post('delete')
  @UseGuards(JwtAuthGuard)
  async deleteAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { challengeId?: string; otp?: string; password?: string },
  ): Promise<DeleteAccountResponseDto> {
    return this.profileService.deleteAccount(user.id, body);
  }

  @Post('retention/review')
  @UseGuards(JwtAuthGuard)
  async reviewLegalHold(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { holdId: string; decision: 'MAINTAIN' | 'RELEASE'; notes?: string },
  ) {
    if (!user.roles.includes(Role.SUPER_ADMIN)) {
      throw new ForbiddenException('Only Super Admin / DPO can review legal holds');
    }
    return this.profileService.reviewLegalHold(body.holdId, user.id, body.decision, body.notes);
  }

  @Get('media/:assetId')
  @UseGuards(JwtAuthGuard)
  async streamMedia(
    @CurrentUser() user: AuthenticatedUser,
    @Param('assetId') assetId: string,
    @Query('user') queryUser?: string,
    @Query('u') queryU?: string,
    @Query('expires') queryExpires?: string,
    @Query('sig') querySig?: string,
    @Query('variant') variant?: string,
    @Res() res?: any,
  ) {
    const effectiveUser = queryUser || queryU;
    const media = await this.profileService.getMediaAsset(assetId, user, effectiveUser, queryExpires, querySig, variant);
    if (res && res.setHeader && res.send) {
      res.setHeader('Content-Type', media.mimeType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(media.buffer);
      return;
    }
    return media;
  }
}


