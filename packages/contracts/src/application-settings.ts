export type ApplicationSettingKey =
  | 'calendar.max_invitees'
  | 'calendar.max_audience_persons'
  | 'calendar.max_audience_edges'
  | 'calendar.preview_ttl_minutes'
  | 'visibility.relatives_max_distance'
  | 'calendar.bsConversionApproved'
  | 'linking.mutualConsentBranches'
  | 'matching.autoProposeThreshold'
  | 'linking.sampleReviewDeadlineDays'
  | 'linking.gaSamplingEnabled';

export type ApplicationSettingValue = number | boolean | string[];

export interface ApplicationSettingDto {
  key: ApplicationSettingKey;
  type: 'INTEGER' | 'NUMBER' | 'BOOLEAN' | 'STRING_ARRAY';
  labelEnglish: string;
  labelNepali: string;
  descriptionEnglish: string;
  descriptionNepali: string;
  minimum?: number;
  maximum?: number;
  value: ApplicationSettingValue;
  version: number;
  updatedAt: string;
}

export interface UpdateApplicationSettingDto {
  value: ApplicationSettingValue;
  version: number;
  reason: string;
}

export interface ApplicationSettingRevisionDto {
  version: number;
  oldValue: ApplicationSettingValue | null;
  newValue: ApplicationSettingValue;
  actorId: string | null;
  reason: string;
  changedAt: string;
}

export interface ApplicationSettingHistoryDto {
  items: ApplicationSettingRevisionDto[];
  nextBefore: number | null;
}
