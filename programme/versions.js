import { cmp, insist } from '../protocol/value.js';
import { loadEdition, readEdition } from './edition.js';

export function headOf(q, room) {
  const state = q.get('SELECT sequence FROM rooms WHERE name=?', room);
  insist(state, 'room-integrity', 'Programme room is absent from the store', 500);
  return state.sequence;
}

export function approved(q, room, cue, revision) {
  const item = loadEdition(q, room, cue, revision);
  const proof = q.get('SELECT digest,disposition FROM reviews WHERE room=? AND cue=? AND revision=?', room, cue, revision);
  insist(proof?.disposition === 'publish' && proof.digest === item.digest, 'publication-integrity',
    'Playback contains an edition without its matching approval', 500);
  return readEdition(item);
}

// Replays the publication ledger up to a sequence position. `visible` is the
// caption set of that programme version; `withdrawn` holds every cue:revision
// that was taken down by a withdrawal at or before that position.
function replayOutput(q, room, upto) {
  const rows = q.all('SELECT cue,revision FROM output WHERE room=? AND sequence<=? ORDER BY sequence', room, upto);
  const visible = new Map();
  const withdrawn = new Set();
  for (const row of rows) {
    if (row.revision === null) {
      const current = visible.get(row.cue);
      if (current !== undefined) withdrawn.add(row.cue + ':' + current);
      visible.delete(row.cue);
    } else {
      visible.set(row.cue, row.revision);
    }
  }
  return { visible, withdrawn };
}

export function snapshotAt(q, room, sequence) {
  const { visible } = replayOutput(q, room, sequence);
  const items = [...visible.entries()].map(([cue, revision]) => approved(q, room, cue, revision));
  items.sort((a, b) => a.startMs - b.startMs || cmp(a.cue, b.cue));
  let until = 0;
  for (const item of items) {
    insist(item.startMs >= until, 'publication-integrity', 'Published snapshot contains inconsistent captions', 500);
    until = item.endMs;
  }
  return items;
}

// The frame a correct device shows at a programme position of a version.
export function frameAt(q, room, sequence, position) {
  const found = snapshotAt(q, room, sequence).find(item => item.startMs <= position && position < item.endMs);
  return found ? { cue: found.cue, revision: found.revision, digest: found.digest } : null;
}

export function framesEqual(a, b) {
  if (a === null || b === null) return a === b;
  return a.cue === b.cue && a.revision === b.revision && a.digest === b.digest;
}

// A version stays qualified while none of its visible captions were withdrawn
// as of `upto`. Superseded revisions stay qualified; withdrawn ones do not.
export function qualifiedAt(q, room, sequence, upto) {
  const { visible } = replayOutput(q, room, sequence);
  const { withdrawn } = replayOutput(q, room, upto);
  for (const [cue, revision] of visible) {
    if (withdrawn.has(cue + ':' + revision)) return false;
  }
  return true;
}
