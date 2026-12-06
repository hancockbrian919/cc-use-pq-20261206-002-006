import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submit } from '../console/client.js';
import { localDocument } from '../console/files.js';
import { frame } from '../console/frame.js';
import { syncPlayer } from '../console/player.js';
import { credentials, provision } from '../console/provision.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';

function plan(now) {
  const rooms = [
    { id: 'main-stage', durationMs: 30_000, retention: 2 },
    { id: 'workshop', durationMs: 60_000, retention: 4 },
  ];
  const actors = [
    ['editor', 'writer'], ['reviewer', 'reviewer'], ['screen', 'player'], ['manager', 'operator'],
    ['screen-trial', 'player', 'trial-screens'], ['screen-field', 'player', 'field-screens'],
  ];
  return {
    version: 1, service: 'fictional-tour', rooms,
    principals: actors.map(([id, role, group]) => ({
      id, name: id, ...(group === undefined ? {} : { group }),
      grants: rooms.map(room => ({ room: room.id, role, from: now - 1000, until: now + 300_000 })),
    })),
  };
}

function change(previous, text) {
  return { cue: 'opening', base: previous, startMs: 0, endMs: 2400, text };
}

const base = mkdtempSync(join(tmpdir(), 'tour-captions-'));
const materials = join(base, 'materials');
const active = join(base, 'gateway.db');
const local = join(base, 'screen.json');
const planTime = Date.now();
provision(plan(planTime), materials);
const config = localDocument(join(materials, 'directory.json'));
const trusted = directory(config);
const open = id => credentials(localDocument(join(materials, id + '.credentials.json'), { private: true }), trusted);
const keys = Object.fromEntries(['editor', 'reviewer', 'screen', 'manager', 'screen-trial', 'screen-field']
  .map(id => [id, open(id)]));
const main = trusted.rooms.get('main-stage');
let url;
const call = (id, room, action, op, input) => submit(url, keys[id], room, action, op, input);
const write = (op, payload) => call('editor', main.id, 'draft', op, payload);
const approve = (op, draft) => call('reviewer', main.id, 'decide', op, { ...draft, decision: 'publish' });
const play = op => syncPlayer(local, url, keys.screen, main, op);

createService(active, config);
let backing;
let server;
async function restart() {
  if (server) {
    await server.close();
    backing.close();
  }
  backing = service(active);
  server = await listen(backing);
  url = server.url;
}

try {
  await restart();
  const sent = change(0, 'Synthetic first caption');
  const { result: original } = await write('first-draft', sent);
  assert.equal((await write('first-draft', sent)).replay, true);
  assert.deepEqual((await play('first-poll')).captions, []);
  await approve('first-review', original);
  const visible = await play('second-poll');
  assert.equal(visible.captions[0].text, sent.text);

  const { result: edited } = await write('new-draft', change(1, 'Synthetic revised caption'));
  assert.equal((await play('draft-not-visible')).captions[0].revision, 1);
  await approve('new-review', edited);
  const { result: withdrawn } = await call('manager', main.id, 'withdraw', 'remove', { cue: 'opening', revision: 2 });
  assert.equal(withdrawn.sequence, 3);
  await restart();
  const caughtUp = await play('catch-up');
  assert.deepEqual(caughtUp.captions, []);
  assert.equal(caughtUp.cursor.after, 3);
  const { result: audit } = await call('manager', main.id, 'verify', 'inspect-room', { head: null });
  assert.equal(audit.sequence, 3);
  await call('manager', main.id, 'block', 'retire-screen', { principal: 'screen', reason: 'lost-device' });
  await assert.rejects(play('blocked-screen'), { code: 'principal-blocked' });
  const untouched = await call('screen', 'workshop', 'playback', 'workshop-poll', { after: null, token: null });
  assert.deepEqual(untouched.result.captions, []);

  // Staged rollout: two device groups trial an adjusted timeline before switching.
  const trialFile = join(base, 'trial-screen.json');
  const fieldFile = join(base, 'field-screen.json');
  const syncTrial = op => syncPlayer(trialFile, url, keys['screen-trial'], main, op);
  const syncField = op => syncPlayer(fieldFile, url, keys['screen-field'], main, op);
  const oldLine = { cue: 'briefing', base: 0, startMs: 1000, endMs: 3000, text: 'Synthetic old timeline' };
  const { result: oldDraft } = await write('briefing-draft', oldLine);
  const { result: oldPub } = await approve('briefing-review', oldDraft);
  const v1 = oldPub.sequence;
  assert.equal((await syncTrial('trial-initial')).captions[0].revision, 1);
  assert.equal((await syncField('field-initial')).captions[0].revision, 1);
  // Enrol both groups at the version they actually run before the candidate arrives.
  await call('manager', main.id, 'deploy', 'hold-trial', { group: 'trial-screens', sequence: v1 });
  await call('manager', main.id, 'deploy', 'hold-field', { group: 'field-screens', sequence: v1 });
  const newLine = { cue: 'briefing', base: 1, startMs: 1500, endMs: 3500, text: 'Synthetic adjusted timeline' };
  const { result: newDraft } = await write('briefing-revised', newLine);
  const { result: newPub } = await approve('briefing-revised-review', newDraft);
  const v2 = newPub.sequence;
  // Approval marks the candidate usable, but both groups still run the old version.
  assert.equal((await syncTrial('trial-still-old')).captions[0].revision, 1);
  assert.equal((await syncField('field-still-old')).captions[0].revision, 1);
  await assert.rejects(call('manager', main.id, 'deploy', 'switch-without-evidence',
    { group: 'trial-screens', sequence: v2 }), { code: 'deployment-evidence' });
  // The trial group previews the candidate and files a correct version witness.
  const { result: previewed } = await call('screen-trial', main.id, 'preview', 'preview-candidate', { sequence: v2 });
  const shown = previewed.captions[0];
  assert.equal(shown.revision, 2);
  const { result: witness } = await call('screen-trial', main.id, 'trial', 'witness-candidate',
    { sequence: v2, position: 2000, observed: { cue: shown.cue, revision: shown.revision, digest: shown.digest } });
  assert.equal(witness.outcome, 'shown');
  // The old-version group keeps syncing and confirms the version it actually runs.
  const fieldNow = await syncField('field-resync');
  const running = fieldNow.captions[0];
  const { result: confirmation } = await call('screen-field', main.id, 'trial', 'confirm-old',
    { sequence: v1, position: 2000, observed: { cue: running.cue, revision: running.revision, digest: running.digest } });
  assert.equal(confirmation.outcome, 'shown');
  // Neither the old-version confirmation nor the other group's witness can switch this group.
  await assert.rejects(call('manager', main.id, 'deploy', 'switch-field-early',
    { group: 'field-screens', sequence: v2 }), { code: 'deployment-evidence' });
  // The trial group switches on its own matching evidence.
  const { result: switched } = await call('manager', main.id, 'deploy', 'switch-trial',
    { group: 'trial-screens', sequence: v2 });
  assert.equal(switched.path, 'trial');
  assert.equal((await syncTrial('trial-switched')).captions[0].revision, 2);
  assert.equal((await syncField('field-unaffected')).captions[0].revision, 1);
  // A real failure: the trial screen's programme time source is stale, so at true
  // position 2000 it rendered what the new version shows at 500 — nothing.
  const live = await syncTrial('trial-live');
  const stale = frame(live, main, 500).caption;
  const { result: failure } = await call('screen-trial', main.id, 'trial', 'witness-failure',
    { sequence: v2, position: 2000, observed: stale && { cue: stale.cue, revision: stale.revision, digest: stale.digest } });
  assert.equal(failure.outcome, 'failed');
  // Before recovery the record shows what each group actually used.
  const { result: duringFailure } = await call('manager', main.id, 'standing', 'standing-during', { group: null });
  const trialDuring = duringFailure.groups.find(group => group.group === 'trial-screens');
  const fieldDuring = duringFailure.groups.find(group => group.group === 'field-screens');
  assert.deepEqual(trialDuring.canRecover, [v1]);
  assert.deepEqual(trialDuring.canSwitch, []);
  assert.deepEqual(fieldDuring.canSwitch, []);
  // Scoped recovery of the failing group only, back to the still-qualified version.
  const { result: recovered } = await call('manager', main.id, 'deploy', 'recover-trial',
    { group: 'trial-screens', sequence: v1 });
  assert.equal(recovered.path, 'recovery');
  const rolledBack = await syncTrial('trial-recovered');
  assert.equal(rolledBack.mode, 'replace');
  assert.equal(rolledBack.captions[0].revision, 1);
  // The group that never switched is not rolled back to anything else.
  assert.equal((await syncField('field-steady')).captions[0].revision, 1);
  // Next eligibility: both groups need fresh matching evidence before any switch.
  const { result: finalStanding } = await call('manager', main.id, 'standing', 'standing-final', { group: null });
  const trialFinal = finalStanding.groups.find(group => group.group === 'trial-screens');
  const fieldFinal = finalStanding.groups.find(group => group.group === 'field-screens');
  assert.deepEqual(trialFinal.history.map(item => item.sequence), [v1, v2, v1]);
  assert.deepEqual(trialFinal.canSwitch, []);
  assert.deepEqual(trialFinal.canRecover, []);
  assert.deepEqual(fieldFinal.canSwitch, []);
  assert.deepEqual(fieldFinal.canRecover, []);
  await assert.rejects(call('manager', main.id, 'deploy', 'switch-after-failure',
    { group: 'trial-screens', sequence: v2 }), { code: 'deployment-evidence' });
  // Editorial approvals and device-level evidence verify independently to the end.
  const { result: finalAudit } = await call('manager', main.id, 'verify', 'inspect-final', { head: null });
  assert.equal(finalAudit.trials, 3);
  assert.equal(finalAudit.deploys, 4);
  process.stdout.write(JSON.stringify({ signedHttp: true, revisions: audit.editions,
    withdrawnBeforeReconnect: caughtUp.captions.length === 0, blockedOnlyInScope: true,
    stagedRollout: {
      trialGroup: { switchedTo: v2, recoveredTo: v1, history: trialFinal.history.map(item => item.sequence) },
      fieldGroup: { stayedOn: v1, nextSwitchEligible: fieldFinal.canSwitch.length > 0 },
      evidence: { trials: finalAudit.trials, deploys: finalAudit.deploys },
    } }, null, 2) + '\n');
} finally {
  if (server) await server.close();
  backing?.close();
  rmSync(base, { recursive: true, force: true });
}
