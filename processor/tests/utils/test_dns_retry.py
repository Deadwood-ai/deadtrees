import socket

import httpx
import pytest

from processor.src.utils import dns_retry

pytestmark = pytest.mark.unit

ADDRESS = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.1', 443))]


@pytest.fixture
def resolver(monkeypatch):
	"""A resolver that raises the queued errors first, on a clock that sleep advances."""

	class Resolver:
		def __init__(self):
			self.errors = []
			self.calls = 0
			self.now = 1000.0

		def lookup(self, host, *args, **kwargs):
			self.calls += 1
			if self.errors:
				raise self.errors.pop(0)
			return ADDRESS

		def sleep(self, seconds):
			self.now += seconds

	fake = Resolver()
	monkeypatch.setattr(dns_retry, '_lookup', fake.lookup)
	monkeypatch.setattr(dns_retry, '_down_since', None)
	monkeypatch.setattr(dns_retry.time, 'sleep', fake.sleep)
	monkeypatch.setattr(dns_retry.time, 'monotonic', lambda: fake.now)
	return fake


def _temporary():
	return socket.gaierror(socket.EAI_AGAIN, 'Temporary failure in name resolution')


def test_a_short_dropout_is_waited_out(resolver):
	resolver.errors = [_temporary() for _ in range(8)]

	assert dns_retry.getaddrinfo_with_retry('example.org', 443) == ADDRESS
	assert resolver.calls == 9
	assert 7 < resolver.now - 1000 < 60


def test_an_unknown_host_fails_at_once(resolver):
	resolver.errors = [socket.gaierror(socket.EAI_NONAME, 'Name or service not known')]

	with pytest.raises(socket.gaierror):
		dns_retry.getaddrinfo_with_retry('no-such-host.invalid', 443)
	assert resolver.calls == 1


def test_a_long_outage_costs_one_budget_and_then_fails_fast(resolver):
	resolver.errors = [_temporary() for _ in range(1000)]
	with pytest.raises(socket.gaierror):
		dns_retry.getaddrinfo_with_retry('example.org', 443)
	waited = resolver.now - 1000
	assert 50 < waited <= dns_retry.OUTAGE_BUDGET_SECONDS

	resolver.now += 30
	calls = resolver.calls
	with pytest.raises(socket.gaierror):
		dns_retry.getaddrinfo_with_retry('example.org', 443)
	assert resolver.calls == calls + 1

	# Once a lookup works, the next dropout gets a full budget again.
	resolver.errors = []
	assert dns_retry.getaddrinfo_with_retry('example.org', 443) == ADDRESS
	resolver.errors = [_temporary()]
	assert dns_retry.getaddrinfo_with_retry('example.org', 443) == ADDRESS


def test_installed_retry_is_used_by_httpx(resolver, monkeypatch):
	monkeypatch.setattr(socket, 'getaddrinfo', socket.getaddrinfo)
	dns_retry.install_dns_retry()
	resolver.errors = [_temporary(), _temporary(), socket.gaierror(socket.EAI_NONAME, 'Name or service not known')]

	with httpx.Client(trust_env=False) as client, pytest.raises(httpx.ConnectError, match='not known'):
		client.get('http://example.org/')
	assert resolver.calls == 3
