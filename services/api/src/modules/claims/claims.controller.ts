import {
  BadRequestException,
  Controller,
  Header,
  Post,
  Get,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  SubmitClaimDto,
  ResolveClaimCreationDto,
  ClaimCreationResolutionDto,
  ClaimDetailDto,
  Tier1ReviewClaimDto,
  Tier2ReviewClaimDto,
  RequestClaimCorrectionDto,
  ResubmitClaimDto,
  FileClaimDisputeDto,
  ResolveClaimDisputeDto,
  ClaimDisputeDetailDto,
  ClaimStatus,
  Role,
} from '@kashyap/contracts';
import { ClaimsService } from './claims.service';
import { MemberDisputesService } from './member-disputes.service';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

import { Roles } from '../auth/decorators/roles.decorator';

@Controller('claims')
export class ClaimsController {
  constructor(private readonly claimsService: ClaimsService, private readonly memberDisputes: MemberDisputesService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  async submitClaim(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitClaimDto,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.submitClaim(user.id, dto);
  }

  @Post('creation-resolution')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  async resolveCreation(@CurrentUser() user: AuthenticatedUser, @Body() dto: ResolveClaimCreationDto): Promise<ClaimCreationResolutionDto> {
    return this.claimsService.resolveClaimCreation(user.id, dto);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_VERIFIER, Role.BRANCH_ADMIN, Role.SUPER_ADMIN, Role.VERIFIED_MEMBER, Role.REGISTERED_USER)
  async listClaims(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: ClaimStatus,
    @Query('branchId') branchId?: string,
    @Query('claimantUserId') claimantUserId?: string,
  ): Promise<ClaimDetailDto[]> {
    return this.claimsService.listClaims(user, { status, branchId, claimantUserId });
  }

  @Get('mine')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  async listOwnClaims(@CurrentUser() user: AuthenticatedUser,
      @Query('paged') paged?: unknown, @Query('cursor') cursor?: unknown) {
    if (paged !== undefined && paged !== 'true' && paged !== 'false') {
      throw new BadRequestException('Invalid claim history page mode');
    }
    if (paged !== 'true' && cursor !== undefined) {
      throw new BadRequestException('Claim history cursor requires page mode');
    }
    return paged === 'true'
      ? this.claimsService.listOwnClaims(user, { cursor })
      : this.claimsService.listOwnClaims(user);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_VERIFIER, Role.BRANCH_ADMIN, Role.SUPER_ADMIN, Role.VERIFIED_MEMBER, Role.REGISTERED_USER)
  async getClaim(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.getClaimById(id, user);
  }

  @Post(':id/correction-request')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_VERIFIER, Role.BRANCH_ADMIN, Role.SUPER_ADMIN)
  async requestCorrection(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RequestClaimCorrectionDto,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.requestCorrection(id, user, dto);
  }

  @Post(':id/resubmit')
  @UseGuards(JwtAuthGuard)
  async resubmit(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ResubmitClaimDto,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.resubmit(id, user.id, dto);
  }

  @Post(':id/tier1-review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_VERIFIER, Role.BRANCH_ADMIN, Role.SUPER_ADMIN)
  async tier1Review(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: Tier1ReviewClaimDto,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.tier1Review(id, user, dto);
  }

  @Post(':id/escalate')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_VERIFIER, Role.BRANCH_ADMIN, Role.SUPER_ADMIN)
  async escalate(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { notes: string },
  ): Promise<ClaimDetailDto> {
    return this.claimsService.escalate(id, user, body.notes);
  }

  @Post(':id/tier2-review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  async tier2Review(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: Tier2ReviewClaimDto,
  ): Promise<{ claim: ClaimDetailDto; alreadyApproved: boolean }> {
    return this.claimsService.tier2Review(id, user, dto);
  }

  @Post(':id/dispute')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  async fileDispute(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: FileClaimDisputeDto,
  ): Promise<ClaimDisputeDetailDto> {
    return this.memberDisputes.submitForClaim(id, user, dto);
  }

  @Get(':id/disputes')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  async listDisputes(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser): Promise<ClaimDisputeDetailDto[]> {
    return this.claimsService.listClaimDisputes(id, user);
  }

  @Post('disputes/:disputeId/resolve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  async resolveDispute(
    @Param('disputeId') disputeId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ResolveClaimDisputeDto,
  ): Promise<ClaimDisputeDetailDto> {
    return this.claimsService.resolveDispute(disputeId, user, body);
  }

  @Post(':id/withdraw')
  @UseGuards(JwtAuthGuard)
  async withdraw(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ClaimDetailDto> {
    return this.claimsService.withdrawClaim(id, user.id);
  }
  @Get('evidence/:assetId')
  @UseGuards(JwtAuthGuard)
  async streamEvidence(
    @CurrentUser() viewer: AuthenticatedUser,
    @Param('assetId') assetId: string,
    @Query('user') queryUser?: string,
    @Query('u') queryU?: string,
    @Query('expires') queryExpires?: string,
    @Query('sig') querySig?: string,
    @Res() res?: any,
  ) {
    const effectiveUser = queryUser || queryU;
    const media = await this.claimsService.getEvidenceMediaAsset(assetId, viewer, effectiveUser, queryExpires, querySig);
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

