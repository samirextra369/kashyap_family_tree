import { ImageDerivativesService } from '../../media/image-derivatives.service';
import { ImageProcessorService } from '../../media/image-processor.service';
import { chatInlineAttachmentsEnabled } from '../../platform/config/chat-attachments';
import { ChatAttachmentUploadsService } from './chat-attachment-uploads.service';
import { GoneException, Optional, Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { MediaStorageService } from '../../media/media-storage.service';
import { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';
import { ChatService } from './chat.service';
import { MalwareScannerService, ScanResultStatus } from '../profile/malware-scanner.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { canModerate, member } from '../auth/membership.policy';

import { CHAT_ATTACHMENT_MAX_BYTES, matchesMagicBytes } from './chat-attachment-rules';
const MAX_BYTES=CHAT_ATTACHMENT_MAX_BYTES;
export function decodeChatAttachment(body:any){
 allowedFields(body,['content','clientMessageId','mimeType','dataBase64']);
 const content=textField(body.content,'Message',4000),clientMessageId=uuid(body.clientMessageId,'client message');
 if(!['image/png','image/jpeg','image/webp','application/pdf'].includes(body.mimeType))throw new BadRequestException('Choose PNG, JPEG, WebP or PDF');
 if(typeof body.dataBase64!=='string'||body.dataBase64.length>Math.ceil(MAX_BYTES/3)*4||!body.dataBase64.length||body.dataBase64.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(body.dataBase64))throw new BadRequestException('Invalid or oversized attachment data');
 const buffer=Buffer.from(body.dataBase64,'base64');
 if(!buffer.length||buffer.length>MAX_BYTES||buffer.toString('base64')!==body.dataBase64)throw new BadRequestException('Invalid or oversized attachment data');
 if(!matchesMagicBytes(body.mimeType,buffer))throw new BadRequestException('Attachment header does not match its declared format');
 return {content,clientMessageId,buffer,mimeType:body.mimeType as string,checksum:createHash('sha256').update(buffer).digest('hex')};
}

@Injectable()
export class ChatAttachmentsService {
 constructor(private readonly db:DatabaseService,private readonly chat:ChatService,private readonly scanner:MalwareScannerService,@Optional() private readonly storage:MediaStorageService=new MediaStorageService(),@Optional() private readonly images?:ImageDerivativesService,@Optional() private readonly processor:ImageProcessorService=new ImageProcessorService(),@Optional() private readonly uploads?:ChatAttachmentUploadsService){}
 private async retry(id:string,user:AuthenticatedUser,input:ReturnType<typeof decodeChatAttachment>,client:PoolClient){
  const row=(await client.query(`SELECT m.id,m.message_text,a.sha256_checksum,a.mime_type FROM chat_messages m
   LEFT JOIN chat_message_attachments link ON link.message_id=m.id LEFT JOIN media_assets a ON a.id=link.asset_id
   WHERE m.conversation_id=$1 AND m.sender_id=$2 AND m.client_message_id=$3`,[id,user.id,input.clientMessageId])).rows[0];
  if(!row)return null;
  if(row.message_text!==input.content||row.sha256_checksum!==input.checksum||row.mime_type!==input.mimeType)throw new ConflictException('An attachment retry must keep the original content and file');
  await this.chat.send(id,user,{content:input.content,clientMessageId:input.clientMessageId},client);
  return {id:row.id,alreadySent:true};
 }
 async send(id:string,user:AuthenticatedUser,body:any){
  // MSG-03: a body naming an upload intent uses the quarantine pipeline; anything else is the legacy inline path.
  if(body&&typeof body==='object'&&body.intentId!==undefined){
   if(!this.uploads)throw new ServiceUnavailableException('Attachment uploads unavailable');
   return this.uploads.attach(id,user,body);
  }
  if(!chatInlineAttachmentsEnabled())throw new GoneException('Inline attachments are no longer accepted; update the app to attach files');
  const input=decodeChatAttachment(body);
  const previous=await this.db.transaction(async client=>{await this.chat.access(id,user,client);return this.retry(id,user,input,client);});
  if(previous)return previous;
  const ext:{[key:string]:string}={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','application/pdf':'pdf'};
  const assetId=randomUUID(),fileName=`attachment_${assetId}.${ext[input.mimeType]}`;
  const scan=await this.scanner.scanFile(input.buffer,fileName);
  if(scan.status===ScanResultStatus.INFECTED)throw new BadRequestException('Attachment rejected by malware scanning');
  if(scan.status!==ScanResultStatus.CLEAN)throw new ServiceUnavailableException('Attachment scanner unavailable; nothing was sent');
  if(input.mimeType.startsWith('image/'))await this.processor.inspect(input.buffer,input.mimeType);
  const filePath=await this.storage.put('private-chat',fileName,input.buffer,input.mimeType,user.id);
  const candidate={bucket:'private-chat',file_name:fileName,storage_key:fileName,storage_path:filePath};
  let linked=false;
  try{
   const result=await this.db.transaction(async client=>{
    await this.chat.access(id,user,client);
    const replay=await this.retry(id,user,input,client);if(replay)return replay;
    const message=await this.chat.send(id,user,{content:input.content,clientMessageId:input.clientMessageId},client);
    await client.query(`INSERT INTO media_assets(id,uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,sha256_checksum,is_private,quarantine_status,retention_status,storage_path,scan_evidence)
     VALUES($1,$2,$3,'private-chat',$3,$4,$5,$6,TRUE,'CLEAN','ACTIVE',$7,$8)`,[assetId,user.id,fileName,input.mimeType,input.buffer.length,input.checksum,filePath,JSON.stringify(scan.evidence)]);
    await client.query('INSERT INTO chat_message_attachments(message_id,asset_id) VALUES($1,$2)',[message.id,assetId]);
    if(this.images&&input.mimeType.startsWith('image/'))await this.images.enqueue(client,assetId);
    linked=true;return message;
   });
   if(!linked)await this.storage.remove(candidate).catch(()=>{});
   if(linked&&!result.alreadySent)await this.chat.announce(id,'message',result.sequence);
   return result;
  }catch(error){
   // A lost COMMIT acknowledgement is uncertain. Remove bytes only after a
   // separate read proves no asset was committed; otherwise retain for recovery.
   try{const stored=await this.db.query('SELECT id FROM media_assets WHERE id=$1',[assetId]);if(!stored.rows.length)await this.storage.remove(candidate).catch(()=>{});}catch{/* best effort */}
   throw error;
  }
 }
 async retryImage(id:string,messageId:string,user:AuthenticatedUser){
  uuid(messageId,'message');
  const source=await this.db.transaction(async client=>{
   await this.chat.access(id,user,client);
   const row=(await client.query(`SELECT a.* FROM chat_messages m JOIN chat_message_attachments l ON l.message_id=m.id JOIN media_assets a ON a.id=l.asset_id
    WHERE m.conversation_id=$1 AND m.id=$2 AND m.sender_id=$3 AND m.deleted_at IS NULL AND a.quarantine_status='CLEAN' AND a.retention_status='ACTIVE'`,[id,messageId,user.id])).rows[0];
   if(!row)throw new NotFoundException('Image not available');return row;
  });
  if(!this.images)throw new ServiceUnavailableException('Image processing unavailable');return this.images.retry(source.id);
 }
 async download(id:string,messageId:string,user:AuthenticatedUser,variant='original'){
  uuid(messageId,'message');
  return this.db.transaction(async client=>{
   const conv=await this.chat.access(id,user,client);
   if(conv.conversation_type==='DIRECT'&&await this.chat.directBlocked(id,user.id,client))throw new NotFoundException('Attachment not available');
   const row=(await client.query(`SELECT a.* FROM chat_messages m JOIN chat_participants p ON p.conversation_id=m.conversation_id AND p.user_id=$3
    JOIN chat_message_attachments link ON link.message_id=m.id JOIN media_assets a ON a.id=link.asset_id
    WHERE m.conversation_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND m.sequence>p.history_from_sequence
    AND a.bucket='private-chat' AND a.quarantine_status='CLEAN' AND a.retention_status='ACTIVE'`,[id,messageId,user.id])).rows[0];
   if(!row)throw new NotFoundException('Attachment not available');
   return this.readFile(row,variant);
  });
 }
 async downloadReported(reportId:string,user:AuthenticatedUser,variant='original'){
  member(user);uuid(reportId,'report');if(!canModerate(user))throw new ForbiddenException('Central moderation authority required');
  return this.db.transaction(async client=>{
   const row=(await client.query(`SELECT a.* FROM chat_message_reports r JOIN chat_messages m ON m.id=r.message_id
    JOIN chat_message_attachments link ON link.message_id=m.id JOIN media_assets a ON a.id=link.asset_id
    WHERE r.id=$1 AND m.deleted_at IS NULL AND a.bucket='private-chat' AND a.retention_status='ACTIVE' AND a.quarantine_status='CLEAN'
    FOR SHARE OF m,a`,[reportId])).rows[0];
   if(!row)throw new NotFoundException('Reported attachment not available');
   return this.readFile(row,variant);
  });
 }
 private async readFile(row:any,variant='original'){
  if(variant!=='original'){if(!this.images)throw new ServiceUnavailableException('Image processing unavailable');return this.images.read(row,variant); }
  const buffer=await this.storage.read(row,MAX_BYTES);
  return {buffer,mimeType:row.mime_type,fileName:row.file_name};
 }

}
