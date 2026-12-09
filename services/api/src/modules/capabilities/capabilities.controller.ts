import { Controller, Get, Inject, Optional, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ApplicationSettingsService } from '../application-settings';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { capabilities, capabilitiesEtag, ifNoneMatchSatisfied } from './capabilities';

@ApiTags('Capabilities')
@Controller('capabilities')
@UseGuards(JwtAuthGuard)
export class CapabilitiesController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly settings?: ApplicationSettingsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Feature capabilities, minimum app version and calendar dataset version' })
  async get(@Req() req: Request, @Res() res: Response): Promise<void> {
    const bsApproved = this.settings ? await this.settings.bsConversionApproved() : false;
    const payload = capabilities(process.env, this.config.minAppVersion, bsApproved);
    const etag = capabilitiesEtag(payload);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (ifNoneMatchSatisfied(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return;
    }
    res.status(200).json(payload);
  }
}
