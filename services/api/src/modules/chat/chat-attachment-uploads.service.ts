import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { Readable } from 'stream';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { ImageDerivativesService } from '../../media/image-derivatives.service';
import { ImageProcessorService } from '../../media/image-processor.service';
import { MediaStorageService } from '../../media/media-storage.service';
import { getMediaHmacSecret } from '../../common/utils/media-hmac.config';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { MalwareScannerService, ScanResultStatus } from '../profile/malware-scanner.service';
import { ChatService } from './chat.service';
import { CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MIME_TYPES, matchesMagicBytes } from './chat-attachment-rules';

const UPLOAD_TTL_SECONDS = 900;
const DOWNLOAD_TTL_SECONDS = 300;
const ATTACH_WINDOW_HOURS = 24;
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };

interface IntentRow { id: string; conversation_id: string; user_id: string; mime_type: string; declared_byte_size: number; state: string; asset_id: string | null; expires_at: Date; created_at: Date }

/**
 * MSG-03 / ADR-0011: chat attachments use a single-use signed upload intent. The bytes are
 * received as raw binary (not base64), size- and magic-byte-checked, scanned, and stored privately
 * by the same MediaStorageService / MalwareScannerService / image derivative worker as other media.
 * Only a CLEAN asset uploaded by the sender for that conversation can be attached to a message.
 */
@Injectable()
export class ChatAttachmentUploadsService {
  private readonly secret = getMediaHmacSecret();
  constructor(
    private readonly db: DatabaseService,
    private readonly chat: ChatService,
    private readonly scanner: MalwareScannerService,
    private readonly audit: AuditOutboxRepository,
    @Optional() private readonly storage: MediaStorageService = new MediaStorageService(),
    @Optional() private readonly images?: ImageDerivativesService,
    @Optional() private readonly processor: ImageProcessorService = new ImageProcessorService(),
  ) {}

  private sign(scope: string, parts: string[], expires: number): string {
    return createHmac('sha256', this.secret).update([scope, ...parts, expires].join(':')).digest('hex');
  }
  private verify(scope: string, parts: string[], expires: number, signature: unknown): boolean {
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) || !Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;
    return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(this.sign(scope, parts, expires), 'hex'));
  }

  /** Step 1: the sender asks to upload one file to a conversation they can post in. */
  async createIntent(conversationId: string, user: AuthenticatedUser, body: unknown) {
    const input = (body ?? {}) as Record<string, unknown>;
    allowedFields(input, ['mimeType', 'byteSize']);
    if (typeof input.mimeType !== 'string' || !(CHAT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(input.mimeType)) throw new BadRequestException('Choose PNG, JPEG, WebP or PDF');
    if (typeof input.byteSize !== 'number' || !Number.isInteger(input.byteSize) || input.byteSize < 1 || input.byteSize > CHAT_ATTACHMENT_MAX_BYTES) throw new BadRequestException('Attachments must be between 1 byte and 5 MiB');
    const mimeType = input.mimeType, byteSize = input.byteSize;
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_SECONDS * 1000);
    const intent = await this.db.transaction(async client => {
      await this.chat.assertCanPost(uuid(conversationId, 'conversation'), user, client);
      return (await client.query<{ id: string }>(`INSERT INTO chat_attachment_uploads(conversation_id,user_id,mime_type,declared_byte_size,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [conversationId, user.id, mimeType, byteSize, expiresAt])).rows[0];
    });
    const expires = Math.floor(expiresAt.getTime() / 1000);
    const signature = this.sign('chat-upload', [intent.id, user.id, mimeType, String(byteSize)], expires);
    return {
      intentId: intent.id, maxBytes: CHAT_ATTACHMENT_MAX_BYTES, expiresAt: expiresAt.toISOString(),
      upload: { method: 'PUT', url: `/api/v1/chat/attachment-uploads/${intent.id}?expires=${expires}&sig=${signature}`, headers: { 'Content-Type': mimeType } },
    };
  }

  private async readBody(stream: Readable, size: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let total = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk as Buffer); total += bytes.length;
      if (total > size) throw new BadRequestException('Attachment does not match the declared size');
      chunks.push(bytes);
    }
    if (total !== size) throw new BadRequestException('Attachment does not match the declared size');
    return Buffer.concat(chunks, total);
  }

  /** Step 2: single-use raw upload to the signed target. Quarantine, magic-byte and malware checks run here. */
  async receive(intentId: string, user: AuthenticatedUser, query: { expires?: string; sig?: string }, contentType: string | undefined, stream: Readable) {
    uuid(intentId, 'upload');
    const claimed = await this.db.transaction(async client => {
      const row = (await client.query<IntentRow>('SELECT * FROM chat_attachment_uploads WHERE id=$1 AND user_id=$2 FOR UPDATE', [intentId, user.id])).rows[0];
      if (!row || !this.verify('chat-upload', [row.id, user.id, row.mime_type, String(row.declared_byte_size)], Number(query.expires), query.sig) || row.expires_at.getTime() < Date.now()) throw new NotFoundException('Upload not available');
      if (row.state !== 'PENDING') throw new ConflictException('Upload target already used');
      await this.chat.assertCanPost(row.conversation_id, user, client);
      await client.query("UPDATE chat_attachment_uploads SET state='RECEIVING' WHERE id=$1", [intentId]);
      return row;
    });
    const reject = async (message: string, state = 'REJECTED'): Promise<never> => {
      await this.db.query('UPDATE chat_attachment_uploads SET state=$2 WHERE id=$1', [intentId, state]);
      throw new BadRequestException(message);
    };
    if ((contentType ?? '').split(';')[0].trim().toLowerCase() !== claimed.mime_type) return reject('Content type does not match the upload intent');
    let buffer: Buffer;
    try { buffer = await this.readBody(stream, claimed.declared_byte_size); }
    catch (error) { await this.db.query('UPDATE chat_attachment_uploads SET state=$2 WHERE id=$1', [intentId, 'REJECTED']); throw error; }
    if (!matchesMagicBytes(claimed.mime_type, buffer)) return reject('Attachment header does not match its declared format');
    const assetId = randomUUID(), fileName = `attachment_${assetId}.${EXTENSIONS[claimed.mime_type]}`;
    const scan = await this.scanner.scanFile(buffer, fileName);
    const status = scan.status === ScanResultStatus.CLEAN ? 'CLEAN' : scan.status === ScanResultStatus.INFECTED ? 'QUARANTINED' : 'SCANNER_FAILED';
    if (status === 'CLEAN' && claimed.mime_type.startsWith('image/')) {
      try { await this.processor.inspect(buffer, claimed.mime_type); } catch { return reject('Attachment is not a valid image'); }
    }
    const checksum = createHash('sha256').update(buffer).digest('hex');
    const storagePath = await this.storage.put('private-chat', fileName, buffer, claimed.mime_type, user.id);
    const candidate = { bucket: 'private-chat', file_name: fileName, storage_key: fileName, storage_path: storagePath };
    try {
      await this.db.transaction(async client => {
        await client.query(`INSERT INTO media_assets(id,uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,sha256_checksum,is_private,quarantine_status,retention_status,storage_path,scan_evidence)
          VALUES($1,$2,$3,'private-chat',$3,$4,$5,$6,TRUE,$7,'ACTIVE',$8,$9)`,
          [assetId, user.id, fileName, claimed.mime_type, buffer.length, checksum, status, storagePath, JSON.stringify(scan.evidence ?? {})]);
        await client.query("UPDATE chat_attachment_uploads SET state='UPLOADED',asset_id=$2 WHERE id=$1", [intentId, assetId]);
        await this.audit.recordAuditIntent({ action: 'CHAT_ATTACHMENT_UPLOADED', entityType: 'MEDIA_ASSET', entityId: assetId, actorId: user.id,
          newValue: { conversationId: claimed.conversation_id, mimeType: claimed.mime_type, byteSize: buffer.length, quarantineStatus: status } }, client);
      });
    } catch (error) {
      try { const stored = await this.db.query('SELECT id FROM media_assets WHERE id=$1', [assetId]); if (!stored.rows.length) await this.storage.remove(candidate).catch(() => undefined); } catch { /* best effort */ }
      throw error;
    }
    if (status === 'QUARANTINED') throw new BadRequestException('Attachment rejected by malware scanning');
    if (status !== 'CLEAN') throw new ServiceUnavailableException('Attachment scanner unavailable; nothing was attached');
    return { intentId, status: 'READY', byteSize: buffer.length, mimeType: claimed.mime_type };
  }

  /** Step 3: attach a clean, own, same-conversation upload to a new message. */
  async attach(conversationId: string, user: AuthenticatedUser, body: Record<string, unknown>) {
    allowedFields(body, ['content', 'clientMessageId', 'intentId']);
    const content = textField(body.content, 'Message', 4000), clientMessageId = uuid(body.clientMessageId, 'client message'), intentId = uuid(body.intentId, 'upload');
    let linked = false;
    const result = await this.db.transaction(async client => {
      await this.chat.assertCanPost(conversationId, user, client);
      const intent = (await client.query<IntentRow & { quarantine_status: string | null; retention_status: string | null; bucket: string | null }>(
        `SELECT u.*,a.quarantine_status,a.retention_status,a.bucket FROM chat_attachment_uploads u LEFT JOIN media_assets a ON a.id=u.asset_id
         WHERE u.id=$1 AND u.user_id=$2 AND u.conversation_id=$3 FOR UPDATE OF u`, [intentId, user.id, conversationId])).rows[0];
      if (!intent) throw new NotFoundException('Attachment not available');
      const prior = (await client.query<{ id: string; message_text: string; asset_id: string | null }>(
        `SELECT m.id,m.message_text,l.asset_id FROM chat_messages m LEFT JOIN chat_message_attachments l ON l.message_id=m.id
         WHERE m.conversation_id=$1 AND m.sender_id=$2 AND m.client_message_id=$3`, [conversationId, user.id, clientMessageId])).rows[0];
      if (prior) {
        if (prior.message_text !== content || prior.asset_id !== intent.asset_id) throw new ConflictException('An attachment retry must keep the original content and file');
        return { id: prior.id, alreadySent: true };
      }
      if (intent.state !== 'UPLOADED' || !intent.asset_id || intent.bucket !== 'private-chat' || intent.quarantine_status !== 'CLEAN' || intent.retention_status !== 'ACTIVE'
        || intent.created_at.getTime() + ATTACH_WINDOW_HOURS * 3600_000 < Date.now()) throw new ConflictException('Attachment is not ready to send');
      const message = await this.chat.send(conversationId, user, { content, clientMessageId }, client);
      await client.query('INSERT INTO chat_message_attachments(message_id,asset_id) VALUES($1,$2)', [message.id, intent.asset_id]);
      await client.query("UPDATE chat_attachment_uploads SET state='ATTACHED' WHERE id=$1", [intentId]);
      if (this.images && intent.mime_type.startsWith('image/')) await this.images.enqueue(client, intent.asset_id);
      linked = true;
      return message;
    });
    if (linked && !result.alreadySent && 'sequence' in result) await this.chat.announce(conversationId, 'message', result.sequence);
    return result;
  }

  /** Short-lived (5 min) signed read target for one visible message attachment. Never public. */
  async downloadUrl(conversationId: string, messageId: string, user: AuthenticatedUser, variant = 'original') {
    uuid(messageId, 'message');
    await this.assertVisible(conversationId, messageId, user);
    const expires = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL_SECONDS;
    const signature = this.sign('chat-download', [conversationId, messageId, user.id, variant], expires);
    const query = `variant=${encodeURIComponent(variant)}&expires=${expires}&sig=${signature}`;
    return { url: `/api/v1/chat/conversations/${conversationId}/messages/${messageId}/attachment-signed?${query}`, expiresAt: new Date(expires * 1000).toISOString() };
  }

  /** Verifies a signed read target. Access is re-evaluated at use, so removal or a block ends it at once. */
  async verifyDownload(conversationId: string, messageId: string, user: AuthenticatedUser, variant: string, expires: string | undefined, sig: string | undefined) {
    if (!this.verify('chat-download', [conversationId, messageId, user.id, variant], Number(expires), sig)) throw new ForbiddenException('Invalid or expired attachment link');
  }

  private async assertVisible(conversationId: string, messageId: string, user: AuthenticatedUser) {
    await this.db.transaction(async client => {
      const conv = await this.chat.access(conversationId, user, client);
      if (conv.conversation_type === 'DIRECT' && await this.chat.directBlocked(conversationId, user.id, client)) throw new NotFoundException('Attachment not available');
      const row = (await client.query(`SELECT 1 FROM chat_messages m JOIN chat_participants p ON p.conversation_id=m.conversation_id AND p.user_id=$3
        JOIN chat_message_attachments link ON link.message_id=m.id JOIN media_assets a ON a.id=link.asset_id
        WHERE m.conversation_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND m.sequence>p.history_from_sequence
        AND a.bucket='private-chat' AND a.quarantine_status='CLEAN' AND a.retention_status='ACTIVE'`, [conversationId, messageId, user.id])).rows[0];
      if (!row) throw new NotFoundException('Attachment not available');
    });
  }
}
