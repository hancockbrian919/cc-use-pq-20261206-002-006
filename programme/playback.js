import { cmp, digest, hex, insist, integer, shape } from '../protocol/value.js';
import { approved, headOf, snapshotAt } from './versions.js';

function cursorHash(binding, room, sequence) {
  return digest(['tour-captions.playback.v1', binding, room, sequence]);
}

function verifyCursor(raw, binding, room, head) {
  shape(raw, ['after', 'token'], 'playback cursor');
  if (raw.after === null) {
    insist(raw.token === null, 'cursor', 'First connection requires an empty cursor');
    return null;
  }
  const seq = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'playback cursor');
  insist(seq <= head && hex(raw.token, 'playback token') === cursorHash(binding, room, seq),
    'cursor', 'Cursor is not valid for this room and position', 409);
  return seq;
}

function currentDelta(q, room, after, head) {
  const changed = q.all('SELECT sequence,cue FROM output WHERE room=? AND sequence>? AND sequence<=? ORDER BY sequence',
    room, after, head);
  insist(changed.length === head - after && changed.every((item, index) => item.sequence === after + index + 1),
    'playback-integrity', 'Playback sequence is incomplete', 500);
  const final = new Map(changed.map(item => [item.cue, item.sequence]));
  const operations = [];
  for (const [cue, sequence] of final) {
    const row = q.get('SELECT published FROM cues WHERE room=? AND cue=?', room, cue);
    insist(row, 'playback-integrity', 'Playback references an unknown caption', 500);
    if (row.published === null) operations.push({ cue, sequence, caption: null });
    else operations.push({ cue, sequence, caption: approved(q, room, cue, row.published) });
  }
  return operations.sort((a, b) => a.sequence - b.sequence || cmp(a.cue, b.cue));
}

// The version a device group currently runs. Groups without a deployment
// record follow the room head; deployed groups stay on their recorded
// position until an authorized deployment moves them.
function servedPosition(q, room, group) {
  const pinned = q.get('SELECT position FROM device_groups WHERE room=? AND name=?', room, group);
  return pinned?.position ?? null;
}

export function playback(q, room, binding, group, raw) {
  const head = headOf(q, room.id);
  const served = servedPosition(q, room.id, group) ?? head;
  const after = verifyCursor(raw, binding, room.id, head);
  const cursor = { after: served, token: cursorHash(binding, room.id, served) };
  if (after === null) {
    return { room: room.id, mode: 'replace', reason: 'initial', cursor, captions: snapshotAt(q, room.id, served) };
  }
  if (after > served) {
    // The group was recovered to an earlier version: the device must replace
    // its newer local state with the version the group actually runs now.
    return { room: room.id, mode: 'replace', reason: 'rollback', cursor, captions: snapshotAt(q, room.id, served) };
  }
  if (served - after > room.retention) {
    return { room: room.id, mode: 'replace', reason: 'behind-window', cursor, captions: snapshotAt(q, room.id, served) };
  }
  return { room: room.id, mode: 'apply', cursor, changes: currentDelta(q, room.id, after, served) };
}

export function preview(q, room, raw) {
  shape(raw, ['sequence'], 'version preview');
  const sequence = integer(raw.sequence, 0, Number.MAX_SAFE_INTEGER, 'preview version');
  insist(sequence <= headOf(q, room.id), 'preview-version', 'Preview version has not been published', 409);
  return { room: room.id, sequence, captions: snapshotAt(q, room.id, sequence) };
}
