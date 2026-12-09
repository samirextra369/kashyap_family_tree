import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { ChatService } from '../src/modules/chat/chat.service';

describe('ChatService event group & organizer chat rules (unit, EVT-10, AC-EVT-10-2, AC-EVT-10-3)', () => {
  const user = {
    id: randomUUID(),
    personId: randomUUID(),
    roles: [Role.VERIFIED_MEMBER],
    branchIds: [randomUUID()],
    roleAssignments: [],
  };

  function makeService() {
    const query = jest.fn();
    const clientQuery = jest.fn();
    const transaction = jest.fn(async (fn: (c: { query: jest.Mock }) => Promise<unknown>) =>
      fn({ query: clientQuery }),
    );
    const db = { query, transaction };
    const audit = { recordAuditIntent: jest.fn() };
    const privacy = { isMinorOrUncertainAge: jest.fn().mockReturnValue(false) };
    const events = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new ChatService(
      db as never,
      audit as never,
      {} as never,
      privacy as never,
      undefined,
      events as never,
    );
    return { service, db, query, clientQuery, transaction, audit, privacy, events };
  }

  describe('AC-EVT-10-2: openEventOrganizerChat validation and neutral denials', () => {
    it('rejects non-verified callers and malformed eventId before opening a transaction', async () => {
      const { service, transaction } = makeService();
      await expect(
        service.openEventOrganizerChat(randomUUID(), { ...user, roles: [Role.REGISTERED_USER] } as never),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.openEventOrganizerChat('not-a-uuid', user as never)).rejects.toThrow(
        BadRequestException,
      );
      expect(transaction).not.toHaveBeenCalled();
    });

    it('returns neutral 404 when the event, active invitation, or non-declined status is missing', async () => {
      const { service, clientQuery } = makeService();
      clientQuery
        .mockResolvedValueOnce({ rows: [] }) // FOR UPDATE lock
        .mockResolvedValueOnce({ rows: [] }); // event/invitation check
      await expect(service.openEventOrganizerChat(randomUUID(), user as never)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('AC-EVT-10-3: createEventGroup', () => {
    it('rejects non-verified callers, malformed eventId, and client-supplied member lists before transaction', async () => {
      const { service, transaction } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      await expect(
        createEventGroup(randomUUID(), { ...user, roles: [Role.GUEST] }),
      ).rejects.toThrow(ForbiddenException);
      await expect(createEventGroup('bad-id', user)).rejects.toThrow(BadRequestException);
      await expect(
        createEventGroup(randomUUID(), user, { memberPersonIds: [randomUUID()] }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        createEventGroup(randomUUID(), user, { invitedUserIds: [randomUUID()] }),
      ).rejects.toThrow(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();
    });

    it('returns identical neutral 404 when event does not exist or caller cannot view it', async () => {
      const { service, clientQuery, events } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      // Missing event
      clientQuery.mockResolvedValueOnce({ rows: [] });
      let missingErr: unknown;
      try {
        await createEventGroup(randomUUID(), user);
      } catch (err) {
        missingErr = err;
      }
      expect(missingErr).toBeInstanceOf(NotFoundException);

      // Invisible event (can_view = false)
      clientQuery.mockReset();
      clientQuery
        .mockResolvedValueOnce({
          rows: [{ id: randomUUID(), host_user_id: randomUUID(), recurrence_rule_id: null, lifecycle_state: 'ACTIVE', title: 'Secret' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: user.id, person_id: user.personId, can_view: false, can_manage: false }],
        });
      let invisibleErr: unknown;
      try {
        await createEventGroup(randomUUID(), user);
      } catch (err) {
        invisibleErr = err;
      }
      expect(invisibleErr).toBeInstanceOf(NotFoundException);
      expect((missingErr as NotFoundException).getResponse()).toEqual(
        (invisibleErr as NotFoundException).getResponse(),
      );
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('returns 403 when viewer can see the event but is neither organizer nor event manager', async () => {
      const { service, clientQuery, events } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      clientQuery
        .mockResolvedValueOnce({
          rows: [{ id: randomUUID(), host_user_id: randomUUID(), recurrence_rule_id: null, lifecycle_state: 'ACTIVE', title: 'Puja' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: user.id, person_id: user.personId, can_view: true, can_manage: false }],
        });

      await expect(createEventGroup(randomUUID(), user)).rejects.toThrow(ForbiddenException);
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('returns 409 when creating a new group for a cancelled event', async () => {
      const { service, clientQuery } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      clientQuery
        .mockResolvedValueOnce({
          rows: [{ id: randomUUID(), host_user_id: user.id, recurrence_rule_id: null, lifecycle_state: 'CANCELLED', title: 'Cancelled Puja' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: user.id, person_id: user.personId, can_view: true, can_manage: true }],
        })
        .mockResolvedValueOnce({ rows: [] }); // no existing group

      await expect(createEventGroup(randomUUID(), user)).rejects.toThrow(ConflictException);
    });

    it('derives members server-side, excludes minors, records audit without PII, and publishes membership on create', async () => {
      const { service, clientQuery, audit, privacy, events } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      const eventId = randomUUID();
      const convId = randomUUID();
      const adultInviteeId = randomUUID();
      const minorInviteeId = randomUUID();
      const longTitle = 'Fictional '.repeat(25); // >150 chars

      privacy.isMinorOrUncertainAge.mockImplementation((p: { birth_year_bs?: number }) => p.birth_year_bs === 2080);

      clientQuery
        // 1. Lock calendar_events
        .mockResolvedValueOnce({
          rows: [{ id: eventId, host_user_id: user.id, recurrence_rule_id: null, lifecycle_state: 'ACTIVE', title: longTitle }],
        })
        // 2. Access/manage check
        .mockResolvedValueOnce({
          rows: [{ id: user.id, person_id: user.personId, can_view: true, can_manage: true }],
        })
        // 3. Existing group check
        .mockResolvedValueOnce({ rows: [] })
        // 4. Creator person check
        .mockResolvedValueOnce({
          rows: [{ id: user.personId, birth_year_bs: 2040, birth_date_bs: null, living_status: 'LIVING', is_minor_protected: false, is_archived: false }],
        })
        // 5. Derived Going/Maybe invitees
        .mockResolvedValueOnce({
          rows: [
            { user_id: adultInviteeId, person_id: randomUUID(), birth_year_bs: 2040, birth_date_bs: null, living_status: 'LIVING', is_minor_protected: false, is_archived: false },
            { user_id: minorInviteeId, person_id: randomUUID(), birth_year_bs: 2080, birth_date_bs: null, living_status: 'LIVING', is_minor_protected: false, is_archived: false },
          ],
        })
        // 6. Insert conversation
        .mockResolvedValueOnce({
          rows: [{ id: convId, conversation_type: 'GROUP', title: longTitle.trim().slice(0, 150), description: '', version: 1 }],
        })
        // 7. Insert owner
        .mockResolvedValueOnce({ rows: [] })
        // 8. Insert member (adultInviteeId only)
        .mockResolvedValueOnce({ rows: [] });

      const result = await createEventGroup(eventId, user);
      expect(result).toEqual({
        id: convId,
        type: 'GROUP',
        eventId,
        title: longTitle.trim().slice(0, 150),
        description: '',
        isParticipant: true,
        myRole: 'OWNER',
        version: 1,
        memberCount: 2,
      });
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CHAT_GROUP_CREATED',
          entityType: 'chat_conversation',
          entityId: convId,
          actorId: user.id,
          newValue: { eventId, memberUserIds: [adultInviteeId], version: 1 },
        }),
        expect.anything(),
      );
      expect(events.publish).toHaveBeenCalledWith(convId, 'membership');
    });

    it('returns existing group idempotently without modifying members, auditing, or publishing', async () => {
      const { service, clientQuery, audit, events } = makeService();
      const createEventGroup = (service as unknown as {
        createEventGroup(eventId: string, actor: unknown, body?: unknown): Promise<unknown>;
      }).createEventGroup.bind(service);

      const eventId = randomUUID();
      const convId = randomUUID();

      clientQuery
        .mockResolvedValueOnce({
          rows: [{ id: eventId, host_user_id: user.id, recurrence_rule_id: null, lifecycle_state: 'ACTIVE', title: 'Fictional Puja' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: user.id, person_id: user.personId, can_view: true, can_manage: true }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: convId, conversation_type: 'GROUP', title: 'Fictional Puja', description: '', version: 3 }],
        })
        .mockResolvedValueOnce({
          rows: [{ group_role: 'OWNER', left_at: null, removed_at: null }],
        })
        .mockResolvedValueOnce({
          rows: [{ count: 4 }],
        });

      const result = await createEventGroup(eventId, user);
      expect(result).toEqual({
        id: convId,
        type: 'GROUP',
        eventId,
        title: 'Fictional Puja',
        description: '',
        isParticipant: true,
        myRole: 'OWNER',
        version: 3,
        memberCount: 4,
      });
      expect(audit.recordAuditIntent).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });
  });
});
