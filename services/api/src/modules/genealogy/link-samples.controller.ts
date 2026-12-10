import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  LinkSampleDecision,
  LinkSampleDetailDto,
  LinkSampleEscalatedCountDto,
  LinkSampleQueueListResponseDto,
  Role,
} from '@kashyap/contracts';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { LinkSampleReviewService } from './link-sample-review.service';

class DecideLinkSampleBodyDto {
  @IsIn(['keep', 'approve', 'revert'])
  decision!: LinkSampleDecision;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

@ApiTags('Genealogy')
@Controller('admin/link-samples')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class LinkSamplesController {
  constructor(private readonly reviewService: LinkSampleReviewService) {}

  @Get()
  @Roles(Role.SUPER_ADMIN, Role.BRANCH_ADMIN, Role.BRANCH_VERIFIER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List post-hoc link review samples (branch-scoped, oldest first)' })
  async listSamples(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: Record<string, unknown>,
  ): Promise<LinkSampleQueueListResponseDto> {
    return this.reviewService.listSamples(user, query);
  }

  @Get('escalated/count')
  @Roles(Role.SUPER_ADMIN)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Count escalated link samples for the Super Admin governance report' })
  async escalatedCount(@CurrentUser() user: AuthenticatedUser): Promise<LinkSampleEscalatedCountDto> {
    return this.reviewService.getEscalatedCount(user);
  }

  @Get(':id')
  @Roles(Role.SUPER_ADMIN, Role.BRANCH_ADMIN, Role.BRANCH_VERIFIER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Inspect a single post-hoc link review sample with committed facts and self-reported markers' })
  async getSampleDetail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<LinkSampleDetailDto> {
    return this.reviewService.getSampleDetail(user, id);
  }

  @Post(':id/decision')
  @HttpCode(200)
  @Roles(Role.SUPER_ADMIN, Role.BRANCH_ADMIN, Role.BRANCH_VERIFIER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Approve (keep) or revert a sampled mutual-consent parent-child link' })
  async decideSample(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: DecideLinkSampleBodyDto,
  ) {
    return this.reviewService.decideSample(user, id, body);
  }
}
