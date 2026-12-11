/** Public surface of the genealogy module. */
export { PrivacyEngineService } from './privacy/privacy-engine.service';
export type { ViewerContext } from './privacy/privacy-engine.service';
export { KinshipReadPort } from './privacy/kinship-read';
export { LinkService, LinkExpiryPollerService, LINK_CLOCK, LINK_SAMPLE_RNG } from './link.service';
export { LinkSampleReviewService, LinkSampleEscalationPollerService } from './link-sample-review.service';
export { validateMemorialPayload, assertPersonCanTakeMemorial, assertMemorialDatesAgainstPerson, applyApprovedMemorial } from './memorial';
export type { MemorialPayload } from './memorial';
