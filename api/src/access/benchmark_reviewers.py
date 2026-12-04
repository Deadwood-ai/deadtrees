"""Shared-password access to the disturbance benchmark for reviewers outside the core team.

``scripts/disturbance_benchmark_publish.py reviewer-password set`` stores a scrypt hash
of a generated password in ``DISTURBANCE_BENCHMARK_REVIEWER_FILE``, outside the served
benchmark folder. A reviewer ticket names the record's id instead of a user, and every
file request checks that this record is still the stored one, so revoking or rotating
the password ends access at once.
"""

import hashlib
import hmac
import json
import threading
from typing import Optional

from shared.settings import settings

from .privileges import user_is_core_team

REVIEWER_PREFIX = 'reviewer:'
# scrypt is memory-hard (32 MiB per check): at most this many run at once per API
# process, so many clients together can't exhaust its memory or CPU.
_hashing = threading.BoundedSemaphore(2)


class ReviewerCheckBusy(Exception):
	"""All password checks are in use; the caller should try again shortly."""


def _stored_record() -> Optional[dict]:
	try:
		record = json.loads((settings.base_path / settings.DISTURBANCE_BENCHMARK_REVIEWER_FILE).read_text())
	except (OSError, ValueError):
		return None
	return record if isinstance(record, dict) and record.get('scheme') == 'scrypt' and record.get('id') else None


def reviewer_for_password(password: str) -> Optional[str]:
	"""The ticket subject for a correct reviewer password, else None."""
	record = _stored_record()
	if not record:
		return None
	if not _hashing.acquire(timeout=5):
		raise ReviewerCheckBusy
	try:
		expected = bytes.fromhex(record['hash'])
		actual = hashlib.scrypt(
			password.encode(),
			salt=bytes.fromhex(record['salt']),
			n=int(record['n']),
			r=int(record['r']),
			p=int(record['p']),
			maxmem=64 * 1024 * 1024,
			dklen=len(expected),
		)
	except (KeyError, TypeError, ValueError):
		return None
	finally:
		_hashing.release()
	return REVIEWER_PREFIX + str(record['id']) if hmac.compare_digest(actual, expected) else None


def can_read_benchmark(subject: str) -> bool:
	"""A ticket subject may read benchmark files: a current reviewer or a core-team user."""
	if subject.startswith(REVIEWER_PREFIX):
		record = _stored_record()
		return bool(record) and hmac.compare_digest(subject, REVIEWER_PREFIX + str(record['id']))
	return user_is_core_team(subject)
