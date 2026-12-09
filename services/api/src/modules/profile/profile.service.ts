import { EmailProvider } from '../auth/email/email-provider';
import { allowedFields, uuid } from '../../common/validation/request-fields';
import { getMediaHmacSecret } from '../../common/utils/media-hmac.config';
import { ImageDerivativesService } from '../../media/image-derivatives.service';
import { ImageProcessorService, validateImageCrop } from '../../media/image-processor.service';
import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  ServiceUnavailableException,
  Logger,
  Inject,
  Optional,
  ConflictException,
} from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { ApplicationSettingsService } from '../application-settings';
import { readPersonalProfile, validatePersonalProfile } from './profile-onboarding';
import { MINOR_LOCK_REASON, MINOR_MAX_SCOPE, MinorPrivacyField, Queryable, isMinor, loadAccountBirthDate, minorVisibilityLocked, scopeExceeds, todayInNepal, turnedAdultSince } from './minor-policy';
import { DatabaseService } from '../../database/database.service';
import { PersonRecord, PersonRepository } from '../../database/repositories/person.repository';
import { BranchRepository } from '../../database/repositories/branch.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { MalwareScannerService, ScanResultStatus } from './malware-scanner.service';
import { ISmsProvider, SMS_PROVIDER } from '../auth/sms/sms-provider.interface';
import {
  PrivacySettingsDto,
  VisibilityScope,
  NotificationPreferencesDto,
  DeleteAccountResponseDto,
  ErrorCode,
  Role,
  AnalyticsEventName,
} from '@kashyap/contracts';
import { AnalyticsService } from '../analytics';
import * as crypto from 'crypto';
import { MediaStorageService } from '../../media/media-storage.service';
import { attachedEvidenceAccess } from '../../media/evidence-access.policy';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';

const defaultAccountPrivacy = 'PRIVATE';

export interface MediaUploadResult {
  assetId: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  quarantineStatus: string;
  scanEvidence?: any;
}

export interface UserSessionDto {
  id: string;
  deviceName: string;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  lastActiveAt: string;
  isCurrent: boolean;
}

@Injectable()
export class ProfileService implements OnModuleInit, OnModuleDestroy {
  private deletionTimer?: NodeJS.Timeout;
  private deletionWork?: Promise<number>;
  onModuleInit() {
    if (process.env.NODE_ENV !== 'test' && runsBackgroundJobs()) {
      this.deletionTimer = setInterval(() => {
        if (!this.deletionWork) this.deletionWork = this.processMediaDeletionQueue().finally(() => { this.deletionWork = undefined; });
      }, 60000);
      this.deletionTimer.unref();
    }
  }
  async onModuleDestroy() { if (this.deletionTimer) clearInterval(this.deletionTimer); await this.deletionWork; }
  private readonly logger = new Logger(ProfileService.name);
  private readonly hmacSecret: string;

  constructor(
    private readonly db: DatabaseService,
    private readonly personRepo: PersonRepository,
    private readonly branchRepo: BranchRepository,
    private readonly userRepo: UserRepository,
    private readonly auditOutboxRepo: AuditOutboxRepository,
    private readonly malwareScanner: MalwareScannerService,
    @Optional() @Inject(SMS_PROVIDER) private readonly smsProvider?: ISmsProvider,
    @Optional() private readonly storage: MediaStorageService = new MediaStorageService(),
    @Optional() private readonly images?: ImageDerivativesService,
    @Optional() private readonly processor: ImageProcessorService = new ImageProcessorService(),
    @Optional() private readonly emailProvider?: EmailProvider,
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: AppConfig,
    @Optional() private readonly settings?: ApplicationSettingsService,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {
    this.hmacSecret = getMediaHmacSecret();

  }

  async getMe(userId: string, client?: any) {
    const user = await this.userRepo.findById(userId, client);
    if (!user) throw new NotFoundException('User account not found');

    const rolesRes = await this.db.query('SELECT role, branch_id FROM user_roles WHERE user_id = $1', [userId], client);
    const roles: Role[] = rolesRes.rows.map((r: any) => r.role as Role);
    const roleAssignments = rolesRes.rows.map((r: any) => ({
      role: r.role as Role,
      branchId: r.branch_id || undefined,
    }));

    let personDetail: any = null;
    const accountProfile = typeof user.unlinked_profile === 'string'
      ? JSON.parse(user.unlinked_profile) : (user.unlinked_profile || {});
    const personalProfile = readPersonalProfile(accountProfile.personalProfile);
    let linkedPerson: PersonRecord | null = null;
    if (user.person_id) {
      let person = await this.personRepo.findById(user.person_id, false, client);
      if (!person) {
        const resolved = await this.personRepo.resolveCanonicalPerson(user.person_id, client);
        person = resolved.person;
      }
      if (person) {
        linkedPerson = person;
        const names = await this.personRepo.findNamesByPersonId(person.id, client);
        const primaryNe = names.find((n) => n.language === 'ne' && n.is_primary)?.full_name || names[0]?.full_name;
        const primaryEn = names.find((n) => n.language === 'en' && n.is_primary)?.full_name || names[0]?.full_name;

        personDetail = {
          id: person.id,
          primaryNameNepali: primaryNe || 'अज्ञात',
          primaryNameEnglish: primaryEn || 'Unknown',
          gender: person.gender,
          generation: person.generation,
          livingStatus: person.living_status,
          branchId: person.branch_id,
          birthYearBs: person.birth_year_bs,
          birthDateBs: person.birth_date_bs,
          currentAddress: person.current_address,
          current_address: person.current_address,
          occupation: person.occupation,
          education: person.education,
          biography: person.biography,
        };
      }
    }

    if (!personDetail) {
      const rawUnlinked = typeof user.unlinked_profile === 'string'
        ? JSON.parse(user.unlinked_profile)
        : (user.unlinked_profile || {});
      personDetail = {
        primaryNameNepali: personalProfile?.nameLanguage === 'ne' ? personalProfile.fullName : rawUnlinked.primaryNameNepali || '',
        primaryNameEnglish: personalProfile?.nameLanguage === 'en' ? personalProfile.fullName : rawUnlinked.primaryNameEnglish || '',
        currentAddress: rawUnlinked.currentAddress || rawUnlinked.current_address || '',
        current_address: rawUnlinked.currentAddress || rawUnlinked.current_address || '',
        occupation: rawUnlinked.occupation || '',
        education: rawUnlinked.education || '',
        biography: rawUnlinked.biography || '',
      };
    }

    const prefRes = await this.db.query('SELECT * FROM notification_preferences WHERE user_id = $1', [userId], client);
    const rawPrefs = prefRes.rows[0] || {};
    const preferences: NotificationPreferencesDto = {
      pushEnabled: rawPrefs.push_enabled ?? true,
      smsEnabled: rawPrefs.sms_enabled ?? true,
      emailEnabled: rawPrefs.email_enabled ?? false,
      familyEventsEnabled: rawPrefs.family_events_enabled ?? true,
      juthoAlertsEnabled: rawPrefs.jutho_alerts_enabled ?? true,
      communityPostsEnabled: rawPrefs.community_posts_enabled ?? true,
    };

    const rawPrivacy = user.privacy_settings || {};
    const privacy: PrivacySettingsDto & { dobVisibility: string; analyticsOptOut: boolean } = {
      profileVisibility: linkedPerson?.profile_visibility ?? rawPrivacy.profileVisibility ?? defaultAccountPrivacy,
      contactVisibility: linkedPerson?.phone_visibility ?? rawPrivacy.contactVisibility ?? defaultAccountPrivacy,
      addressVisibility: linkedPerson?.address_visibility ?? rawPrivacy.addressVisibility ?? defaultAccountPrivacy,
      dobVisibility: linkedPerson?.dob_visibility ?? rawPrivacy.dobVisibility ?? defaultAccountPrivacy,
      analyticsOptOut: Boolean(user.analytics_opt_out),
    };
    const minorState = await this.minorState(userId, client);
    if (minorState.minor) {
      // Locked defaults: show the effective (clamped) scope, never a wider stored one.
      for (const key of Object.keys(MINOR_MAX_SCOPE) as MinorPrivacyField[]) {
        if (scopeExceeds(privacy[key] as VisibilityScope, MINOR_MAX_SCOPE[key])) privacy[key] = MINOR_MAX_SCOPE[key];
      }
    }

    let avatarUrl: string | undefined;
    if (user.avatar_asset_id) {
      avatarUrl = this.generateSignedMediaUrl(user.avatar_asset_id, userId, 3600)+'&variant=display';
    }

    return {
      id: user.id,
      phoneNumber: user.phone_number || '',
      isActive: user.is_active ?? true,
      isVerified: true,
      isPhoneVerified: user.is_phone_verified,
      personId: user.person_id || undefined,
      personalProfile: personalProfile || undefined,
      onboarding: { required: !user.person_id && !personalProfile, completed: !!user.person_id || !!personalProfile, familyStatus: user.person_id ? 'LINKED' as const : 'UNLINKED' as const },
      avatarAssetId: (user as any).avatar_asset_id || undefined,
      avatarUrl,
      roles: roles.length > 0 ? roles : [Role.REGISTERED_USER],
      roleAssignments,
      person: personDetail,
      privacy,
      privacySettings: privacy,
      minorDefaults: minorState.minor ? { active: true as const, reason: MINOR_LOCK_REASON, maxScope: { ...MINOR_MAX_SCOPE } } : undefined,
      turnedAdultPromptDue: minorState.promptDue,
      preferences,
      createdAt: user.created_at ? new Date(user.created_at).toISOString() : new Date().toISOString(),
      updatedAt: user.updated_at ? new Date(user.updated_at).toISOString() : new Date().toISOString(),
    };
  }

  /** IAM-08 / PRF-10: minor locks and the one-time turning-18 prompt. All false while the switch is off or the AD DOB is unknown. */
  private async minorState(userId: string, client?: Queryable): Promise<{ minor: boolean; promptDue: boolean }> {
    if (!this.appConfig?.minAge?.enforcementEnabled) return { minor: false, promptDue: false };
    const { birthDate, joinedDay, ackAt } = await loadAccountBirthDate(client ?? this.db, userId);
    const today = todayInNepal();
    return {
      minor: isMinor(birthDate, today) === true,
      promptDue: !ackAt && !!joinedDay && turnedAdultSince(birthDate, joinedDay, today),
    };
  }

  /** AC-IAM-08-5: records that the member saw the one-time privacy review prompt. Changes no visibility setting. */
  async acknowledgeAdultPrivacyPrompt(userId: string) {
    return this.db.transaction(async client => {
      const locked = await client.query('SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE', [userId]);
      if (!locked.rows[0]) throw new NotFoundException('User account not found');
      if ((await this.minorState(userId, client)).promptDue) {
        await client.query('UPDATE user_accounts SET adult_privacy_prompt_ack_at = NOW() WHERE id = $1', [userId]);
        await this.auditOutboxRepo.recordAuditIntent({
          action: 'ADULT_PRIVACY_PROMPT_ACKNOWLEDGED', entityType: 'USER_ACCOUNT', entityId: userId,
          actorId: userId, actorRole: 'MEMBER', oldValue: {}, newValue: { acknowledged: true },
        }, client);
      }
      return { turnedAdultPromptDue: false };
    });
  }

  async completePersonalProfile(userId: string, body: unknown) {
    const minAge = this.appConfig?.minAge;
    const enforceAge = !!minAge?.enforcementEnabled;
    const wantsBs = (body as { birthDate?: { calendar?: unknown } } | null)?.birthDate?.calendar === 'BS';
    const bsConversionApproved = wantsBs && this.settings ? await this.settings.bsConversionApproved() : false;
    const profile = validatePersonalProfile(body, new Date(), enforceAge ? minAge!.years : undefined, { bsConversionApproved });
    const result = await this.db.transaction(async client => {
      const result = await client.query('SELECT * FROM user_accounts WHERE id = $1 FOR UPDATE', [userId]);
      const user = result.rows[0];
      if (!user) throw new NotFoundException('User account not found');
      if (!user.is_active || user.is_suspended || user.deleted_at) throw new ForbiddenException('Account is not active');
      if (user.person_id) throw new ConflictException('Linked genealogy details require the governed correction workflow');
      const current = typeof user.unlinked_profile === 'string' ? JSON.parse(user.unlinked_profile) : (user.unlinked_profile || {});
      const previousProfile = readPersonalProfile(current.personalProfile);
      if (JSON.stringify(previousProfile) !== JSON.stringify(profile)) {
        await client.query('UPDATE user_accounts SET unlinked_profile = $1, updated_at = NOW() WHERE id = $2', [JSON.stringify({ ...current, personalProfile: profile }), userId]);
        await this.auditOutboxRepo.recordAuditIntent({
          action: 'PERSONAL_PROFILE_COMPLETED', entityType: 'USER_ACCOUNT', entityId: userId,
          actorId: userId, actorRole: 'MEMBER',
          oldValue: { completed: !!previousProfile },
          newValue: { completed: true, sourceCalendar: profile.birthDate.calendar },
        }, client);
      }
      if (enforceAge) {
        await client.query('UPDATE user_accounts SET min_age_attested_at = COALESCE(min_age_attested_at, NOW()) WHERE id = $1', [userId]);
      }
      return this.getMe(userId, client);
    });
    this.analytics?.record(AnalyticsEventName.PROFILE_SAVED, userId, {
      dob_calendar: profile.birthDate.calendar,
      has_parent_hint: Boolean(profile.fatherName || profile.motherName),
    });
    return result;
  }

  async updateProfile(userId: string, dto: any) {
    return this.db.transaction(async (client) => {
      const userRes = await client.query('SELECT * FROM user_accounts WHERE id = $1 FOR UPDATE', [userId]);
      const user = userRes.rows[0];
      if (!user) throw new NotFoundException('User not found');

      if (dto.preferences) {
        await this.updateNotificationPreferences(userId, dto.preferences, client);
      }
      if (dto.privacy || dto.privacySettings) {
        await this.updatePrivacySettings(userId, dto.privacy || dto.privacySettings, client);
      }

      let personId = user.person_id;
      let targetPerson: any = null;
      if (personId) {
        targetPerson = await this.personRepo.findById(personId, false, client);
        if (!targetPerson) {
          const resolved = await this.personRepo.resolveCanonicalPerson(personId);
          targetPerson = resolved.person;
          if (targetPerson) personId = targetPerson.id;
        }
      }

      if (personId && targetPerson) {
        const updates: string[] = [];
        const params: any[] = [];
        let idx = 1;

        if (dto.currentAddress !== undefined || dto.current_address !== undefined) {
          updates.push(`current_address = $${idx++}`);
          params.push(dto.currentAddress ?? dto.current_address);
        }
        if (dto.occupation !== undefined) {
          updates.push(`occupation = $${idx++}`);
          params.push(dto.occupation);
        }
        if (dto.education !== undefined) {
          updates.push(`education = $${idx++}`);
          params.push(dto.education);
        }
        if (dto.biography !== undefined) {
          updates.push(`biography = $${idx++}`);
          params.push(dto.biography);
        }

        if (updates.length > 0) {
          updates.push(`version = version + 1`);
          updates.push(`updated_at = NOW()`);
          params.push(personId);
          await client.query(
            `UPDATE persons SET ${updates.join(', ')} WHERE id = $${idx}`,
            params,
          );

          await this.auditOutboxRepo.recordAuditIntent(
            {
              action: 'PROFILE_UPDATED',
              entityType: 'PERSON_PROFILE',
              entityId: personId,
              actorId: userId,
              actorRole: 'MEMBER',
              oldValue: { currentAddress: targetPerson.current_address, occupation: targetPerson.occupation },
              newValue: { currentAddress: dto.currentAddress, occupation: dto.occupation, biography: dto.biography },
            },
            client,
          );
        }
      } else {
        const currentUnlinked = typeof user.unlinked_profile === 'string'
          ? JSON.parse(user.unlinked_profile)
          : (user.unlinked_profile || {});
        const updatedUnlinked = { ...currentUnlinked };
        if (dto.currentAddress !== undefined) updatedUnlinked.currentAddress = dto.currentAddress;
        if (dto.current_address !== undefined) updatedUnlinked.currentAddress = dto.current_address;
        if (dto.occupation !== undefined) updatedUnlinked.occupation = dto.occupation;
        if (dto.education !== undefined) updatedUnlinked.education = dto.education;
        if (dto.biography !== undefined) updatedUnlinked.biography = dto.biography;

        await client.query(
          `UPDATE user_accounts SET unlinked_profile = $1, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(updatedUnlinked), userId],
        );

        await this.auditOutboxRepo.recordAuditIntent(
          {
            action: 'UNLINKED_PROFILE_UPDATED',
            entityType: 'USER_ACCOUNT',
            entityId: userId,
            actorId: userId,
            actorRole: 'MEMBER',
            oldValue: { unlinkedProfile: currentUnlinked },
            newValue: { unlinkedProfile: updatedUnlinked },
          },
          client,
        );
      }

      return this.getMe(userId, client);
    });
  }

  async updatePrivacySettings(
    userId: string,
    dto: PrivacySettingsDto & { dobVisibility?: string },
    client?: any,
  ): Promise<PrivacySettingsDto> {
    const scopeFields = ['profileVisibility', 'contactVisibility', 'addressVisibility', 'dobVisibility'] as const;
    const fields = [...scopeFields, 'analyticsOptOut'];
    const scopes = ['PUBLIC', 'VERIFIED_COMMUNITY', 'RELATIVES', 'IMMEDIATE_FAMILY', 'PRIVATE'];
    allowedFields(dto, fields);
    for (const field of scopeFields) {
      if (dto[field] !== undefined && !scopes.includes(dto[field] as string)) {
        throw new BadRequestException('Choose a valid privacy scope');
      }
    }
    if (dto.analyticsOptOut !== undefined && typeof dto.analyticsOptOut !== 'boolean') {
      throw new BadRequestException('Choose a valid analytics preference');
    }
    const runner = async (txClient: any) => {
      // Ordinary clients omit DOB. Serialize with profile/account lifecycle
      // writes and preserve each omitted scope instead of expanding it to a default.
      const existingRes = await txClient.query(
        'SELECT person_id, privacy_settings, analytics_opt_out FROM user_accounts WHERE id = $1 FOR UPDATE', [userId],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new NotFoundException('User not found');
      const previousOptOut = Boolean(existing.analytics_opt_out);
      const nextOptOut = dto.analyticsOptOut !== undefined ? dto.analyticsOptOut : previousOptOut;
      const person = existing.person_id ? (await txClient.query(
        'SELECT profile_visibility, phone_visibility, address_visibility, dob_visibility FROM persons WHERE id = $1 FOR UPDATE',
        [existing.person_id],
      )).rows[0] : undefined;
      const saved = existing.privacy_settings || {};
      const previous = {
        profileVisibility: person?.profile_visibility ?? saved.profileVisibility ?? defaultAccountPrivacy,
        contactVisibility: person?.phone_visibility ?? saved.contactVisibility ?? defaultAccountPrivacy,
        addressVisibility: person?.address_visibility ?? saved.addressVisibility ?? defaultAccountPrivacy,
        dobVisibility: person?.dob_visibility ?? saved.dobVisibility ?? defaultAccountPrivacy,
      };
      const effective = {
        profileVisibility: dto.profileVisibility ?? previous.profileVisibility,
        contactVisibility: dto.contactVisibility ?? previous.contactVisibility,
        addressVisibility: dto.addressVisibility ?? previous.addressVisibility,
        dobVisibility: dto.dobVisibility ?? previous.dobVisibility,
      };
      if ((await this.minorState(userId, txClient)).minor) {
        const widened = (Object.keys(MINOR_MAX_SCOPE) as MinorPrivacyField[])
          .filter(key => dto[key] !== undefined && scopeExceeds(dto[key] as VisibilityScope, MINOR_MAX_SCOPE[key]));
        if (widened.length) throw minorVisibilityLocked(widened);
        // Omitted fields are clamped too, so stored values never stay wider than the locked defaults.
        for (const key of Object.keys(MINOR_MAX_SCOPE) as MinorPrivacyField[]) {
          if (scopeExceeds(effective[key] as VisibilityScope, MINOR_MAX_SCOPE[key])) effective[key] = MINOR_MAX_SCOPE[key];
        }
      }
      // Community sharing also checks the account scopes. Keep any stricter
      // account setting when a linked member edits a different field.
      const accountScope = (key: keyof typeof effective) => {
        const account = saved[key] ?? defaultAccountPrivacy;
        if (dto[key] !== undefined || !person) return effective[key];
        const accountRank = scopes.indexOf(account);
        const personRank = scopes.indexOf(effective[key]);
        if (accountRank < 0 || personRank < 0) return defaultAccountPrivacy;
        return accountRank > personRank ? account : effective[key];
      };
      const effectiveAccount = {
        profileVisibility: accountScope('profileVisibility'),
        contactVisibility: accountScope('contactVisibility'),
        addressVisibility: accountScope('addressVisibility'),
        dobVisibility: accountScope('dobVisibility'),
      };
      const updatedUserRes = await txClient.query(
        `UPDATE user_accounts 
         SET privacy_settings = $1, analytics_opt_out = $2, updated_at = NOW() 
         WHERE id = $3 RETURNING person_id`,
        [JSON.stringify(effectiveAccount), nextOptOut, userId],
      );
      const user = updatedUserRes.rows[0];
      if (!user) throw new NotFoundException('User not found');

      if (user.person_id) {
        await txClient.query(
          `UPDATE persons 
           SET phone_visibility = $1,
               address_visibility = $2,
               profile_visibility = $3,
               dob_visibility = $4,
               updated_at = NOW()
           WHERE id = $5`,
          [
            effective.contactVisibility,
            effective.addressVisibility,
            effective.profileVisibility,
            effective.dobVisibility,
            user.person_id,
          ],
        );
      }

      if (nextOptOut && (!previousOptOut || dto.analyticsOptOut === true)) {
        await this.analytics?.deleteAccountEvents(userId, txClient);
      }

      await this.auditOutboxRepo.recordAuditIntent(
        {
          action: 'PRIVACY_SETTINGS_UPDATED',
          entityType: 'USER_ACCOUNT',
          entityId: userId,
          actorId: userId,
          actorRole: 'MEMBER',
          oldValue: { ...previous, analyticsOptOut: previousOptOut },
          newValue: { ...effective, analyticsOptOut: nextOptOut },
        },
        txClient,
      );

      return {
        profileVisibility: effective.profileVisibility,
        contactVisibility: effective.contactVisibility,
        addressVisibility: effective.addressVisibility,
        dobVisibility: effective.dobVisibility,
        analyticsOptOut: nextOptOut,
      };
    };

    if (client) {
      return runner(client);
    }
    return this.db.transaction(runner);
  }

  async uploadClaimEvidence(userId:string,body:any){
    allowedFields(body,['mimeType','dataBase64','documentType','evidenceNoticeAccepted']);
    if(body.evidenceNoticeAccepted!==true||!['family_photo','event_invitation','clan_record'].includes(body.documentType))
      throw new BadRequestException('Choose permitted limited evidence and acknowledge the collection notice');
    const result=await this.storeProfileImage(userId,body.mimeType,body.dataBase64,undefined,body.documentType);
    return {mediaAssetId:result.assetId,documentType:body.documentType,sha256:result.sha256,quarantineStatus:result.quarantineStatus};
  }

  async uploadPhoto(userId: string, mimeType: string, base64Data: string, cropInput?: unknown): Promise<MediaUploadResult> {
    return this.storeProfileImage(userId,mimeType,base64Data,cropInput);
  }

  private async storeProfileImage(userId: string, mimeType: string, base64Data: string, cropInput?: unknown, evidenceType?:string): Promise<MediaUploadResult> {
    const crop = validateImageCrop(cropInput);
    const validMimes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!validMimes.includes(mimeType)) {
      throw new BadRequestException('Invalid image MIME type. Supported formats: JPEG, PNG, WebP');
    }

    if(typeof base64Data!=='string'||!base64Data.length||base64Data.length>Math.ceil(10*1024*1024/3)*4||base64Data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(base64Data))throw new BadRequestException('Invalid or oversized image data');
    const buffer = Buffer.from(base64Data, 'base64');
    if(buffer.toString('base64')!==base64Data)throw new BadRequestException('Invalid image data');
    if (buffer.length === 0) {
      throw new BadRequestException('Empty file data provided');
    }
    if (buffer.length > 10 * 1024 * 1024) {
      throw new BadRequestException('File exceeds maximum size limit (10MB)');
    }

    // Magic bytes verification
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isWebp = buffer.toString('utf8', 0, 4) === 'RIFF' && buffer.toString('utf8', 8, 12) === 'WEBP';

    if (mimeType === 'image/png' && !isPng) {
      throw new BadRequestException('File header does not match PNG format');
    }
    if (mimeType === 'image/jpeg' && !isJpeg) {
      throw new BadRequestException('File header does not match JPEG format');
    }
    if (mimeType === 'image/webp' && !isWebp) {
      throw new BadRequestException('File header does not match WebP format');
    }
    if (!isJpeg && !isPng && !isWebp) {
      throw new BadRequestException('File magic bytes do not match declared image format');
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const assetId = crypto.randomUUID();
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/png' ? 'png' : 'webp';
    const fileName = `${evidenceType?'evidence':'avatar'}_${assetId}.${ext}`;
    const scanResult = await this.malwareScanner.scanFile(buffer, fileName);
    if(scanResult.status==='CLEAN') await this.processor.inspect(buffer,mimeType);
    const storagePath = await this.storage.put('private-profiles', fileName, buffer, mimeType,userId);

    try {
      const quarantineStatus=scanResult.status===ScanResultStatus.CLEAN?'CLEAN':scanResult.status===ScanResultStatus.INFECTED?'QUARANTINED':'SCANNER_FAILED';
      await this.db.transaction(async client=>{
        const account=(await client.query('SELECT is_active,is_suspended,deleted_at FROM user_accounts WHERE id=$1 FOR UPDATE',[userId])).rows[0];
        if(!account?.is_active||account.is_suspended||account.deleted_at)throw new ForbiddenException('Active account required to upload a photo');
        await client.query(`INSERT INTO media_assets(id,uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,sha256_checksum,is_private,quarantine_status,retention_status,storage_path,scan_evidence)
          VALUES($1,$2,$3,'private-profiles',$3,$4,$5,$6,TRUE,$7,'ACTIVE',$8,$9)`,
          [assetId,userId,fileName,mimeType,buffer.length,sha256,quarantineStatus,storagePath,JSON.stringify(scanResult.evidence)]);
        if(quarantineStatus==='CLEAN'&&!evidenceType){
          if(this.images)await this.images.enqueue(client,assetId,crop);
          await client.query('UPDATE user_accounts SET avatar_asset_id=$1,updated_at=NOW() WHERE id=$2',[assetId,userId]);
        }
        await this.auditOutboxRepo.recordAuditIntent({action:evidenceType?'PROFILE_CLAIM_EVIDENCE_UPLOADED':'PROFILE_PHOTO_UPLOADED',entityType:'MEDIA_ASSET',entityId:assetId,actorId:userId,actorRole:'MEMBER',newValue:{quarantineStatus,sha256,...(evidenceType?{documentType:evidenceType}:{})}},client);
      });
      if(quarantineStatus==='QUARANTINED')throw new BadRequestException(`File failed security scan and was quarantined: ${scanResult.threatName||'Malware detected'}`);
      if(quarantineStatus!=='CLEAN')throw new ServiceUnavailableException('Malware scanner engine is currently unavailable. File kept inaccessible in quarantine (fail-closed).');
      return {assetId,url:this.generateSignedMediaUrl(assetId,userId,3600),sha256,sizeBytes:buffer.length,mimeType,quarantineStatus:'CLEAN',scanEvidence:scanResult.evidence};
    } catch (error) {
      // A missing commit acknowledgement must never remove committed bytes.
      try { const stored = await this.db.query('SELECT id FROM media_assets WHERE id=$1', [assetId]);
        if (!stored.rows.length) await this.storage.remove({bucket:'private-profiles',file_name:fileName,storage_key:fileName,storage_path:storagePath});
      } catch {}
      throw error;
    }
  }

  async imageProcessing(assetId:string,viewer:any,retry=false) {
    await this.authorizedProfileAsset(assetId,viewer);
    if(!this.images)throw new ServiceUnavailableException('Image processing unavailable');
    return retry?this.images.retry(assetId):this.images.status(assetId);
  }

  async removePhoto(userId:string) {
    const result=await this.db.transaction(async client=>{
      const account=(await client.query('SELECT avatar_asset_id FROM user_accounts WHERE id=$1 FOR UPDATE',[userId])).rows[0];
      if(!account)throw new NotFoundException('User account not found');
      if(!account.avatar_asset_id)return {removed:true,retainedForEvidence:false};
      const asset=(await client.query('SELECT * FROM media_assets WHERE id=$1 FOR UPDATE',[account.avatar_asset_id])).rows[0];
      if(!asset||asset.uploader_user_id!==userId||asset.bucket!=='private-profiles')throw new ForbiddenException('Photo ownership mismatch');
      const evidence=await client.query('SELECT 1 FROM claim_evidence_attachments WHERE media_asset_id=$1 LIMIT 1',[asset.id]);
      const retainedForEvidence=evidence.rows.length>0||asset.retention_status==='LEGAL_HOLD';
      await client.query('UPDATE user_accounts SET avatar_asset_id=NULL,updated_at=NOW() WHERE id=$1',[userId]);
      if(!retainedForEvidence){
        await client.query("UPDATE media_assets SET retention_status='DELETED' WHERE id=$1",[asset.id]);
        await client.query("INSERT INTO media_deletion_queue(asset_id,storage_path,status) VALUES($1,$2,'PENDING')",[asset.id,asset.storage_path]);
      }
      await this.auditOutboxRepo.recordAuditIntent({action:'PROFILE_PHOTO_REMOVED',entityType:'MEDIA_ASSET',entityId:asset.id,actorId:userId,actorRole:'MEMBER',newValue:{retainedForEvidence}},client);
      return {removed:true,retainedForEvidence};
    });
    await this.processMediaDeletionQueue();return result;
  }

  generateSignedMediaUrl(assetId: string, userId: string, expiresInSec: number = 3600): string {
    const expiresAt = Math.floor(Date.now() / 1000) + expiresInSec;
    const payload = `${assetId}:${userId}:${expiresAt}`;
    const hmac = crypto.createHmac('sha256', this.hmacSecret).update(payload).digest('hex');
    return `/api/v1/profile/media/${assetId}?expires=${expiresAt}&user=${userId}&sig=${hmac}`;
  }

  verifySignedMediaUrl(assetId: string, userId: string, expiresAt: number, signature: string): boolean {
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
    if (Math.floor(Date.now() / 1000) > expiresAt) {
      return false;
    }
    const payload = `${assetId}:${userId}:${expiresAt}`;
    const expected = crypto.createHmac('sha256', this.hmacSecret).update(payload).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  }

  private async authorizedProfileAsset(
    assetId: string,
    viewer?: { id: string; roles: string[] },
    queryUser?: string,
    queryExpires?: string,
    querySig?: string,
  ) {
    if (!viewer || !viewer.id) {
      throw new UnauthorizedException('Authentication required to access media asset');
    }

    uuid(assetId,'media asset');
    const assetRes = await this.db.query('SELECT * FROM media_assets WHERE id = $1', [assetId]);
    const asset = assetRes.rows[0];
    if (!asset) {
      throw new NotFoundException('Media asset not found');
    }

    if (asset.bucket !== 'private-profiles') {
      throw new NotFoundException('Media asset not found');
    }

    if (asset.quarantine_status !== 'CLEAN') {
      if (asset.quarantine_status === 'SCANNER_FAILED') {
        throw new ForbiddenException('Media asset is inaccessible due to malware scanner failure (fail-closed policy)');
      }
      throw new ForbiddenException('Media asset failed malware scan and has been quarantined');
    }

    if (asset.retention_status === 'DELETED' || asset.retention_status === 'PURGED') {
      throw new NotFoundException('Media asset has been permanently deleted');
    }

    if (queryUser || queryExpires || querySig) {
      if (!queryUser || !queryExpires || !querySig) {
        throw new UnauthorizedException('Incomplete media URL signature parameters');
      }
      const exp = parseInt(queryExpires, 10);
      if (isNaN(exp) || exp < Math.floor(Date.now() / 1000) || !this.verifySignedMediaUrl(assetId, queryUser, exp, querySig)) {
        throw new UnauthorizedException('Invalid or expired media URL signature');
      }
      if (queryUser !== viewer.id) {
        throw new ForbiddenException('Signed URL user mismatch: signature was issued for another user account');
      }
    }

    const isAdmin = viewer.roles && (viewer.roles.includes('SUPER_ADMIN') || viewer.roles.includes('CENTRAL_ADMIN'));
    const isOwner = asset.uploader_user_id === viewer.id || asset.owner_user_id === viewer.id;

    if (!isAdmin && !isOwner) {
      throw new ForbiddenException('You do not have permission to access or stream this media asset');
    }
    await attachedEvidenceAccess(this.db, asset, viewer);

    return asset;
  }

  async getMediaAsset(assetId:string,viewer?:{id:string;roles:string[]},queryUser?:string,queryExpires?:string,querySig?:string,variant='original') {
    const asset=await this.authorizedProfileAsset(assetId,viewer,queryUser,queryExpires,querySig);
    if (variant !== 'original') { if(!this.images)throw new ServiceUnavailableException('Image processing unavailable');return this.images.read(asset,variant); }
    const buffer = await this.storage.read(asset);
    return {
      buffer,
      fileName: asset.file_name,
      mimeType: asset.mime_type,
      byteSize: asset.byte_size,
    };
  }

  async requestAccountDeletionChallenge(userId: string): Promise<{ challengeId: string; expiresAt: string; cooldownSeconds: number; otp?: string }> {
    const userRes = await this.db.query('SELECT phone_number FROM user_accounts WHERE id = $1', [userId]);
    const user = userRes.rows[0];
    if (!user) throw new NotFoundException('User account not found');

    let email: string | null = null;
    if (!user.phone_number) {
      const identity = await this.db.query('SELECT email FROM account_email_identities WHERE user_id=$1', [userId]);
      email = identity.rows[0]?.email || null;
      if (!email || !this.emailProvider) throw new ServiceUnavailableException('Email reauthentication unavailable');
    }

    const recentRes = await this.db.query(
      `SELECT created_at FROM auth_challenges 
       WHERE user_id = $1 AND action = 'ACCOUNT_DELETION' AND created_at > NOW() - INTERVAL '60 seconds'
       ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    if (recentRes.rows.length > 0) {
      throw new BadRequestException({
        errorCode: ErrorCode.OTP_RESEND_COOLDOWN,
        message: 'Please wait 60 seconds before requesting a new account deletion challenge.',
      });
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = crypto.createHash('sha256').update(otpCode + salt).digest('hex');
    const challengeId = `del_chal_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    const expiresAtDate = new Date(Date.now() + 5 * 60 * 1000);

    await this.db.query(
      `INSERT INTO auth_challenges (
        user_id, action, challenge_id, code_hash, salt, phone_number, email_destination, attempts, max_attempts, expires_at
      ) VALUES ($1, 'ACCOUNT_DELETION', $2, $3, $4, $5, $7, 0, 5, $6)`,
      [userId, challengeId, codeHash, salt, user.phone_number, expiresAtDate.toISOString(), email],
    );

    if (email) {
      try {
        await this.emailProvider!.sendCode(email, otpCode, challengeId);
      } catch {
        await this.db.query('UPDATE auth_challenges SET consumed_at=NOW() WHERE challenge_id=$1', [challengeId]);
        throw new ServiceUnavailableException('Email reauthentication unavailable');
      }
    } else if (this.smsProvider) {
      try {
        await this.smsProvider.sendOtp(user.phone_number, otpCode);
      } catch (e: any) {
        this.logger.warn(`SMS dispatch failed for account deletion challenge: ${e.message}`);
      }
    }

    this.logger.log(`[DELETION CHALLENGE] Issued cryptographically secured reauthentication challenge for user ${userId}`);

    const resObj: any = {
      challengeId,
      expiresAt: expiresAtDate.toISOString(),
      cooldownSeconds: 60,
    };

    if (process.env.NODE_ENV === 'test') {
      resObj.otp = otpCode;
    }

    return resObj;
  }

  async deleteAccount(
    userId: string,
    reauthChallenge?: { challengeId?: string; otp?: string; password?: string },
  ): Promise<DeleteAccountResponseDto> {
    if (!reauthChallenge || !reauthChallenge.otp) {
      throw new UnauthorizedException({
        errorCode: ErrorCode.UNAUTHORIZED,
        message: 'Explicit reauthentication challenge (OTP) is mandatory for account deletion',
      });
    }

    let isIncorrectOtp = false;

    const result = await this.db.transaction(async (client) => {
      // 1. Lock challenge record inside transaction FIRST for 100% atomic verification decision
      const chalQuery = reauthChallenge.challengeId
        ? `SELECT * FROM auth_challenges WHERE user_id = $1 AND challenge_id = $2 AND action = 'ACCOUNT_DELETION' FOR UPDATE`
        : `SELECT * FROM auth_challenges WHERE user_id = $1 AND action = 'ACCOUNT_DELETION' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
      const chalParams = reauthChallenge.challengeId ? [userId, reauthChallenge.challengeId] : [userId];

      const chalRes = await client.query(chalQuery, chalParams);
      const challenge = chalRes.rows[0];

      if (!challenge) {
        throw new UnauthorizedException('No active account deletion challenge found. Request a challenge first.');
      }

      if (challenge.consumed_at) {
        throw new UnauthorizedException('Reauthentication challenge has already been consumed (single-use policy)');
      }

      if (new Date(challenge.expires_at).getTime() < Date.now()) {
        throw new UnauthorizedException('Reauthentication challenge has expired');
      }

      if (challenge.attempts >= challenge.max_attempts) {
        throw new UnauthorizedException('Maximum verification attempts exceeded for this challenge');
      }

      const computedHash = crypto.createHash('sha256').update(reauthChallenge.otp + challenge.salt).digest('hex');
      if (computedHash !== challenge.code_hash) {
        await client.query('UPDATE auth_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);
        isIncorrectOtp = true;
        return null;
      }

      // Mark challenge consumed atomically inside transaction
      await client.query('UPDATE auth_challenges SET consumed_at = NOW() WHERE id = $1', [challenge.id]);

      const userRes = await client.query('SELECT * FROM user_accounts WHERE id = $1 FOR UPDATE', [userId]);
      const user = userRes.rows[0];
      if (!user) throw new NotFoundException('User not found');

      if (user.person_id) {
        await client.query(
          `UPDATE persons 
           SET is_claimed = FALSE, claimed_user_id = NULL, version = version + 1, updated_at = NOW() 
           WHERE id = $1`,
          [user.person_id],
        );
      }

      const heldAssetsRes = await client.query(
        `SELECT a.media_asset_id, c.id as claim_id 
         FROM claim_evidence_attachments a
         JOIN profile_claims c ON a.claim_id = c.id
         WHERE c.status = 'DISPUTED' AND a.media_asset_id IN (
           SELECT id FROM media_assets WHERE uploader_user_id = $1
         )`,
        [userId],
      );

      const heldAssetIds = heldAssetsRes.rows.map((r: any) => r.media_asset_id);

      for (const held of heldAssetsRes.rows) {
        await client.query(
          `UPDATE media_assets SET retention_status = 'LEGAL_HOLD' WHERE id = $1`,
          [held.media_asset_id],
        );

        await client.query(
          `INSERT INTO data_retention_records (
            user_id, asset_id, holding_authority, legal_basis, retention_reason,
            release_conditions, retention_period_days, expires_at, review_scheduled_at
          ) VALUES ($1, $2, $3, $4, $5, $6, 1095, NOW() + INTERVAL '1095 days', NOW() + INTERVAL '180 days')`,
          [
            userId,
            held.media_asset_id,
            'GOVERNING_BOARD_CENTRAL_GENEALOGY_AUTHORITY',
            'STATUTORY_DISPUTE_RESOLUTION_EVIDENCE',
            `Contested claim dispute evidence for claim ${held.claim_id}`,
            'Resolution of contested dispute or expiry of 3-year statutory claims period',
          ],
        );
      }

      const nonHeldRes = await client.query(
        `SELECT id, storage_path FROM media_assets 
         WHERE uploader_user_id = $1 AND bucket <> 'private-derivatives' AND id != ALL($2::uuid[])`,
        [userId, heldAssetIds.length > 0 ? heldAssetIds : ['00000000-0000-0000-0000-000000000000']],
      );

      for (const asset of nonHeldRes.rows) {
        await client.query(
          `UPDATE media_assets SET retention_status = 'DELETED' WHERE id = $1`,
          [asset.id],
        );
        if (asset.storage_path) {
          await client.query(
            `INSERT INTO media_deletion_queue (asset_id, storage_path, status) VALUES ($1, $2, 'PENDING')`,
            [asset.id, asset.storage_path],
          );
        }
      }

      // Withdraw map consent and remove generalized coordinates on account deletion.
      await client.query("UPDATE household_locations SET map_consent=false,approx_latitude=NULL,approx_longitude=NULL,status='WITHDRAWN',version=version+1,updated_at=now() WHERE owner_user_id=$1",[userId]);

      // Revoke all active sessions for the user atomically
      await client.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);

      await client.query('DELETE FROM notification_preferences WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM account_email_identities WHERE user_id = $1', [userId]);
      await client.query(
        'UPDATE auth_challenges SET email_destination=NULL, consumed_at=COALESCE(consumed_at,NOW()) WHERE user_id=$1',
        [userId],
      );

      const anonPhone = `+DEL_${crypto.randomBytes(6).toString('hex').slice(0, 14)}`;
      await client.query(
        `UPDATE user_accounts 
         SET phone_number = $1, person_id = NULL, avatar_asset_id = NULL, unlinked_profile = NULL, is_active = FALSE,
             analytics_opt_out = TRUE,
             privacy_settings = '{"profileVisibility":"PRIVATE","contactVisibility":"PRIVATE","addressVisibility":"PRIVATE"}'::jsonb,
             deleted_at = NOW(), updated_at = NOW()
         WHERE id = $2`,
        [anonPhone, userId],
      );
      await this.analytics?.deleteAccountEvents(userId, client);

      await this.auditOutboxRepo.recordAuditIntent(
        {
          action: 'USER_ACCOUNT_DELETED_GENEALOGY_PRESERVED',
          entityType: 'USER_ACCOUNT',
          entityId: userId,
          actorId: userId,
          actorRole: 'MEMBER',
          oldValue: { phoneNumber: user.phone_number, personId: user.person_id },
          newValue: { isActive: false, genealogyPreserved: true },
        },
        client,
      );

      return {
        success: true,
        message: 'तपाईंको खाता सफलतापूर्वक हटाइयो। वंशवृक्ष तथ्याङ्क सुरक्षित राखिएको छ। (Account deleted, genealogy preserved)',
        genealogyPreserved: true,
        deletedAt: new Date().toISOString(),
      };
    });

    if (isIncorrectOtp) {
      throw new UnauthorizedException('Invalid reauthentication challenge OTP');
    }

    // Durable post-commit physical media cleanup (strictly outside database transaction)
    await this.processMediaDeletionQueue();

    return result!;
  }

  async processMediaDeletionQueue(): Promise<number> {
    let processed = 0;
    try {
      const pendingRes = await this.db.query(
        "SELECT id FROM media_deletion_queue WHERE status = 'PENDING' ORDER BY attempts, created_at LIMIT 50",
      );
      for (const pending of pendingRes.rows) {
        try {
          const removed = await this.db.transaction(async client => {
            // Serialize both retention changes and other cleanup workers until bytes are removed.
            const row = (await client.query(
              `SELECT a.*, q.id AS queue_id, q.storage_path AS queued_path FROM media_deletion_queue q
               JOIN media_assets a ON a.id=q.asset_id WHERE q.id=$1 AND q.status='PENDING'
               FOR UPDATE OF q,a SKIP LOCKED`, [pending.id],
            )).rows[0];
            if (!row) return false;
            if (row.queued_path !== row.storage_path || !['DELETED','PURGED'].includes(row.retention_status)) throw new Error('Media deletion location or retention mismatch');
            await this.storage.remove(row);
            await client.query("UPDATE media_deletion_queue SET status='PROCESSED', processed_at=NOW(), error_message=NULL WHERE id=$1", [row.queue_id]);
            return true;
          });
          if (removed) processed++;
        } catch (err: any) {
          await this.db.query(
            "UPDATE media_deletion_queue SET attempts=attempts+1, error_message=$1 WHERE id=$2 AND status='PENDING'",
            [String(err.message).slice(0,1000), pending.id],
          );
        }
      }
    } catch (e: any) {
      this.logger.warn(`Media deletion queue processing encountered error: ${e.message}`);
    }
    return processed;
  }

  async reviewLegalHold(
    holdId: string,
    reviewerId: string,
    decision: 'MAINTAIN' | 'RELEASE',
    notes?: string,
  ) {
    const holdRes = await this.db.query('SELECT * FROM data_retention_records WHERE id = $1', [holdId]);
    const hold = holdRes.rows[0];
    if (!hold) throw new NotFoundException('Data retention record not found');

    if (decision === 'RELEASE') {
      await this.db.transaction(async (client) => {
        await client.query(
          `UPDATE data_retention_records 
           SET released_at = NOW(), released_by = $1, release_conditions = COALESCE($2, release_conditions)
           WHERE id = $3`,
          [reviewerId, notes, holdId],
        );

        if (hold.asset_id) {
          // Multi-hold protection: ensure no other active (unreleased) holds exist for this asset
          const otherHoldsRes = await client.query(
            `SELECT COUNT(*) as cnt FROM data_retention_records WHERE asset_id = $1 AND id != $2 AND released_at IS NULL`,
            [hold.asset_id, holdId],
          );
          const otherHoldsCount = parseInt(otherHoldsRes.rows[0]?.cnt || '0', 10);
          if (otherHoldsCount === 0) {
            await client.query(
              `UPDATE media_assets SET retention_status = 'PURGED' WHERE id = $1`,
              [hold.asset_id],
            );

            const assetRes = await client.query('SELECT storage_path FROM media_assets WHERE id = $1', [hold.asset_id]);
            if (assetRes.rows[0]?.storage_path) {
              await client.query(
                `INSERT INTO media_deletion_queue (asset_id, storage_path, status) VALUES ($1, $2, 'PENDING')`,
                [hold.asset_id, assetRes.rows[0].storage_path],
              );
            }
          }
        }
      });

      await this.processMediaDeletionQueue();
      return { success: true, status: 'RELEASED' };
    }

    await this.db.query(
      `UPDATE data_retention_records SET review_scheduled_at = NOW() + INTERVAL '180 days' WHERE id = $1`,
      [holdId],
    );
    return { success: true, status: 'MAINTAINED' };
  }

  async getPrivacy(userId: string): Promise<PrivacySettingsDto> {
    const me = await this.getMe(userId);
    return me.privacy;
  }

  async getPreferences(userId: string): Promise<NotificationPreferencesDto> {
    const me = await this.getMe(userId);
    return me.preferences;
  }

  async updateNotificationPreferences(
    userId: string,
    dto: NotificationPreferencesDto,
    client?: any,
  ): Promise<NotificationPreferencesDto> {
    await this.db.query(
      `INSERT INTO notification_preferences (
        user_id, push_enabled, sms_enabled, email_enabled, 
        family_events_enabled, jutho_alerts_enabled, community_posts_enabled, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        push_enabled = EXCLUDED.push_enabled,
        sms_enabled = EXCLUDED.sms_enabled,
        email_enabled = EXCLUDED.email_enabled,
        family_events_enabled = EXCLUDED.family_events_enabled,
        jutho_alerts_enabled = EXCLUDED.jutho_alerts_enabled,
        community_posts_enabled = EXCLUDED.community_posts_enabled,
        updated_at = NOW()`,
      [
        userId,
        dto.pushEnabled ?? true,
        dto.smsEnabled ?? true,
        dto.emailEnabled ?? false,
        dto.familyEventsEnabled ?? true,
        dto.juthoAlertsEnabled ?? true,
        dto.communityPostsEnabled ?? true,
      ],
      client,
    );
    return dto;
  }

  async getSessions(userId: string): Promise<UserSessionDto[]> {
    const res = await this.db.query(
      `SELECT * FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map((s: any) => ({
      id: s.id,
      deviceName: s.device_name || 'Generic Client',
      ipAddress: s.ip_address || '127.0.0.1',
      userAgent: s.user_agent || 'Unknown Agent',
      createdAt: s.created_at,
      lastActiveAt: s.last_active_at || s.created_at,
      isCurrent: false,
    }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<{ success: boolean }> {
    const res = await this.db.query(
      'UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id',
      [sessionId, userId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException('Session not found or already revoked');
    }
    return { success: true };
  }
}
