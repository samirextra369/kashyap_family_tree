import { ApplicationSettingsService } from '../application-settings/application-settings.service';
import { Injectable, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { createHash } from 'crypto';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { allowedFields, uuid } from '../../common/validation/request-fields';
import { EventAudienceScope, GenealogyAudienceSelection, PrivacyVisibility, Role } from '@kashyap/contracts';
import { PrivacyEngineService } from '../genealogy';
import { verifiedCalendarIdentity } from './calendar-eligibility';
import { assertOrganizerLinkedForFamilyScope } from './calendar-organizer-policy';
import {
  buildAudienceGroup,
  buildViewerContext,
  formatRelativesWithoutAppLabel,
  parseDefaultOrBothFamiliesSelection,
  PresetBasisEdge,
  PresetBasisNode,
  PresetPersonRow,
  PresetQueryExecutor,
  PresetRecipientRow,
  resolveDefaultFamilySubgraph,
  stripClaimedUserForBasis,
} from './calendar-audience-presets';

const visible="p.is_archived=FALSE AND p.is_minor_protected=FALSE AND p.profile_visibility IN ('PUBLIC','VERIFIED_COMMUNITY','RELATIVES')";

@Injectable()
export class CalendarAudienceService {
 // PRF-04 / AC-PRF-04-4: the preview lists Persons through the same engine decision as profile, search and tree.
 private readonly privacy=new PrivacyEngineService();
 constructor(private readonly db:DatabaseService,private readonly audit:AuditOutboxRepository,private readonly settings:ApplicationSettingsService){}
 selection(input:any):GenealogyAudienceSelection {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Choose branch, generation, verified descendants or a family preset');
  if(input.type==='DEFAULT'||input.type==='BOTH_FAMILIES'){
   return parseDefaultOrBothFamiliesSelection(input as Record<string,unknown>);
  }
  allowedFields(input,['type','branchId','generation','ancestorPersonId']);
  if(input.type==='BRANCH'){
   allowedFields(input,['type','branchId']);return {type:'BRANCH',branchId:uuid(input.branchId,'branch').toLowerCase()};
  }
  if(input.type==='GENERATION'){
   allowedFields(input,['type','branchId','generation']);
   if(!Number.isInteger(input.generation)||input.generation<1||input.generation>100)throw new BadRequestException('Generation must be 1..100');
   return {type:'GENERATION',branchId:uuid(input.branchId,'branch').toLowerCase(),generation:input.generation};
  }
  if(input.type==='DESCENDANTS'){
   allowedFields(input,['type','ancestorPersonId']);return {type:'DESCENDANTS',ancestorPersonId:uuid(input.ancestorPersonId,'ancestor').toLowerCase()};
  }
  throw new BadRequestException('Choose branch, generation or verified descendants; authority-defined groups are unavailable');
 }
 private async member(userId:string,tx:any,audienceScope?:string){
  const u=(await tx.query(`SELECT u.id,u.person_id,p.id AS linked_person_id,p.is_archived AS linked_person_archived,
   p.is_claimed AS linked_person_claimed,p.claimed_user_id AS linked_person_claimed_user_id,
   ARRAY(SELECT role FROM user_roles WHERE user_id=u.id ORDER BY role,branch_id) roles,
   ARRAY(SELECT role||':'||COALESCE(branch_id::text,'') FROM user_roles WHERE user_id=u.id ORDER BY role,branch_id) role_assignments
   FROM user_accounts u LEFT JOIN persons p ON p.id=u.person_id
   WHERE u.id=$1 AND u.is_active=TRUE AND ${verifiedCalendarIdentity()} AND u.is_suspended=FALSE AND u.deleted_at IS NULL`,[userId])).rows[0];
  if(!u)throw new ForbiddenException('Verified membership required');
  if(audienceScope!==undefined){
   assertOrganizerLinkedForFamilyScope(audienceScope,true,{
    accountId:u.id,personId:u.linked_person_id??null,personArchived:u.linked_person_archived??null,
    personClaimed:u.linked_person_claimed??null,personClaimedUserId:u.linked_person_claimed_user_id??null,
   });
  }
  if(!u.roles.some((r:string)=>!['GUEST','REGISTERED_USER'].includes(r)))throw new ForbiddenException('Verified membership required');return u;
 }
 private async hasScope(userId:string,branchId:string|null,tx:PresetQueryExecutor):Promise<boolean>{
  if(branchId&&!(await tx.query('SELECT 1 FROM branches WHERE id=$1',[branchId])).rows.length)return false;
  return (await tx.query(`SELECT 1 FROM user_roles r WHERE r.user_id=$1 AND
   (r.role IN ('SUPER_ADMIN','CENTRAL_ADMIN') OR (r.branch_id=$2 AND r.role NOT IN ('GUEST','REGISTERED_USER'))) LIMIT 1`,[userId,branchId])).rows.length>0;
 }
 private async scope(userId:string,branchId:string|null,tx:any){
  if(!(await this.hasScope(userId,branchId,tx)))throw new ForbiddenException('Selection is outside current branch membership');
 }
 /** Same engine decision as profile, search and tree: Persons the organizer may not see are never listed. */
 private listed<T extends {id:string;profile_visibility?:PrivacyVisibility;is_archived?:boolean;branch_id?:string}>(nodes:T[],actor:{person_id:string|null;roles:string[]},userId:string):T[]{
  const viewer={userId,personId:actor.person_id??undefined,roles:actor.roles as Role[],isVerifiedMember:true};
  return nodes.filter(p=>this.privacy.isRecordVisible(p,viewer));
 }
 private async context(tx:any){return (await tx.query("SELECT txid_current_snapshot()::text AS snapshot,clock_timestamp() AS captured_at")).rows[0];}
 async resolve(userId:string,selection:GenealogyAudienceSelection,audienceScope:string,branchId:string|null,tx:any){
  const actor=await this.member(userId,tx,audienceScope);
  const policy=await this.settings.calendarPolicy(tx);
  if(!Object.values(EventAudienceScope).includes(audienceScope as EventAudienceScope))throw new BadRequestException('Invalid event audience');
  if(branchId)uuid(branchId,'branch');
  if(audienceScope==='BRANCH'){
   if(!branchId)throw new BadRequestException('Branch visibility requires a branch');await this.scope(userId,branchId,tx);
  }
  if(selection.type==='DEFAULT'||selection.type==='BOTH_FAMILIES'){
   return this.resolvePreset(userId,actor,selection,audienceScope,branchId,policy,tx);
  }
  let nodes:any[],edges:any[]=[];
  if(selection.type==='DESCENDANTS'){
   const root=(await tx.query(`SELECT p.id,p.branch_id FROM persons p WHERE p.id=$1 AND ${visible}`,[selection.ancestorPersonId])).rows[0];
   if(!root)throw new ForbiddenException('Ancestor is unavailable');await this.scope(userId,root.branch_id,tx);
   // UNION deduplicates nodes and terminates cycles. No path-based exponential expansion.
   nodes=(await tx.query(`WITH RECURSIVE walk(id) AS (
    SELECT p.id FROM persons p WHERE p.id=$1 AND ${visible}
    UNION SELECT p.id FROM walk w JOIN parent_links l ON l.parent_id=w.id AND l.confidence='VERIFIED' AND l.parent_type IN ('BIOLOGICAL','ADOPTIVE')
     JOIN persons p ON p.id=l.child_id WHERE ${visible})
    SELECT p.id,p.version,p.branch_id,p.generation,p.profile_visibility,p.is_minor_protected,p.is_archived FROM walk w JOIN persons p ON p.id=w.id LIMIT $2`,[root.id,policy.maxPersons+1])).rows;
   nodes=this.listed(nodes,actor,userId);
   if(nodes.length>policy.maxPersons)throw new BadRequestException(`Selection exceeds ${policy.maxPersons} visible Persons; select a narrower audience`);
   const ids=nodes.map(p=>p.id);
   edges=(await tx.query(`SELECT id,parent_id,child_id,parent_type,confidence FROM parent_links
    WHERE confidence='VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE') AND parent_id=ANY($1::uuid[]) AND child_id=ANY($1::uuid[]) ORDER BY id LIMIT $2`,[ids,policy.maxEdges+1])).rows;
   if(edges.length>policy.maxEdges)throw new BadRequestException('Selection graph is too large; select a narrower audience');
  }else{
   await this.scope(userId,selection.branchId,tx);
   nodes=(await tx.query(`SELECT p.id,p.version,p.branch_id,p.generation,p.profile_visibility,p.is_minor_protected,p.is_archived FROM persons p WHERE ${visible}
    AND p.branch_id=$1 AND ($2::int IS NULL OR p.generation=$2) ORDER BY p.id LIMIT $3`,[selection.branchId,selection.type==='GENERATION'?selection.generation:null,policy.maxPersons+1])).rows;
   nodes=this.listed(nodes,actor,userId);
   if(nodes.length>policy.maxPersons)throw new BadRequestException(`Selection exceeds ${policy.maxPersons} visible Persons; select a narrower audience`);
  }
  nodes.sort((a,b)=>a.id.localeCompare(b.id));
  const recipientNodes=nodes.filter(p=>selection.type!=='DESCENDANTS'||p.id!==selection.ancestorPersonId).map(p=>p.id);
  const recipients=(await tx.query(`SELECT u.id AS "userId",p.id AS "personId",COALESCE(n.full_name,'Member') AS name,
   ARRAY(SELECT r.role||':'||COALESCE(r.branch_id::text,'') FROM user_roles r WHERE r.user_id=u.id ORDER BY r.role,r.branch_id) AS roles
   FROM user_accounts u JOIN persons p ON p.id=u.person_id
   LEFT JOIN LATERAL(SELECT full_name FROM person_names WHERE person_id=p.id ORDER BY is_primary DESC,id LIMIT 1)n ON TRUE
   WHERE p.id=ANY($1::uuid[]) AND ${visible} AND p.is_claimed=TRUE AND p.claimed_user_id=u.id
    AND u.is_active=TRUE AND ${verifiedCalendarIdentity()} AND u.is_suspended=FALSE AND u.deleted_at IS NULL
    AND EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role NOT IN ('GUEST','REGISTERED_USER'))
    AND ($2::text<>'BRANCH' OR EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.branch_id=$3 AND r.role NOT IN ('GUEST','REGISTERED_USER')))
    AND ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND (r.branch_id=$4 OR r.role IN ('SUPER_ADMIN','CENTRAL_ADMIN')) AND r.role NOT IN ('GUEST','REGISTERED_USER')))
   ORDER BY u.id LIMIT $5`,[recipientNodes,audienceScope,branchId,selection.type==='DESCENDANTS'?null:selection.branchId,policy.maxInvitees+1])).rows;
  if(recipients.length>policy.maxInvitees)throw new BadRequestException(`Audience exceeds ${policy.maxInvitees} eligible accounts; select a narrower audience`);
  const unclaimedPersonIds=(await tx.query(
   `SELECT p.id FROM persons p
    WHERE p.id=ANY($1::uuid[]) AND ${visible} AND p.living_status<>'DECEASED'
     AND p.is_claimed=FALSE AND p.claimed_user_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM user_accounts ua WHERE ua.person_id=p.id)
    ORDER BY p.id`,
   [recipientNodes],
  )).rows.map((r:{id:string})=>r.id);
  const basis={policyVersion:1,settings:policy,actorAuthority:{userId,roles:actor.role_assignments},selection,audienceScope,branchId,nodes,edges,recipients:recipients.map(({userId,personId,roles})=>({userId,personId,roles}))};
  const fingerprint=createHash('sha256').update(JSON.stringify(basis)).digest('hex');
  return {basis,fingerprint,policy,recipients:recipients.map(({roles,...rest})=>rest),unclaimedPersonIds};
 }
 private async resolvePreset(
  userId:string,
  actor:{person_id:string|null;linked_person_id:string|null;roles:string[];role_assignments:string[]},
  selection:Extract<GenealogyAudienceSelection,{type:'DEFAULT'|'BOTH_FAMILIES'}>,
  audienceScope:string,
  branchId:string|null,
  policy:{maxInvitees:number;maxPersons:number;maxEdges:number;previewTtlMinutes:number;versions:Record<string,number>},
  tx:PresetQueryExecutor,
 ){
  const actorPersonId=actor.linked_person_id;
  if(!actorPersonId)throw new ForbiddenException('Linked person required for family audience preset');
  const viewer=buildViewerContext(userId,actorPersonId,actor.roles);
  const basisMap=new Map<string,PresetPersonRow>();
  let partnerAPersonIds=new Set<string>();
  let partnerBPersonIds=new Set<string>();

  if(selection.type==='DEFAULT'){
   const sub=await resolveDefaultFamilySubgraph({tx,anchorPersonId:actorPersonId,actorPersonId,visibleSql:visible,maxPersons:policy.maxPersons,privacy:this.privacy,viewer});
   for(const n of sub.basisNodes)basisMap.set(n.id,n);
   partnerAPersonIds=sub.memberPersonIds;
  }else{
   const partnerAId=selection.partnerAPersonId??actorPersonId;
   const partnerBId=selection.partnerBPersonId??null;
   const subA=await resolveDefaultFamilySubgraph({tx,anchorPersonId:partnerAId,actorPersonId,visibleSql:visible,maxPersons:policy.maxPersons,privacy:this.privacy,viewer});
   const subB=partnerBId?await resolveDefaultFamilySubgraph({tx,anchorPersonId:partnerBId,actorPersonId,visibleSql:visible,maxPersons:policy.maxPersons,privacy:this.privacy,viewer}):null;
   if(partnerAId!==actorPersonId&&partnerBId!==actorPersonId){
    const allowedA=await this.hasScope(userId,subA.anchor.branch_id,tx);
    const allowedB=subB?await this.hasScope(userId,subB.anchor.branch_id,tx):false;
    if(!allowedA&&!allowedB)throw new ForbiddenException('Selection is outside current branch membership');
   }
   for(const n of subA.basisNodes)basisMap.set(n.id,n);
   if(subB)for(const n of subB.basisNodes)basisMap.set(n.id,n);
   if(basisMap.size>policy.maxPersons)throw new BadRequestException(`Selection exceeds ${policy.maxPersons} visible Persons; select a narrower audience`);
   partnerAPersonIds=subA.memberPersonIds;
   partnerBPersonIds=subB?.memberPersonIds??new Set<string>();
  }

  const includePersonIds=selection.includePersonIds??[];
  if(includePersonIds.length>0){
   const incRows=(await tx.query<PresetPersonRow>(
    `SELECT p.id,p.version,p.branch_id,p.generation,p.profile_visibility,p.is_minor_protected,p.is_archived,p.claimed_user_id
     FROM persons p WHERE p.id=ANY($1::uuid[]) AND ${visible}`,[includePersonIds])).rows;
   const visibleInc=incRows.filter(p=>this.privacy.isRecordVisible(p,viewer));
   if(visibleInc.length!==includePersonIds.length)throw new ForbiddenException('One or more selected persons are unavailable');
   for(const n of visibleInc)basisMap.set(n.id,n);
   if(basisMap.size>policy.maxPersons)throw new BadRequestException(`Selection exceeds ${policy.maxPersons} visible Persons; select a narrower audience`);
  }

  const excludePersonSet=new Set<string>(selection.excludePersonIds??[]);
  const excludeUserSet=new Set<string>(selection.excludeUserIds??[]);

  const candidatePersonIds=new Set<string>([...partnerAPersonIds,...partnerBPersonIds,...includePersonIds]);
  candidatePersonIds.delete(actorPersonId);
  for(const exId of excludePersonSet)candidatePersonIds.delete(exId);
  const recipientPersonIdList=[...candidatePersonIds].sort();

  const personRecipients=recipientPersonIdList.length>0
   ?(await tx.query<PresetRecipientRow>(
    `SELECT u.id AS "userId",p.id AS "personId",COALESCE(n.full_name,'Member') AS name,
      ARRAY(SELECT r.role||':'||COALESCE(r.branch_id::text,'') FROM user_roles r WHERE r.user_id=u.id ORDER BY r.role,r.branch_id) AS roles
     FROM user_accounts u JOIN persons p ON p.id=u.person_id
     LEFT JOIN LATERAL(SELECT full_name FROM person_names WHERE person_id=p.id ORDER BY is_primary DESC,id LIMIT 1)n ON TRUE
     WHERE p.id=ANY($1::uuid[]) AND ${visible} AND p.living_status<>'DECEASED' AND p.is_claimed=TRUE AND p.claimed_user_id=u.id
      AND u.is_active=TRUE AND ${verifiedCalendarIdentity('u')} AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role NOT IN ('GUEST','REGISTERED_USER'))
      AND ($2::text<>'BRANCH' OR EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.branch_id=$3 AND r.role NOT IN ('GUEST','REGISTERED_USER')))
     ORDER BY u.id LIMIT $4`,[recipientPersonIdList,audienceScope,branchId,policy.maxInvitees+1])).rows
   :[];

  const includeUserIds=selection.includeUserIds??[];
  interface IncludedUserRow extends PresetRecipientRow {
   p_id:string|null;p_branch_id:string|null;p_profile_visibility:PrivacyVisibility|null;p_is_archived:boolean|null;p_claimed_user_id:string|null;
  }
  const includedUserRows=includeUserIds.length>0
   ?(await tx.query<IncludedUserRow>(
    `SELECT u.id AS "userId",u.person_id AS "personId",COALESCE(n.full_name,'Member') AS name,
      ARRAY(SELECT r.role||':'||COALESCE(r.branch_id::text,'') FROM user_roles r WHERE r.user_id=u.id ORDER BY r.role,r.branch_id) AS roles,
      p.id AS p_id,p.branch_id AS p_branch_id,p.profile_visibility AS p_profile_visibility,p.is_archived AS p_is_archived,p.claimed_user_id AS p_claimed_user_id
     FROM user_accounts u LEFT JOIN persons p ON p.id=u.person_id
     LEFT JOIN LATERAL(SELECT full_name FROM person_names WHERE person_id=p.id ORDER BY is_primary DESC,id LIMIT 1)n ON TRUE
     WHERE u.id=ANY($1::uuid[]) AND u.is_active=TRUE AND ${verifiedCalendarIdentity('u')} AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      AND (
       (u.person_id IS NOT NULL AND ${visible} AND p.living_status<>'DECEASED' AND p.is_claimed=TRUE AND p.claimed_user_id=u.id
        AND EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role NOT IN ('GUEST','REGISTERED_USER')))
       OR (u.person_id IS NULL AND EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role<>'GUEST'))
      )
      AND ($2::text<>'BRANCH' OR EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.branch_id=$3 AND r.role NOT IN ('GUEST','REGISTERED_USER')))
     ORDER BY u.id`,[includeUserIds,audienceScope,branchId])).rows
     .filter(row=>row.p_id===null||this.privacy.isRecordVisible({id:row.p_id,branch_id:row.p_branch_id??undefined,profile_visibility:row.p_profile_visibility??undefined,is_archived:row.p_is_archived??undefined,claimed_user_id:row.p_claimed_user_id??undefined},viewer))
   :[];
  if(includedUserRows.length!==includeUserIds.length)throw new ForbiddenException('One or more selected invitees are unavailable in this scope');

  const recipientMap=new Map<string,PresetRecipientRow>();
  for(const row of personRecipients){
   if(row.userId!==userId&&!excludeUserSet.has(row.userId))recipientMap.set(row.userId,row);
  }
  for(const row of includedUserRows){
   if(row.userId!==userId&&!excludeUserSet.has(row.userId)){
    recipientMap.set(row.userId,{userId:row.userId,personId:row.personId,name:row.name,roles:row.roles});
   }
  }
  const recipients=[...recipientMap.values()].sort((a,b)=>a.userId.localeCompare(b.userId));
  if(recipients.length>policy.maxInvitees)throw new BadRequestException(`Audience exceeds ${policy.maxInvitees} eligible accounts; select a narrower audience`);

  const unclaimedPersonIds=recipientPersonIdList.length>0
   ?(await tx.query<{id:string}>(
    `SELECT p.id FROM persons p
     WHERE p.id=ANY($1::uuid[]) AND ${visible} AND p.living_status<>'DECEASED'
      AND p.is_claimed=FALSE AND p.claimed_user_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM user_accounts ua WHERE ua.person_id=p.id)
     ORDER BY p.id`,[recipientPersonIdList])).rows.map(r=>r.id)
   :[];

  const nodes:PresetBasisNode[]=[...basisMap.values()].map(stripClaimedUserForBasis).sort((a,b)=>a.id.localeCompare(b.id));
  const nodeIds=nodes.map(n=>n.id);
  const parentEdges=nodeIds.length>0
   ?(await tx.query<Omit<PresetBasisEdge,'kind'>>(
    `SELECT id,parent_id,child_id,parent_type,confidence FROM parent_links
     WHERE confidence='VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')
      AND parent_id=ANY($1::uuid[]) AND child_id=ANY($1::uuid[]) ORDER BY id LIMIT $2`,[nodeIds,policy.maxEdges+1])).rows
     .map(e=>({kind:'parent_of' as const,...e}))
   :[];
  const spouseEdges=nodeIds.length>0
   ?(await tx.query<Omit<PresetBasisEdge,'kind'>>(
    `SELECT id,person_id,spouse_id,status,confidence FROM spouse_links
     WHERE confidence='VERIFIED' AND (status IS NULL OR status<>'CANCELLED')
      AND person_id=ANY($1::uuid[]) AND spouse_id=ANY($1::uuid[]) ORDER BY id LIMIT $2`,[nodeIds,policy.maxEdges+1])).rows
     .map(e=>({kind:'union_with' as const,...e}))
   :[];
  const edges:PresetBasisEdge[]=[...parentEdges,...spouseEdges];
  if(edges.length>policy.maxEdges)throw new BadRequestException('Selection graph is too large; select a narrower audience');

  const publicRecipients=recipients.map(({roles:_roles,...rest})=>rest);
  const groups=selection.type==='BOTH_FAMILIES'
   ?[
     buildAudienceGroup({key:'partner_a',label:"Partner A's family",groupPersonIds:partnerAPersonIds,groupUserIds:new Set<string>(),allRecipients:publicRecipients,allUnclaimedPersonIds:unclaimedPersonIds}),
     ...(selection.partnerBPersonId?[buildAudienceGroup({key:'partner_b',label:"Partner B's family",groupPersonIds:partnerBPersonIds,groupUserIds:new Set<string>(),allRecipients:publicRecipients,allUnclaimedPersonIds:unclaimedPersonIds})]:[]),
     ...(includePersonIds.length>0||includeUserIds.length>0?[buildAudienceGroup({key:'custom_include',label:'Custom include',groupPersonIds:new Set(includePersonIds),groupUserIds:new Set(includeUserIds),allRecipients:publicRecipients,allUnclaimedPersonIds:unclaimedPersonIds})]:[]),
    ]
   :undefined;

  const basis={policyVersion:1,settings:policy,actorAuthority:{userId,roles:actor.role_assignments},anchorPersonId:actorPersonId,selection,audienceScope,branchId,nodes,edges,recipients:recipients.map(({userId:uId,personId,roles})=>({userId:uId,personId,roles}))};
  const fingerprint=createHash('sha256').update(JSON.stringify(basis)).digest('hex');
  return {basis,fingerprint,policy,recipients:publicRecipients,unclaimedPersonIds,groups};
 }
 async preview(userId:string,body:any){
  allowedFields(body,['audienceSelection','audienceScope','branchId']);
  const selection=this.selection(body.audienceSelection),scope=body.audienceScope??'INVITED_ONLY',branch=body.branchId===undefined||body.branchId===null?null:uuid(body.branchId,'branch').toLowerCase();
  return this.db.transaction(async tx=>{
   await tx.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await tx.query("SET LOCAL statement_timeout='5s'");
   // Serialize per-account preview creation to enforce the durable active-preview bound.
   await tx.query('SELECT id FROM user_accounts WHERE id=$1 FOR UPDATE',[userId]);
   if(Number((await tx.query('SELECT count(*) FROM calendar_audience_previews WHERE actor_id=$1 AND consumed_at IS NULL AND expires_at>NOW()',[userId])).rows[0].count)>=20)
    throw new BadRequestException('Too many active previews; wait for an earlier preview to expire');
   const resolved=await this.resolve(userId,selection,scope,branch,tx);
   const row=(await tx.query(`INSERT INTO calendar_audience_previews(actor_id,selection,audience_scope,branch_id,basis,fingerprint,preview_context,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+($8::int*INTERVAL '1 minute')) RETURNING id,expires_at`,[userId,JSON.stringify(selection),scope,branch,JSON.stringify(resolved.basis),resolved.fingerprint,JSON.stringify(await this.context(tx)),resolved.policy.previewTtlMinutes])).rows[0];
   await this.audit.recordAuditIntent({action:'CALENDAR_AUDIENCE_PREVIEWED',entityType:'CALENDAR_AUDIENCE',entityId:row.id,actorId:userId,newValue:{type:selection.type,recipientCount:resolved.recipients.length,unclaimedPersonCount:resolved.unclaimedPersonIds.length}},tx);
   const unclaimedCount=resolved.unclaimedPersonIds.length;
   const groups='groups' in resolved&&resolved.groups?{groups:resolved.groups}:{};
   return {previewId:row.id,expiresAt:row.expires_at,selection,recipientCount:resolved.recipients.length,recipients:resolved.recipients,unclaimedPersonCount:unclaimedCount,unclaimedPersonIds:resolved.unclaimedPersonIds,relativesWithoutAppLabel:formatRelativesWithoutAppLabel(unclaimedCount),...groups};
  }).catch((error:any)=>{if(error.code==='40001'||error.code==='40P01')throw new ConflictException('Concurrent selection change; preview again');throw error;});
 }
 async confirm(userId:string,body:any,tx:any){
  const id=uuid(body.audiencePreviewId,'audience preview'),selection=this.selection(body.audienceSelection);
  const row=(await tx.query('SELECT *,expires_at>clock_timestamp() AS unexpired FROM calendar_audience_previews WHERE id=$1 AND actor_id=$2 FOR UPDATE',[id,userId])).rows[0];
  if(!row||row.consumed_at||!row.unexpired)throw new ConflictException('Audience preview unavailable or expired; preview again');
  const scope=body.audienceScope??'INVITED_ONLY',branch=body.branchId===undefined||body.branchId===null?null:uuid(body.branchId,'branch').toLowerCase();
  if(JSON.stringify(this.selection(row.selection))!==JSON.stringify(selection))throw new ConflictException('Audience selection changed; preview again');
  const resolved=await this.resolve(userId,selection,scope,branch,tx);
  if(resolved.fingerprint!==row.fingerprint)throw new ConflictException('Genealogy or recipient eligibility changed; preview again');
  if(!resolved.recipients.length&&!resolved.unclaimedPersonIds.length)throw new BadRequestException('No eligible invitees in this audience');
  return {id,selection,recipients:resolved.recipients,unclaimedPersonIds:resolved.unclaimedPersonIds,context:await this.context(tx)};
 }
 async createAndConfirmDefault(userId:string,audienceScope:string,branchId:string|null,tx:PresetQueryExecutor){
  const selection:GenealogyAudienceSelection={type:'DEFAULT'};
  const branch=branchId===undefined||branchId===null?null:uuid(branchId,'branch').toLowerCase();
  const resolved=await this.resolve(userId,selection,audienceScope,branch,tx);
  if(!resolved.recipients.length&&!resolved.unclaimedPersonIds.length)throw new BadRequestException('No eligible invitees in this audience');
  const row=(await tx.query<{id:string}>(`INSERT INTO calendar_audience_previews(actor_id,selection,audience_scope,branch_id,basis,fingerprint,preview_context,expires_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+($8::int*INTERVAL '1 minute')) RETURNING id`,[userId,JSON.stringify(selection),audienceScope,branch,JSON.stringify(resolved.basis),resolved.fingerprint,JSON.stringify(await this.context(tx)),resolved.policy.previewTtlMinutes])).rows[0];
  await this.audit.recordAuditIntent({action:'CALENDAR_AUDIENCE_PREVIEWED',entityType:'CALENDAR_AUDIENCE',entityId:row.id,actorId:userId,newValue:{type:selection.type,recipientCount:resolved.recipients.length,unclaimedPersonCount:resolved.unclaimedPersonIds.length}},tx);
  return {id:row.id,selection,recipients:resolved.recipients,unclaimedPersonIds:resolved.unclaimedPersonIds,context:await this.context(tx)};
 }
 async recordHistoryRead(userId:string,event:any,tx:any){
  await this.audit.recordAuditIntent({action:'CALENDAR_AUDIENCE_HISTORY_READ',entityType:'CALENDAR_EVENT',entityId:event.id,actorId:userId,newValue:{eventVersion:event.version}},tx);
 }
 async historyAccess(userId:string,basis:any,tx:any){
  await this.member(userId,tx);const selection=this.selection(basis.selection);
  if(selection.type==='DEFAULT'||selection.type==='BOTH_FAMILIES'){
   const anchorIds=[
    typeof basis.anchorPersonId==='string'?basis.anchorPersonId:null,
    selection.type==='BOTH_FAMILIES'?selection.partnerAPersonId??null:null,
    selection.type==='BOTH_FAMILIES'?selection.partnerBPersonId??null:null,
   ].filter((id):id is string=>Boolean(id));
   const nodes=(Array.isArray(basis.nodes)?basis.nodes:[]) as Array<{id:string;branch_id?:string}>;
   const branches=anchorIds.map(id=>nodes.find(p=>p.id===id)?.branch_id).filter((b):b is string=>Boolean(b));
   for(const b of branches){
    if(await this.hasScope(userId,b,tx))return;
   }
   await this.scope(userId,null,tx);return;
  }
  const branch=selection.type==='DESCENDANTS'?basis.nodes.find((p:any)=>p.id===selection.ancestorPersonId)?.branch_id:selection.branchId;
  await this.scope(userId,branch??null,tx);
 }
 async consume(confirmed:any,event:any,userId:string,tx:any){
  const consumed=await tx.query(`UPDATE calendar_audience_previews SET event_id=$2,event_version=$3,consumed_at=clock_timestamp(),send_context=$4
   WHERE id=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,[confirmed.id,event.id,event.version,JSON.stringify(confirmed.context)]);
  if(!consumed.rows.length)throw new ConflictException('Audience preview expired; preview again');
  await this.audit.recordAuditIntent({action:'CALENDAR_AUDIENCE_CONFIRMED',entityType:'CALENDAR_EVENT',entityId:event.id,actorId:userId,newValue:{eventVersion:event.version,previewId:confirmed.id,recipientCount:confirmed.recipients.length}},tx);
 }
}
