import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ApplicationSettingsService } from '../../application-settings';
import { KinshipReadPort } from './kinship-read';
import { ViewerContext } from './privacy-engine.service';

/**
 * Per-request enrichment of a viewer with live kinship distances (PRF-04). It reads the distance
 * setting and walks the graph on every call: nothing is cached across requests (I-12, AC-PRF-04-2/3).
 * Callers use it once per request and reuse the returned context for every row.
 */
@Injectable()
export class RelativesContextService {
  constructor(private readonly kinship: KinshipReadPort, private readonly settings: ApplicationSettingsService) {}

  async withKinship(viewer: ViewerContext | undefined, client?: PoolClient): Promise<ViewerContext | undefined> {
    if (!viewer?.personId) return viewer;
    const max = await this.settings.relativesMaxDistance(client);
    return { ...viewer, relativesMaxDistance: max, kinshipDistances: await this.kinship.distancesFrom(viewer.personId, max, client) };
  }
}
