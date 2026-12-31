import { describe, expect, it } from 'vitest';
import { resolveDisplayName } from '../utils/display-name';
const userId = '1a2b3c4d-0000-0000-0000-000000000001';
describe('resolveDisplayName', () => {
  it.each(['a', 'Killa_99', 'PVP-PMC', 'x'.repeat(15)])('keeps the chosen name %s', (name) => {
    expect(resolveDisplayName(` ${name} `, 'pvp', userId)).toBe(name);
  });
  it.each([
    'Jane Doe', 'jane@gmail.com', 'x'.repeat(16), 'Jane.Doe', 'Жанна', '', '  ', 42, null, undefined,
  ])('replaces %j', (value) => {
    expect(resolveDisplayName(value, 'pvp', userId)).toBe('PVP-PMC-1a2b3c');
  });
  it('generates a name that satisfies the rule in every mode', () => {
    const names = (['pvp', 'pve', 'seasonal'] as const).map((mode) => resolveDisplayName(null, mode, userId));
    expect(names).toEqual(['PVP-PMC-1a2b3c', 'PVE-PMC-1a2b3c', 'SZN-PMC-1a2b3c']);
    for (const name of names) expect(resolveDisplayName(name, 'pvp', 'other')).toBe(name);
  });
});
