import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve, join, relative, isAbsolute, sep, parse } from 'node:path';

const project = resolve(fileURLToPath(new URL('../', import.meta.url)));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = () => new Error('STATUS_WINDOW_PREFERENCE_FAILED');
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.nlink === 1 && b.nlink === 1;

export function createWindowPreference({ threadId, directory = join(project, '.cache', 'desktop-chat-windows') }) {
  if (typeof threadId !== 'string' || !uuid.test(threadId) || typeof directory !== 'string') throw fail();
  directory = resolve(directory);
  const rel = relative(join(project, '.cache'), directory);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw fail();
  const record = join(directory, `${threadId}.json`);
  const lock = join(directory, `${threadId}.lock`);

  async function directories() {
    // Check every ancestor, including the project and its parents, before touching cache data.
    let current = parse(directory).root;
    for (const component of relative(current, directory).split(sep)) {
      current = join(current, component);
      let stat;
      try { stat = await fs.lstat(current); }
      catch (error) {
        if (error.code !== 'ENOENT' || !current.startsWith(project + sep)) throw fail();
        try { await fs.mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = await fs.lstat(current);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail();
    }
    if (await fs.realpath(directory) !== directory) throw fail();
  }

  async function read() {
    let before;
    try { before = await fs.lstat(record); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, hidden: false, generation: 0 };
      throw error;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 1024) throw fail();
    const handle = await fs.open(record, 'r');
    try {
      const opened = await handle.stat();
      if (!same(before, opened) || opened.size > 1024) throw fail();
      const bytes = Buffer.alloc(1025);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 1024) throw fail();
      const state = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      if (!state || Array.isArray(state) || Object.keys(state).length !== 3 || state.version !== 1 ||
          typeof state.hidden !== 'boolean' || !Number.isSafeInteger(state.generation) || state.generation < 0 ||
          !same(opened, await fs.lstat(record))) throw fail();
      return state;
    } finally { await handle.close(); }
  }

  async function serialized(operation, quarantineOnFailure = false) {
    let owner, ownedStat, temporary, tempStat, tempHandle;
    let result, failed = false;
    try {
      await directories();
      for (let attempt = 0; attempt < 30; attempt++) {
        try { owner = await fs.open(lock, 'wx', 0o600); break; }
        catch (error) {
          if (error.code !== 'EEXIST' || attempt === 29) throw error;
          await new Promise(resolve => setTimeout(resolve, 10));
          await directories();
        }
      }
      ownedStat = await owner.stat();
      if (!same(ownedStat, await fs.lstat(lock))) throw fail();
      const state = await read();
      const change = operation(state);
      if (change.write) {
        temporary = join(directory, `.${threadId}.${randomUUID()}.tmp`);
        tempHandle = await fs.open(temporary, 'wx', 0o600);
        tempStat = await tempHandle.stat();
        await tempHandle.writeFile(JSON.stringify(state), 'utf8');
        await tempHandle.sync();
        await tempHandle.close(); tempHandle = undefined;
        await directories();
        if (!same(ownedStat, await fs.lstat(lock)) || !same(tempStat, await fs.lstat(temporary))) throw fail();
        await read(); // Refuse an unsafe destination even while holding the cooperating-writer lock.
        await fs.rename(temporary, record); temporary = undefined;
      }
      result = change.result;
    } catch { failed = true; }
    finally {
      try { await tempHandle?.close(); } catch { failed = true; }
      if (temporary && tempStat) {
        try {
          await directories();
          if (!same(tempStat, await fs.lstat(temporary))) throw fail();
          await fs.unlink(temporary);
        } catch { failed = true; }
      }
      if (owner) {
        try {
          await directories();
          if (!ownedStat || !same(ownedStat, await fs.lstat(lock))) throw fail();
          await owner.close(); owner = undefined;
          // An unconfirmed close must remain conservative across future bridges.
          // Keep our empty lock as a failure fence; never take over an existing lock.
          if (!failed || !quarantineOnFailure) await fs.unlink(lock);
        } catch { failed = true; }
        try { await owner?.close(); } catch { failed = true; }
      }
    }
    if (failed) throw fail();
    return result;
  }

  // shortcut: exclusive local locks serialize cooperating processes; a same-user hostile filesystem
  // replacement is outside Node path checks. Upgrade to OS handle-relative operations for that threat.
  return {
    claim(explicit, { signal } = {}) {
      if (typeof explicit !== 'boolean') return Promise.reject(fail());
      return serialized(state => {
        // Check under the real lock: a canceled delayed claim must not advance
        // the generation after a newer owner has already acquired it.
        if (signal?.aborted) return { write: false, result: { ...state } };
        if (state.hidden && !explicit) return { write: false, result: { ...state } };
        if (state.generation === Number.MAX_SAFE_INTEGER) throw fail();
        state.generation++; state.hidden = false;
        return { write: true, result: { ...state } };
      });
    },
    hide(generation) {
      if (!Number.isSafeInteger(generation) || generation < 1) return Promise.reject(fail());
      return serialized(state => {
        if (state.generation !== generation) return { write: false, result: false };
        state.hidden = true;
        return { write: true, result: true };
      }, true);
    }
  };
}
