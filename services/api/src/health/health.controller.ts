import { MediaStorageService } from '../media/media-storage.service';
import { Controller, Get, Res, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Response } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import { DatabaseService } from '../database/database.service';

@ApiTags('System Health')
@SkipThrottle() // load-balancer probes must never be rate limited
@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService, private readonly storage: MediaStorageService) {}

  @Get()
  @ApiOperation({ summary: 'Liveness probe' })
  @ApiResponse({ status: 200, description: 'Application process is alive' })
  getLiveness() {
    return {
      status: 'ok',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe' })
  @ApiResponse({ status: 200, description: 'Application and dependencies ready' })
  @ApiResponse({ status: 503, description: 'Service unavailable / database disconnected' })
  async getReadiness(@Res() res: Response) {
    const [dbHealth, mediaStorage] = await Promise.all([this.db.checkHealth(), this.storage.checkHealth()]);

    const isReady = dbHealth.status === 'up' && mediaStorage === 'up';
    const statusCode = isReady ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;

    let eventAudienceStaleSeconds: number | undefined;
    if (dbHealth.status === 'up' && !dbHealth.isMemoryDb) {
      try {
        const staleRes = await this.db.query<{ event_audience_stale_seconds: number }>(
          `SELECT coalesce(max(greatest(0, extract(epoch FROM (clock_timestamp() - audience_stale_since)))), 0)::double precision AS event_audience_stale_seconds
           FROM calendar_events WHERE audience_stale_since IS NOT NULL`,
        );
        eventAudienceStaleSeconds = Number(staleRes.rows[0]?.event_audience_stale_seconds ?? 0);
      } catch {
        // Ignore when calendar_events or migration 085 has not yet been applied.
      }
    }

    return res.status(statusCode).json({
      status: isReady ? 'ok' : 'degraded',
      database: dbHealth.status,
      mediaStorage,
      databaseType: dbHealth.isMemoryDb ? 'in-memory-pg-mem' : 'real-postgresql',
      dbLatencyMs: dbHealth.latencyMs,
      ...(eventAudienceStaleSeconds !== undefined ? { event_audience_stale_seconds: eventAudienceStaleSeconds } : {}),
      error: dbHealth.error,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  }
}
