import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { eventVisibility, syncLateClaimerReminders } from './calendar-eligibility';
import { CALENDAR_CLOCK } from './calendar-notification-time';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';

@Injectable()
export class CalendarDeliveryService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy=false;
  private readonly logger=new Logger(CalendarDeliveryService.name);
  constructor(
    private readonly db:DatabaseService,
    private readonly audit:AuditOutboxRepository,
    @Optional() @Inject(APP_CONFIG) private readonly config?:AppConfig,
    @Optional() @Inject(CALENDAR_CLOCK) private readonly clock?:()=>Date,
  ){}

  private get reminderEdgesEnabled():boolean{
    return this.config?.calendar?.reminderEdgesEnabled??false;
  }

  private nowParam(explicit?:Date):string|null{
    const d=explicit??(this.clock?this.clock():undefined);
    return d?d.toISOString():null;
  }

  onModuleInit(){
    if(process.env.NODE_ENV!=='test'&&runsBackgroundJobs())this.timer=setInterval(async()=>{
      if(this.busy)return;this.busy=true;
      try{await this.emitDueReminders();await this.emitDueEventDayReminders();await this.emitDueRsvpNotices();}catch{this.logger.error('Calendar reminder transaction failed; pending reminders will retry');}
      finally{this.busy=false;}
    },15000);
  }
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}

  async recordCreationClosure(actorId:string,creationKey:string,client:any){
    // Closure is audit evidence only; no event recipients or notifications exist.
    return this.audit.recordAuditIntent({action:'CALENDAR_CREATE_ABANDONED',entityType:'CALENDAR_CREATE_RECEIPT',
      entityId:creationKey,actorId,newValue:{outcome:'ABANDONED'}},client);
  }

  async recordNotice(event:any,action:string,actorId:string,client:any,onlyUser?:string,extra?:Record<string,unknown>){
    const record=await this.audit.recordAuditIntent({action,entityType:'CALENDAR_EVENT',entityId:event.id,actorId,
      newValue:{eventVersion:event.version,lifecycleState:event.lifecycle_state,...(extra??{})}},client);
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
    // The response and its audit record share the caller's event-locked transaction.
    // Keep private notes and invitee names out of audit and notification payloads.
    const record=await this.audit.recordAuditIntent({action:'CALENDAR_EVENT_RSVP_RECORDED',entityType:'CALENDAR_EVENT',
      entityId:event.id,actorId,oldValue:{response:previousResponse},
      newValue:{eventVersion:event.version,lifecycleState:event.lifecycle_state,response}},client);
    // AC-EVT-07-2: the organizer notice is coalesced; later changes inside the open window update the same row.
    await client.query(`INSERT INTO calendar_rsvp_notice_pending(event_id,organizer_user_id,due_at,last_actor_id,last_response)
      SELECT e.id,u.id,COALESCE($3::timestamptz,NOW())+INTERVAL '2 minutes',$2::uuid,$4 FROM calendar_events e
      JOIN user_accounts u ON u.id=e.host_user_id
      WHERE e.id=$1 AND u.id<>$2::uuid AND ${eventVisibility()}
      ON CONFLICT(event_id,organizer_user_id) WHERE status='PENDING' DO UPDATE SET
        change_count=calendar_rsvp_notice_pending.change_count+1,
        last_actor_id=EXCLUDED.last_actor_id,last_response=EXCLUDED.last_response`,
      [event.id,actorId,this.nowParam(),response]);
    return record.id;
  }

  /** Emits coalesced organizer RSVP notices whose window has closed; each row is emitted at most once. */
  async emitDueRsvpNotices(now?:Date):Promise<number>{
    const ref=this.nowParam(now);
    return this.db.transaction(async client=>{
      const events=(await client.query(`SELECT e.* FROM calendar_events e WHERE e.audience_stale_since IS NULL AND EXISTS(
        SELECT 1 FROM calendar_rsvp_notice_pending p WHERE p.event_id=e.id AND p.status='PENDING' AND p.due_at<=COALESCE($1::timestamptz,NOW()))
        ORDER BY e.id LIMIT 20 FOR UPDATE OF e SKIP LOCKED`,[ref])).rows;
      let emitted=0;
      for(const e of events){
        const jobs=(await client.query(`SELECT * FROM calendar_rsvp_notice_pending WHERE event_id=$1 AND status='PENDING'
          AND due_at<=COALESCE($2::timestamptz,NOW()) ORDER BY id FOR UPDATE SKIP LOCKED`,[e.id,ref])).rows;
        for(const job of jobs){
          const eligible=e.lifecycle_state==='ACTIVE'&&e.host_user_id===job.organizer_user_id&&
            (await client.query(`SELECT 1 FROM calendar_events e JOIN user_accounts u ON u.id=e.host_user_id
              WHERE e.id=$1 AND ${eventVisibility()}`,[e.id])).rows.length>0;
          if(!eligible){await client.query("UPDATE calendar_rsvp_notice_pending SET status='SKIPPED' WHERE id=$1",[job.id]);continue;}
          const record=await this.audit.recordAuditIntent({action:'CALENDAR_EVENT_RSVP_CHANGED',entityType:'CALENDAR_EVENT',
            entityId:e.id,actorId:job.last_actor_id,
            newValue:{eventVersion:e.version,lifecycleState:e.lifecycle_state,response:job.last_response,changeCount:job.change_count}},client);
          await client.query(`INSERT INTO calendar_notification_recipients(outbox_id,user_id,event_id,event_version)
            VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[record.id,job.organizer_user_id,e.id,e.version]);
          await client.query("UPDATE calendar_rsvp_notice_pending SET status='EMITTED',outbox_id=$2 WHERE id=$1",[job.id,record.id]);
          emitted++;
        }
      }
      return emitted;
    });
  }

  async recordProxyRsvp(event:any,actorId:string,invitedPersonId:string,previousResponse:string|null,response:string,client:any){
    return this.audit.recordAuditIntent({action:'CALENDAR_EVENT_RSVP_PROXIED',entityType:'CALENDAR_EVENT',
      entityId:event.id,actorId,oldValue:{response:previousResponse},
      newValue:{eventVersion:event.version,response,invitedPersonId,proxyBy:actorId}},client);
  }

  async reschedule(event:any,client:any,publicationOutboxId?:string,now?:Date){
    await client.query("UPDATE calendar_event_reminders SET status='CANCELLED' WHERE event_id=$1 AND status='PENDING'",[event.id]);
    await client.query("UPDATE calendar_event_day_reminders SET status='CANCELLED' WHERE event_id=$1 AND status='PENDING'",[event.id]);
    if(event.lifecycle_state==='ACTIVE'&&event.starts_at){
      await this.scheduleEventDay(event,client,undefined,now,Boolean(publicationOutboxId));
      // Same-day publication (including 07:30 NPT before 08:00) emits both inbox intents
      // together and coalesces the reminder push into the publication push.
      if(publicationOutboxId)await this.emitEventDayForEvent(event,client,publicationOutboxId,now);
    }
    if(event.lifecycle_state!=='ACTIVE'||!event.starts_at||!event.reminder_offsets?.length)return;
    await client.query(`INSERT INTO calendar_event_reminders(event_id,event_version,recipient_user_id,offset_minutes,due_at)
      SELECT e.id,e.version,u.id,minutes,e.starts_at-(minutes*INTERVAL '1 minute')
      FROM calendar_events e CROSS JOIN UNNEST(e.reminder_offsets) minutes JOIN user_accounts u ON
        (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i WHERE i.event_id=e.id
          AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
          AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
      WHERE e.id=$1 AND e.starts_at>COALESCE($2::timestamptz,NOW()) AND ${eventVisibility()}
        AND e.starts_at-(minutes*INTERVAL '1 minute')>COALESCE($2::timestamptz,NOW())
      ON CONFLICT(event_id,event_version,recipient_user_id,offset_minutes) DO NOTHING`,[event.id,this.nowParam(now)]);
  }

  async scheduleEventDay(event:any,client:any,onlyUser?:string,now?:Date,allowSameDayPublication=false){
    if(event.lifecycle_state!=='ACTIVE'||!event.starts_at||event.recurrence_rule_id)return;
    const edges=this.reminderEdgesEnabled;
    const ref=this.nowParam(now);
    await client.query(`INSERT INTO calendar_event_day_reminders(event_id,event_version,recipient_user_id,local_date,due_at,reminder_kind)
      SELECT
        e.id,
        e.version,
        u.id,
        (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date,
        CASE
          WHEN $3::boolean=TRUE AND COALESCE(e.provenance->>'source','')<>'SOLAR_BS'
            AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu'))<9
          THEN ((((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date-1)+TIME '20:00') AT TIME ZONE 'Asia/Kathmandu')
          ELSE (((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date+TIME '08:00') AT TIME ZONE 'Asia/Kathmandu')
        END,
        CASE
          WHEN $3::boolean=TRUE AND COALESCE(e.provenance->>'source','')<>'SOLAR_BS'
            AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu'))<9
          THEN 'EVENING_BEFORE'
          ELSE 'EVENT_DAY'
        END
      FROM calendar_events e JOIN user_accounts u ON (u.id=e.host_user_id OR EXISTS(
        SELECT 1 FROM event_invitations i WHERE i.event_id=e.id AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
          AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
      WHERE e.id=$1 AND e.recurrence_rule_id IS NULL AND ($2::uuid IS NULL OR u.id=$2) AND ${eventVisibility()}
        AND (COALESCE(e.provenance->>'source','')='SOLAR_BS' OR e.starts_at>COALESCE($4::timestamptz,NOW()))
        AND (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date>=(COALESCE($4::timestamptz,NOW()) AT TIME ZONE 'Asia/Kathmandu')::date
        AND (
          NOT ($3::boolean=TRUE AND COALESCE(e.provenance->>'source','')<>'SOLAR_BS'
            AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu'))<9)
          OR ((((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date-1)+TIME '20:00') AT TIME ZONE 'Asia/Kathmandu')>COALESCE($4::timestamptz,NOW())
        )
        AND (
          $5::boolean=TRUE
          OR CASE
            WHEN $3::boolean=TRUE AND COALESCE(e.provenance->>'source','')<>'SOLAR_BS'
              AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu'))<9
            THEN ((((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date-1)+TIME '20:00') AT TIME ZONE 'Asia/Kathmandu')
            ELSE (((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date+TIME '08:00') AT TIME ZONE 'Asia/Kathmandu')
          END > COALESCE($4::timestamptz,NOW())
        )
      ON CONFLICT(event_id,event_version,recipient_user_id) DO UPDATE SET
        local_date=EXCLUDED.local_date,
        due_at=EXCLUDED.due_at,
        reminder_kind=EXCLUDED.reminder_kind,
        status='PENDING'
        WHERE calendar_event_day_reminders.status='CANCELLED'`,[event.id,onlyUser??null,edges,ref,allowSameDayPublication]);
  }

  private async emitEventDayForEvent(event:any,client:any,publicationOutboxId?:string,now?:Date):Promise<number>{
    if(event.audience_stale_since)return 0;
    const ref=this.nowParam(now);
    const jobs=(await client.query(`SELECT *,local_date::text AS local_date FROM calendar_event_day_reminders
      WHERE event_id=$1 AND status='PENDING'
        AND (due_at<=COALESCE($2::timestamptz,NOW())
          OR ($3::boolean=TRUE AND reminder_kind='EVENT_DAY' AND local_date=(COALESCE($2::timestamptz,NOW()) AT TIME ZONE 'Asia/Kathmandu')::date))
      ORDER BY id FOR UPDATE`,[event.id,ref,Boolean(publicationOutboxId)])).rows;
    let emitted=0;
    for(const job of jobs){
      const eligible=(await client.query(`SELECT 1 FROM calendar_events e JOIN user_accounts u ON u.id=$2
        WHERE e.id=$1 AND e.version=$3 AND e.lifecycle_state='ACTIVE' AND ${eventVisibility()}
          AND (
            ($6::text='EVENING_BEFORE' AND e.starts_at>COALESCE($5::timestamptz,NOW())
              AND (COALESCE($5::timestamptz,NOW()) AT TIME ZONE 'Asia/Kathmandu')::date>=($7::timestamptz AT TIME ZONE 'Asia/Kathmandu')::date)
            OR ($6::text<>'EVENING_BEFORE' AND (COALESCE($5::timestamptz,NOW()) AT TIME ZONE 'Asia/Kathmandu')::date=$4::date
              AND (COALESCE(e.provenance->>'source','')='SOLAR_BS' OR e.starts_at>COALESCE($5::timestamptz,NOW())))
          )
          AND (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i WHERE i.event_id=e.id
            AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
            AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))`,
        [event.id,job.recipient_user_id,job.event_version,job.local_date,ref,job.reminder_kind??'EVENT_DAY',job.due_at])).rows.length;
      if(!eligible){await client.query("UPDATE calendar_event_day_reminders SET status='SKIPPED' WHERE id=$1",[job.id]);continue;}
      const outbox=await this.recordNotice(event,'CALENDAR_EVENT_DAY_REMINDER',event.host_user_id,client,job.recipient_user_id,
        {reminderKind:job.reminder_kind??'EVENT_DAY'});
      if(publicationOutboxId)await client.query(`UPDATE calendar_notification_recipients nr SET suppress_push=TRUE WHERE nr.outbox_id=$1
        AND EXISTS(SELECT 1 FROM calendar_notification_recipients publication WHERE publication.outbox_id=$2 AND publication.user_id=nr.user_id)`,[outbox,publicationOutboxId]);
      await client.query("UPDATE calendar_event_day_reminders SET status='EMITTED',outbox_id=$2 WHERE id=$1",[job.id,outbox]);emitted++;
    }
    return emitted;
  }

  /** E4-6: late-claimer reminder rows are created in their own short transaction, never inside the
   *  event-locked emit transactions, so the "event lock first" ordering below stays intact. */
  private async syncLateClaimers(now?:Date):Promise<void>{
    const ref=now??(this.clock?this.clock():null);
    await this.db.transaction(client=>syncLateClaimerReminders(client,undefined,{reminderEdgesEnabled:this.reminderEdgesEnabled,now:ref}));
  }

  async emitDueEventDayReminders(now?:Date):Promise<number>{
    await this.syncLateClaimers(now);
    const ref=this.nowParam(now);
    return this.db.transaction(async client=>{
      const events=(await client.query(`SELECT e.* FROM calendar_events e WHERE e.audience_stale_since IS NULL AND EXISTS(
        SELECT 1 FROM calendar_event_day_reminders d WHERE d.event_id=e.id AND d.status='PENDING' AND d.due_at<=COALESCE($1::timestamptz,NOW()))
        ORDER BY e.id LIMIT 20 FOR UPDATE OF e SKIP LOCKED`,[ref])).rows;
      let emitted=0;
      for(const event of events)emitted+=await this.emitEventDayForEvent(event,client,undefined,now);
      return emitted;
    });
  }

  async emitDueReminders(now?:Date):Promise<number>{
    // Event lock comes first everywhere, avoiding reminder/update lock inversion.
    await this.syncLateClaimers(now);
    const ref=this.nowParam(now);
    return this.db.transaction(async client=>{
      const events=(await client.query(`SELECT e.* FROM calendar_events e
        WHERE e.audience_stale_since IS NULL
          AND EXISTS(SELECT 1 FROM calendar_event_reminders s WHERE s.event_id=e.id AND s.status='PENDING' AND s.due_at<=COALESCE($1::timestamptz,NOW()))
        ORDER BY e.id LIMIT 20 FOR UPDATE OF e SKIP LOCKED`,[ref])).rows;
      let emitted=0;
      for(const e of events){
        const jobs=(await client.query("SELECT * FROM calendar_event_reminders WHERE event_id=$1 AND status='PENDING' AND due_at<=COALESCE($2::timestamptz,NOW()) ORDER BY id FOR UPDATE",[e.id,ref])).rows;
        for(const job of jobs){
          const eligible=(await client.query(`SELECT 1 FROM calendar_events e JOIN user_accounts u ON u.id=$2
            WHERE e.id=$1 AND e.version=$3 AND e.lifecycle_state='ACTIVE' AND e.starts_at>COALESCE($5::timestamptz,NOW())
              AND ${eventVisibility()} AND (u.id=e.host_user_id OR EXISTS(SELECT 1 FROM event_invitations i
                WHERE i.event_id=e.id AND i.revoked_at IS NULL AND i.rsvp_status<>'DECLINED'
                AND (i.invited_user_id=u.id OR i.invited_person_id=u.person_id)))
              AND NOT EXISTS(SELECT 1 FROM calendar_event_day_reminders d WHERE d.event_id=e.id AND d.event_version=e.version
                AND d.recipient_user_id=u.id AND d.due_at=(SELECT due_at FROM calendar_event_reminders WHERE id=$4::uuid))`,
            [e.id,job.recipient_user_id,job.event_version,job.id,ref])).rows.length;
          if(!eligible){await client.query("UPDATE calendar_event_reminders SET status='SKIPPED' WHERE id=$1",[job.id]);continue;}
          const outbox=await this.recordNotice(e,'CALENDAR_EVENT_REMINDER_DUE',e.host_user_id,client,job.recipient_user_id);
          await client.query("UPDATE calendar_event_reminders SET status='EMITTED',outbox_id=$2 WHERE id=$1",[job.id,outbox]);emitted++;
        }
      }
      return emitted;
    });
  }
}
