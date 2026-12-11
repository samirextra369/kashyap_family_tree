import {
  adBirthdayCelebrationDate, birthMonthDaysCelebratedOn, birthdayDueAt, birthdayEligibleSubject,
  birthdaySendWindow, recipientMaySeeBirthday,
} from '../src/modules/calendar/birthday-policy';
import { notificationCategoryEnabled } from '../src/modules/notifications/notification-policy';
import { loadAppConfig } from '../src/platform/config/app-config';

const living = { livingStatus: 'LIVING', isArchived: false, privacyRedactedAt: null, birthDateAd: '1990-05-10' };

describe('R1-8 LIFE-02 AD leap-day rule', () => {
  it('celebrates 29 Feb on 28 Feb in non-leap years and 29 Feb in leap years', () => {
    expect(adBirthdayCelebrationDate('1992-02-29', 2027)).toBe('2027-02-28');
    expect(adBirthdayCelebrationDate('1992-02-29', 2028)).toBe('2028-02-29');
    expect(adBirthdayCelebrationDate('1992-02-29', 2100)).toBe('2100-02-28');
    expect(adBirthdayCelebrationDate('1992-02-29', 2000)).toBe('2000-02-29');
  });
  it('matches 29 Feb births when the civil date is 28 Feb of a non-leap year only', () => {
    expect(birthMonthDaysCelebratedOn('2027-02-28')).toEqual(['02-28', '02-29']);
    expect(birthMonthDaysCelebratedOn('2028-02-28')).toEqual(['02-28']);
    expect(birthMonthDaysCelebratedOn('2028-02-29')).toEqual(['02-29']);
  });
  it('has no birthday in or before the birth year, or without a valid AD date', () => {
    expect(adBirthdayCelebrationDate('1990-05-10', 1990)).toBeNull();
    expect(adBirthdayCelebrationDate(null, 2027)).toBeNull();
    expect(adBirthdayCelebrationDate('1990-02-30', 2027)).toBeNull();
  });
});

describe('R1-8 LIFE-01 eligibility', () => {
  it('accepts a living, unarchived, unredacted person with an exact AD date', () => {
    expect(birthdayEligibleSubject(living)).toBe(true);
  });
  it('never schedules BS-only or year-only dates (no AD date)', () => {
    expect(birthdayEligibleSubject({ ...living, birthDateAd: null })).toBe(false);
  });
  it('stops for deceased, death records, archived and privacy-redacted persons', () => {
    expect(birthdayEligibleSubject({ ...living, livingStatus: 'DECEASED' })).toBe(false);
    expect(birthdayEligibleSubject({ ...living, deathDateAd: '2020-01-01' })).toBe(false);
    expect(birthdayEligibleSubject({ ...living, deathYearBs: 2077 })).toBe(false);
    expect(birthdayEligibleSubject({ ...living, isArchived: true })).toBe(false);
    expect(birthdayEligibleSubject({ ...living, privacyRedactedAt: new Date() })).toBe(false);
  });
});

describe('R1-8 scheduling and quiet hours', () => {
  it('is due at 08:00 Asia/Kathmandu', () => {
    expect(birthdayDueAt('2027-05-10').toISOString()).toBe('2027-05-10T02:15:00.000Z');
  });
  it('is sendable only on the Nepal day and outside 21:00-07:00', () => {
    expect(birthdaySendWindow('2027-05-10', new Date('2027-05-10T02:15:00Z'))).toBe('DUE'); // 08:00
    expect(birthdaySendWindow('2027-05-10', new Date('2027-05-10T15:00:00Z'))).toBe('DUE'); // 20:45
    expect(birthdaySendWindow('2027-05-10', new Date('2027-05-10T15:30:00Z'))).toBe('EXPIRED'); // 21:15
    expect(birthdaySendWindow('2027-05-10', new Date('2027-05-10T00:30:00Z'))).toBe('EXPIRED'); // 06:15
    expect(birthdaySendWindow('2027-05-10', new Date('2027-05-11T03:00:00Z'))).toBe('EXPIRED'); // next day
  });
});

describe('R1-8 recipient visibility and minors', () => {
  const base = { dobVisibility: 'VERIFIED_COMMUNITY', profileVisibility: 'VERIFIED_COMMUNITY', minor: false, distance: 3, relativesMaxDistance: 2 };
  it('adults follow dob visibility', () => {
    expect(recipientMaySeeBirthday(base)).toBe(true);
    expect(recipientMaySeeBirthday({ ...base, dobVisibility: 'PRIVATE' })).toBe(false);
    expect(recipientMaySeeBirthday({ ...base, dobVisibility: 'IMMEDIATE_FAMILY' })).toBe(false);
    expect(recipientMaySeeBirthday({ ...base, dobVisibility: 'IMMEDIATE_FAMILY', distance: 1 })).toBe(true);
    expect(recipientMaySeeBirthday({ ...base, dobVisibility: 'RELATIVES' })).toBe(false);
    expect(recipientMaySeeBirthday({ ...base, dobVisibility: 'RELATIVES', distance: 2 })).toBe(true);
    expect(recipientMaySeeBirthday({ ...base, profileVisibility: 'PRIVATE' })).toBe(false);
  });
  it('minors or uncertain age reach only verified immediate family', () => {
    expect(recipientMaySeeBirthday({ ...base, minor: true, distance: 2 })).toBe(false);
    expect(recipientMaySeeBirthday({ ...base, minor: true, distance: null })).toBe(false);
    expect(recipientMaySeeBirthday({ ...base, minor: true, distance: 1 })).toBe(true);
    expect(recipientMaySeeBirthday({ ...base, minor: true, distance: 1, dobVisibility: 'PRIVATE' })).toBe(false);
  });
});

describe('R1-8 preference and switch', () => {
  it('birthday category toggle defaults on and can be turned off', () => {
    expect(notificationCategoryEnabled('BIRTHDAY_TODAY', {})).toBe(true);
    expect(notificationCategoryEnabled('BIRTHDAY_TODAY', { birthdays_enabled: false })).toBe(false);
  });
  it('kill switch defaults off', () => {
    expect(loadAppConfig({}).birthdays).toEqual({ enabled: false });
    expect(loadAppConfig({ BIRTHDAY_NOTIFICATIONS_ENABLED: 'true' }).birthdays).toEqual({ enabled: true });
  });
});
