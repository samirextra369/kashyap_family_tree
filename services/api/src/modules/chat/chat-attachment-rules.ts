export const CHAT_ATTACHMENT_MAX_BYTES=5*1024*1024;
export const CHAT_ATTACHMENT_MIME_TYPES=['image/png','image/jpeg','image/webp','application/pdf'] as const;
/** Magic-byte check shared by the inline path and the upload-intent path (MSG-03). */
export function matchesMagicBytes(mimeType:string,buffer:Buffer):boolean{
 switch(mimeType){
  case 'image/png':return buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  case 'image/jpeg':return buffer[0]===255&&buffer[1]===216&&buffer[2]===255;
  case 'image/webp':return buffer.toString('ascii',0,4)==='RIFF'&&buffer.toString('ascii',8,12)==='WEBP';
  case 'application/pdf':return buffer.toString('ascii',0,5)==='%PDF-';
  default:return false;
 }
}
