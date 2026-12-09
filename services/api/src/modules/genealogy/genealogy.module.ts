import { Module } from '@nestjs/common';
import { GenealogyController } from './genealogy.controller';
import { GenealogyService, GENEALOGY_TEST_FIXTURE_MODE } from './genealogy.service';
import { SearchService } from './search.service';
import { DuplicateService } from './duplicate.service';
import { FamilySuggestionsService } from './family-suggestions.service';
import { FamilySuggestionsIpThrottleGuard } from './family-suggestions-throttle.guard';
import { PrivacyEngineService } from './privacy/privacy-engine.service';
import { KinshipReadPort, LiveKinshipReadService } from './privacy/kinship-read';
import { RelativesContextService } from './privacy/relatives-context.service';

@Module({
  controllers: [GenealogyController],
  providers: [
    GenealogyService,
    SearchService,
    DuplicateService,
    FamilySuggestionsService,
    FamilySuggestionsIpThrottleGuard,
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
    PrivacyEngineService,
    KinshipReadPort,
  ],
})
export class GenealogyModule {}
