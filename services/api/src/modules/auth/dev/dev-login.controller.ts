import { Body, Controller, Header, HttpCode, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { RequestEmailOtpDto } from '../email/email.dto';
import { DevLoginService } from './dev-login.service';

/** POST /auth/dev/login { email } → session tokens. 404 unless dev login is enabled. */
@Controller('auth/dev')
export class DevLoginController {
  constructor(private readonly devLogin: DevLoginService) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  login(@Body() body: RequestEmailOtpDto, @Req() req: Request) {
    return this.devLogin.login(body.email, req.ip || req.socket.remoteAddress || 'unknown',
      req.headers['user-agent'] || 'unknown');
  }
}
