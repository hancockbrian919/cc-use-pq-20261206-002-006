import { append } from '../journal/audit.js';
import { hex, insist, integer, shape, slug, stable } from '../protocol/value.js';
import { frameAt, framesEqual, headOf } from './versions.js';

function observedFrame(raw) {
  shape(raw, ['cue', 'revision', 'digest'], 'observed frame');
  return {
    cue: slug(raw.cue, 'observed cue'),
    revision: integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'observed revision'),
    digest: hex(raw.digest, 'observed digest'),
  };
}

// Records what a device actually showed at a programme position of a version.
// The gateway derives the outcome itself: the witnessed frame either matches
// the version's real content at that position ('shown') or it does not
// ('failed'). Evidence is bound to the submitting principal's device group
// and to the exact version, so it can never be credited to another group or
// another version.
export function recordTrial(q, room, actor, group, raw, now) {
  shape(raw, ['sequence', 'position', 'observed'], 'trial evidence');
  const sequence = integer(raw.sequence, 0, Number.MAX_SAFE_INTEGER, 'trial version');
  insist(sequence <= headOf(q, room.id), 'trial-version', 'Trial version has not been published', 409);
  const position = integer(raw.position, 0, room.durationMs, 'programme position');
  const observed = raw.observed === null ? null : observedFrame(raw.observed);
  const expected = frameAt(q, room.id, sequence, position);
  const outcome = framesEqual(observed, expected) ? 'shown' : 'failed';
  const entry = append(q, room.id, now, actor, 'trial', group, { sequence, position, observed, expected, outcome });
  q.run('INSERT INTO trials VALUES (?,?,?,?,?,?,?,?,?,?)', room.id, entry.number, group, sequence, position,
    observed === null ? null : stable(observed), expected === null ? null : stable(expected), outcome, actor, now);
  return { room: room.id, group, sequence, position, outcome, observed, expected, number: entry.number };
}
