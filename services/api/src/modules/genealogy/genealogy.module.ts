import { Module } from '@nestjs/common';
import { ProfileModule } from '../profile/profile.module';
import { GenealogyController } from './genealogy.controller';
import { GenealogyService, GENEALOGY_TEST_FIXTURE_MODE } from './genealogy.service';
import { SearchService } from './search.service';
import { DuplicateService } from './duplicate.service';
import { FamilySuggestionsService } from './family-suggestions.service';
import { FamilySuggestionsIpThrottleGuard } from './family-suggestions-throttle.guard';
import { LinkRequestsController } from './link-requests.controller';
import { LinkExpiryPollerService, LinkService } from './link.service';
import { PrivacyEngineService } from './privacy/privacy-engine.service';
import { KinshipReadPort, LiveKinshipReadService } from './privacy/kinship-read';
import { RelativesContextService } from './privacy/relatives-context.service';

@Module({
  imports: [ProfileModule],
  controllers: [GenealogyController, LinkRequestsController],
  providers: [
    GenealogyService,
    SearchService,
    DuplicateService,
    FamilySuggestionsService,
    FamilySuggestionsIpThrottleGuard,
    LinkService,
    LinkExpiryPollerService,
    PrivacyEngineService,
    LiveKinshipReadService,
    { provide: KinshipReadPort, useExisting: LiveKinshipReadService },
    RelativesContextService,
    {
      provide: GENEALOGY_TEST_FIXTURE_MODE,
      useValue: false,
    },
  ],
  exports: [
    GenealogyService,
    SearchService,
    DuplicateService,
    FamilySuggestionsService,
    LinkService,
    LinkExpiryPollerService,
    PrivacyEngineService,
    KinshipReadPort,
  ],
})
export class GenealogyModule {}
