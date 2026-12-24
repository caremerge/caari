'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const Module = require('module');
const path = require('path');
const { describe, test, beforeEach, after } = require('node:test');

require('coffee-script/register');

const WEBHOOK_SECRET = 'test-webhook-secret';
const RELEASE_CHANNEL = 'C_RELEASE';
const BACKMERGE_CHANNEL = 'C_BACKMERGE';

const sentMail = [];
const mailgunPath = require.resolve('mailgun-js');
const mailgunModule = new Module(mailgunPath);
mailgunModule.filename = mailgunPath;
mailgunModule.loaded = true;
mailgunModule.exports = () => ({
  messages: () => ({
    send(data, callback) {
      sentMail.push(data);
      if (callback) callback(null, {});
    }
  })
});
require.cache[mailgunPath] = mailgunModule;

delete process.env.EXPRESS_USER;
delete process.env.EXPRESS_PASSWORD;
delete process.env.HEROKU_URL;
delete process.env.BLOCKED_GH_NOTIF;
process.env.EXPRESS_PORT = '0';
process.env.EXPRESS_BIND_ADDRESS = '127.0.0.1';

const Hubot = require('hubot');

const robot = Hubot.loadBot(undefined, 'shell', true, 'caari', false);
const slackMessages = [];
robot.adapter.send = (envelope, ...strings) => {
  slackMessages.push({ room: envelope.room, strings });
};

require(path.join(__dirname, '..', 'scripts', 'gitHubNotifier'))(robot);

function sign(raw, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret || WEBHOOK_SECRET).update(raw).digest('hex');
}

function post(pathname, raw, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: robot.server.address().port,
      path: pathname,
      method: 'POST',
      headers: Object.assign({
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(raw)
      }, headers)
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(raw);
  });
}

function postSigned(pathname, raw) {
  return post(pathname, raw, { 'x-hub-signature-256': sign(raw) });
}

function pushEvent(overrides) {
  return JSON.stringify(Object.assign({
    ref: 'refs/heads/production',
    after: 'abc123',
    repository: { name: 'caari', full_name: 'caremerge/caari' },
    pusher: { name: 'octocat' },
    head_commit: {
      message: 'hotfix deploy',
      url: 'https://github.com/caremerge/caari/commit/abc123'
    }
  }, overrides));
}

function mergedPullRequest(overrides) {
  return JSON.stringify(Object.assign({
    action: 'closed',
    number: 50,
    repository: { name: 'caari', full_name: 'caremerge/caari' },
    pull_request: {
      merged: true,
      html_url: 'https://github.com/caremerge/caari/pull/50',
      title: 'Release',
      merged_by: { login: 'octocat' },
      base: { ref: 'production' },
      head: { ref: 'beta' },
      commits: 4,
      additions: 12,
      deletions: 2,
      changed_files: 3
    }
  }, overrides));
}

function assertNothingSent() {
  assert.deepStrictEqual(slackMessages, []);
  assert.deepStrictEqual(sentMail, []);
}

describe('gitHubNotifier', { concurrency: false }, () => {
  beforeEach(() => {
    slackMessages.length = 0;
    sentMail.length = 0;
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.REPO_NAME = 'caari';
    process.env.GH_BRANCH_NAME = 'production';
    process.env.GH_CHANNEL_NAME = RELEASE_CHANNEL;
    process.env.PR_RELEASE_CHANNEL = RELEASE_CHANNEL;
    process.env.PR_BACKMERGE_CHANNEL = BACKMERGE_CHANNEL;
  });

  after(() => {
    robot.server.close();
    process.removeListener('uncaughtException', robot.onUncaughtException);
  });

  describe('push events', () => {
    test('announces and emails a signed hotfix push', async () => {
      const raw = '{\n  "ref": "refs/heads/production",\n  "repository": {"name": "caari", "full_name": "caremerge/caari"},\n' +
        '  "pusher": {"name": "octocat"},\n  "head_commit": {"message": "hotfix deploy", "url": "https://github.com/caremerge/caari/commit/abc123"}\n}';
      assert.strictEqual(await postSigned('/caari/gh-repo-event', raw), 200);
      assert.deepStrictEqual(slackMessages.map((m) => m.room), [RELEASE_CHANNEL, RELEASE_CHANNEL]);
      const attachment = slackMessages[1].strings[0].attachments[0];
      assert.strictEqual(attachment.title, 'Hotfix Merge Alert');
      assert.strictEqual(sentMail.length, 1);
      assert.match(sentMail[0].text, /Link: https:\/\/github\.com\/caremerge\/caari\/commit\/abc123/);
    });

    test('rejects a push without a signature', async () => {
      assert.strictEqual(await post('/caari/gh-repo-event', pushEvent()), 401);
      assertNothingSent();
    });

    test('rejects a push signed over a different body', async () => {
      const raw = pushEvent();
      const status = await post('/caari/gh-repo-event', raw, {
        'x-hub-signature-256': sign(pushEvent({ ref: 'refs/heads/beta' }))
      });
      assert.strictEqual(status, 401);
      assertNothingSent();
    });

    test('rejects a push signed with another secret', async () => {
      const raw = pushEvent();
      const status = await post('/caari/gh-repo-event', raw, {
        'x-hub-signature-256': sign(raw, 'other-secret')
      });
      assert.strictEqual(status, 401);
      assertNothingSent();
    });

    test('rejects a push signed only with the legacy SHA-1 header', async () => {
      const raw = pushEvent();
      const status = await post('/caari/gh-repo-event', raw, {
        'x-hub-signature': 'sha1=' + crypto.createHmac('sha1', WEBHOOK_SECRET).update(raw).digest('hex')
      });
      assert.strictEqual(status, 401);
      assertNothingSent();
    });

    test('rejects every push when no webhook secret is configured', async () => {
      delete process.env.GITHUB_WEBHOOK_SECRET;
      const raw = pushEvent();
      const status = await post('/caari/gh-repo-event', raw, { 'x-hub-signature-256': sign(raw, '') });
      assert.strictEqual(status, 401);
      assertNothingSent();
    });

    test('ignores a signed push for a repository outside REPO_NAME', async () => {
      const raw = pushEvent({ repository: { name: 'other-service', full_name: 'caremerge/other-service' } });
      assert.strictEqual(await postSigned('/caari/gh-repo-event', raw), 200);
      assertNothingSent();
    });

    test('ignores a signed push with an empty repository name when REPO_NAME is unset', async () => {
      delete process.env.REPO_NAME;
      delete process.env.GH_CHANNEL_NAME;
      const raw = pushEvent({ repository: { name: '', full_name: '' } });
      assert.strictEqual(await postSigned('/caari/gh-repo-event', raw), 200);
      assertNothingSent();
    });

    test('escapes Slack control sequences in the commit message', async () => {
      const raw = pushEvent({
        head_commit: { message: 'fix <!channel> <https://example.com|docs>', url: 'https://github.com/caremerge/caari/commit/abc123' }
      });
      assert.strictEqual(await postSigned('/caari/gh-repo-event', raw), 200);
      const attachment = slackMessages[1].strings[0].attachments[0];
      assert.strictEqual(attachment.text, 'fix &lt;!channel&gt; &lt;https://example.com|docs&gt;');
    });
  });

  describe('pull request events', () => {
    test('announces a signed release merge', async () => {
      assert.strictEqual(await postSigned('/caari/gh-pr-event', mergedPullRequest()), 200);
      assert.deepStrictEqual(slackMessages.map((m) => m.room), [RELEASE_CHANNEL, RELEASE_CHANNEL]);
      const attachment = slackMessages[1].strings[0].attachments[0];
      assert.strictEqual(attachment.title_link, 'https://github.com/caremerge/caari/pull/50');
      assert.strictEqual(attachment.pretext, 'caremerge/caari: beta released to production by octocat');
      assert.deepStrictEqual(sentMail, []);
    });

    test('rejects a pull request without a signature', async () => {
      assert.strictEqual(await post('/caari/gh-pr-event', mergedPullRequest()), 401);
      assertNothingSent();
    });

    test('ignores a signed pull request for a repository outside REPO_NAME', async () => {
      const raw = mergedPullRequest({ repository: { name: 'other-service', full_name: 'caremerge/other-service' } });
      assert.strictEqual(await postSigned('/caari/gh-pr-event', raw), 200);
      assertNothingSent();
    });

    test('ignores a signed pull request that was closed without merging', async () => {
      const event = JSON.parse(mergedPullRequest());
      event.pull_request.merged = false;
      assert.strictEqual(await postSigned('/caari/gh-pr-event', JSON.stringify(event)), 200);
      assertNothingSent();
    });
  });
});
