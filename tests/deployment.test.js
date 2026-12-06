import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { syncPlayer } from '../console/player.js';
import { directory } from '../protocol/directory.js';
import { caption, createFixture, MAIN, publish } from './harness.js';

const ALPHA = 'screen-alpha';
const BETA = 'screen-beta';

function frameOf(edition) {
  return { cue: edition.cue, revision: edition.revision, digest: edition.digest };
}

// Publishes version 1, enrols both device groups at it, then publishes the
// adjusted version 2. Both groups keep running version 1 until evidence moves them.
function twoVersions(scene) {
  const first = publish(scene, caption('opening', 0, 1000, 3000, 'Version one line'));
  assert.equal(scene.act('manager', MAIN, 'deploy', { group: 'alpha', sequence: 1 }).result.path, 'hold');
  assert.equal(scene.act('manager', MAIN, 'deploy', { group: 'beta', sequence: 1 }).result.path, 'hold');
  const second = publish(scene, caption('opening', 1, 1500, 3500, 'Version two line'));
  return { first, second };
}

const trial = (scene, actor, payload) => scene.act(actor, MAIN, 'trial', payload).result;
const deploy = (scene, group, sequence) => scene.act('manager', MAIN, 'deploy', { group, sequence }).result;
const standing = (scene, group = null) => scene.act('manager', MAIN, 'standing', { group }).result;
const play = (scene, actor, cursor = { after: null, token: null }) => scene.act(actor, MAIN, 'playback', cursor).result;

test('switching a device group requires its own trial evidence for the exact version', t => {
  const scene = createFixture(t);
  const { first, second } = twoVersions(scene);
  // Both groups are pinned at version 1 although version 2 is approved and published.
  assert.equal(play(scene, ALPHA).captions[0].revision, 1);
  assert.equal(play(scene, BETA).captions[0].revision, 1);
  // The approved-candidate marker alone cannot move any group.
  assert.throws(() => deploy(scene, 'alpha', 2), { code: 'deployment-evidence' });
  // The old-version group confirms what it actually runs.
  assert.equal(trial(scene, BETA, { sequence: 1, position: 2000, observed: frameOf(first) }).outcome, 'shown');
  // A confirmation of the old version cannot support switching to the new one.
  assert.throws(() => deploy(scene, 'beta', 2), { code: 'deployment-evidence' });
  // The trial group files a correct witness of the new version.
  assert.equal(trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) }).outcome, 'shown');
  // A report that does not match the version's real content is recorded as a failure.
  assert.equal(trial(scene, BETA, { sequence: 2, position: 2000, observed: frameOf(first) }).outcome, 'failed');
  // The trial group's witness cannot be borrowed by the other group.
  assert.throws(() => deploy(scene, 'beta', 2), { code: 'deployment-evidence' });
  // The trial group switches on its own evidence; the other group is untouched.
  assert.equal(deploy(scene, 'alpha', 2).path, 'trial');
  assert.equal(play(scene, ALPHA).captions[0].revision, 2);
  assert.equal(play(scene, BETA).captions[0].revision, 1);
  const health = scene.audit();
  assert.equal(health.trials, 3);
  assert.equal(health.deploys, 3);
});

test('a verified failure allows scoped recovery while the other group keeps its version', t => {
  const scene = createFixture(t);
  const { first, second } = twoVersions(scene);
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) });
  deploy(scene, 'alpha', 2);
  const ahead = play(scene, ALPHA);
  assert.equal(ahead.cursor.after, 2);
  // A real failure on the switched group: nothing showed where a caption belongs.
  assert.equal(trial(scene, ALPHA, { sequence: 2, position: 2000, observed: null }).outcome, 'failed');
  // Recovery is scoped to the failing group and to a still-qualified version it ran.
  const recovered = deploy(scene, 'alpha', 1);
  assert.equal(recovered.path, 'recovery');
  const back = play(scene, ALPHA, ahead.cursor);
  assert.equal(back.mode, 'replace');
  assert.equal(back.reason, 'rollback');
  assert.equal(back.cursor.after, 1);
  assert.equal(back.captions[0].digest, first.digest);
  // The group that never switched keeps syncing and reporting its own results.
  assert.equal(play(scene, BETA).captions[0].digest, first.digest);
  assert.equal(trial(scene, BETA, { sequence: 1, position: 2000, observed: frameOf(first) }).outcome, 'shown');
  // The record shows what each group actually used before the recovery.
  const view = standing(scene, 'alpha').groups[0];
  assert.deepEqual(view.history.map(item => item.sequence), [1, 2, 1]);
  assert.deepEqual(view.history.map(item => item.path), ['hold', 'trial', 'recovery']);
  // Next eligibility: the failed version needs fresh evidence; nothing else is open.
  assert.deepEqual(view.canSwitch, []);
  assert.deepEqual(view.canRecover, []);
  assert.throws(() => deploy(scene, 'alpha', 2), { code: 'deployment-evidence' });
  // A fresh successful trial of the same version re-opens the switch.
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) });
  assert.equal(deploy(scene, 'alpha', 2).path, 'trial');
  assert.equal(scene.audit().trials, 4);
});

test('recovery also opens when the current version is withdrawn, and unqualified versions cannot be entered', t => {
  const scene = createFixture(t);
  const { second } = twoVersions(scene);
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) });
  trial(scene, BETA, { sequence: 2, position: 2000, observed: frameOf(second) });
  deploy(scene, 'alpha', 2);
  scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision: 2 });
  // Version 2 is no longer qualified: beta's earlier success cannot enter it.
  assert.throws(() => deploy(scene, 'beta', 2), { code: 'deployment-evidence' });
  // Alpha's current version is disqualified, so recovery needs no failure report.
  assert.equal(standing(scene, 'alpha').groups[0].qualified, false);
  assert.equal(deploy(scene, 'alpha', 1).path, 'recovery');
  assert.equal(play(scene, ALPHA).captions[0].revision, 1);
});

test('trial and deployment records are re-verified against the ledger', t => {
  const scene = createFixture(t);
  const { second } = twoVersions(scene);
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) });
  deploy(scene, 'alpha', 2);
  const health = scene.audit();
  assert.equal(health.trials, 1);
  assert.equal(health.deploys, 3);
  const revise = (sql, ...args) => {
    const db = new DatabaseSync(scene.database);
    try {
      assert.equal(db.prepare(sql).run(...args).changes, 1);
    } finally {
      db.close();
    }
  };
  revise("UPDATE trials SET outcome='failed' WHERE room=?", MAIN);
  assert.throws(() => scene.audit(), { code: 'ledger-projection' });
  revise("UPDATE trials SET outcome='shown' WHERE room=?", MAIN);
  assert.deepEqual(scene.audit(MAIN, health.head), health);
  revise("UPDATE deploys SET path='hold' WHERE room=? AND path='trial'", MAIN);
  assert.throws(() => scene.audit(), { code: 'ledger-projection' });
});

test('grouped players roll back over the loopback service after a recovery', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  const file = join(scene.base, 'alpha-screen.json');
  const room = scene.trust.rooms.get(MAIN);
  const sync = operation => syncPlayer(file, url, scene.keys[ALPHA], room, operation);
  const { second } = twoVersions(scene);
  const initial = await sync('sync-initial');
  assert.equal(initial.mode, 'replace');
  assert.equal(initial.captions[0].revision, 1);
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: frameOf(second) });
  deploy(scene, 'alpha', 2);
  const switched = await sync('sync-switched');
  assert.equal(switched.mode, 'apply');
  assert.equal(switched.captions[0].revision, 2);
  trial(scene, ALPHA, { sequence: 2, position: 2000, observed: null });
  deploy(scene, 'alpha', 1);
  const recovered = await sync('sync-recovered');
  assert.equal(recovered.mode, 'replace');
  assert.equal(recovered.cursor.after, 1);
  assert.equal(recovered.captions[0].revision, 1);
  const again = await sync('sync-steady');
  assert.equal(again.mode, 'apply');
  assert.equal(again.captions[0].revision, 1);
});

test('preview, standing and deploy keep their roles and bounds', t => {
  const scene = createFixture(t);
  const { second } = twoVersions(scene);
  assert.equal(scene.act(ALPHA, MAIN, 'preview', { sequence: 2 }).result.captions[0].digest, second.digest);
  assert.throws(() => scene.act('editor', MAIN, 'preview', { sequence: 2 }), { code: 'forbidden' });
  assert.throws(() => scene.act(ALPHA, MAIN, 'preview', { sequence: 3 }), { code: 'preview-version' });
  assert.throws(() => trial(scene, ALPHA, { sequence: 3, position: 100, observed: null }), { code: 'trial-version' });
  assert.throws(() => scene.act('independent', MAIN, 'standing', { group: null }), { code: 'forbidden' });
  assert.throws(() => deploy(scene, 'other-screen', 2), { code: 'group-unknown' });
  assert.throws(() => deploy(scene, 'alpha', 3), { code: 'deploy-version' });
  const all = standing(scene);
  const alpha = all.groups.find(group => group.group === 'alpha');
  assert.equal(alpha.pinned, true);
  assert.equal(alpha.position, 1);
  assert.equal(alpha.qualified, true);
  assert.deepEqual(alpha.trials, []);
  // A group-less player principal is its own group and still follows the room head.
  const own = all.groups.find(group => group.group === 'screen');
  assert.equal(own.pinned, false);
  assert.equal(own.position, 2);
});

test('device groups are validated as directory identifiers', t => {
  const scene = createFixture(t);
  const grouped = scene.plan.principals.find(item => item.id === 'screen-alpha');
  assert.equal(directory(scene.document).principals.get('screen-alpha').record.group, 'alpha');
  const invalid = structuredClone(scene.plan);
  invalid.principals.find(item => item.id === grouped.id).group = 'Not A Group';
  assert.throws(() => directory({ ...invalid, principals: invalid.principals.map(item => ({ ...item, key: scene.document.principals.find(p => p.id === item.id).key })) }),
    { code: 'identifier' });
});
