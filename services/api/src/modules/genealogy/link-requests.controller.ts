import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import type { Request, Response } from 'express';
import { LinkRequestDto, LinkRequestListResponseDto, ParentType, Role } from '@kashyap/contracts';
import { AuthenticatedUser, CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../auth';
import { LinkRequestRateLimitException, LinkService } from './link.service';

class CreateLinkRequestBodyDto {
  @IsString()
  targetPersonId!: string;

  @IsIn(['PARENT_OF_ME', 'CHILD_OF_ME'])
  relation!: 'PARENT_OF_ME' | 'CHILD_OF_ME';

  @IsOptional()
  @IsIn([ParentType.BIOLOGICAL, ParentType.ADOPTIVE])
  parentRole?: ParentType;
}

function extractIdempotencyKey(req: Request): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim().slice(0, 128);
  }
  return undefined;
}

@ApiTags('Genealogy')
@Controller('genealogy/link-requests')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class LinkRequestsController {
  constructor(private readonly linkService: LinkService) {}

  @Post()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Propose a mutual-consent parent-child link (GEN-06, E3-3)' })
  @ApiResponse({ status: 201, description: 'Link request created' })
  async propose(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateLinkRequestBodyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LinkRequestDto> {
    try {
      return await this.linkService.propose(user, body, extractIdempotencyKey(req));
    } catch (error) {
      if (error instanceof LinkRequestRateLimitException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List incoming and outgoing mutual-consent link requests for the caller' })
  async listMine(@CurrentUser() user: AuthenticatedUser): Promise<LinkRequestListResponseDto> {
    return this.linkService.listMine(user);
  }

  @Get('mine')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Alias for GET /genealogy/link-requests' })
  async listMineAlias(@CurrentUser() user: AuthenticatedUser): Promise<LinkRequestListResponseDto> {
    return this.linkService.listMine(user);
  }

  @Get(':id/review-candidates')
  @UseGuards(RolesGuard)
  @Roles(Role.SUPER_ADMIN, Role.CENTRAL_ADMIN, Role.BRANCH_ADMIN, Role.BRANCH_VERIFIER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Verifier-only duplicate candidates for a link request in needs_review (AC-GEN-06-3)' })
  async reviewCandidates(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.linkService.getReviewCandidates(user, id);
  }

  @Post(':id/accept')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Accept a mutual-consent link request (commits on second acceptance)' })
  async accept(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<LinkRequestDto> {
    return this.linkService.accept(user, id, extractIdempotencyKey(req));
  }

  @Post(':id/decline')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Decline a mutual-consent link request' })
  async decline(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<LinkRequestDto> {
    return this.linkService.decline(user, id, extractIdempotencyKey(req));
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Withdraw a mutual-consent link request (proposer only)' })
  async withdraw(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<LinkRequestDto> {
    return this.linkService.withdraw(user, id, extractIdempotencyKey(req));
  }
}
