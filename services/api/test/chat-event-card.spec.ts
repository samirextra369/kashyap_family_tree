import { randomUUID } from 'crypto';
import { ForbiddenException, ConflictException, BadRequestException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { ChatService } from '../src/modules/chat/chat.service';
import { renderEventCard } from '../src/modules/chat/chat-event-card';

describe('renderEventCard (EVT-10, AC-EVT-10-1)', () => {
  const eventId = randomUUID();

  it('returns neutral { eventId, available: false } with no event fields when event is null or undefined', () => {
    for (const row of [null, undefined]) {
      const card = renderEventCard(eventId, row);
      expect(card).toEqual({ eventId, available: false });
      expect(Object.keys(card).sort()).toEqual(['available', 'eventId']);
    }
  });

  it('renders available timed event card with ISO startsAt, location label, and viewer RSVP', () => {
    const startsAt = new Date('2026-08-15T04:15:00.000Z');
    const card = renderEventCard(eventId, {
      id: eventId,
      title: 'Fictional Bratabandha',
      eventType: 'BRATABANDHA',
      lifecycleState: 'ACTIVE',
      startsAt,
      solarDate: null,
      tithiYearBs: null,
      tithiMonthBs: null,
      tithiPaksha: null,
      tithiNumber: null,
      location: 'Fictional Courtyard',
      myRsvp: 'GOING',
    });

    expect(card).toEqual({
      eventId,
      available: true,
      title: 'Fictional Bratabandha',
      startsAt: '2026-08-15T04:15:00.000Z',
      solarDate: null,
      isAllDay: false,
      tithiYearBs: null,
      tithiMonthBs: null,
      tithiPaksha: null,
      tithiNumber: null,
      location: 'Fictional Courtyard',
      myRsvp: 'GOING',
      eventType: 'BRATABANDHA',
      lifecycleState: 'ACTIVE',
    });
  });

  it('preserves BS-only and Tithi-only event dates without inventing startsAt', () => {
    const bsCard = renderEventCard(eventId, {
      id: eventId,
      title: 'Fictional BS Puja',
      eventType: 'KUL_PUJA',
      lifecycleState: 'ACTIVE',
      startsAt: null,
      solarDate: '2083-01-18',
      tithiYearBs: null,
      tithiMonthBs: null,
      tithiPaksha: null,
      tithiNumber: null,
      location: null,
      myRsvp: null,
    });
    expect(bsCard).toMatchObject({
      eventId,
      available: true,
      startsAt: null,
      solarDate: '2083-01-18',
      isAllDay: true,
      location: null,
      myRsvp: null,
    });

    const tithiCard = renderEventCard(eventId, {
      id: eventId,
      title: 'Fictional Tithi Ceremony',
      eventType: 'SHRADDHA',
      lifecycleState: 'ACTIVE',
      startsAt: null,
      solarDate: null,
      tithiYearBs: 2083,
      tithiMonthBs: 5,
      tithiPaksha: 'KRISHNA',
      tithiNumber: 12,
      location: 'Fictional Riverbank',
      myRsvp: 'MAYBE',
    });
    expect(tithiCard).toMatchObject({
      eventId,
      available: true,
      startsAt: null,
      solarDate: null,
      isAllDay: true,
      tithiYearBs: 2083,
      tithiMonthBs: 5,
      tithiPaksha: 'KRISHNA',
      tithiNumber: 12,
      location: 'Fictional Riverbank',
      myRsvp: 'MAYBE',
    });
  });
});

describe('ChatService event card send and per-viewer read rules (unit)', () => {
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
    const transaction = jest.fn(async (fn: (c: { query: jest.Mock }) => Promise<unknown>) => fn({ query: clientQuery }));
    const db = { query, transaction };
    const audit = { recordAuditIntent: jest.fn() };
    const events = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new ChatService(db as never, audit as never, {} as never, {} as never, undefined, events as never);
    return { service, db, query, clientQuery, transaction, audit, events };
  }

  it('rejects malformed eventId before opening a transaction', async () => {
    const { service, transaction } = makeService();
    await expect(
      service.send(randomUUID(), user as never, { content: 'Hi', eventId: 'not-a-uuid', clientMessageId: randomUUID() }),
    ).rejects.toThrow(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('requires non-empty content when eventId is omitted, and allows empty/omitted content when eventId is provided', async () => {
    const { service } = makeService();
    await expect(
      service.send(randomUUID(), user as never, { content: '', clientMessageId: randomUUID() }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects sender who cannot see the event with neutral 403 and does not insert or publish', async () => {
    const { service, query, clientQuery, events } = makeService();
    const convId = randomUUID();
    const eventId = randomUUID();

    // access() -> participantAccess() uses db.query
    query.mockResolvedValueOnce({ rows: [{ id: convId, conversation_type: 'GROUP', branch_id: null }] });
    clientQuery
      // retry check
      .mockResolvedValueOnce({ rows: [] })
      // eventVisibility check -> empty (not visible)
      .mockResolvedValueOnce({ rows: [] });

    await expect(
      service.send(convId, user as never, { content: 'Share attempt', eventId, clientMessageId: randomUUID() }),
    ).rejects.toThrow(ForbiddenException);
    expect(clientQuery).toHaveBeenCalledTimes(2);
    expect(events.publish).not.toHaveBeenCalled();
  });

  it('rejects retry with mismatched eventId and publishes message signal on valid event card send', async () => {
    const { service, query, clientQuery, events } = makeService();
    const convId = randomUUID();
    const eventId = randomUUID();
    const clientMessageId = randomUUID();

    // Retry mismatch
    query.mockResolvedValueOnce({ rows: [{ id: convId, conversation_type: 'GROUP', branch_id: null }] });
    clientQuery.mockResolvedValueOnce({ rows: [{ id: randomUUID(), message_text: 'Hi', event_id: null }] });

    await expect(
      service.send(convId, user as never, { content: 'Hi', eventId, clientMessageId }),
    ).rejects.toThrow(ConflictException);

    // Valid send
    query.mockReset();
    clientQuery.mockReset();
    query.mockResolvedValueOnce({ rows: [{ id: convId, conversation_type: 'GROUP', branch_id: null }] });
    clientQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: eventId }] })
      .mockResolvedValueOnce({ rows: [{ id: 'msg-1', sequence: 42 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] }) // R1-11: bring a deleted conversation back for everyone
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ user_id: randomUUID() }] });

    const res = await service.send(convId, user as never, { eventId, clientMessageId });
    expect(res).toEqual({ id: 'msg-1', sequence: 42, alreadySent: false });
    expect(events.publish).toHaveBeenCalledWith(convId, 'message', 42);
  });

  it('renders eventCard per viewer on read without adding eventCard to plain or deleted messages', async () => {
    const { service, query } = makeService();
    const convId = randomUUID();
    const visibleEventId = randomUUID();
    const hiddenEventId = randomUUID();

    query
      // access()
      .mockResolvedValueOnce({ rows: [{ id: convId, conversation_type: 'GROUP', branch_id: null }] })
      // messages query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'm3',
            conversationId: convId,
            senderUserId: user.id,
            sequence: 3,
            content: '',
            isDeleted: true,
            createdAt: '2026-05-01T00:00:00.000Z',
            attachment: null,
            readByUserIds: [],
            deliveredToUserIds: [],
            _eventId: null,
          },
          {
            id: 'm2',
            conversationId: convId,
            senderUserId: user.id,
            sequence: 2,
            content: 'Hidden event',
            isDeleted: false,
            createdAt: '2026-05-01T00:00:00.000Z',
            attachment: null,
            readByUserIds: [],
            deliveredToUserIds: [],
            _eventId: hiddenEventId,
          },
          {
            id: 'm1',
            conversationId: convId,
            senderUserId: user.id,
            sequence: 1,
            content: 'Plain text',
            isDeleted: false,
            createdAt: '2026-05-01T00:00:00.000Z',
            attachment: null,
            readByUserIds: [],
            deliveredToUserIds: [],
            _eventId: null,
          },
          {
            id: 'm0',
            conversationId: convId,
            senderUserId: user.id,
            sequence: 0,
            content: 'Visible event',
            isDeleted: false,
            createdAt: '2026-05-01T00:00:00.000Z',
            attachment: null,
            readByUserIds: [],
            deliveredToUserIds: [],
            _eventId: visibleEventId,
          },
        ],
      })
      // visible events batched query: only returns visibleEventId
      .mockResolvedValueOnce({
        rows: [
          {
            id: visibleEventId,
            title: 'Fictional Puja',
            eventType: 'KUL_PUJA',
            lifecycleState: 'ACTIVE',
            startsAt: null,
            solarDate: '2083-02-01',
            tithiYearBs: null,
            tithiMonthBs: null,
            tithiPaksha: null,
            tithiNumber: null,
            location: 'Fictional Temple',
            myRsvp: 'MAYBE',
          },
        ],
      });

    const rows = await service.messages(convId, user as never);
    expect(rows).toHaveLength(4);
    expect(rows[0].eventCard).toMatchObject({ eventId: visibleEventId, available: true, title: 'Fictional Puja', myRsvp: 'MAYBE' });
    expect('eventCard' in rows[1]).toBe(false);
    expect('_eventId' in rows[1]).toBe(false);
    expect(rows[2].eventCard).toEqual({ eventId: hiddenEventId, available: false });
    expect('eventCard' in rows[3]).toBe(false);
  });
});
