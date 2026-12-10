// Stockjack room persistence: one JSON file per room code under <dir>/rooms/.
// Writes are atomic (tmp file + fsync + rename) and debounced per room. flush() writes now
// (used right before/after a chain tx is sent so a crash can never lose a tx hash).
// Files are kept for keepMs (15 days) after their last save so players can still claim.
import fs from 'node:fs';
import path from 'node:path';

export function createStore(dir, { keepMs = 15 * 864e5, debounceMs = 500, log = console.log } = {}) {
  const roomsDir = path.join(dir, 'rooms');
  fs.mkdirSync(roomsDir, { recursive: true });
  const pending = new Map(); // code -> room (latest object to write)
  const timers = new Map();  // code -> timeout
  const valid = code => typeof code === 'string' && /^[A-Z0-9]{4}$/.test(code);
  const file = code => path.join(roomsDir, code + '.json');

  function writeNow(room) {
    const f = file(room.code), tmp = `${f}.${process.pid}.tmp`;
    const data = JSON.stringify({ v: 1, savedAt: Date.now(), room });
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, f);
  }
  function cancel(code) { clearTimeout(timers.get(code)); timers.delete(code); pending.delete(code); }

  /** Debounced save of the room (last object for a code wins). */
  function save(room) {
    if (!valid(room?.code)) return;
    pending.set(room.code, room);
    if (timers.has(room.code)) return;
    timers.set(room.code, setTimeout(() => {
      const r = pending.get(room.code); cancel(room.code);
      if (r) try { writeNow(r); } catch (e) { log('store: save failed ' + room.code + ': ' + e.message); }
    }, debounceMs));
  }
  /** Write now: one room, or every pending room when called without args. */
  function flush(room) {
    const list = room ? [room] : [...pending.values()];
    for (const r of list) { cancel(r.code); try { writeNow(r); } catch (e) { log('store: flush failed ' + r.code + ': ' + e.message); } }
  }
  /** Read a room from disk, or null (missing, corrupt or expired). */
  function load(code) {
    if (!valid(code)) return null;
    let j; try { j = JSON.parse(fs.readFileSync(file(code), 'utf8')); } catch { return null; }
    if (!j?.room || Date.now() - (j.savedAt || 0) > keepMs) { remove(code); return null; }
    return j.room;
  }
  const exists = code => valid(code) && fs.existsSync(file(code));
  function remove(code) { cancel(code); try { fs.unlinkSync(file(code)); } catch {} }
  /** [{code, savedAt}] of every room file on disk (mtime based, cheap). */
  function list() {
    const out = [];
    for (const n of fs.readdirSync(roomsDir)) {
      const m = /^([A-Z0-9]{4})\.json$/.exec(n); if (!m) continue;
      try { out.push({ code: m[1], savedAt: fs.statSync(path.join(roomsDir, n)).mtimeMs }); } catch {}
    }
    return out;
  }
  /** Delete expired room files and leftover tmp files. */
  function prune(isLive = () => false) {
    const now = Date.now(); let n = 0;
    for (const name of fs.readdirSync(roomsDir)) {
      const f = path.join(roomsDir, name);
      let st; try { st = fs.statSync(f); } catch { continue; }
      const code = name.slice(0, 4);
      if (name.endsWith('.tmp') ? now - st.mtimeMs > 60e3 : (now - st.mtimeMs > keepMs && !isLive(code) && !pending.has(code))) { try { fs.unlinkSync(f); n++; } catch {} }
    }
    return n;
  }
  return { save, flush, load, exists, remove, list, prune, dir: roomsDir };
}
