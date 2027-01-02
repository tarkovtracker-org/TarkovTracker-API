type NamedGameMode = 'pvp' | 'pve' | 'seasonal';
const MODE_PREFIXES: Record<NamedGameMode, string> = { pvp: 'PVP', pve: 'PVE', seasonal: 'SZN' };
// The database enforces the same rule on write; names saved before it are treated as unset.
const DISPLAY_NAME = /^[A-Za-z0-9_-]{1,15}$/;
/** The trimmed name when it follows the display-name rule, otherwise `null`. */
export const sanitizeDisplayName = (value: unknown): string | null => {
  const name = typeof value === 'string' ? value.trim() : '';
  return DISPLAY_NAME.test(name) ? name : null;
};
/**
 * Generated name for a player who has not chosen one. Never fall back to the login account's
 * provider name or email: teammates can read display names.
 */
export const getDefaultDisplayName = (mode: NamedGameMode, userId: string): string =>
  `${MODE_PREFIXES[mode]}-PMC-${userId.substring(0, 6)}`;
