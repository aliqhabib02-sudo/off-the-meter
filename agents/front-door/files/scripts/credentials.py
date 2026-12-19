"""Where the front-door scripts get their credentials. This is the one file to adapt.

As shipped, each credential is read from an environment variable when a request is made.
The names start with FRONT_DOOR_ so they cannot be mixed up with the back office's tokens,
which the setup scripts read from NOTION_TOKEN and SLACK_BOT_TOKEN.

The setup these scripts come from does it differently: its agent runtime keeps credentials in
a secret store and attaches them to a request at send time, so the agent never holds a token.
If your runtime offers that, replace the body of attach() with its call and keep the host
check. Whatever you use, a token never goes into a file in a repository, a chat or a log.
"""
import json
import os
import urllib.parse

ENV = {
    "slack-bot": "FRONT_DOOR_SLACK_BOT_TOKEN",        # the front-door bot's token (xoxb-)
    "slack-app": "FRONT_DOOR_SLACK_APP_TOKEN",        # its app-level token for Socket Mode (xapp-)
    "notion": "FRONT_DOOR_NOTION_TOKEN",              # the front-door Notion integration's secret
    "back-office-start": "BACK_OFFICE_START_TOKEN",   # the start token of the back-office task
}


def attach(req, name, allowed_hosts):
    """Add the named credential to a urllib request, but only for an HTTPS host on the list."""
    url = urllib.parse.urlparse(req.full_url)
    if url.scheme != "https" or url.hostname not in allowed_hosts:
        raise RuntimeError(f"refusing to send the {name} credential to {url.scheme}://{url.hostname}")
    variable = ENV[name]
    token = os.environ.get(variable, "")
    if not token:
        raise RuntimeError(f"{variable} is not set")
    req.add_header("Authorization", "Bearer " + token)


def read_json(response):
    return json.loads(response.read().decode("utf-8"))
