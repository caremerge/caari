'use strict';

const assert = require('node:assert/strict');
const {test, beforeEach, afterEach} = require('node:test');

require('coffee-script/register');

process.env.ADMIN_USER = 'operator';
process.env.HUBOT_LOG_LEVEL = 'error';

const Hubot = require('hubot');
const {Job} = require('@moqada/hubot-schedule-helper');
const jobScript = require('../scripts/jobScript');

const STORE_KEY = 'hubot-schedule-helper-HTTPJob:schedule';
const PATTERN = '0 0 1 1 *';

let robot;
let replies;

function user(name) {
  return robot.brain.userForId(`U_${name.toUpperCase()}`, {name, room: 'Cgeneral'});
}

function storedJobIds() {
  return Object.keys(robot.brain.get(STORE_KEY) || {});
}

function say(from, text) {
  return new Promise((resolve) => {
    replies.push(resolve);
    robot.receive(new Hubot.TextMessage(from, `caari ${text}`, String(Date.now())));
  });
}

async function addJobs(from, count) {
  for (let i = 0; i < count; i++) {
    assert.match(await say(from, `schedule add "${PATTERN}" reminder ${i}`), /^Created: \d+$/);
  }
}

beforeEach(() => {
  replies = [];
  robot = Hubot.loadBot(null, 'shell', false, 'caari');
  robot.adapter.send = (envelope, ...strings) => {
    const reply = replies.shift();
    if (reply) reply(strings.join('\n'));
  };
  jobScript(robot);
});

afterEach(async () => {
  const operator = user('operator');
  for (const id of storedJobIds()) {
    await say(operator, `schedule cancel ${id}`);
  }
  robot.shutdown();
});

test('schedule add refuses a user past the per-user limit', async () => {
  const member = user('member');
  await addJobs(member, 10);

  const reply = await say(member, `schedule add "${PATTERN}" one more`);
  assert.match(reply, /You already have 10 scheduled jobs/);
  assert.equal(storedJobIds().length, 10);
  assert.equal((await say(member, 'schedule list')).split('\n').length, 10);

  await say(member, `schedule cancel ${storedJobIds()[0]}`);
  await addJobs(member, 1);
});

test('schedule add refuses everyone once the total limit is reached', async () => {
  await addJobs(user('operator'), 20);
  for (let i = 0; i < 8; i++) {
    await addJobs(user(`member${i}`), 10);
  }
  assert.equal(storedJobIds().length, 100);

  for (const name of ['operator', 'newcomer']) {
    const reply = await say(user(name), `schedule add "${PATTERN}" one more`);
    assert.match(reply, /Too many scheduled jobs \(100\)/);
  }
  assert.equal(storedJobIds().length, 100);
});

test('scheduler fails instead of searching forever when no job id is free', () => {
  const scheduler = new jobScript.BoundedScheduler({robot, storeKey: 'ids', job: Job, jobMaxCount: 3});
  scheduler.jobs = {1: {}, 2: {}};
  assert.throws(() => scheduler.createId(), /No free job id left/);

  delete scheduler.jobs[2];
  assert.equal(scheduler.createId(), 2);
});
