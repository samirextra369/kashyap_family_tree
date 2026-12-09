import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { AccessInviteChannel, AccessInviteStatus } from './access-invite.policy';

export class IssueAccessInviteDto {
  @IsIn(['email', 'sms'])
  channel!: AccessInviteChannel;

  @IsString()
  @MaxLength(254)
  destination!: string;
}

export class ListMyAccessInvitesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(256)
  cursor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  limit?: string;
}

export interface AccessInviteReceiptDto {
  id: string;
  channel: AccessInviteChannel;
  destinationHint: string;
  status: AccessInviteStatus;
  expiresAt: string;
  createdAt: string;
}

export interface AccessInviteListItemDto extends AccessInviteReceiptDto {
  usedAt: string | null;
  revokedAt: string | null;
}

export interface AccessInviteListResponseDto {
  items: AccessInviteListItemDto[];
  nextCursor: string | null;
}

export interface RevokeAccessInviteResponseDto {
  id: string;
  status: 'revoked';
  revokedAt: string;
}
