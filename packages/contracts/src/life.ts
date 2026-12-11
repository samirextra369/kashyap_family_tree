/** R1-8 / LIFE-01: upcoming family birthdays visible to the signed-in member (AD dates only). */
export interface UpcomingBirthdayDto {
  personId: string;
  /** Gregorian celebration date, YYYY-MM-DD (28 Feb for a 29 Feb birth in a non-leap year). */
  date: string;
  daysAway: number;
  /** Primary display name when the member may see the profile; null otherwise. */
  displayName: string | null;
}

export interface UpcomingBirthdaysDto {
  /** False while BIRTHDAY_NOTIFICATIONS_ENABLED is off; items is then empty. */
  enabled: boolean;
  items: UpcomingBirthdayDto[];
}
