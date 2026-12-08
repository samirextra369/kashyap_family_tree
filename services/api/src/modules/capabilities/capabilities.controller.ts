import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { capabilities } from './capabilities';

@ApiTags('Capabilities')
@Controller('capabilities')
@UseGuards(JwtAuthGuard)
export class CapabilitiesController {
  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Feature capabilities enabled for the signed-in member' })
  get() {
    return capabilities();
  }
}
