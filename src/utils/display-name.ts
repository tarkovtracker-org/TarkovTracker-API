import type { GameMode } from '../types';
const MODE_PREFIXES: Record<GameMode, string> = { pvp: 'PVP', pve: 'PVE', seasonal: 'SZN' };
// The website and database enforce the same rule; names saved before it are treated as unset.
const DISPLAY_NAME = /^[A-Za-z0-9_-]{1,15}$/;
/**
 * The player's chosen name, or a generated one matching the website. Never fall back to the login
 * account's provider name or email: teammates can read this value.
 */
export const resolveDisplayName = (stored: unknown, gameMode: GameMode, userId: string): string => {
  const name = typeof stored === 'string' ? stored.trim() : '';
  return DISPLAY_NAME.test(name)
    ? name
    : `${MODE_PREFIXES[gameMode]}-PMC-${userId.substring(0, 6)}`;
};
