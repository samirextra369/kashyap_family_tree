import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ChatService } from '../src/modules/chat/chat.service';
import { ChatEventsSubscriber } from '../src/modules/chat/chat-events-subscriber';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE, JWT_ALGORITHM } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

/** E0-5: two API instances share one database and one Redis; sockets are pushed across instances. */
describe('Chat push across two API instances (real PostgreSQL + Redis pub/sub)',()=>{
 let iso:DisposableDatabase,appA:INestApplication,appB:INestApplication,db:DatabaseService,chatA:ChatService,chatB:ChatService;
 let author:any,reader:any,third:any,group:string;
 const version=1;
 const auth=(u:any)=>`Bearer ${u.token}`;
 const urlOf=(app:INestApplication)=>`ws://127.0.0.1:${(app.getHttpServer().address() as any).port}/chat/socket`;
 function socket(app:INestApplication,token:string){
  const ws=new WebSocket(urlOf(app),{origin:'http://127.0.0.1:3002'}),queue:any[]=[];let closeCode:number|undefined;
  ws.on('message',data=>queue.push(JSON.parse(data.toString())));ws.on('close',code=>{closeCode=code;});
  const opened=new Promise<void>((resolve,reject)=>{ws.once('open',()=>{ws.send(JSON.stringify({type:'auth',token}));resolve();});ws.once('error',reject);});
  async function frame(type:string,predicate=(_f:any)=>true,timeout=8000){
   const deadline=Date.now()+timeout;
   while(Date.now()<deadline){const index=queue.findIndex(f=>f.type===type&&predicate(f));if(index>=0)return queue.splice(index,1)[0];await new Promise(r=>setTimeout(r,10));}
   throw new Error(`Expected socket ${type}`);
  }
  const closed=()=>new Promise<number>(resolve=>{if(closeCode!==undefined)resolve(closeCode);else ws.once('close',resolve);});
  const send=(v:unknown)=>ws.send(JSON.stringify(v));
  async function join(conversation:string){await opened;await frame('authenticated');send({type:'subscribe',conversationId:conversation});await frame('snapshot');}
  return {ws,queue,frame,closed,send,join};
 }
 beforeAll(async()=>{
  iso=await createDisposableDatabase('chat_push');await assertDatabaseIsolation(iso.client,iso.dbName);
  const mA=await Test.createTestingModule({imports:[AppModule]}).compile();appA=mA.createNestApplication();await appA.listen(0,'127.0.0.1');
  const mB=await Test.createTestingModule({imports:[AppModule]}).compile();appB=mB.createNestApplication();await appB.listen(0,'127.0.0.1');
  db=mA.get(DatabaseService);chatA=mA.get(ChatService);chatB=mB.get(ChatService);await assertDatabaseIsolation(db,iso.dbName);
  const branch=(await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('PUSH_A','परीक्षण','Fictional Push') RETURNING id")).rows[0].id;
  async function user(phone:string,role:Role){
   const u=await mA.get(UserRepository).findOrCreateByPhone(phone);await mA.get(UserRepository).assignRole(u.id,role,branch);
   const person=(await db.query("INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed,claimed_user_id) VALUES('MALE','LIVING',3,$1,2040,true,$2) RETURNING id",[branch,u.id])).rows[0];
   await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Participant','Fictional Participant',true)",[person.id]);
   await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1',[u.id,person.id]);
   const session=await mA.get(SessionRepository).createSession({userId:u.id,refreshTokenHash:randomUUID(),devicePlatform:'WEB',ipAddress:'127.0.0.1',userAgent:'chat-push',expiresAt:new Date(Date.now()+3600000)});
   const token=mA.get(JwtService).sign({sub:u.id,sid:session.id,phoneNumber:phone,tokenType:'access'},{secret:getJwtSecret(),issuer:JWT_ISSUER,audience:JWT_AUDIENCE,algorithm:JWT_ALGORITHM});
   return {id:u.id,personId:person.id,token,roles:[role],branchIds:[branch],roleAssignments:[{role,branchId:branch}]};
  }
  author=await user('+9779847310001',Role.BRANCH_ADMIN);reader=await user('+9779847310002',Role.VERIFIED_MEMBER);third=await user('+9779847310003',Role.VERIFIED_MEMBER);
  group=(await chatA.create(author,{type:'GROUP',title:'Fictional push group',memberPersonIds:[reader.personId,third.personId]})).id;
  mA.get(ChatEventsSubscriber).start();mB.get(ChatEventsSubscriber).start(); // idempotent: the gateway already started them
  // Both instances must have a live subscription before any signal is expected.
  const deadline=Date.now()+15000;
  while((mA.get(ChatEventsSubscriber).isDegraded()||mB.get(ChatEventsSubscriber).isDegraded())&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
  expect(mA.get(ChatEventsSubscriber).isDegraded()).toBe(false);expect(mB.get(ChatEventsSubscriber).isDegraded()).toBe(false);
 },60000);
 afterAll(async()=>{if(appA)await appA.close();if(appB)await appB.close();if(iso)await iso.drop();});

 it('delivers a message sent on instance B to a socket on instance A within 2 s',async()=>{
  const a=socket(appA,reader.token);await a.join(group);
  const latencies:number[]=[];
  try{
   for(let i=0;i<5;i++){
    const clientMessageId=randomUUID(),started=Date.now();
    const res=await request(appB.getHttpServer()).post(`/chat/conversations/${group}/messages`).set('Authorization',auth(author)).send({content:`Fictional push message ${i}`,clientMessageId}).expect(201);
    await a.frame('snapshot',f=>f.messages.some((m:any)=>m.id===res.body.id),2000);
    latencies.push(Date.now()-started);
   }
  }finally{a.ws.terminate();}
  console.log(`CHAT_PUSH_LATENCY_MS send(HTTP on B, incl. request)->snapshot(socket on A): ${latencies.join(', ')}`);
  expect(Math.max(...latencies)).toBeLessThan(2000);
 },30000);

 it('costs no snapshot queries for idle sockets (3 sockets, 10 s, 60 s resync)',async()=>{
  const sockets=[socket(appA,author.token),socket(appA,reader.token),socket(appA,third.token)];
  try{
   for(const s of sockets)await s.join(group);
   const spy=jest.spyOn(chatA,'messages');
   await new Promise(r=>setTimeout(r,10000));
   const calls=spy.mock.calls.length;spy.mockRestore();
   console.log(`CHAT_PUSH_IDLE chat.messages calls over 10 s with 3 idle sockets: ${calls}`);
   expect(calls).toBe(0);
  }finally{sockets.forEach(s=>s.ws.terminate());}
 },30000);

 it('shows typing from instance B in the next snapshot on instance A',async()=>{
  const a=socket(appA,reader.token),b=socket(appB,author.token);
  try{
   await a.join(group);await b.join(group);
   b.send({type:'typing'});
   await a.frame('snapshot',f=>f.typingUserIds.includes(author.id),2000);
  }finally{a.ws.terminate();b.ws.terminate();}
 },20000);

 it('updates the sender socket on A when the reader marks read on B',async()=>{
  const a=socket(appA,author.token);
  try{
   await a.join(group);
   const sent=await chatA.send(group,author,{content:'Fictional receipt message',clientMessageId:randomUUID()});
   await a.frame('snapshot',f=>f.messages.some((m:any)=>m.id===sent.id),2000);
   await request(appB.getHttpServer()).post(`/chat/conversations/${group}/read`).set('Authorization',auth(reader)).send({sequence:sent.sequence}).expect(201);
   await a.frame('snapshot',f=>f.messages.some((m:any)=>m.id===sent.id&&m.readByUserIds.includes(reader.id)),2000);
  }finally{a.ws.terminate();}
 },20000);

 it('closes the socket on A with 4403 within 2 s when instance B removes the member',async()=>{
  const a=socket(appA,third.token);
  try{
   await a.join(group);
   const closed=a.closed();const started=Date.now();
   await request(appB.getHttpServer()).delete(`/chat/conversations/${group}/members/${third.id}`).set('Authorization',auth(author)).send({version}).expect(200);
   expect(await closed).toBe(4403);
   expect(Date.now()-started).toBeLessThan(2000);
  }finally{a.ws.terminate();}
 },20000);
});
