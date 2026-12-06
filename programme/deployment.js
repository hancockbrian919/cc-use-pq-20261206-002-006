import { append } from '../journal/audit.js';
import { cmp, insist, integer, shape, slug } from '../protocol/value.js';
import { headOf, qualifiedAt } from './versions.js';

// Device groups known to the directory: every player principal belongs to its
// declared group, or to a group of its own when none is declared.
export function knownGroups(trust, room) {
  const groups = new Set();
  for (const { record } of trust.principals.values()) {
    if (record.grants.some(grant => grant.room === room && grant.role === 'player')) {
      groups.add(record.group ?? record.id);
    }
  }
  return groups;
}

// The single rule that authorizes moving a device group to a version. It is
// evaluated identically by the live deploy action and by ledger reconcile:
//  - hold: the group already runs the target (records or re-affirms the pin);
//  - trial: this group's latest trial of the target version showed it
//    correctly, and the target is still qualified;
//  - recovery: the group's current version has a recorded failure or is no
//    longer qualified, and the target is a still-qualified version the group
//    actually ran before.
// Evidence from another group or for another version never authorizes a move.
export function deployAuthorization(view, group, target) {
  if (!Number.isSafeInteger(target) || target < 0 || target > view.head) return null;
  const effective = view.positionOf(group) ?? view.head;
  if (target === effective) return { path: 'hold', trial: null };
  const shown = view.latestTrial(group, target);
  if (shown?.outcome === 'shown' && view.qualified(target)) return { path: 'trial', trial: shown.number };
  if (view.positionOf(group) !== undefined) {
    const current = view.latestTrial(group, effective);
    const disqualified = !view.qualified(effective);
    if ((current?.outcome === 'failed' || disqualified) && view.qualified(target) && view.used(group, target)) {
      return { path: 'recovery', trial: current?.outcome === 'failed' ? current.number : null };
    }
  }
  return null;
}

function liveView(q, room, head) {
  return {
    head,
    positionOf: group => q.get('SELECT position FROM device_groups WHERE room=? AND name=?', room.id, group)?.position,
    latestTrial: (group, sequence) => q.get(
      'SELECT outcome,number FROM trials WHERE room=? AND name=? AND sequence=? ORDER BY number DESC LIMIT 1',
      room.id, group, sequence),
    qualified: sequence => qualifiedAt(q, room.id, sequence, head),
    used: (group, sequence) =>
      !!q.get('SELECT 1 FROM deploys WHERE room=? AND name=? AND position=? LIMIT 1', room.id, group, sequence),
  };
}

export function deploy(q, trust, room, actor, raw, now) {
  shape(raw, ['group', 'sequence'], 'deployment');
  const group = slug(raw.group, 'device group');
  insist(knownGroups(trust, room.id).has(group), 'group-unknown', 'Device group has no player in this room', 404);
  const target = integer(raw.sequence, 0, Number.MAX_SAFE_INTEGER, 'deployment version');
  const head = headOf(q, room.id);
  insist(target <= head, 'deploy-version', 'Deployment version has not been published', 409);
  const view = liveView(q, room, head);
  const auth = deployAuthorization(view, group, target);
  insist(auth, 'deployment-evidence',
    'This group has no matching trial evidence or recovery basis for that version', 409);
  const from = view.positionOf(group) ?? head;
  const entry = append(q, room.id, now, actor, 'deploy', group, { from, to: target, path: auth.path, trial: auth.trial });
  q.run('INSERT INTO deploys VALUES (?,?,?,?,?,?,?,?,?)',
    room.id, entry.number, group, from, target, auth.path, auth.trial, actor, now);
  q.run(`INSERT INTO device_groups VALUES (?,?,?,?) ON CONFLICT(room,name)
    DO UPDATE SET position=excluded.position, updated=excluded.updated`, room.id, group, target, now);
  return { room: room.id, group, from, to: target, path: auth.path, trial: auth.trial, head };
}

export function standing(q, trust, room, raw) {
  shape(raw, ['group'], 'deployment standing');
  const only = raw.group === null ? null : slug(raw.group, 'device group');
  const head = headOf(q, room.id);
  const names = knownGroups(trust, room.id);
  for (const row of q.all('SELECT name FROM device_groups WHERE room=?', room.id)) names.add(row.name);
  for (const row of q.all('SELECT DISTINCT name FROM trials WHERE room=?', room.id)) names.add(row.name);
  const view = liveView(q, room, head);
  const groups = [];
  for (const name of [...names].sort(cmp)) {
    if (only !== null && name !== only) continue;
    const pinned = q.get('SELECT position,updated FROM device_groups WHERE room=? AND name=?', room.id, name);
    const position = pinned?.position ?? head;
    const trials = q.all(`SELECT sequence,outcome,number,occurred FROM trials t WHERE room=? AND name=?
      AND number=(SELECT MAX(number) FROM trials WHERE room=t.room AND name=t.name AND sequence=t.sequence)
      ORDER BY sequence`, room.id, name);
    const history = q.all('SELECT position,path,trial,occurred FROM deploys WHERE room=? AND name=? ORDER BY number',
      room.id, name);
    const canSwitch = [];
    const canRecover = [];
    for (let candidate = 0; candidate <= head; candidate += 1) {
      if (candidate === position) continue;
      const auth = deployAuthorization(view, name, candidate);
      if (auth?.path === 'trial') canSwitch.push(candidate);
      else if (auth?.path === 'recovery') canRecover.push(candidate);
    }
    groups.push({
      group: name,
      pinned: pinned !== undefined,
      position,
      updated: pinned?.updated ?? null,
      qualified: view.qualified(position),
      trials: trials.map(row => ({ sequence: row.sequence, outcome: row.outcome, at: row.occurred, number: row.number })),
      history: history.map(row => ({ sequence: row.position, path: row.path, trial: row.trial ?? null, at: row.occurred })),
      canSwitch,
      canRecover,
    });
  }
  return { room: room.id, head, groups };
}
