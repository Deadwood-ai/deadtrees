"""The Linear connector as the monitor uses it: tool names, the exact arguments
the model has to send, and what counts as proof that it sent them.

The connector renames its tools and argument shapes without notice (December
2026: `list_issues` became `ListIssues`). Everything that depends on them is
here and in the three prompts, so the next rename is one change.
"""

from __future__ import annotations

import json
import math
from datetime import datetime
from typing import Any

SERVER = 'mcp__claude_ai_Linear__'
LIST, RETRIEVE, CREATE, COMMENT, UPDATE = 'ListIssues', 'RetrieveEntities', 'CreateIssue', 'PostComment', 'UpdateIssue'
READ_TOOLS = (SERVER + LIST, SERVER + RETRIEVE)
FILING_TOOLS = (SERVER + RETRIEVE, SERVER + CREATE, SERVER + COMMENT)
BOARD_TOOLS = (SERVER + UPDATE,)
WRITES = {CREATE, COMMENT, UPDATE}
TEAM_ID = 'ba4011bf-0b5c-4631-9f88-1034ab4ef541'
TEAM_KEY = 'DT'
# DT-1698. Its description is the board, so a check outside the Freiburg
# network can see both the board and that the monitor is alive (DT-1475).
BOARD_ISSUE = 'd7ee53dd-4c72-4b54-85ac-e629f0fd8cc3'
# The filter takes an age, not a time. The slack covers a slow start of the
# call; the prompt drops issues older than the window.
WINDOW_SLACK_MINUTES = 15
# The default reply leaves out the created time and the link.
LISTED_FIELDS = ('identifier', 'title', 'url', 'status', 'priority', 'createdAt', 'updatedAt', 'creator', 'assignee')


def list_arguments(since: datetime, now: datetime) -> dict[str, Any]:
	minutes = math.ceil((now - since).total_seconds() / 60) + WINDOW_SLACK_MINUTES
	return {
		'view': {'type': 'Team', 'teamId': TEAM_ID, 'facet': 'all'},
		'filter': {'updatedAt': {'$after': f'-PT{minutes}M'}},
		'orderBy': 'updatedAt',
		'limit': 50,
		'select': {field: True for field in LISTED_FIELDS},
	}


def create_arguments(title: str, priority: int, description: str) -> dict[str, Any]:
	return {
		'title': title, 'team': {'key': TEAM_KEY}, 'state': {'type': 'triage'},
		'priority': priority, 'description': description,
	}


def board_arguments(text: str) -> dict[str, Any]:
	return {'issue': {'id': BOARD_ISSUE}, 'description': text}


def _plain(value: Any) -> Any:
	"""Arguments without unset fields and with whitespace evened out."""
	if isinstance(value, dict):
		return {key: _plain(item) for key, item in value.items() if item is not None}
	return ' '.join(value.split()) if isinstance(value, str) else value


def same_arguments(given: Any, planned: dict[str, Any]) -> bool:
	return _plain(given) == _plain(planned)


def listed_window(call: dict[str, Any], since: datetime, now: datetime) -> bool:
	return call['name'] == LIST and same_arguments(call['input'], list_arguments(since, now))


def _reply(call: dict[str, Any]) -> dict[str, Any]:
	try:
		reply = json.loads(call['output'])
	except ValueError:
		return {}
	return reply if isinstance(reply, dict) else {}


def created_issue(call: dict[str, Any]) -> str | None:
	if call['name'] != CREATE or not call['ok']:
		return None
	issue = _reply(call).get('issue')
	return issue.get('identifier') if isinstance(issue, dict) else None


def issue_names(calls: list[dict[str, Any]]) -> dict[str, str]:
	"""UUID → DT number, from the session's own lookups. Comments take only the
	UUID, so this is what ties a comment to the planned issue. An issue moved to
	another team answers with a new number, so the one entity left over in a
	reply belongs to the one number left over in its request."""
	names: dict[str, str] = {}
	for call in calls:
		if call['name'] != RETRIEVE or not call['ok']:
			continue
		asked = [str(entity.get('id')) for entity in call['input'].get('entities') or [] if isinstance(entity, dict)]
		found = {
			str(entity['id']): str(entity.get('identifier'))
			for entity in _reply(call).get('entities') or [] if isinstance(entity, dict) and entity.get('id')
		}
		names.update({uuid: name for uuid, name in found.items() if name in asked})
		moved = [uuid for uuid, name in found.items() if name not in asked]
		missing = [name for name in asked if name not in found.values()]
		if len(moved) == len(missing) == 1:
			names[moved[0]] = missing[0]
	return names


def check_writes(
	calls: list[dict[str, Any]], comments: list[dict[str, Any]], creates: list[dict[str, Any]], filed: dict[str, str]
) -> tuple[str | None, dict[str, str], set[str]]:
	"""Why the session's own Linear writes do not carry out the filing plan,
	or None, plus the issues it really created (fingerprint → issue) and the
	fingerprints whose write succeeded.

	Every write must match a planned entry field by field (whitespace aside),
	each entry needs exactly one successful write, and the receipt must name
	the issue that write used."""
	names = issue_names(calls)
	done: set[str] = set()
	created: dict[str, str] = {}
	# Every call is inspected even after a bad one, so later good writes are
	# still credited and never repeated; the first problem is reported.
	problems: list[str] = []
	for call in calls:
		if call['name'] not in WRITES:
			continue
		args = call['input']
		if call['name'] == COMMENT:
			target = args.get('target') if isinstance(args.get('target'), dict) else {}
			issue = names.get(str(target.get('id')))
			plan = next((
				entry for entry in comments
				if entry['issue'] == issue
				and same_arguments(args, {'body': entry['body'], 'target': {'type': 'Issue', 'id': target.get('id')}})
			), None)
			label = issue or '?'
		else:
			title = _plain(str(args.get('title', '')))
			plan = next((entry for entry in creates if _plain(entry['arguments']['title']) == title), None) if call['name'] == CREATE else None
			label = title[:80]
		if not plan:
			problems.append(f"unplanned {call['name']} on {label}")
			continue
		fingerprint = plan['fingerprint']
		if call['name'] == CREATE and not same_arguments(args, plan['arguments']):
			# Reported, but still credited: the issue exists, and forgetting it
			# would create it again on the next tick.
			problems.append(f'changed arguments in {CREATE} on {label}')
		if created_issue(call):
			created.setdefault(fingerprint, created_issue(call))
		if call['ok']:
			if fingerprint in done:
				problems.append(f'duplicate write for {fingerprint}')
			done.add(fingerprint)
	if problems:
		return problems[0], created, done
	for entry in comments:
		if entry['fingerprint'] not in done or filed.get(entry['fingerprint'], entry['issue']) != entry['issue']:
			return f"no successful comment on {entry['issue']} for {entry['fingerprint']}", created, done
	for entry in creates:
		issue = created.get(entry['fingerprint'])
		if not issue or filed.get(entry['fingerprint']) != issue:
			return f"no created issue for {entry['fingerprint']}", created, done
	return None, created, done


def board_written(calls: list[dict[str, Any]], text: str) -> bool:
	writes = [call for call in calls if call['name'] in WRITES]
	return any(call['ok'] for call in writes) and all(same_arguments(call['input'], board_arguments(text)) for call in writes)
