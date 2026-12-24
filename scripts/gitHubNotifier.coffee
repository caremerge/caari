# Description:
#   gitHub repo with branch notification
#
# Dependencies:
#   None
#
# Configuration:
#   None
#
# Config:
#	REPO_NAME: Name of repositories, comma (,) separated values.
#	GH_CHANNEL_NAME: Id of slack slack channel to post message, comma (,) separated value.
#	GB_BRANCH_NAME: Name of branch, i.e production.
#	GITHUB_WEBHOOK_SECRET: Secret set on the GitHub webhooks. Deliveries without a matching X-Hub-Signature-256 are rejected.
#
# Author:
#   Waleed Ashraf

_ = require 'lodash'
crypto = require 'crypto'
bodyParser = require 'body-parser'

api_key = process.env.MAILGUN_KEY || '123'
resPusher = process.env.BLOCKED_GH_NOTIF || ''
domain = process.env.MAILGUN_DOMAIN || ''
fromUser = process.env.FROM_USER || ''
toUser = process.env.TO_USER || ''
subject = process.env.SUBJECT || ''
mailgun = require('mailgun-js')({apiKey: api_key, domain: domain});

webhookPaths = ["/caari/gh-repo-event", "/caari/gh-pr-event"]

mailSender = (message) ->
	data =
		from: fromUser
		to: toUser
		subject: subject
		text: message
	mailgun.messages().send data, (error, body) ->
		console.log body
		return

listFromEnv = (name) ->
	_.compact (process.env[name] || "").split(",").map (value) -> value.trim()

escapeMrkdwn = (text) ->
	String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

# Hubot's global JSON parser discards the raw bytes the GitHub signature covers,
# so the webhook paths get a raw parser placed ahead of it.
captureRawBody = (robot) ->
	return unless robot.router && robot.router._router
	robot.router.use webhookPaths, bodyParser.raw(type: "*/*", limit: "25mb")
	stack = robot.router._router.stack
	rawLayer = stack.pop()
	jsonIndex = _.findIndex stack, (layer) -> layer.name == "jsonParser"
	stack.splice Math.max(jsonIndex, 0), 0, rawLayer

validSignature = (req) ->
	secret = process.env.GITHUB_WEBHOOK_SECRET
	signature = req.get "x-hub-signature-256"
	return false unless secret && signature && Buffer.isBuffer(req.body)
	expected = Buffer.from "sha256=" + crypto.createHmac("sha256", secret).update(req.body).digest("hex")
	received = Buffer.from signature
	received.length == expected.length && crypto.timingSafeEqual(received, expected)

readDelivery = (req, res) ->
	unless validSignature req
		res.sendStatus 401
		return null
	try
		JSON.parse req.body.toString("utf8")
	catch err
		res.sendStatus 400
		null

module.exports = (robot) ->
	captureRawBody robot

	robot.router.post "/caari/gh-repo-event", (req, res) ->
		data = readDelivery req, res
		return unless data
		repoName = listFromEnv "REPO_NAME"
		branch = process.env.GH_BRANCH_NAME || "production"
		repo = data.repository || {}
		pusher = data.pusher || {}
		head_commit = data.head_commit
		if (head_commit && repo.name in repoName && data.ref == "refs/heads/#{branch}" && pusher.name != resPusher )
			channelName = listFromEnv "GH_CHANNEL_NAME"
			headMessage = String(head_commit.message || "").replace(/\r?\n|\r/g,"")
			mailCheck = headMessage.indexOf("hotfix");
			color = "warning"
			title = "PR Merge Alert"
			if(mailCheck != -1)
				color = "danger"
				title = "Hotfix Merge Alert"
			for channel in channelName
				githubMsg = {
					"attachments": [
						{
							"color": color,
							"author_name": "caari",
							"title": title,
							"text": escapeMrkdwn(headMessage),
							"fields": [
								{
									"title": "Branch",
									"value": branch,
									"short": true
								},
								{
									"title": "To",
									"value": escapeMrkdwn(repo.full_name),
									"short": true
								},
								{
									"title": "By",
									"value": escapeMrkdwn(pusher.name),
									"short": true
								},
								{
									"title": "Link",
									"value": escapeMrkdwn(head_commit.url),
									"short": false
								}
							]
						}
					]
				}
				if(mailCheck != -1)
					mailMsg = 'New Commit: ' + headMessage + "\n" + 'Branch: ' + branch + "\n" + 'To: ' + repo.full_name + "\n" + 'By: ' + pusher.name + "\n" + 'Link: ' + head_commit.url
					mailSender(mailMsg)
				robot.messageRoom channel, "@channel \n"
				robot.messageRoom channel, githubMsg
				console.log "GH message sent #{head_commit.message} in channel #{channel}"
		res.sendStatus(200)

	robot.router.post "/caari/gh-pr-event", (req, res) ->
		data = readDelivery req, res
		return unless data
		repoName = listFromEnv "REPO_NAME"
		pr = data.pull_request || {}
		repo = data.repository || {}
		console.log 'PR title:', pr.title
		console.log 'Action:', data.action, ', Merged:', pr.merged
		if data.action != 'closed' || pr.merged != true || repo.name not in repoName
			console.log 'uninteresting pr action'
			res.sendStatus 200
			return
		releaseBranches = ['production', 'beta', 'staging']
		baseIndex = _.findIndex releaseBranches, (br) ->
			pr.base  && pr.base.ref && pr.base.ref == br
		headIndex =  _.findIndex releaseBranches, (br) ->
			pr.head && pr.head.ref && pr.head.ref == br
		if(baseIndex >= 0 and headIndex >= 0)
			console.log "Merged interesting branch..."
			release = baseIndex < headIndex
			releaseChannelName = listFromEnv "PR_RELEASE_CHANNEL"
			backmergeChannelName = listFromEnv "PR_BACKMERGE_CHANNEL"
			if release
				actionText =  "released"
				channelName = releaseChannelName
				thumb_url = "https://upload.wikimedia.org/wikipedia/commons/thumb/1/18/Creative-Tail-rocket.svg/128px-Creative-Tail-rocket.svg.png"
				color = "good"
			else
				actionText = "backmerged"
				channelName = backmergeChannelName
				thumb_url =  ""
				color = "#cccccc"
			mergedBy = pr.merged_by && pr.merged_by.login
			pretext = escapeMrkdwn(repo.full_name + ": " + releaseBranches[headIndex] + " " + actionText + " to " + releaseBranches[baseIndex] + " by " + mergedBy)
			stats = pr.commits + " commits, "+ pr.additions + " additions, " + pr.deletions + " deletions, " + pr.changed_files + " changed files."
			for channel in channelName
				githubMsg = {
					"attachments": [
						{
							"fallback": pretext,
							"color": color,
							"pretext": pretext,
							"title": "#" + data.number,
							"title_link": pr.html_url,
							"text": stats,
							"thumb_url": thumb_url
						}
					]
				}
				robot.messageRoom channel, "@channel \n"
				robot.messageRoom channel, githubMsg
				console.log 'release/backmerge alert: ' + JSON.stringify(githubMsg)
		res.sendStatus(200)
