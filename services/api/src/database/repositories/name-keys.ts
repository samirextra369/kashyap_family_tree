import { nameKeys, TRANSLIT_VERSION } from '@kashyap/localization';

export const NAME_KEY_VERSION = TRANSLIT_VERSION;

export interface PersonNameKeyColumns {
  nameKey: string | null;
  phoneticKey: string | null;
  version: string;
}

/**
 * Derived matching keys for a person_names row (spec doc 15 section 2). An empty key (for example a name made
 * only of honorifics) is stored as NULL; the row still counts as processed through `version`.
 */
export function personNameKeyColumns(fullName: string): PersonNameKeyColumns {
  const keys = nameKeys(fullName);
  return { nameKey: keys.nameKey || null, phoneticKey: keys.phoneticKey || null, version: NAME_KEY_VERSION };
}
