import { Controller, Get, Inject, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { capabilities, capabilitiesEtag, ifNoneMatchSatisfied } from './capabilities';

@ApiTags('Capabilities')
@Controller('capabilities')
@UseGuards(JwtAuthGuard)
export class CapabilitiesController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Get()
  @ApiOperation({ summary: 'Feature capabilities, minimum app version and calendar dataset version' })
  get(@Req() req: Request, @Res() res: Response): void {
    const payload = capabilities(process.env, this.config.minAppVersion);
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
