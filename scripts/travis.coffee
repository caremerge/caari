# Description:
#   travis build notifications
#
# Dependencies:
#   None
#
# Configuration:
#   TRAVIS_CHANNEL - room that receives build notifications
#   TRAVIS_PUBLIC_KEY - PEM public key Travis signs webhooks with (config.notifications.webhook.public_key
#     from https://api.travis-ci.com/config). Requests are rejected while it is unset.
#   TRAVIS_MAX_BUILDS - maximum number of in-progress builds to remember (default 100)
#
# Author:
#   Waleed Ashraf

crypto = require 'crypto'
moment = require 'moment-timezone'
travisRoom = process.env.TRAVIS_CHANNEL
adminUser = process.env.ADMIN_USER
travisPublicKey = (process.env.TRAVIS_PUBLIC_KEY or '').replace(/\\n/g, '\n')
maxBuilds = parseInt(process.env.TRAVIS_MAX_BUILDS, 10) or 100
safeUrl = /^https?:\/\/[^\s<>|]+$/

verifySignature = (payload, signature) ->
  return false unless travisPublicKey and typeof payload is 'string' and typeof signature is 'string'
  try
    crypto.createVerify('sha1').update(payload).verify(travisPublicKey, signature, 'base64')
  catch err
    false

escapeSlack = (value) ->
  String(value ? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

buildLink = (p) ->
  label = "##{escapeSlack(p.number)}"
  url = String(p.build_url ? '')
  if safeUrl.test(url) then "<#{url}|#{label}>" else label

rememberBuild = (builds, key, startedAt) ->
  keys = Object.keys(builds)
  while keys.length >= maxBuilds
    delete builds[keys.shift()]
  builds[key] = startedAt

checkStatus = (p) ->
  if p.result == 1 || p.status == 1
   return false
  if p.status_message == 'Broken' || p.status_message == 'Failed' || p.status_message == 'Still failing'
   return false
  if p.result_message == 'Broken' || p.result_message == 'Failed' || p.result_message == 'Still failing'
   return false
  return true;

checkCancel = (p) ->
  if p.status_message == 'Canceled' || p.result_message == 'Canceled'
    return true
  return false

checkPending = (p) ->
  if p.status_message == 'Pending' || p.result_message == 'Pending'
    return true
  return false

module.exports = (robot) ->
  data = robot.brain.data
  robot.router.post "/caari/travis-build", (req, res) ->
    payload = req.body?.payload
    unless verifySignature(payload, req.get('Signature'))
      console.log("rejected travis payload with missing or invalid signature")
      return res.sendStatus(401)
    try
      p = JSON.parse(payload)
    catch err
      return res.sendStatus(400)
    return res.sendStatus(400) unless p and typeof p is 'object'
    data.builds = if data.builds then data.builds else {}
    key = p.id + p.number
    console.log(key + " :status_m: " + p.status_message + " :resut_m: " + p.result_message);
    if data.builds[key]
      if checkCancel(p)
        delete data.builds[key]
        console.log("canceled deleting key");
        return res.sendStatus(200)
      if checkPending(p) || (p.finished_at == null)
        console.log("pending key");
        return res.sendStatus(200)
      start = moment(data.builds[key])
      end = moment(p.finished_at)
      console.log("endTimeIs:", end)
      difference = moment.duration(end.diff(start))
      duration = moment.utc(difference.as('milliseconds')).format('HH:mm:ss')
      console.log("durationIs:", duration);
      color = 'good'
      status = 'PASSED'
      if !checkStatus(p)
        color = 'danger'
        status = 'FAILED'
      buildMessage = {
        "attachments": [
          {
            "fallback": "Travis build #{escapeSlack(p.number)} #{status}",
            "color": color,				    
            "title": "Travis Status",
            "text": "Build #{buildLink(p)} of #{escapeSlack(p.branch)} by #{escapeSlack(p.author_name)} #{status} in #{duration}"
          }
        ]
      }
      delete data.builds[key]
      console.log("deleting key after message");
      console.log('buildMessage:', buildMessage);
      robot.messageRoom travisRoom,buildMessage
    else
      if checkStatus(p) && !checkCancel(p)
        rememberBuild(data.builds, key, p.started_at)
        console.log(key, " adding new key: ", data.builds[key]);
      else
        console.log("key not added");
    res.sendStatus(200);
  
  robot.respond /travis builds/i, (msg) ->
    user = msg.message.user.name
    if user is adminUser
      msg.send JSON.stringify(data.builds)
    else
      msg.send "You are not authorized!"
  
  robot.respond /clear travis builds/i, (msg) ->
    user = msg.message.user.name
    if user is adminUser
      data.builds = {}
      msg.send "Cleared!"
    else
      msg.send "You are not authorized!"