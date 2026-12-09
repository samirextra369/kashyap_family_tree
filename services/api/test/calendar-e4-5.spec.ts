import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';

describe('E4-5 Default audience & Both Families preset selection validation (unit)', () => {
  const service = new CalendarAudienceService({} as never, {} as never, {} as never);

  it('AC-EVT-02-1: accepts DEFAULT preset with optional normalized includes/excludes and rejects unknown fields', () => {
    const id1 = randomUUID().toUpperCase();
    const id2 = randomUUID().toUpperCase();
    const user1 = randomUUID().toUpperCase();

    expect(service.selection({ type: 'DEFAULT' })).toEqual({ type: 'DEFAULT' });
    expect(
      service.selection({
        type: 'DEFAULT',
        includePersonIds: [id2, id1, id1],
        excludePersonIds: [],
        includeUserIds: [user1],
      }),
    ).toEqual({
      type: 'DEFAULT',
      includePersonIds: [id1.toLowerCase(), id2.toLowerCase()].sort(),
      includeUserIds: [user1.toLowerCase()],
    });

    expect(() => service.selection({ type: 'DEFAULT', extra: true })).toThrow(BadRequestException);
    expect(() => service.selection({ type: 'DEFAULT', includePersonIds: ['not-a-uuid'] })).toThrow(BadRequestException);
  });

  it('AC-EVT-13-1: accepts BOTH_FAMILIES preset and enforces distinct partners / second partner or custom include', () => {
    const partnerA = randomUUID().toUpperCase();
    const partnerB = randomUUID().toUpperCase();
    const customUser = randomUUID().toUpperCase();

    expect(
      service.selection({
        type: 'BOTH_FAMILIES',
        partnerAPersonId: partnerA,
        partnerBPersonId: partnerB,
      }),
    ).toEqual({
      type: 'BOTH_FAMILIES',
      partnerAPersonId: partnerA.toLowerCase(),
      partnerBPersonId: partnerB.toLowerCase(),
    });

    expect(
      service.selection({
        type: 'BOTH_FAMILIES',
        includeUserIds: [customUser],
      }),
    ).toEqual({
      type: 'BOTH_FAMILIES',
      includeUserIds: [customUser.toLowerCase()],
    });

    // Rejects same person as both partners
    expect(() =>
      service.selection({
        type: 'BOTH_FAMILIES',
        partnerAPersonId: partnerA,
        partnerBPersonId: partnerA,
      }),
    ).toThrow(BadRequestException);

    // Rejects BOTH_FAMILIES with neither partnerBPersonId nor custom includes
    expect(() =>
      service.selection({
        type: 'BOTH_FAMILIES',
        partnerAPersonId: partnerA,
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.selection({
        type: 'BOTH_FAMILIES',
        partnerAPersonId: partnerA,
        partnerBPersonId: partnerB,
        unexpected: 1,
      }),
    ).toThrow(BadRequestException);
  });
});
