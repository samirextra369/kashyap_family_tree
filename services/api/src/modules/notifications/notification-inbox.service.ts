import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { AnalyticsEventName } from '@kashyap/contracts';
import { AnalyticsService, classifyPushKind, lagBucket } from '../analytics';
import { DatabaseService } from '../../database/database.service';
import { broadcastEligibility } from './broadcast-eligibility';
import { calendarNoticeEligibility, syncLateClaimerCalendarInbox } from '../calendar/calendar-eligibility';
import { BIRTHDAY_ACTION, BIRTHDAY_MESSAGE, birthdayNoticePersonId, birthdayNoticeStillValid, validateViewerTimeZone } from '../calendar';
import { claimDisputeNotice, notificationCategoryEnabled } from './notification-policy';

import { communityNoticeEligibility } from '../community/community-notice-eligibility';
import { eligibleDirectConversationIds } from '../chat/direct-chat-safety';

type Category = 'WORKFLOW' | 'CHAT' | 'EVENT' | 'BROADCAST' | 'BIRTHDAY';
type Preference = 'inAppEnabled' | 'workflowEnabled' | 'chatEnabled' | 'familyEventsEnabled';
const destinations: Record<Category, string> = { WORKFLOW: '/claims', CHAT: '/chat', EVENT: '/calendar', BROADCAST: '/broadcasts', BIRTHDAY: '/calendar' };

function linkRequestInboxMessage(action: string): string {
  switch (action) {
    case 'LINK_REQUEST_PROPOSED':
      return 'एक नातेदारले तपाईंसँग वंशवृक्षमा जोडिन अनुरोध पठाएका छन्। (A relative asked to link with you)';
    case 'LINK_REQUEST_ACCEPTED':
      return 'तपाईंको पारिवारिक सम्बन्ध अनुरोधमा स्वीकृति प्राप्त भएको छ। (A family link request was accepted by the other party)';
    case 'LINK_REQUEST_COMMITTED':
      return 'पारिवारिक सम्बन्ध अनुरोध पूरा भएको छ। (A family link request was completed)';
    case 'LINK_REQUEST_NEEDS_REVIEW':
      return 'पारिवारिक सम्बन्ध अनुरोध प्रमाणिकरण समीक्षाको लागि पठाइएको छ। (A family link request was sent for verifier review)';
    case 'LINK_REQUEST_DECLINED':
      return 'पारिवारिक सम्बन्ध अनुरोध अस्वीकार गरिएको छ। (A family link request was declined)';
    case 'LINK_REQUEST_WITHDRAWN':
      return 'पारिवारिक सम्बन्ध अनुरोध फिर्ता लिइएको छ। (A family link request was withdrawn)';
    case 'LINK_REQUEST_EXPIRED':
      return '१४ दिन पूरा भएकाले पारिवारिक सम्बन्ध अनुरोधको म्याद सकिएको छ। (A family link request expired after 14 days)';
    case 'LINK_REQUEST_REVERTED':
      return 'पारिवारिक सम्बन्ध समीक्षामा फिर्ता गरिएको छ। (A family link was reverted after review)';
    default:
      return 'पारिवारिक सम्बन्ध अनुरोधमा अपडेट छ। (A family link request has an update)';
  }
}

export type ReceiptAppState='foreground'|'background'|'opened';

@Injectable()
export class NotificationInboxService {
  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {}

  private classify(action: string, newValue?: Record<string, unknown> | null): { category: Category; destination: string; message: string } | null {
    if (action === 'NOTIFICATION_BROADCAST_CREATED') return {
      category: 'BROADCAST', destination: destinations.BROADCAST,
      message: 'प्रशासनिक सूचना उपलब्ध छ। (An official notice is available)',
    };
    if (action === 'COMMUNITY_POST_MODERATED') return {category:'WORKFLOW',destination:'/community',message:'समुदाय पोस्टको समीक्षा अपडेट उपलब्ध छ। (A community post review update is available)'};
    if (action === BIRTHDAY_ACTION) return { category: 'BIRTHDAY', destination: destinations.BIRTHDAY, message: BIRTHDAY_MESSAGE };
    if (action === 'CHAT_MESSAGE_CREATED') return {
      category: 'CHAT', destination: destinations.CHAT,
      message: 'नयाँ निजी सन्देश आएको छ। (You have a new private message)',
    };
    if (['CALENDAR_EVENT_CREATED','CALENDAR_EVENT_UPDATED','CALENDAR_EVENT_CANCELLED','CALENDAR_EVENT_REMINDER_DUE','CALENDAR_EVENT_RSVP_CHANGED','CALENDAR_EVENT_DAY_REMINDER'].includes(action)) return {
      category: 'EVENT', destination: destinations.EVENT,
      message: action === 'CALENDAR_EVENT_CANCELLED' ? 'कार्यक्रम रद्द भएको छ। (An event was cancelled)'
        : action === 'CALENDAR_EVENT_DAY_REMINDER' && newValue?.reminderKind === 'EVENING_BEFORE'
          ? 'भोलि बिहान पारिवारिक कार्यक्रम छ। (Tomorrow morning: family ceremony)'
        : ['CALENDAR_EVENT_REMINDER_DUE','CALENDAR_EVENT_DAY_REMINDER'].includes(action) ? 'कार्यक्रमको सम्झना उपलब्ध छ। (An event reminder is available)'
        : action === 'CALENDAR_EVENT_RSVP_CHANGED' ? 'कार्यक्रमको उपस्थितिसम्बन्धी जवाफ अपडेट भएको छ। (An event attendance response was updated)'
        : 'कार्यक्रम अपडेट उपलब्ध छ। (An event update is available)',
    };
    if (action.startsWith('CLAIM_') || claimDisputeNotice(action)) return {
      category: 'WORKFLOW', destination: '/claims',
      message: 'दाबी सम्बन्धी अपडेट छ। (A claim has an update)',
    };
    if (action.startsWith('CHANGE_REQUEST_')) return {
      category: 'WORKFLOW', destination: '/change-requests',
      message: 'संशोधन अनुरोध अपडेट छ। (A change request has an update)',
    };
    if (action.startsWith('LINK_REQUEST_')) return {
      category: 'WORKFLOW', destination: '/link-requests',
      message: linkRequestInboxMessage(action),
    };
    return null; // Audit-only events must never create member notifications.
  }

  async record(outbox: {id: string; action: string; entity_id?: string; new_value?: Record<string, unknown> | null}, recipientId: string, prefs: any): Promise<void> {
    const kind = this.classify(outbox.action, outbox.new_value);
    if (!kind || prefs.in_app_enabled === false || !notificationCategoryEnabled(outbox.action, prefs)) return;
    await this.db.query(`INSERT INTO notification_inbox
      (outbox_id,recipient_user_id,category,action,message,destination,chat_message_id)
      SELECT $1,u.id,$3,$4,$5,$6,$7 FROM user_accounts u
      WHERE u.id=$2 AND u.is_active=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      ON CONFLICT (outbox_id,recipient_user_id) DO NOTHING`,
      [outbox.id,recipientId,kind.category,outbox.action,kind.message,kind.destination,
        kind.category === 'CHAT' ? outbox.entity_id : null]);
  }

  // Chat notices are rechecked at read time, so leaving a group, a block,
  // or deleting a message revokes even a previously queued notice.
  private visible(directIdsParameter: string) { return `(
    (n.action <> 'COMMUNITY_POST_MODERATED' OR EXISTS(SELECT 1 FROM audit_outbox o
      JOIN community_posts p ON p.id::text=o.entity_id JOIN user_accounts u ON u.id=n.recipient_user_id
      WHERE o.id=n.outbox_id AND ${communityNoticeEligibility()})) AND
    (n.category <> 'BIRTHDAY' OR ${birthdayNoticeStillValid('n.outbox_id', 'n.recipient_user_id')}) AND
    (n.category <> 'EVENT' OR EXISTS(
      SELECT 1 FROM calendar_notification_recipients nr JOIN audit_outbox o ON o.id=nr.outbox_id
      JOIN calendar_events e ON e.id=nr.event_id JOIN user_accounts u ON u.id=nr.user_id
      WHERE nr.outbox_id=n.outbox_id AND nr.user_id=n.recipient_user_id AND ${calendarNoticeEligibility()}
    )) AND (n.category <> 'BROADCAST' OR EXISTS (
      SELECT 1 FROM audit_outbox o JOIN notification_broadcasts b ON o.entity_id=b.id::text
      JOIN notification_broadcast_recipients r ON r.broadcast_id=b.id AND r.user_id=n.recipient_user_id
      JOIN user_accounts u ON u.id=r.user_id
      WHERE o.id=n.outbox_id AND ${broadcastEligibility()}
    )) AND (n.category <> 'CHAT' OR EXISTS (
      SELECT 1 FROM chat_messages m
      JOIN chat_participants p ON p.conversation_id=m.conversation_id
        AND p.user_id=n.recipient_user_id AND p.left_at IS NULL
      JOIN chat_conversations c ON c.id=m.conversation_id
      WHERE m.id=n.chat_message_id AND m.deleted_at IS NULL AND m.sequence>p.history_from_sequence
        AND (c.conversation_type<>'DIRECT' OR c.id=ANY(${directIdsParameter}::uuid[]))
        AND EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=n.recipient_user_id
          AND r.role NOT IN ('GUEST','REGISTERED_USER')
          AND (c.branch_id IS NULL OR r.branch_id=c.branch_id OR r.role IN ('SUPER_ADMIN','CENTRAL_ADMIN')))
        AND NOT EXISTS (SELECT 1 FROM chat_blocks b WHERE
          (b.blocker_id=n.recipient_user_id AND b.blocked_id=m.sender_id)
          OR (b.blocker_id=m.sender_id AND b.blocked_id=n.recipient_user_id))
    )))`; }

  async list(userId: string, limitRaw?: string, cursor?: string) {
    const number = limitRaw === undefined ? 30 : Number(limitRaw);
    if (!Number.isInteger(number) || number < 1 || number > 50) throw new BadRequestException('limit must be 1..50');
    let before: [string,string] | null = null;
    if (cursor !== undefined) {
      const parts = cursor.split('|');
      if (parts.length !== 2 || Number.isNaN(Date.parse(parts[0])) ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(parts[1]))
        throw new BadRequestException('Invalid notification cursor');
      before = [new Date(parts[0]).toISOString(), parts[1]];
    }
    const directIds = await eligibleDirectConversationIds(this.db,userId);
    await syncLateClaimerCalendarInbox(this.db, userId);
    const rows = await this.db.query(`SELECT n.id,n.category,n.action,n.message,n.destination,n.created_at,n.read_at,
      CASE WHEN n.category='BROADCAST' AND n.action='NOTIFICATION_BROADCAST_CREATED' THEN (
        SELECT b.id FROM audit_outbox o JOIN notification_broadcasts b ON b.id::text=o.entity_id
        JOIN notification_broadcast_recipients r ON r.broadcast_id=b.id AND r.user_id=n.recipient_user_id
        WHERE o.id=n.outbox_id AND o.action='NOTIFICATION_BROADCAST_CREATED' AND o.entity_type='NOTIFICATION_BROADCAST'
          AND ${broadcastEligibility()}
      ) END AS broadcast_id,
      CASE WHEN n.category='BIRTHDAY' THEN ${birthdayNoticePersonId('n.outbox_id', 'n.recipient_user_id')} END AS birthday_person_id,
      CASE WHEN n.category='EVENT' THEN (
        SELECT e.id FROM calendar_notification_recipients nr JOIN audit_outbox o ON o.id=nr.outbox_id
        JOIN calendar_events e ON e.id=nr.event_id JOIN user_accounts u ON u.id=nr.user_id
        WHERE nr.outbox_id=n.outbox_id AND nr.user_id=n.recipient_user_id AND ${calendarNoticeEligibility()}
      ) END AS calendar_event_id
      FROM notification_inbox n JOIN user_accounts u ON u.id=n.recipient_user_id
      WHERE n.recipient_user_id=$1 AND u.is_active=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      AND ${this.visible('$5')} AND ($2::timestamptz IS NULL OR (n.created_at,n.id)<($2::timestamptz,$3::uuid))
      ORDER BY n.created_at DESC,n.id DESC LIMIT $4`,[userId,before?.[0]??null,before?.[1]??null,number+1,directIds]);
    const items = rows.rows.slice(0,number).map(r=>({id:r.id,category:r.category,action:r.action,
      message:r.message,destination:r.destination,createdAt:r.created_at,readAt:r.read_at,
      ...(r.category==='BROADCAST'&&r.broadcast_id ? {broadcastId:r.broadcast_id} : {}),
      ...(r.category==='EVENT'&&r.calendar_event_id ? {calendarEventId:r.calendar_event_id} : {}),
      // The deep link is rechecked on every list/open (NTF-04): the id disappears once access is gone.
      ...(r.category==='BIRTHDAY'&&r.birthday_person_id ? {personId:r.birthday_person_id} : {})}));
    const last = rows.rows[number-1];
    const count = await this.db.query(`SELECT count(*)::int AS count FROM notification_inbox n
      JOIN user_accounts u ON u.id=n.recipient_user_id WHERE n.recipient_user_id=$1
      AND u.is_active=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      AND n.read_at IS NULL AND ${this.visible('$2')}`,[userId,directIds]);
    return {items,unreadCount:count.rows[0].count,
      nextCursor:rows.rows.length>number ? `${new Date(last.created_at).toISOString()}|${last.id}` : null};
  }

  async markRead(userId:string,id:string) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw new NotFoundException();
    const directIds=await eligibleDirectConversationIds(this.db,userId);
    const updated=await this.db.query(`WITH target AS (
      SELECT n.id,n.action,n.read_at AS prev_read_at FROM notification_inbox n
      WHERE n.id=$1 AND n.recipient_user_id=$2 AND ${this.visible('$3')}
    )
    UPDATE notification_inbox n SET read_at=COALESCE(n.read_at,NOW())
      FROM target t WHERE n.id=t.id RETURNING n.id,n.read_at,t.action,t.prev_read_at`,[id,userId,directIds]);
    if(!updated.rows.length)throw new NotFoundException();
    const row=updated.rows[0];
    if(row.prev_read_at===null){
      this.analytics?.record(AnalyticsEventName.PUSH_OPENED,userId,{kind:classifyPushKind(row.action)});
    }
    return {id:row.id,readAt:row.read_at};
  }

  async recordDeviceReceipt(userId:string,intentId:string,appState?:ReceiptAppState) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(intentId)) throw new NotFoundException();
    const updated=await this.db.query(`WITH target AS (
      SELECT id,event_type,dispatched_at,created_at,device_received_at
      FROM notification_dispatches
      WHERE (id=$1 OR outbox_id=$1) AND recipient_user_id=$2 AND channel='PUSH'
      ORDER BY (id=$1) DESC LIMIT 1 FOR UPDATE
    ), saved AS (
      UPDATE notification_dispatches d
      SET device_received_at=COALESCE(d.device_received_at,NOW()),
        device_app_state=CASE WHEN d.device_app_state IS NULL OR ($3::text='opened' AND d.device_app_state<>'opened') THEN COALESCE($3::text,d.device_app_state) ELSE d.device_app_state END,
        device_opened_at=CASE WHEN $3::text='opened' THEN COALESCE(d.device_opened_at,NOW()) ELSE d.device_opened_at END
      FROM target t WHERE d.id=t.id
      RETURNING d.id,d.device_received_at,d.device_opened_at,t.device_received_at AS prev_device_received_at,
        t.event_type,t.dispatched_at,t.created_at
    ) SELECT * FROM saved`,[intentId,userId,appState??null]);
    if(!updated.rows.length)throw new NotFoundException();
    const row=updated.rows[0];
    if(row.prev_device_received_at===null){
      this.analytics?.record(AnalyticsEventName.PUSH_RECEIVED,userId,{
        kind:classifyPushKind(row.event_type),
        lag_bucket:lagBucket(row.dispatched_at??row.created_at,row.device_received_at),
      });
    }
    return {id:row.id,receivedAt:row.device_received_at,openedAt:row.device_opened_at};
  }

  async markUnread(userId:string,id:string) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw new NotFoundException();
    const directIds=await eligibleDirectConversationIds(this.db,userId);
    const updated=await this.db.query(`UPDATE notification_inbox n SET read_at=NULL
      WHERE n.id=$1 AND n.recipient_user_id=$2 AND ${this.visible('$3')} RETURNING n.id`,[id,userId,directIds]);
    if(!updated.rows.length)throw new NotFoundException();
    return {id:updated.rows[0].id,readAt:null};
  }

  async markAllRead(userId:string) {
    await syncLateClaimerCalendarInbox(this.db, userId);
    const directIds=await eligibleDirectConversationIds(this.db,userId);
    const result=await this.db.query(`UPDATE notification_inbox n SET read_at=NOW()
      WHERE n.recipient_user_id=$1 AND n.read_at IS NULL AND ${this.visible('$2')}`,[userId,directIds]);
    return {updated:result.rowCount};
  }

  async preferences(userId:string) {
    const rows=await this.db.query(`SELECT in_app_enabled,workflow_enabled,chat_enabled,family_events_enabled,birthdays_enabled,
      quiet_hours_use_device_tz,quiet_hours_timezone
      FROM notification_preferences WHERE user_id=$1`,[userId]);
    const p=rows.rows[0];return {inAppEnabled:p?.in_app_enabled??true,workflowEnabled:p?.workflow_enabled??true,
      chatEnabled:p?.chat_enabled??true,familyEventsEnabled:p?.family_events_enabled??true,
      birthdaysEnabled:p?.birthdays_enabled??true,
      quietHoursUseDeviceTz:p?.quiet_hours_use_device_tz??false,quietHoursTimezone:p?.quiet_hours_timezone??null};
  }

  async updatePreferences(userId:string,body:Record<string,unknown>) {
    const boolKeys:Preference[]=['inAppEnabled','workflowEnabled','chatEnabled','familyEventsEnabled'];
    const allowed=[...boolKeys,'birthdaysEnabled','quietHoursUseDeviceTz','quietHoursTimezone'];
    if(!body || Array.isArray(body) || typeof body!=='object' || !Object.keys(body).length ||
      Object.keys(body).some(key=>!allowed.includes(key)))
      throw new BadRequestException('Expected valid notification preferences');
    for (const key of [...boolKeys,'birthdaysEnabled','quietHoursUseDeviceTz']) {
      if (key in body && typeof body[key] !== 'boolean') {
        throw new BadRequestException('Expected one or more boolean notification preferences');
      }
    }
    let hasTz = false;
    let tz: string | null = null;
    if ('quietHoursTimezone' in body) {
      hasTz = true;
      if (body.quietHoursTimezone !== null) {
        if (typeof body.quietHoursTimezone !== 'string' || body.quietHoursTimezone.trim() === '') {
          throw new BadRequestException('Unsupported viewer time zone. Use an IANA zone such as Europe/London');
        }
        tz = validateViewerTimeZone(body.quietHoursTimezone) ?? null;
      }
    }
    await this.db.query(`INSERT INTO notification_preferences(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING`,[userId]);
    await this.db.query(`UPDATE notification_preferences SET
      in_app_enabled=COALESCE($2::boolean,in_app_enabled),
      workflow_enabled=COALESCE($3::boolean,workflow_enabled),
      chat_enabled=COALESCE($4::boolean,chat_enabled),
      family_events_enabled=COALESCE($5::boolean,family_events_enabled),
      quiet_hours_use_device_tz=COALESCE($6::boolean,quiet_hours_use_device_tz),
      quiet_hours_timezone=CASE WHEN $7::boolean THEN $8::varchar ELSE quiet_hours_timezone END,
      birthdays_enabled=COALESCE($9::boolean,birthdays_enabled),
      updated_at=NOW()
      WHERE user_id=$1`,[userId,...boolKeys.map(k=>body[k]??null),body.quietHoursUseDeviceTz??null,hasTz,tz,body.birthdaysEnabled??null]);
    return this.preferences(userId);
  }
}
