import { randomInt } from 'crypto';
import { Module } from '@nestjs/common';
import { ProfileModule } from '../profile/profile.module';
import { GenealogyController } from './genealogy.controller';
import { GenealogyService, GENEALOGY_TEST_FIXTURE_MODE } from './genealogy.service';
import { GuardiansController } from './guardians.controller';
import { GuardianService } from './guardian.service';
import { SearchService } from './search.service';
import { DuplicateService } from './duplicate.service';
import { FamilySuggestionsService } from './family-suggestions.service';
import { FamilySuggestionsIpThrottleGuard } from './family-suggestions-throttle.guard';
import { LinkRequestsController } from './link-requests.controller';
import { LINK_SAMPLE_RNG, LinkExpiryPollerService, LinkService } from './link.service';
import { LinkSamplesController } from './link-samples.controller';
import { LinkSampleEscalationPollerService, LinkSampleReviewService } from './link-sample-review.service';
import { PrivacyEngineService } from './privacy/privacy-engine.service';
import { KinshipReadPort, LiveKinshipReadService } from './privacy/kinship-read';
import { KinshipPathService } from './kinship-path.service';
import { MemorialController } from './memorial.controller';
import { MemorialService } from './memorial.service';
import { RelativesContextService } from './privacy/relatives-context.service';

@Module({
  imports: [ProfileModule],
  controllers: [GenealogyController, GuardiansController, LinkRequestsController, LinkSamplesController, MemorialController],
  providers: [
    GenealogyService,
    MemorialService,
    GuardianService,
    SearchService,
    DuplicateService,
    FamilySuggestionsService,
    FamilySuggestionsIpThrottleGuard,
    LinkService,
    LinkExpiryPollerService,
    LinkSampleReviewService,
    LinkSampleEscalationPollerService,
    PrivacyEngineService,
    LiveKinshipReadService,
    { provide: KinshipReadPort, useExisting: LiveKinshipReadService },
    RelativesContextService,
    KinshipPathService,
    {
      provide: GENEALOGY_TEST_FIXTURE_MODE,
      useValue: false,
    },
    {
      provide: LINK_SAMPLE_RNG,
      useValue: () => randomInt(0, 1_000_000) / 1_000_000,
    },
  ],
  exports: [
    GenealogyService,
    SearchService,
    DuplicateService,
    FamilySuggestionsService,
    LinkService,
    LinkExpiryPollerService,
    LinkSampleReviewService,
    LinkSampleEscalationPollerService,
    PrivacyEngineService,
    KinshipReadPort,
  ],
})
export class GenealogyModule {}
