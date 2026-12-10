import {BadRequestException,NotFoundException} from '@nestjs/common';
import {ApplicationSettingKey,ApplicationSettingValue} from '@kashyap/contracts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const settingCatalog = {
 'calendar.max_invitees': {type:'INTEGER',labelEnglish:'Invitation account limit',labelNepali:'आमन्त्रित खाताको सीमा',descriptionEnglish:'Maximum accounts in a new or replaced invitation list.',descriptionNepali:'नयाँ वा प्रतिस्थापित आमन्त्रण सूचीमा खाताको अधिकतम संख्या।',minimum:1,maximum:100},
 'calendar.max_audience_persons': {type:'INTEGER',labelEnglish:'Audience Person limit',labelNepali:'समूहमा व्यक्तिको सीमा',descriptionEnglish:'Maximum visible Persons in a genealogy audience basis, including its ancestor.',descriptionNepali:'पूर्वजसहित वंशावली समूहको आधारमा देखिने व्यक्तिहरूको अधिकतम संख्या।',minimum:1,maximum:1000},
 'calendar.max_audience_edges': {type:'INTEGER',labelEnglish:'Audience link limit',labelNepali:'समूहमा सम्बन्धको सीमा',descriptionEnglish:'Maximum verified parent links retained in an audience basis.',descriptionNepali:'समूहको आधारमा सुरक्षित प्रमाणित अभिभावक सम्बन्धको अधिकतम संख्या।',minimum:1,maximum:10000},
 'calendar.preview_ttl_minutes': {type:'INTEGER',labelEnglish:'Audience preview lifetime',labelNepali:'समूह पूर्वावलोकनको अवधि',descriptionEnglish:'Lifetime in minutes for newly created genealogy previews.',descriptionNepali:'नयाँ वंशावली पूर्वावलोकनको अवधि, मिनेटमा।',minimum:1,maximum:10},
 'visibility.relatives_max_distance': {type:'INTEGER',labelEnglish:'Relatives distance',labelNepali:'नातेदार दूरी',descriptionEnglish:'Largest kinship distance, over verified links, at which a viewer counts as a relative for the Relatives visibility level.',descriptionNepali:'नातेदार दृश्यता स्तरका लागि प्रमाणित सम्बन्धमा नातेदार मानिने अधिकतम दूरी।',minimum:1,maximum:12},
 'calendar.bsConversionApproved': {type:'BOOLEAN',labelEnglish:'BS calendar conversion approved',labelNepali:'विक्रम संवत् पात्रो रूपान्तरण स्वीकृत',descriptionEnglish:'Enables approved Bikram Sambat date conversion for onboarding birth dates and BS-dated event reminders (requires D-04 approval and verified calendar years).',descriptionNepali:'प्रमाणीकरण र विक्रम संवत् कार्यक्रम रिमाइन्डरका लागि स्वीकृत विक्रम संवत् मिति रूपान्तरण सक्षम गर्छ (D-04 स्वीकृति र प्रमाणित वर्ष आवश्यक)।'},
 'linking.mutualConsentBranches': {type:'STRING_ARRAY',labelEnglish:'Mutual-consent linking branches',labelNepali:'आपसी सहमति जोडिने शाखाहरू',descriptionEnglish:'Branches enabled for mutual-consent parent-child linking (["*"] enables all branches; [] disables all).',descriptionNepali:'आपसी सहमतिमा अभिभावक-सन्तान जडान खुला गरिएका शाखाहरू (["*"] ले सबै शाखा खुला गर्छ; [] ले सबै बन्द गर्छ)।'},
 'matching.autoProposeThreshold': {type:'NUMBER',labelEnglish:'Auto-propose matching threshold',labelNepali:'स्वचालित प्रस्ताव मिलान सीमा',descriptionEnglish:'Minimum matching score required before Find my family auto-proposes a mutual-consent parent-child link.',descriptionNepali:'परिवार खोज्नुहोस् सेवाले आपसी सहमति सम्बन्ध स्वतः प्रस्ताव गर्न आवश्यक न्यूनतम मिलान अंक।',minimum:0.55,maximum:0.99},
 'linking.sampleReviewDeadlineDays': {type:'INTEGER',labelEnglish:'Link sample review deadline (days)',labelNepali:'लिङ्क नमूना समीक्षा म्याद (दिन)',descriptionEnglish:'Days before an unreviewed post-hoc link sample escalates to Super Admin (7 in pilot, 14 in GA).',descriptionNepali:'समीक्षा नभएको आपसी सहमति लिङ्क नमूना सुपर एडमिनकहाँ पुग्ने दिन संख्या (पाइलटमा ७, सामान्यमा १४)।',minimum:1,maximum:30},
 'linking.gaSamplingEnabled': {type:'BOOLEAN',labelEnglish:'GA link sampling selector enabled',labelNepali:'सामान्य लिङ्क नमूना छनोट सक्रिय',descriptionEnglish:'Uses the GA sampling rules (20% random plus 100% for near-threshold, cross-branch, or accounts under 30 days) instead of 100% pilot sampling.',descriptionNepali:'१००% पाइलट नमूनाको सट्टा सामान्य छनोट नियम (२०% अनियमित तथा सीमा नजिक, फरक शाखा वा ३० दिनभन्दा कमको खातामा १००%) लागू गर्छ।'},
} as const;
export const RELATIVES_MAX_DISTANCE_KEY = 'visibility.relatives_max_distance' as const;
export const BS_CONVERSION_APPROVED_KEY = 'calendar.bsConversionApproved' as const;
export const MUTUAL_CONSENT_BRANCHES_KEY = 'linking.mutualConsentBranches' as const;
export const AUTO_PROPOSE_THRESHOLD_KEY = 'matching.autoProposeThreshold' as const;
export const SAMPLE_REVIEW_DEADLINE_DAYS_KEY = 'linking.sampleReviewDeadlineDays' as const;
export const GA_SAMPLING_ENABLED_KEY = 'linking.gaSamplingEnabled' as const;
export function settingDefinition(key:string){
 if(!Object.prototype.hasOwnProperty.call(settingCatalog,key))throw new NotFoundException('Setting unavailable');
 return settingCatalog[key as ApplicationSettingKey];
}
export function settingValue(key:string,value:unknown):ApplicationSettingValue{
 const d=settingDefinition(key);
 if(d.type==='BOOLEAN'){
  if(typeof value!=='boolean')throw new BadRequestException('Value must be a boolean');
  return value;
 }
 if(d.type==='STRING_ARRAY'){
  if(!Array.isArray(value)||value.length>500)throw new BadRequestException('Value must be an array of branch IDs or ["*"]');
  const normalized: string[] = [];
  const seen = new Set<string>();
  for(const item of value){
   if(typeof item!=='string')throw new BadRequestException('Each branch entry must be a string');
   const trimmed = item.trim();
   if(trimmed==='*'){
    if(value.length!==1)throw new BadRequestException('Use ["*"] alone to enable all branches');
    return ['*'];
   }
   if(!UUID_REGEX.test(trimmed))throw new BadRequestException('Each branch entry must be a valid branch UUID or "*"');
   const lower = trimmed.toLowerCase();
   if(seen.has(lower))throw new BadRequestException('Duplicate branch IDs are not allowed');
   seen.add(lower);
   normalized.push(lower);
  }
  return normalized;
 }
 if(d.type==='NUMBER'){
  if(typeof value!=='number'||!Number.isFinite(value)||value<d.minimum||value>d.maximum)throw new BadRequestException(`Value must be a number from ${d.minimum} to ${d.maximum}`);
  return Math.round(value * 10000) / 10000;
 }
 if(typeof value!=='number'||!Number.isInteger(value)||value<d.minimum||value>d.maximum)throw new BadRequestException(`Value must be an integer from ${d.minimum} to ${d.maximum}`);
 return value;
}
export function integerSettingValue(key:string,value:unknown):number{
 const parsed=settingValue(key,value);
 if(typeof parsed!=='number'||!Number.isInteger(parsed))throw new BadRequestException('Value must be an integer');
 return parsed;
}
export function numberSettingValue(key:string,value:unknown):number{
 const parsed=settingValue(key,value);
 if(typeof parsed!=='number')throw new BadRequestException('Value must be a number');
 return parsed;
}
export function booleanSettingValue(key:string,value:unknown):boolean{
 const parsed=settingValue(key,value);
 if(typeof parsed!=='boolean')throw new BadRequestException('Value must be a boolean');
 return parsed;
}
export function stringArraySettingValue(key:string,value:unknown):string[]{
 const parsed=settingValue(key,value);
 if(!Array.isArray(parsed))throw new BadRequestException('Value must be a string array');
 return parsed;
}
