import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { JwtAuthGuard, CurrentUser, AuthenticatedUser } from '../auth';
import { ActorContext } from './genealogy.service';
import { GuardianService } from './guardian.service';
import type { Role } from '@kashyap/contracts';

class GuardianNameDto {
  @IsString() @MaxLength(5) language!: string;
  @IsString() @MaxLength(100) firstName!: string;
  @IsOptional() @IsString() @MaxLength(100) middleName?: string;
  @IsString() @MaxLength(100) lastName!: string;
  @IsString() @MaxLength(255) fullName!: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

/** Body of the guardian profile edit. Anything not listed here is rejected by the global whitelist. */
export class ManagedPersonUpdateDto {
  @IsInt() version!: number;
  @IsOptional() @IsArray() @ArrayMaxSize(4) @ValidateNested({ each: true }) @Type(() => GuardianNameDto) names?: GuardianNameDto[];
  @IsOptional() @IsString() @MaxLength(200) birthPlace?: string;
  @IsOptional() @IsString() @MaxLength(255) currentAddress?: string;
  @IsOptional() @IsString() @MaxLength(150) occupation?: string;
  @IsOptional() @IsString() @MaxLength(150) education?: string;
  @IsOptional() @IsString() @MaxLength(5000) biography?: string;
  @IsOptional() @IsString() @MaxLength(30) phoneVisibility?: string;
  @IsOptional() @IsString() @MaxLength(30) addressVisibility?: string;
  @IsOptional() @IsString() @MaxLength(30) dobVisibility?: string;
  @IsOptional() @IsString() @MaxLength(30) profileVisibility?: string;
}

/** PRF-10 (R1): guardian-managed records for under-16 Persons. */
@ApiTags('genealogy')
@Controller('genealogy')
export class GuardiansController {
  constructor(private readonly guardians: GuardianService) {}

  private actor(user: AuthenticatedUser, req: { ip?: string; headers?: Record<string, string | string[] | undefined> }): ActorContext {
    const ua = req.headers?.['user-agent'];
    return { id: user.id, personId: user.personId, roles: user.roles as Role[], ipAddress: req.ip, userAgent: Array.isArray(ua) ? ua[0] : ua };
  }

  @Post('people/:id/guardians')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Become guardian of an under-16 Person you are a verified parent of (PRF-10)' })
  add(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser, @Req() req: never) {
    return this.guardians.addGuardian(id, this.actor(user, req));
  }

  @Get('people/:id/guardians')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List guardians of a Person (guardian or admin; ids only)' })
  list(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser, @Req() req: never) {
    return this.guardians.listGuardians(id, this.actor(user, req));
  }

  @Delete('people/:id/guardians/:guardianId')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'End a guardianship (the guardian or an admin)' })
  end(@Param('id', ParseUUIDPipe) id: string, @Param('guardianId', ParseUUIDPipe) guardianId: string, @CurrentUser() user: AuthenticatedUser, @Req() req: never) {
    return this.guardians.endGuardian(id, guardianId, this.actor(user, req));
  }

  @Patch('people/:id/managed-profile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Guardian edits a minor Person profile; visibility can never be wider than the minor defaults' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ManagedPersonUpdateDto, @CurrentUser() user: AuthenticatedUser, @Req() req: never) {
    return this.guardians.updateManagedPerson(id, dto, this.actor(user, req));
  }
}
