import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { eventVisibility, syncLateClaimerReminders } from './calendar-eligibility';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';

@Injectable()
export class CalendarDeliveryService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy=false;
  private readonly logger=new Logger(CalendarDeliveryService.name);
  constructor(private readonly db:DatabaseService,private readonly audit:AuditOutboxRepository){}
  onModuleInit(){
    if(process.env.NODE_ENV!=='test'&&runsBackgroundJobs())this.timer=setInterval(async()=>{
      if(this.busy)return;this.busy=true;
      try{await this.emitDueReminders();await this.emitDueEventDayReminders();}catch{this.logger.error('Calendar reminder transaction failed; pending reminders will retry');}
      finally{this.busy=false;}
    },15000);
  }
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}

  async recordCreationClosure(actorId:string,creationKey:string,client:any){
    // Closure is audit evidence only; no event recipients or notifications exist.
    return this.audit.recordAuditIntent({action:'CALENDAR_CREATE_ABANDONED',entityType:'CALENDAR_CREATE_RECEIPT',
      entityId:creationKey,actorId,newValue:{outcome:'ABANDONED'}},client);
  }

  async recordNotice(event:any,action:string,actorId:string,client:any,onlyUser?:string){
    const record=await this.audit.recordAuditIntent({action,entityType:'CALENDAR_EVENT',entityId:event.id,actorId,
      newValue:{eventVersion:event.version,lifecycleState:event.lifecycle_state}},client);
    await client.query(`INSERT INTO calendar_notification_recipients(outbox_id,user_id,event_id,event_version)
      SELECT $1,u.id,e.id,e.version FROM calendar_events e JOIN user_accounts u ON
        (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i
          WHERE i.event_id=e.id AND i.revoked_at IS NULL
            AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
      WHERE e.id=$2 AND ($3::uuid IS NULL OR u.id=$3) AND ${eventVisibility()}
      ON CONFLICT DO NOTHING`,[record.id,event.id,onlyUser??null]);
    return record.id;
  }

  async recordRsvpChange(event:any,actorId:string,previousResponse:string|null,response:string,client:any){
    // The response and its intent share the caller's event-locked transaction.
    // Keep private notes and invitee names out of audit and notification payloads.
    const record=await this.audit.recordAuditIntent({action:'CALENDAR_EVENT_RSVP_CHANGED',entityType:'CALENDAR_EVENT',
      entityId:event.id,actorId,oldValue:{response:previousResponse},
      newValue:{eventVersion:event.version,lifecycleState:event.lifecycle_state,response}},client);
    await client.query(`INSERT INTO calendar_notification_recipients(outbox_id,user_id,event_id,event_version)
      SELECT $1,u.id,e.id,e.version FROM calendar_events e JOIN user_accounts u ON u.id=e.host_user_id
      WHERE e.id=$2 AND u.id<>$3 AND ${eventVisibility()}
      ON CONFLICT DO NOTHING`,[record.id,event.id,actorId]);
    return record.id;
  }

  async recordProxyRsvp(event:any,actorId:string,invitedPersonId:string,previousResponse:string|null,response:string,client:any){
    return this.audit.recordAuditIntent({action:'CALENDAR_EVENT_RSVP_PROXIED',entityType:'CALENDAR_EVENT',
      entityId:event.id,actorId,oldValue:{response:previousResponse},
      newValue:{eventVersion:event.version,response,invitedPersonId,proxyBy:actorId}},client);
  }

  async reschedule(event:any,client:any,publicationOutboxId?:string){
    await client.query("UPDATE calendar_event_reminders SET status='CANCELLED' WHERE event_id=$1 AND status='PENDING'",[event.id]);
    await client.query("UPDATE calendar_event_day_reminders SET status='CANCELLED' WHERE event_id=$1 AND status='PENDING'",[event.id]);
    if(event.lifecycle_state==='ACTIVE'&&event.starts_at){
      await this.scheduleEventDay(event,client);
      // Publishing at/after 08:00 on that Nepal date creates both inbox intents
      // together. Only the publication's durable PUSH job is needed in this case.
      if(publicationOutboxId)await this.emitEventDayForEvent(event,client,publicationOutboxId);
    }
    if(event.lifecycle_state!=='ACTIVE'||!event.starts_at||!event.reminder_offsets?.length)return;
    await client.query(`INSERT INTO calendar_event_reminders(event_id,event_version,recipient_user_id,offset_minutes,due_at)
      SELECT e.id,e.version,u.id,minutes,e.starts_at-(minutes*INTERVAL '1 minute')
      FROM calendar_events e CROSS JOIN UNNEST(e.reminder_offsets) minutes JOIN user_accounts u ON
        (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i WHERE i.event_id=e.id
          AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
          AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
      WHERE e.id=$1 AND e.starts_at>NOW() AND ${eventVisibility()}
        AND e.starts_at-(minutes*INTERVAL '1 minute')>NOW()
      ON CONFLICT(event_id,event_version,recipient_user_id,offset_minutes) DO NOTHING`,[event.id]);
  }

  async scheduleEventDay(event:any,client:any,onlyUser?:string){
    if(event.lifecycle_state!=='ACTIVE'||!event.starts_at||event.recurrence_rule_id)return;
    await client.query(`INSERT INTO calendar_event_day_reminders(event_id,event_version,recipient_user_id,local_date,due_at)
      SELECT e.id,e.version,u.id,(e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date,
        (((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date+TIME '08:00') AT TIME ZONE 'Asia/Kathmandu')
      FROM calendar_events e JOIN user_accounts u ON (u.id=e.host_user_id OR EXISTS(
        SELECT 1 FROM event_invitations i WHERE i.event_id=e.id AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
          AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
      WHERE e.id=$1 AND e.recurrence_rule_id IS NULL AND ($2::uuid IS NULL OR u.id=$2) AND ${eventVisibility()}
        AND (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date>=(NOW() AT TIME ZONE 'Asia/Kathmandu')::date
      ON CONFLICT(event_id,event_version,recipient_user_id) DO UPDATE SET status='PENDING'
        WHERE calendar_event_day_reminders.status='CANCELLED'`,[event.id,onlyUser??null]);
  }

  private async emitEventDayForEvent(event:any,client:any,publicationOutboxId?:string):Promise<number>{
    if(event.audience_stale_since)return 0;
    const jobs=(await client.query(`SELECT *,local_date::text AS local_date FROM calendar_event_day_reminders WHERE event_id=$1 AND status='PENDING'
      AND due_at<=NOW() ORDER BY id FOR UPDATE`,[event.id])).rows;
    let emitted=0;
    for(const job of jobs){
      const eligible=(await client.query(`SELECT 1 FROM calendar_events e JOIN user_accounts u ON u.id=$2
        WHERE e.id=$1 AND e.version=$3 AND e.lifecycle_state='ACTIVE' AND ${eventVisibility()}
          AND (NOW() AT TIME ZONE 'Asia/Kathmandu')::date=$4::date
          AND (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i WHERE i.event_id=e.id
            AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
            AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))`,[event.id,job.recipient_user_id,job.event_version,job.local_date])).rows.length;
      if(!eligible){await client.query("UPDATE calendar_event_day_reminders SET status='SKIPPED' WHERE id=$1",[job.id]);continue;}
      const outbox=await this.recordNotice(event,'CALENDAR_EVENT_DAY_REMINDER',event.host_user_id,client,job.recipient_user_id);
      if(publicationOutboxId)await client.query(`UPDATE calendar_notification_recipients nr SET suppress_push=TRUE WHERE nr.outbox_id=$1
        AND EXISTS(SELECT 1 FROM calendar_notification_recipients publication WHERE publication.outbox_id=$2 AND publication.user_id=nr.user_id)`,[outbox,publicationOutboxId]);
      await client.query("UPDATE calendar_event_day_reminders SET status='EMITTED',outbox_id=$2 WHERE id=$1",[job.id,outbox]);emitted++;
    }
    return emitted;
  }

  /** E4-6: late-claimer reminder rows are created in their own short transaction, never inside the
   *  event-locked emit transactions, so the "event lock first" ordering below stays intact. */
  private async syncLateClaimers():Promise<void>{
    await this.db.transaction(client=>syncLateClaimerReminders(client));
  }

  async emitDueEventDayReminders():Promise<number>{
    await this.syncLateClaimers();
    return this.db.transaction(async client=>{
      const events=(await client.query(`SELECT e.* FROM calendar_events e WHERE e.audience_stale_since IS NULL AND EXISTS(
        SELECT 1 FROM calendar_event_day_reminders d WHERE d.event_id=e.id AND d.status='PENDING' AND d.due_at<=NOW())
        ORDER BY e.id LIMIT 20 FOR UPDATE OF e SKIP LOCKED`)).rows;
      let emitted=0;
      for(const event of events)emitted+=await this.emitEventDayForEvent(event,client);
      return emitted;
    });
  }

  async emitDueReminders():Promise<number>{
    // Event lock comes first everywhere, avoiding reminder/update lock inversion.
    await this.syncLateClaimers();
    return this.db.transaction(async client=>{
      const events=(await client.query(`SELECT e.* FROM calendar_events e
        WHERE e.audience_stale_since IS NULL
          AND EXISTS(SELECT 1 FROM calendar_event_reminders s WHERE s.event_id=e.id AND s.status='PENDING' AND s.due_at<=NOW())
        ORDER BY e.id LIMIT 20 FOR UPDATE OF e SKIP LOCKED`)).rows;
      let emitted=0;
      for(const e of events){
        const jobs=(await client.query("SELECT * FROM calendar_event_reminders WHERE event_id=$1 AND status='PENDING' AND due_at<=NOW() ORDER BY id FOR UPDATE",[e.id])).rows;
        for(const job of jobs){
          const eligible=(await client.query(`SELECT 1 FROM calendar_events e JOIN user_accounts u ON u.id=$2
            WHERE e.id=$1 AND e.version=$3 AND e.lifecycle_state='ACTIVE' AND e.starts_at>NOW()
              AND ${eventVisibility()} AND (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i
                WHERE i.event_id=e.id AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
                AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
              AND NOT EXISTS(SELECT 1 FROM calendar_event_day_reminders d WHERE d.event_id=e.id AND d.event_version=e.version
                AND d.recipient_user_id=u.id AND d.due_at=(SELECT due_at FROM calendar_event_reminders WHERE id=$4::uuid))`,
            [e.id,job.recipient_user_id,job.event_version,job.id])).rows.length;
          if(!eligible){await client.query("UPDATE calendar_event_reminders SET status='SKIPPED' WHERE id=$1",[job.id]);continue;}
          const outbox=await this.recordNotice(e,'CALENDAR_EVENT_REMINDER_DUE',e.host_user_id,client,job.recipient_user_id);
          await client.query("UPDATE calendar_event_reminders SET status='EMITTED',outbox_id=$2 WHERE id=$1",[job.id,outbox]);emitted++;
        }
      }
      return emitted;
    });
  }
}
