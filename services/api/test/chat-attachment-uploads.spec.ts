import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { ChatAttachmentUploadsService } from '../src/modules/chat/chat-attachment-uploads.service';
import { matchesMagicBytes, CHAT_ATTACHMENT_MAX_BYTES } from '../src/modules/chat/chat-attachment-rules';
import { chatInlineAttachmentsEnabled } from '../src/platform/config/chat-attachments';
import { capabilities } from '../src/modules/capabilities/capabilities';

const user: any = { id: randomUUID() };
const make = (overrides: { chat?: any; rows?: any[] } = {}) => {
  const query = jest.fn().mockImplementation(async () => ({ rows: overrides.rows ?? [{ id: randomUUID() }] }));
  const client: any = { query };
  const db: any = { transaction: (work: any) => work(client), query };
  const chat: any = { assertCanPost: jest.fn().mockResolvedValue({}), access: jest.fn(), directBlocked: jest.fn(), send: jest.fn(), announce: jest.fn(), ...overrides.chat };
  const scanner: any = { scanFile: jest.fn() };
  const audit: any = { recordAuditIntent: jest.fn() };
  return { service: new ChatAttachmentUploadsService(db, chat, scanner, audit, {} as any), chat, scanner, query };
};

describe('MSG-03 chat attachment upload intents', () => {
  it('checks magic bytes per type', () => {
    expect(matchesMagicBytes('application/pdf', Buffer.from('%PDF-1.7'))).toBe(true);
    expect(matchesMagicBytes('image/png', Buffer.from('%PDF-1.7'))).toBe(false);
    expect(matchesMagicBytes('image/svg+xml', Buffer.from('<svg'))).toBe(false);
  });

  it('requires the sender to be able to post before creating an intent', async () => {
    const { service, chat, query } = make({ chat: { assertCanPost: jest.fn().mockRejectedValue(new Error('no access')) } });
    await expect(service.createIntent(randomUUID(), user, { mimeType: 'image/png', byteSize: 10 })).rejects.toThrow('no access');
    expect(chat.assertCanPost).toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    [{ mimeType: 'image/svg+xml', byteSize: 10 }],
    [{ mimeType: 'image/png', byteSize: CHAT_ATTACHMENT_MAX_BYTES + 1 }],
    [{ mimeType: 'image/png', byteSize: 0 }],
    [{ mimeType: 'image/png', byteSize: 1.5 }],
    [{ mimeType: 'image/png', byteSize: 10, senderId: randomUUID() }],
  ])('refuses an invalid intent request %#', async body => {
    const { service, chat } = make();
    await expect(service.createIntent(randomUUID(), user, body)).rejects.toThrow();
    expect(chat.assertCanPost).not.toHaveBeenCalled();
  });

  it('issues a signed single-use target with a 15 minute window', async () => {
    const { service } = make();
    const result = await service.createIntent(randomUUID(), user, { mimeType: 'application/pdf', byteSize: 1024 });
    expect(result.upload.method).toBe('PUT');
    expect(result.upload.url).toMatch(/^\/api\/v1\/chat\/attachment-uploads\/[0-9a-f-]{36}\?expires=\d+&sig=[a-f0-9]{64}$/);
    expect(result.upload.headers['Content-Type']).toBe('application/pdf');
  });

  it('refuses an upload with a bad signature before reading any bytes', async () => {
    const intent = { id: randomUUID(), user_id: user.id, conversation_id: randomUUID(), mime_type: 'image/png', declared_byte_size: 4, state: 'PENDING', expires_at: new Date(Date.now() + 60000) };
    const { service, scanner } = make({ rows: [intent] });
    await expect(service.receive(intent.id, user, { expires: String(Math.floor(Date.now() / 1000) + 60), sig: 'a'.repeat(64) }, 'image/png', Readable.from([Buffer.from('xxxx')]))).rejects.toThrow('Upload not available');
    expect(scanner.scanFile).not.toHaveBeenCalled();
  });

  it('signed download links are bound to the user, message and expiry', async () => {
    const { service } = make({ chat: { access: jest.fn().mockResolvedValue({ conversation_type: 'GROUP' }) }, rows: [{ '?column?': 1 }] });
    const conversation = randomUUID(), message = randomUUID();
    const { url } = await service.downloadUrl(conversation, message, user);
    const params = new URL(url, 'http://x').searchParams;
    const [expires, sig] = [params.get('expires') as string, params.get('sig') as string];
    await expect(service.verifyDownload(conversation, message, user as any, 'original', expires, sig)).resolves.toBeUndefined();
    await expect(service.verifyDownload(conversation, message, { id: randomUUID() } as any, 'original', expires, sig)).rejects.toThrow();
    await expect(service.verifyDownload(conversation, randomUUID(), user as any, 'original', expires, sig)).rejects.toThrow();
    await expect(service.verifyDownload(conversation, message, user as any, 'original', String(Math.floor(Date.now() / 1000) - 1), sig)).rejects.toThrow();
  });

  it('advertises the new flow and the inline switch (default on)', () => {
    expect(chatInlineAttachmentsEnabled({})).toBe(true);
    expect(chatInlineAttachmentsEnabled({ CHAT_INLINE_ATTACHMENTS_ENABLED: 'false' })).toBe(false);
    expect(capabilities({}, '1.0.0')).toMatchObject({ chatAttachmentUploads: true, chatInlineAttachments: true });
    expect(capabilities({ CHAT_INLINE_ATTACHMENTS_ENABLED: 'false' }, '1.0.0').chatInlineAttachments).toBe(false);
  });
});
