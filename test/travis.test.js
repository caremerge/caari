'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { describe, test, beforeEach } = require('node:test');
const express = require('express');
const bodyParser = require('body-parser');

require('coffeescript/register');

const ROUTE = '/caari/travis-build';
const CHANNEL = 'C0123CHANNEL';
const keys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

function travisPayload(overrides) {
  return Object.assign({
    id: 100,
    number: '7',
    status: 0,
    result: 0,
    status_message: 'Passed',
    result_message: 'Passed',
    started_at: '2018-10-01T00:00:00Z',
    finished_at: null,
    build_url: 'https://travis-ci.com/caremerge/caari/builds/100',
    branch: 'master',
    author_name: 'Jane Doe'
  }, overrides);
}

function sign(body) {
  return crypto.createSign('sha1').update(body).sign(keys.privateKey, 'base64');
}

function loadRobot(env) {
  process.env.TRAVIS_CHANNEL = CHANNEL;
  process.env.TRAVIS_PUBLIC_KEY = keys.publicKey;
  delete process.env.TRAVIS_MAX_BUILDS;
  Object.assign(process.env, env);
  const scriptPath = require.resolve('../scripts/travis.coffee');
  delete require.cache[scriptPath];

  const app = express();
  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
  const messages = [];
  const robot = {
    brain: { data: {} },
    router: app,
    respond() {},
    messageRoom(room, message) { messages.push({ room, message }); }
  };
  require(scriptPath)(robot);
  return { app, data: robot.brain.data, messages };
}

function post(app, { contentType, body, signature }) {
  const headers = { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) };
  if (signature !== undefined) headers.Signature = signature;
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: ROUTE,
        method: 'POST',
        headers
      }, (res) => {
        res.resume();
        res.on('end', () => server.close(() => resolve(res.statusCode)));
      });
      req.on('error', (err) => server.close(() => reject(err)));
      req.end(body);
    });
  });
}

function postForm(app, payload, signature) {
  const json = JSON.stringify(payload);
  return post(app, {
    contentType: 'application/x-www-form-urlencoded',
    body: 'payload=' + encodeURIComponent(json),
    signature: signature === undefined ? undefined : signature(json)
  });
}

function postJson(app, payload, signature) {
  const json = JSON.stringify(payload);
  return post(app, {
    contentType: 'application/json',
    body: JSON.stringify({ payload: json }),
    signature: signature === undefined ? undefined : signature(json)
  });
}

const forged = () => 'placeholder';

describe('travis build notifications', { concurrency: 1 }, () => {
  let robot;

  beforeEach(() => {
    robot = loadRobot();
  });

  describe('requests without a valid Travis signature', () => {
    test('an unsigned finish neither posts nor removes the stored build', async () => {
      robot.data.builds = { preset: '2018-10-01T00:00:00Z' };

      const status = await postForm(robot.app, travisPayload({
        id: 'preset',
        number: '',
        finished_at: '2018-10-01T00:05:00Z'
      }));

      assert.equal(status, 401);
      assert.deepEqual(robot.messages, []);
      assert.deepEqual(robot.data.builds, { preset: '2018-10-01T00:00:00Z' });
    });

    test('a forged signature on a json body does not record a build', async () => {
      const status = await postJson(robot.app, travisPayload({ id: 'build-77', number: '3' }), forged);

      assert.equal(status, 401);
      assert.equal(robot.data.builds, undefined);
    });

    test('a forged signature does not deliver a failed notice', async () => {
      robot.data.builds = { 'build-77': '2018-10-01T00:00:00Z' };

      await postJson(robot.app, travisPayload({
        id: 'build-77',
        number: '',
        result: 1,
        status: 1,
        status_message: 'Failed',
        result_message: 'Failed',
        finished_at: '2018-10-01T00:05:00Z'
      }), forged);

      assert.deepEqual(robot.messages, []);
      assert.deepEqual(robot.data.builds, { 'build-77': '2018-10-01T00:00:00Z' });
    });

    test('a signature for a different payload is rejected', async () => {
      const other = sign(JSON.stringify(travisPayload({ id: 1 })));

      const status = await postForm(robot.app, travisPayload({ id: 2 }), () => other);

      assert.equal(status, 401);
      assert.equal(robot.data.builds, undefined);
    });

    test('distinct unsigned build ids do not grow the build map', async () => {
      for (let i = 0; i < 20; i++) {
        await postForm(robot.app, travisPayload({ id: 'unsigned-' + i, number: String(i) }));
      }

      assert.equal(robot.data.builds, undefined);
    });

    test('an unsigned cancel does not delete a stored build', async () => {
      robot.data.builds = { preset: '2018-10-01T00:00:00Z' };

      await postForm(robot.app, travisPayload({
        id: 'preset',
        number: '',
        status_message: 'Canceled',
        result_message: 'Canceled'
      }));

      assert.deepEqual(robot.data.builds, { preset: '2018-10-01T00:00:00Z' });
    });

    test('every request is rejected when no public key is configured', async () => {
      robot = loadRobot({ TRAVIS_PUBLIC_KEY: '' });

      const status = await postForm(robot.app, travisPayload(), sign);

      assert.equal(status, 401);
      assert.equal(robot.data.builds, undefined);
    });
  });

  describe('signed requests', () => {
    test('a started then finished build posts one notice and forgets the build', async () => {
      assert.equal(await postForm(robot.app, travisPayload(), sign), 200);
      assert.deepEqual(robot.data.builds, { 1007: '2018-10-01T00:00:00Z' });

      await postJson(robot.app, travisPayload({ finished_at: '2018-10-01T00:05:00Z' }), sign);

      assert.deepEqual(robot.data.builds, {});
      assert.equal(robot.messages.length, 1);
      assert.equal(robot.messages[0].room, CHANNEL);
      const [attachment] = robot.messages[0].message.attachments;
      assert.equal(attachment.color, 'good');
      assert.equal(attachment.text,
        'Build <https://travis-ci.com/caremerge/caari/builds/100|#7> of master by Jane Doe PASSED in 00:05:00');
    });

    test('slack markup in build fields is escaped', async () => {
      const fields = {
        number: '7>',
        build_url: 'https://travis-ci.com/build|click>',
        branch: 'feature <!here>',
        author_name: 'Jane & <!channel>'
      };
      await postForm(robot.app, travisPayload(fields), sign);
      await postForm(robot.app, travisPayload(Object.assign({ finished_at: '2018-10-01T00:05:00Z' }, fields)), sign);

      const [attachment] = robot.messages[0].message.attachments;
      assert.equal(attachment.text,
        'Build #7&gt; of feature &lt;!here&gt; by Jane &amp; &lt;!channel&gt; PASSED in 00:05:00');
      assert.equal(attachment.fallback, 'Travis build 7&gt; PASSED');
    });

    test('the build map is capped', async () => {
      robot = loadRobot({ TRAVIS_MAX_BUILDS: '5' });

      for (let i = 0; i < 8; i++) {
        await postForm(robot.app, travisPayload({ id: 'build-' + i, number: '' }), sign);
      }

      assert.deepEqual(Object.keys(robot.data.builds),
        ['build-3', 'build-4', 'build-5', 'build-6', 'build-7']);
    });
  });
});
