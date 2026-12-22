"""Wait out short DNS dropouts instead of failing a dataset (DT-1701).

On deepl1 the resolver drops out for seconds at a time, and one failed lookup
in a call without a retry discarded hours of finished GPU work. A lookup changes
nothing, so repeating it is always safe, whatever call it belongs to.
"""

import socket
import threading
import time

OUTAGE_BUDGET_SECONDS = 60
FIRST_DELAY_SECONDS = 0.5
MAX_DELAY_SECONDS = 5

_lookup = socket.getaddrinfo
_lock = threading.Lock()
_down_since: float | None = None


def _outage_age() -> float:
	"""Seconds since lookups began to fail, counted once for the whole process."""
	global _down_since
	with _lock:
		if _down_since is None:
			_down_since = time.monotonic()
		return time.monotonic() - _down_since


def _lookup_worked() -> None:
	global _down_since
	with _lock:
		_down_since = None


def getaddrinfo_with_retry(host, *args, **kwargs):
	"""socket.getaddrinfo, repeated while the resolver reports a temporary failure.

	All calls share one budget per outage. In a longer outage they fail at once
	again, as before, so that every log line does not wait a minute of its own.
	"""
	delay = FIRST_DELAY_SECONDS
	while True:
		try:
			result = _lookup(host, *args, **kwargs)
		except socket.gaierror as exc:
			if exc.errno != socket.EAI_AGAIN or _outage_age() + delay > OUTAGE_BUDGET_SECONDS:
				raise
			# print, not the logger: the logger writes to the database and needs a lookup itself.
			print(f'DNS lookup of {host} failed temporarily, retrying in {delay:.1f}s', flush=True)
			time.sleep(delay)
			delay = min(delay * 2, MAX_DELAY_SECONDS)
			continue
		_lookup_worked()
		return result


def install_dns_retry() -> None:
	"""Use the retry for every lookup of this process: database, storage, SSH and API calls."""
	socket.getaddrinfo = getaddrinfo_with_retry
