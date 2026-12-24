process.env.ADMIN_USER = 'ops-admin';
process.env.HUBOT_LOG_LEVEL = 'error';

require('coffee-script/register');

const assert = require('assert');
const path = require('path');
const {Robot, TextMessage} = require('hubot');

const STORE_KEY = 'hubot-schedule-helper-HTTPJob:schedule';
const SCRIPTS = path.join(__dirname, '..', 'scripts');
const BOT = 'caari';
const FIRE_DELAY = 1000;

function soon() {
  return new Date(Date.now() + FIRE_DELAY).toISOString();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function afterFire() {
  return wait(FIRE_DELAY + 500);
}

describe('jobScript schedule commands', function () {
  this.timeout(10000);

  let robot;
  let deliveries;
  let owner;
  let member;
  let admin;

  function say(user, text) {
    return new Promise((resolve) => {
      robot.receive(new TextMessage(user, BOT + ' ' + text), () => setImmediate(resolve));
    });
  }

  function storedJobs() {
    return robot.brain.get(STORE_KEY) || {};
  }

  function jobIdFor(message) {
    const jobs = storedJobs();
    const id = Object.keys(jobs).find((key) => jobs[key].meta.message === message);
    assert.ok(id, 'expected a stored job for ' + message);
    return id;
  }

  function sentTo(room) {
    return deliveries
      .filter((delivery) => delivery.room === room)
      .map((delivery) => delivery.strings.join('\n'))
      .join('\n');
  }

  beforeEach(function () {
    deliveries = [];
    robot = new Robot(null, 'shell', false, BOT);
    robot.adapter.send = function (envelope, ...strings) {
      deliveries.push({room: envelope && envelope.room, strings});
    };
    robot.loadFile(SCRIPTS, 'jobScript.coffee');
    owner = robot.brain.userForId('UOWNER', {name: 'owner', room: 'COWNER'});
    member = robot.brain.userForId('UMEMBER', {name: 'member', room: 'CMEMBER'});
    admin = robot.brain.userForId('UADMIN', {name: process.env.ADMIN_USER, room: 'CADMIN'});
    robot.brain.data.builds = {tracked: 'build-in-progress'};
    robot.brain.data.reviewUsers = ['reviewer'];
  });

  afterEach(async function () {
    for (const id of Object.keys(storedJobs())) {
      await say(admin, 'schedule cancel ' + id);
    }
    robot.shutdown();
  });

  it('delivers a scheduled message in the room it was created from', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    await afterFire();
    assert.ok(sentTo('COWNER').includes('owner-notice'));
  });

  it('lets the owner update and cancel their own job', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    const id = jobIdFor('owner-notice');
    await say(owner, 'schedule update ' + id + ' owner-updated');
    assert.strictEqual(storedJobs()[id].meta.message, 'owner-updated');
    await say(owner, 'schedule cancel ' + id);
    assert.strictEqual(storedJobs()[id], undefined);
  });

  it('does not let another member update a job they do not own', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    const id = jobIdFor('owner-notice');
    await say(member, 'schedule update ' + id + ' replaced-notice');
    assert.strictEqual(storedJobs()[id].meta.message, 'owner-notice');
    assert.ok(sentTo('CMEMBER').includes('Job not found: ' + id));
    await afterFire();
    assert.ok(sentTo('COWNER').includes('owner-notice'));
    assert.ok(!sentTo('COWNER').includes('replaced-notice'));
  });

  it('does not let another member cancel a job they do not own', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    const id = jobIdFor('owner-notice');
    await say(member, 'schedule cancel ' + id);
    assert.ok(storedJobs()[id], 'job should still be scheduled');
    assert.ok(sentTo('CMEMBER').includes('Job not found: ' + id));
    await afterFire();
    assert.ok(sentTo('COWNER').includes('owner-notice'));
  });

  it('does not treat a member with the same name as the owner', async function () {
    const namesake = robot.brain.userForId('UNAMESAKE', {name: 'owner', room: 'CNAMESAKE'});
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    const id = jobIdFor('owner-notice');
    await say(namesake, 'schedule cancel ' + id);
    assert.ok(storedJobs()[id], 'job should still be scheduled');
  });

  it('lists only the jobs the caller owns', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    await say(member, 'schedule add "' + soon() + '" member-notice');
    await say(member, 'schedule list');
    const listed = sentTo('CMEMBER');
    assert.ok(listed.includes('member-notice'));
    assert.ok(!listed.includes('owner-notice'));
    assert.ok(!listed.includes('COWNER'));
  });

  it('lets the admin list, update and cancel any job', async function () {
    await say(owner, 'schedule add "' + soon() + '" owner-notice');
    const id = jobIdFor('owner-notice');
    await say(admin, 'schedule list');
    assert.ok(sentTo('CADMIN').includes('owner-notice'));
    await say(admin, 'schedule update ' + id + ' admin-updated');
    assert.strictEqual(storedJobs()[id].meta.message, 'admin-updated');
    await say(admin, 'schedule cancel ' + id);
    assert.strictEqual(storedJobs()[id], undefined);
  });

  for (const message of ['CLEAR TRAVIS BUILDS', 'CLEAR REVIEW USERS']) {
    it('refuses to schedule ' + message + ' for a non-admin', async function () {
      await say(member, 'schedule add "' + soon() + '" ' + message);
      assert.ok(sentTo('CMEMBER').includes('You are not authorized!'));
      assert.deepStrictEqual(storedJobs(), {});
    });

    it('refuses to update a non-admin job to ' + message, async function () {
      await say(member, 'schedule add "' + soon() + '" member-notice');
      const id = jobIdFor('member-notice');
      await say(member, 'schedule update ' + id + ' ' + message);
      assert.strictEqual(storedJobs()[id].meta.message, 'member-notice');
      await afterFire();
      assert.deepStrictEqual(robot.brain.data.builds, {tracked: 'build-in-progress'});
      assert.deepStrictEqual(robot.brain.data.reviewUsers, ['reviewer']);
    });
  }

  it('does not run admin-only messages from a stored non-admin job', async function () {
    const at = soon();
    robot.brain.set(STORE_KEY, {
      101: {pattern: at, user: {id: 'UMEMBER', name: 'member', room: 'CMEMBER'}, meta: {message: 'CLEAR TRAVIS BUILDS'}},
      102: {pattern: at, user: {id: 'UMEMBER', name: 'member', room: 'CMEMBER'}, meta: {message: 'CLEAR REVIEW USERS'}},
    });
    robot.brain.emit('loaded', robot.brain.data);
    await afterFire();
    assert.deepStrictEqual(robot.brain.data.builds, {tracked: 'build-in-progress'});
    assert.deepStrictEqual(robot.brain.data.reviewUsers, ['reviewer']);
  });

  it('runs admin-only messages from a job the admin scheduled', async function () {
    await say(admin, 'schedule add "' + soon() + '" CLEAR TRAVIS BUILDS');
    await say(admin, 'schedule add "' + soon() + '" CLEAR REVIEW USERS');
    await afterFire();
    assert.deepStrictEqual(robot.brain.data.builds, {});
    assert.deepStrictEqual(robot.brain.data.reviewUsers, []);
  });
});
