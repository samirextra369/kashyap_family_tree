import {BadRequestException,NotFoundException} from '@nestjs/common';
import {ApplicationSettingKey,ApplicationSettingValue} from '@kashyap/contracts';
export const settingCatalog = {
 'calendar.max_invitees': {type:'INTEGER',labelEnglish:'Invitation account limit',labelNepali:'आमन्त्रित खाताको सीमा',descriptionEnglish:'Maximum accounts in a new or replaced invitation list.',descriptionNepali:'नयाँ वा प्रतिस्थापित आमन्त्रण सूचीमा खाताको अधिकतम संख्या।',minimum:1,maximum:100},
 'calendar.max_audience_persons': {type:'INTEGER',labelEnglish:'Audience Person limit',labelNepali:'समूहमा व्यक्तिको सीमा',descriptionEnglish:'Maximum visible Persons in a genealogy audience basis, including its ancestor.',descriptionNepali:'पूर्वजसहित वंशावली समूहको आधारमा देखिने व्यक्तिहरूको अधिकतम संख्या।',minimum:1,maximum:1000},
 'calendar.max_audience_edges': {type:'INTEGER',labelEnglish:'Audience link limit',labelNepali:'समूहमा सम्बन्धको सीमा',descriptionEnglish:'Maximum verified parent links retained in an audience basis.',descriptionNepali:'समूहको आधारमा सुरक्षित प्रमाणित अभिभावक सम्बन्धको अधिकतम संख्या।',minimum:1,maximum:10000},
 'calendar.preview_ttl_minutes': {type:'INTEGER',labelEnglish:'Audience preview lifetime',labelNepali:'समूह पूर्वावलोकनको अवधि',descriptionEnglish:'Lifetime in minutes for newly created genealogy previews.',descriptionNepali:'नयाँ वंशावली पूर्वावलोकनको अवधि, मिनेटमा।',minimum:1,maximum:10},
 'visibility.relatives_max_distance': {type:'INTEGER',labelEnglish:'Relatives distance',labelNepali:'नातेदार दूरी',descriptionEnglish:'Largest kinship distance, over verified links, at which a viewer counts as a relative for the Relatives visibility level.',descriptionNepali:'नातेदार दृश्यता स्तरका लागि प्रमाणित सम्बन्धमा नातेदार मानिने अधिकतम दूरी।',minimum:1,maximum:12},
 'calendar.bsConversionApproved': {type:'BOOLEAN',labelEnglish:'BS calendar conversion approved',labelNepali:'विक्रम संवत् पात्रो रूपान्तरण स्वीकृत',descriptionEnglish:'Enables approved Bikram Sambat date conversion for onboarding birth dates and BS-dated event reminders (requires D-04 approval and verified calendar years).',descriptionNepali:'प्रमाणीकरण र विक्रम संवत् कार्यक्रम रिमाइन्डरका लागि स्वीकृत विक्रम संवत् मिति रूपान्तरण सक्षम गर्छ (D-04 स्वीकृति र प्रमाणित वर्ष आवश्यक)।'},
} as const;
export const RELATIVES_MAX_DISTANCE_KEY = 'visibility.relatives_max_distance' as const;
export const BS_CONVERSION_APPROVED_KEY = 'calendar.bsConversionApproved' as const;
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
 if(typeof value!=='number'||!Number.isInteger(value)||value<d.minimum||value>d.maximum)throw new BadRequestException(`Value must be an integer from ${d.minimum} to ${d.maximum}`);
 return value;
}
export function integerSettingValue(key:string,value:unknown):number{
 const parsed=settingValue(key,value);
 if(typeof parsed!=='number')throw new BadRequestException('Value must be an integer');
 return parsed;
}
export function booleanSettingValue(key:string,value:unknown):boolean{
 const parsed=settingValue(key,value);
 if(typeof parsed!=='boolean')throw new BadRequestException('Value must be a boolean');
 return parsed;
}
