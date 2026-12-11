import { ChatAttachmentsService } from '../src/modules/chat/chat-attachments.service';
import { promises as files, mkdtempSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ChatService } from '../src/modules/chat/chat.service';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE, JWT_ALGORITHM } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('MSG-03 chat attachments through the upload-intent pipeline (real PostgreSQL)',()=>{
 let iso:DisposableDatabase,app:INestApplication,db:DatabaseService,chat:ChatService;
 let branch:string,otherBranch:string,author:any,reader:any,outsider:any,group:string,direct:string,message:any;
 const oldStorage=process.env.STORAGE_PATH;let storage:string;
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6SAAAAABJRU5ErkJggg==';
 const pngBytes=Buffer.from(png,'base64');
 const payload=(clientMessageId=randomUUID())=>({content:'Fictional attachment',clientMessageId,mimeType:'image/png',dataBase64:png});
 const auth=(u:any)=>`Bearer ${u.token}`;
 beforeAll(async()=>{
  storage=mkdtempSync(path.join(os.tmpdir(),'kashyap-chat-files-'));process.env.STORAGE_PATH=storage;
  iso=await createDisposableDatabase('chat_att_pipeline');await assertDatabaseIsolation(iso.client,iso.dbName);
  const module=await Test.createTestingModule({imports:[AppModule]}).compile();app=module.createNestApplication();await app.listen(0, '127.0.0.1');
  db=module.get(DatabaseService);chat=module.get(ChatService);await assertDatabaseIsolation(db,iso.dbName);
  branch=(await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('CHAT_A','परीक्षण अ','Fictional A') RETURNING id")).rows[0].id;
  otherBranch=(await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('CHAT_B','परीक्षण ब','Fictional B') RETURNING id")).rows[0].id;
  async function user(phone:string,role:Role,b:string){
   const u=await module.get(UserRepository).findOrCreateByPhone(phone);await module.get(UserRepository).assignRole(u.id,role,b);
   const person=(await db.query("INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed,claimed_user_id) VALUES('MALE','LIVING',3,$1,2040,true,$2) RETURNING id",[b,u.id])).rows[0];
   await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Participant','Fictional Participant',true)",[person.id]);
   await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1',[u.id,person.id]);
   const session=await module.get(SessionRepository).createSession({userId:u.id,refreshTokenHash:randomUUID(),devicePlatform:'WEB',ipAddress:'127.0.0.1',userAgent:'chat-test',expiresAt:new Date(Date.now()+3600000)});
   const token=module.get(JwtService).sign({sub:u.id,sid:session.id,phoneNumber:phone,tokenType:'access'},{secret:getJwtSecret(),issuer:JWT_ISSUER,audience:JWT_AUDIENCE,algorithm:JWT_ALGORITHM});
   return {id:u.id,personId:person.id,sessionId:session.id,token,roles:[role],branchIds:[b],roleAssignments:[{role,branchId:b}]};
  }
  author=await user('+9779847300001',Role.BRANCH_ADMIN,branch);reader=await user('+9779847300002',Role.VERIFIED_MEMBER,branch);outsider=await user('+9779847300003',Role.BRANCH_ADMIN,otherBranch);
  group=(await chat.create(author,{type:'GROUP',title:'Fictional receipt group',memberPersonIds:[reader.personId]})).id;
  direct=(await chat.create(author,{type:'DIRECT',personId:reader.personId})).id;
 });
 afterAll(async()=>{if(app)await app.close();if(iso)await iso.drop();if(storage)await files.rm(storage,{recursive:true,force:true});if(oldStorage===undefined)delete process.env.STORAGE_PATH;else process.env.STORAGE_PATH=oldStorage;});
 const http=()=>request(app.getHttpServer());
 const intent=(u:any,conv:string,mimeType='image/png',byteSize=pngBytes.length)=>http().post(`/chat/conversations/${conv}/attachment-intents`).set('Authorization',auth(u)).send({mimeType,byteSize});
 const put=(u:any,target:string,bytes:Buffer,type='image/png')=>http().put(target.replace('/api/v1','')).set('Authorization',auth(u)).set('Content-Type',type).send(bytes);
 const attach=(u:any,conv:string,intentId:string,clientMessageId=randomUUID())=>http().post(`/chat/conversations/${conv}/attachments`).set('Authorization',auth(u)).send({content:'Fictional attachment',clientMessageId,intentId});
 async function ready(u:any,conv:string,bytes=pngBytes,type='image/png'){
  const made=(await intent(u,conv,type,bytes.length).expect(201)).body;
  await put(u,made.upload.url,bytes,type).expect(200);return made.intentId as string;
 }
 it('requires participation and a valid type and size to create an intent',async()=>{
  await http().post(`/chat/conversations/${group}/attachment-intents`).send({mimeType:'image/png',byteSize:10}).expect(401);
  await intent(outsider,group).expect(404);
  await intent(author,group,'image/svg+xml').expect(400);
  await intent(author,group,'image/png',5*1024*1024+1).expect(400);
  await intent(author,group,'image/png',0).expect(400);
  const ok=await intent(author,group).expect(201);expect(ok.body.maxBytes).toBe(5*1024*1024);expect(ok.headers['cache-control']).toBe('private, no-store');
 });
 it('rejects bad magic bytes, wrong declared size or type, tampered signature, wrong user and reuse',async()=>{
  const made=(await intent(author,group).expect(201)).body;
  await put(reader,made.upload.url,pngBytes).expect(404);
  await put(author,made.upload.url.replace(/sig=[a-f0-9]/,'sig=0'),pngBytes).expect(404);
  await put(author,made.upload.url,pngBytes,'application/pdf').expect(400);
  const second=(await intent(author,group).expect(201)).body;
  await put(author,second.upload.url,Buffer.concat([pngBytes,Buffer.from('x')])).expect(400);
  const third=(await intent(author,group,'image/png',12).expect(201)).body;
  await put(author,third.upload.url,Buffer.from('%PDF-1.7 fake')).expect(400);
  const fourth=(await intent(author,group,'image/png',12).expect(201)).body;
  await put(author,fourth.upload.url,Buffer.from('not a png!!!')).expect(400);
  await attach(author,group,fourth.intentId).expect(409);
  const good=(await intent(author,group).expect(201)).body;
  await put(author,good.upload.url,pngBytes).expect(200);
  await put(author,good.upload.url,pngBytes).expect(409);
 });
 it('refuses to attach unscanned, infected, scanner-failed, foreign, cross-conversation or unknown uploads',async()=>{
  const pending=(await intent(author,group).expect(201)).body;await attach(author,group,pending.intentId).expect(409);
  const eicar=Buffer.from('%PDF-1.7 X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');
  const infected=(await intent(author,group,'application/pdf',eicar.length).expect(201)).body;
  await put(author,infected.upload.url,eicar,'application/pdf').expect(400);await attach(author,group,infected.intentId).expect(409);
  expect((await db.query("SELECT quarantine_status FROM media_assets a JOIN chat_attachment_uploads u ON u.asset_id=a.id WHERE u.id=$1",[infected.intentId])).rows[0].quarantine_status).toBe('QUARANTINED');
  process.env.SIMULATE_SCANNER_FAILURE='true';
  try{const failed=(await intent(author,group).expect(201)).body;await put(author,failed.upload.url,pngBytes).expect(503);await attach(author,group,failed.intentId).expect(409);}finally{delete process.env.SIMULATE_SCANNER_FAILURE;}
  const mine=await ready(author,group);
  await attach(reader,group,mine).expect(404);
  await attach(outsider,group,mine).expect(404);
  await attach(author,direct,mine).expect(404);
  await attach(author,group,randomUUID()).expect(404);
  await db.query("UPDATE media_assets SET quarantine_status='PENDING_SCAN' WHERE id=(SELECT asset_id FROM chat_attachment_uploads WHERE id=$1)",[mine]);
  await attach(author,group,mine).expect(409);
  await db.query("UPDATE media_assets SET quarantine_status='CLEAN' WHERE id=(SELECT asset_id FROM chat_attachment_uploads WHERE id=$1)",[mine]);
  const sent=await attach(author,group,mine).expect(201);message=sent.body;expect(message.id).toBeDefined();
  await attach(author,group,mine).expect(409);
  expect((await db.query('SELECT count(*)::int AS n FROM chat_message_attachments WHERE message_id=$1',[message.id])).rows[0].n).toBe(1);
 });
 it('replays an attach retry without a second message and keeps pipeline limits server-side',async()=>{
  const id=await ready(author,group),client=randomUUID();
  const first=await attach(author,group,id,client).expect(201);
  const replay=await attach(author,group,id,client).expect(201);expect(replay.body.id).toBe(first.body.id);
  const audit=(await db.query("SELECT new_value FROM audit_outbox WHERE action='CHAT_ATTACHMENT_UPLOADED' LIMIT 1")).rows[0];
  expect(JSON.stringify(audit)).not.toContain('Fictional Participant');
 });
 it('lets a current participant download through a short-lived signed URL, and nobody else',async()=>{
  const issued=await http().get(`/chat/conversations/${group}/messages/${message.id}/attachment-url`).set('Authorization',auth(reader)).expect(200);
  const ttl=new Date(issued.body.expiresAt).getTime()-Date.now();expect(ttl).toBeGreaterThan(0);expect(ttl).toBeLessThanOrEqual(300_000);
  const file=await http().get(issued.body.url.replace('/api/v1','')).set('Authorization',auth(reader)).expect(200);
  expect(file.body).toEqual(pngBytes);expect(file.headers['cache-control']).toBe('private, no-store');
  await http().get(issued.body.url.replace('/api/v1','')).expect(401);
  await http().get(issued.body.url.replace('/api/v1','')).set('Authorization',auth(author)).expect(403);
  await http().get(issued.body.url.replace('/api/v1','').replace(/sig=[a-f0-9]/,'sig=0')).set('Authorization',auth(reader)).expect(403);
  await http().get(`/chat/conversations/${group}/messages/${message.id}/attachment-url`).set('Authorization',auth(outsider)).expect(404);
  await http().get(`/chat/conversations/${group}/messages/${randomUUID()}/attachment-url`).set('Authorization',auth(reader)).expect(404);
  // a link issued before removal stops working at once
  const info=await chat.info(group,author);await chat.removeMember(group,reader.id,author,{version:info.version});
  await http().get(issued.body.url.replace('/api/v1','')).set('Authorization',auth(reader)).expect(404);
  await http().get(`/chat/conversations/${group}/messages/${message.id}/attachment-url`).set('Authorization',auth(reader)).expect(404);
  await intent(reader,group).expect(404);
 });
 it('blocks download and new intents between blocked direct participants',async()=>{
  const id=await ready(author,direct),sent=(await attach(author,direct,id).expect(201)).body;
  await http().get(`/chat/conversations/${direct}/messages/${sent.id}/attachment-url`).set('Authorization',auth(reader)).expect(200);
  await chat.block(direct,reader);
  for(const viewer of [reader,author]){
   await http().get(`/chat/conversations/${direct}/messages/${sent.id}/attachment-url`).set('Authorization',auth(viewer)).expect(404);
   await http().get(`/chat/conversations/${direct}/messages/${sent.id}/attachment`).set('Authorization',auth(viewer)).expect(404);
   await intent(viewer,direct).expect(403);
  }
 });
 it('keeps the legacy inline path for older builds while the switch is on and refuses it when off',async()=>{
  await http().post(`/chat/conversations/${group}/attachments`).set('Authorization',auth(author)).send(payload()).expect(201);
  process.env.CHAT_INLINE_ATTACHMENTS_ENABLED='false';
  try{
   const before=(await db.query('SELECT count(*)::int AS n FROM media_assets')).rows[0].n;
   await http().post(`/chat/conversations/${group}/attachments`).set('Authorization',auth(author)).send(payload()).expect(410);
   expect((await db.query('SELECT count(*)::int AS n FROM media_assets')).rows[0].n).toBe(before);
   const id=await ready(author,group);await attach(author,group,id).expect(201);
  }finally{delete process.env.CHAT_INLINE_ATTACHMENTS_ENABLED;}
 });
 it('advertises the upload flow in capabilities',async()=>{
  const caps=await http().get('/capabilities').set('Authorization',auth(author)).expect(200);
  expect(caps.body).toMatchObject({chatAttachmentUploads:true,chatInlineAttachments:true});
 });
});
