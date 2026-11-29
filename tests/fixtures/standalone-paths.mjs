import path from 'node:path';
import {mkdir, lstat} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';

export function socketBudget(platform, addresses) {
  const lengths = addresses.map(value => Buffer.byteLength(value, 'utf8'));
  const capacity = {linux:108, darwin:104}[platform];
  const safe = platform === 'win32' || (capacity !== undefined && lengths.every(length => length + 1 <= capacity));
  return {safe, reason:`platform=${platform} socketBytes=${lengths.join(',')} capacity=${capacity ?? 'unknown'} (including trailing NUL)`};
}

export async function shortMirrorRoot(projectRoot) {
  const cache = path.join(projectRoot, '.cache');
  try { await mkdir(cache); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(cache);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('unsafe fixture cache');
  // Exclusive creation; even a random collision must never reuse another fixture.
  for (let attempt = 0; attempt < 100; attempt++) {
    const root = path.join(cache, randomBytes(2).toString('hex').slice(0, 3));
    try { await mkdir(root); return root; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw Error('fixture root collision limit');
}
