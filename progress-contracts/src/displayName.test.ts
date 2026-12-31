import { describe, expect, it } from 'vitest';
import { getDefaultDisplayName, sanitizeDisplayName } from './displayName';
describe('sanitizeDisplayName', () => {
  it.each(['a', 'Killa_99', 'PVP-PMC', 'x'.repeat(15)])('keeps and trims %s', (name) => {
    expect(sanitizeDisplayName(` ${name} `)).toBe(name);
  });
  it.each([
    'Jane Doe', 'jane@gmail.com', 'x'.repeat(16), 'Jane.Doe', 'Жанна', 'a\nb', '', '  ', 42, null, undefined,
  ])('rejects %j', (value) => {
    expect(sanitizeDisplayName(value)).toBeNull();
  });
});
describe('getDefaultDisplayName', () => {
  it.each([
    ['pvp', 'PVP-PMC-1a2b3c'],
    ['pve', 'PVE-PMC-1a2b3c'],
    ['seasonal', 'SZN-PMC-1a2b3c'],
  ] as const)('generates a valid %s name', (mode, expected) => {
    const name = getDefaultDisplayName(mode, '1a2b3c4d-0000-0000-0000-000000000001');
    expect(name).toBe(expected);
    expect(sanitizeDisplayName(name)).toBe(name);
  });
});
