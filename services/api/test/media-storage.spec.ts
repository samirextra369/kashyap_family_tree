import { s3VersionParam, MediaStorageService } from '../src/media/media-storage.service';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';

describe('Private media storage boundaries', () => {
  const original = { ...process.env };
  let directory: string;
  const bytes = Buffer.from('Fictional private media');
  const file = () => `avatar_${randomUUID()}.png`;
  const record = (name: string, location: string) => ({bucket:'private-profiles',file_name:name,storage_key:name,storage_path:location,byte_size:bytes.length,sha256_checksum:createHash('sha256').update(bytes).digest('hex')});
  beforeEach(async () => { process.env.NODE_ENV='test';process.env.MEDIA_STORAGE_BACKEND='local';directory=await fs.mkdtemp(path.join(os.tmpdir(),'media-storage-test-'));process.env.STORAGE_PATH=directory; });
  afterEach(async () => { jest.restoreAllMocks();process.env={...original};await fs.rm(directory,{recursive:true,force:true}); });
  it('requires enabled bucket versioning when configured for isolated staging', async () => {
    process.env.MEDIA_REQUIRE_BUCKET_VERSIONING = 'true';
    try {
      expect(await new MediaStorageService().checkHealth()).toBe('down');
      process.env.MEDIA_STORAGE_BACKEND = 's3';
      process.env.MEDIA_S3_BUCKET = 'fictional-private';
      const send = jest.spyOn(S3Client.prototype, 'send') as jest.SpyInstance;
      send.mockResolvedValueOnce({Status: 'Enabled'}).mockResolvedValueOnce({Status: 'Suspended'})
        .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('permission denied'));
      const storage = new MediaStorageService();
      await expect(storage.checkHealth()).resolves.toBe('up');
      for (let i = 0; i < 3; i++) await expect(storage.checkHealth()).resolves.toBe('down');
      expect(send.mock.calls[0][0].constructor.name).toBe('GetBucketVersioningCommand');
      storage.onModuleDestroy();
    } finally {
      delete process.env.MEDIA_REQUIRE_BUCKET_VERSIONING;
    }
  });
  it('requires durable HTTPS storage in production and rejects unknown backends', () => {
    process.env.NODE_ENV='production';expect(()=>new MediaStorageService()).toThrow('require private S3');
    process.env.MEDIA_STORAGE_BACKEND='s3';delete process.env.MEDIA_S3_BUCKET;expect(()=>new MediaStorageService()).toThrow('MEDIA_S3_BUCKET');
    process.env.MEDIA_S3_BUCKET='fictional-private';process.env.MEDIA_S3_ENDPOINT='http://localhost:9000';expect(()=>new MediaStorageService()).toThrow('HTTPS');
    process.env.MEDIA_STORAGE_BACKEND='typo';expect(()=>new MediaStorageService()).toThrow('Unsupported');
  });
  it('accepts an S3 endpoint with a plain path (Supabase Storage) and rejects credentials, query, fragment or odd paths', () => {
    process.env.NODE_ENV='production';process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';
    for (const ok of ['https://s3.example.invalid','https://s3.example.invalid/','https://fictional.storage.supabase.co/storage/v1/s3']) {
      process.env.MEDIA_S3_ENDPOINT=ok;expect(()=>new MediaStorageService()).not.toThrow();
    }
    for (const bad of ['https://u:p@s3.example.invalid','https://s3.example.invalid/?x=1','https://s3.example.invalid/#f','https://s3.example.invalid/a//b','https://s3.example.invalid/a%20b']) {
      process.env.MEDIA_S3_ENDPOINT=bad;expect(()=>new MediaStorageService()).toThrow('Invalid MEDIA_S3_ENDPOINT');
    }
  });
  it('stores independent evidence only in private profiles and retains integrity/location checks', async () => {
    const store=new MediaStorageService(),name=`evidence_${randomUUID()}.png`;
    const location=await store.put('private-profiles',name,bytes,'image/png'),row=record(name,location);
    expect(await new MediaStorageService().read(row)).toEqual(bytes);
    for(const bucket of ['private-chat','private-community','private-derivatives','public'])
      expect(()=>store.location(bucket,name)).toThrow('Invalid media location');
    expect(()=>store.location('private-profiles','../'+name)).toThrow('Invalid media location');
    await expect(store.read({...row,storage_path:'/etc/passwd'})).rejects.toThrow('Invalid media location');
    await store.remove(row);
    await expect(store.read(row)).rejects.toThrow('Media bytes not found');
  });
  it('survives adapter recreation and refuses overwrite, tampered bytes and changed locations', async () => {
    const name=file(),store=new MediaStorageService(),location=await store.put('private-profiles',name,bytes,'image/png'),row=record(name,location);
    expect(await new MediaStorageService().read(row)).toEqual(bytes);
    await expect(store.put('private-profiles',name,Buffer.from('overwrite'),'image/png')).rejects.toThrow();expect(await store.read(row)).toEqual(bytes);
    await expect(store.read({...row,storage_path:'/etc/passwd'})).rejects.toThrow('Invalid media location');
    await fs.writeFile(location,Buffer.alloc(bytes.length));await expect(store.read(row)).rejects.toThrow('integrity');
    await store.remove(row);await store.remove(row);await expect(store.read(row)).rejects.toThrow('not found');
  });
  it('stores and inventories community media in a bounded separate directory',async()=>{
    const store=new MediaStorageService(),name=`community_${randomUUID()}.png`,location=await store.put('private-community',name,bytes,'image/png');
    const row={...record(name,location),bucket:'private-community'};
    expect(await store.read(row)).toEqual(bytes);
    const page=await store.inventoryPage({index:3});expect(page.objects.map(o=>o.location)).toEqual([location]);expect(page.next).toBeNull();
    expect((await store.inventoryPage()).objects.some(o=>o.location.endsWith('/community'))).toBe(false);
    await store.remove(row);await expect(store.read(row)).rejects.toThrow('not found');
  });
  it('rejects local symlinks on reads and deletion', async () => {
    const name=file(),store=new MediaStorageService(),location=store.location('private-profiles',name),target=path.join(directory,'unrelated.txt');await fs.writeFile(target,bytes);await fs.symlink(target,location);
    await expect(store.read(record(name,location))).rejects.toThrow();await expect(store.remove(record(name,location))).rejects.toThrow();expect(await fs.readFile(target)).toEqual(bytes);
    await expect(store.remove({...record(name,location),file_name:'../../unrelated.txt'})).rejects.toThrow();
  });
  it('uses only the configured S3 bucket, private generated keys and conditional writes', async () => {
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';process.env.MEDIA_S3_ENDPOINT='http://127.0.0.1:9000';
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance;send.mockResolvedValue({});
    const store=new MediaStorageService(),name=file(),location=await store.put('private-profiles',name,bytes,'image/png'),row=record(name,location);
    const put=send.mock.calls[0][0] as PutObjectCommand;expect(put).toBeInstanceOf(PutObjectCommand);expect(put.input).toMatchObject({Bucket:'fictional-private',Key:`private-profiles/${name}`,IfNoneMatch:'*'});expect(put.input.ACL).toBeUndefined();
    send.mockResolvedValue({Body:Readable.from([bytes]),ContentLength:bytes.length});expect(await store.read(row)).toEqual(bytes);expect(send.mock.calls[1][0]).toBeInstanceOf(GetObjectCommand);
    await expect(store.read({...row,storage_path:`s3://other/private-profiles/${name}`})).rejects.toThrow('Invalid media location');
    send.mockResolvedValue({});await store.remove(row);expect(send.mock.calls[2][0]).toBeInstanceOf(DeleteObjectCommand);
  });
  it('fails closed on S3 outage and bounds streamed reads even when the length header lies', async () => {
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance;send.mockRejectedValue(new Error('offline'));
    const store=new MediaStorageService(),name=file(),row=record(name,store.location('private-profiles',name));await expect(store.put('private-profiles',name,bytes,'image/png')).rejects.toThrow('write failed');await expect(store.read(row)).rejects.toThrow('read failed');await expect(store.remove(row)).rejects.toThrow('offline');
    send.mockResolvedValue({Body:Readable.from([bytes,bytes]),ContentLength:bytes.length});await expect(store.read(row)).rejects.toThrow('read failed');
  });
  it('inventories bounded local pages without following symlinks or exposing untrusted names as managed',async()=>{
    const store=new MediaStorageService(),names=Array.from({length:103},()=>file()).sort();
    await Promise.all(names.map(name=>store.put('private-profiles',name,bytes,'image/png')));
    const first=await store.inventoryPage();expect(first.objects).toHaveLength(100);expect(first.next.index).toBe(0);
    const second=await store.inventoryPage(first.next);expect(second.objects).toHaveLength(3);expect(second.next.index).toBe(1);
    expect(new Set([...first.objects,...second.objects].map(o=>o.location)).size).toBe(103);
    const target=path.join(directory,'outside.txt');await fs.writeFile(target,bytes);await fs.symlink(target,path.join(directory,'avatar_00000000-0000-4000-8000-000000000000.png'));
    const page=await store.inventoryPage();expect(page.objects.some(o=>!o.managed)).toBe(true);
    await expect(store.inventoryPage({index:-1})).rejects.toThrow('cursor');
  });
  it('uses version-aware S3 inventory and retains explicit continuation markers',async()=>{
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance,name=file();send.mockResolvedValue({Versions:[{Key:'private-profiles/'+name,VersionId:'v+1',LastModified:new Date()}],DeleteMarkers:[{Key:'private-profiles/'+name,VersionId:'marker',LastModified:new Date()}],IsTruncated:true,NextKeyMarker:'private-profiles/'+name,NextVersionIdMarker:'marker'});
    const page=await new MediaStorageService().inventoryPage();expect(page.objects[0].location).toContain('versionId=v%2B1');expect(page.objects[1].deleteMarker).toBe(true);expect(page.next.version).toBe('marker');expect(send.mock.calls[0][0].input).toMatchObject({Prefix:'private-profiles/',MaxKeys:100});
  });

  it('reserves durable provenance before bytes and retains an uncertain fenced write',async()=>{
    const order:string[]=[],query=jest.fn(async(sql:string)=>{order.push(sql.startsWith('INSERT')?'reserve':'finish');return {rows:sql.startsWith('INSERT')?[{id:'fictional-intent'}]:[]};});
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance;send.mockImplementation(async()=>{order.push('put');return {VersionId:'exact+version'};});
    const store=new MediaStorageService({getIsMemoryDb:()=>false,journalQuery:query} as any),name=file();
    await expect(store.put('private-profiles',name,bytes,'image/png')).rejects.toThrow('write failed');expect(order).toEqual(['reserve','put','finish']);expect(query.mock.calls[1][0]).toContain("state='WRITING'");
    expect((query.mock.calls as any)[1][1][1]).toContain('versionId=exact%2Bversion');expect(send).toHaveBeenCalledTimes(1);
  });
  it('writes no physical object when the durable reservation is unavailable',async()=>{
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance;send.mockResolvedValue({});
    const store=new MediaStorageService({getIsMemoryDb:()=>false,journalQuery:jest.fn().mockRejectedValue(new Error('unavailable'))} as any);
    await expect(store.put('private-profiles',file(),bytes,'image/png')).rejects.toThrow('reservation');expect(send).not.toHaveBeenCalled();
  });

  it('reads a precisely mapped Windows legacy path without changing or deleting its source',async()=>{
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';process.env.MEDIA_LEGACY_STORAGE_PATH=directory;
    process.env.MEDIA_LEGACY_LOCATION_PREFIX='D:\\Jyphra\\kashyap_family_tree\\storage\\uploads';const name=file();await fs.writeFile(path.join(directory,name),bytes);
    const store=new MediaStorageService(),row=record(name,path.win32.join(process.env.MEDIA_LEGACY_LOCATION_PREFIX,name));expect(store.isLegacyLocation(row)).toBe(true);expect(await store.read(row)).toEqual(bytes);
    await expect(store.remove(row)).rejects.toThrow('Legacy source files are retained');expect(await fs.readFile(path.join(directory,name))).toEqual(bytes);
    expect(store.isLegacyLocation({...row,storage_path:row.storage_path+'x'})).toBe(false);await expect(store.read({...row,storage_path:'/etc/passwd'})).rejects.toThrow('Invalid media location');
  });
  it('requires explicit legacy configuration and rejects source symlinks and altered bytes',async()=>{
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';const name=file(),row=record(name,path.join(directory,name));
    const disabled=new MediaStorageService();expect(disabled.canMigrateLegacy()).toBe(false);await expect(disabled.read(row)).rejects.toThrow('Invalid media location');
    process.env.MEDIA_LEGACY_STORAGE_PATH=directory;const store=new MediaStorageService();expect(store.inventoryScope()).not.toBe(disabled.inventoryScope());
    const external=path.join(directory,'outside.txt');await fs.writeFile(external,bytes);await fs.symlink(external,row.storage_path);await expect(store.read(row)).rejects.toThrow();await fs.unlink(row.storage_path);await fs.writeFile(row.storage_path,Buffer.alloc(bytes.length));await expect(store.read(row)).rejects.toThrow('integrity');
  });
  it('rejects unbounded or relative source roots and a prefix without its source mount',()=>{
    process.env.MEDIA_LEGACY_STORAGE_PATH='/';expect(()=>new MediaStorageService()).toThrow('bounded');process.env.MEDIA_LEGACY_STORAGE_PATH='relative';expect(()=>new MediaStorageService()).toThrow('absolute');delete process.env.MEDIA_LEGACY_STORAGE_PATH;process.env.MEDIA_LEGACY_LOCATION_PREFIX='/old/uploads';expect(()=>new MediaStorageService()).toThrow('mounted source root');
  });

  it('fails readiness when the configured legacy mount is unavailable',async()=>{
    process.env.MEDIA_STORAGE_BACKEND='s3';process.env.MEDIA_S3_BUCKET='fictional-private';process.env.MEDIA_LEGACY_STORAGE_PATH=path.join(directory,'mount');
    const send=jest.spyOn(S3Client.prototype,'send') as jest.SpyInstance;send.mockResolvedValue({});const store=new MediaStorageService();expect(await store.checkHealth()).toBe('down');expect(send).not.toHaveBeenCalled();await fs.mkdir(process.env.MEDIA_LEGACY_STORAGE_PATH);expect(await store.checkHealth()).toBe('up');
  });

});

describe('s3VersionParam', () => {
  it('omits VersionId for unversioned objects and keeps real versions', () => {
    expect(s3VersionParam('s3://b/private-chat/attachment_x.png?versionId=null')).toEqual({});
    expect(s3VersionParam('s3://b/private-chat/attachment_x.png?versionId=3HL4kqtJ%2Blcp')).toEqual({ VersionId: '3HL4kqtJ+lcp' });
  });
});
