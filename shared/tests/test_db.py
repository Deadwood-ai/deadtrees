import ssl

import httpx
import pytest

import shared.db as db


def test_login_verified_falls_back_to_uncached_login(monkeypatch):
	attempts = []

	def fake_login(user, password, use_cached_session=True):
		attempts.append(use_cached_session)
		return 'cached-token' if use_cached_session else 'fresh-token'

	def fake_verify(token):
		if token == 'cached-token':
			return False
		return {'id': 'processor-user'}

	monkeypatch.setattr(db, 'login', fake_login)
	monkeypatch.setattr(db, 'verify_token', fake_verify)

	token, user = db.login_verified('processor@deadtrees.earth', 'secret')

	assert attempts == [True, False]
	assert token == 'fresh-token'
	assert user == {'id': 'processor-user'}


def test_login_verified_returns_first_valid_token(monkeypatch):
	attempts = []

	def fake_login(user, password, use_cached_session=True):
		attempts.append(use_cached_session)
		return 'cached-token'

	def fake_verify(token):
		return {'id': 'processor-user'}

	monkeypatch.setattr(db, 'login', fake_login)
	monkeypatch.setattr(db, 'verify_token', fake_verify)

	token, user = db.login_verified('processor@deadtrees.earth', 'secret')

	assert attempts == [True]
	assert token == 'cached-token'
	assert user == {'id': 'processor-user'}


def test_use_service_client_requires_service_role_key(monkeypatch):
	monkeypatch.setattr(db.settings, 'SUPABASE_SERVICE_ROLE_KEY', '')

	with pytest.raises(ValueError, match='SUPABASE_SERVICE_ROLE_KEY is required'):
		with db.use_service_client():
			pass


class _FakeAuth:
	"""Stands in for Supabase Auth: one password per account, a new token per sign-in."""

	accounts = {'a@example.com': 'secret-a', 'b@example.com': 'secret-b', 'u@example.com': 'päßwörd'}
	sign_ins = []

	def sign_in_with_password(self, credentials):
		email, password = credentials['email'], credentials['password']
		self.sign_ins.append(email)
		if self.accounts.get(email) != password:
			raise RuntimeError('Invalid login credentials')
		session = type('Session', (), {'access_token': f'token-{email}-{len(self.sign_ins)}', 'expires_at': 2**40})
		return type('AuthResponse', (), {'session': session})


@pytest.fixture
def fake_auth(monkeypatch):
	_FakeAuth.sign_ins = []
	monkeypatch.setattr(db, '_cached_sessions', {})
	monkeypatch.setattr(db, 'create_client', lambda *args, **kwargs: type('Client', (), {'auth': _FakeAuth()}))
	return _FakeAuth


def test_cached_login_never_returns_another_account_or_skips_the_password(fake_auth):
	token_a = db.login('a@example.com', 'secret-a')

	assert db.login('a@example.com', 'secret-a') == token_a
	with pytest.raises(Exception, match='Login failed'):
		db.login('a@example.com', 'wrong')
	with pytest.raises(Exception, match='Login failed'):
		db.login('b@example.com', 'wrong')
	token_b = db.login('b@example.com', 'secret-b')

	assert token_b.startswith('token-b@example.com')
	assert fake_auth.sign_ins == ['a@example.com', 'a@example.com', 'b@example.com', 'b@example.com']


def test_uncached_login_always_signs_in(fake_auth):
	db.login('a@example.com', 'secret-a', use_cached_session=False)
	db.login('a@example.com', 'secret-a', use_cached_session=False)

	assert fake_auth.sign_ins == ['a@example.com', 'a@example.com']
	assert db._cached_sessions == {}


def test_rejected_token_returns_false_and_leaves_the_cache(fake_auth, monkeypatch):
	token = db.login('a@example.com', 'secret-a')

	class _RejectingClient:
		class auth:
			@staticmethod
			def get_user(jwt):
				raise RuntimeError('Session from session_id claim in JWT does not exist')

		def __enter__(self):
			return self

		def __exit__(self, *args):
			return False

	monkeypatch.setattr(db, 'use_client', lambda jwt: _RejectingClient())

	assert db.verify_token(token) is False
	assert db._cached_sessions == {}
	assert db.login('a@example.com', 'secret-a') != token


def test_cached_login_accepts_non_ascii_passwords(fake_auth):
	token = db.login('u@example.com', 'päßwörd')

	assert db.login('u@example.com', 'päßwörd') == token
	with pytest.raises(Exception, match='Login failed'):
		db.login('u@example.com', 'passwörd')


def test_login_retries_a_brief_dns_failure(fake_auth, monkeypatch):
	monkeypatch.setattr('shared.retry.time.sleep', lambda seconds: None)
	failures = iter([OSError('[Errno -3] Temporary failure in name resolution')])
	sign_in = _FakeAuth.sign_in_with_password

	def flaky(self, credentials):
		for error in failures:
			raise error
		return sign_in(self, credentials)

	monkeypatch.setattr(_FakeAuth, 'sign_in_with_password', flaky)

	assert db.login('a@example.com', 'secret-a', use_cached_session=False).startswith('token-a@example.com')


def test_login_does_not_retry_rejected_credentials(fake_auth):
	with pytest.raises(Exception, match='Login failed: Invalid login credentials'):
		db.login('a@example.com', 'wrong', use_cached_session=False)

	assert fake_auth.sign_ins == ['a@example.com']


def _local_postgrest():
	"""A local server answering every POST with an empty JSON object, as PostgREST answers an rpc."""
	import threading
	from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

	class Handler(BaseHTTPRequestHandler):
		protocol_version = 'HTTP/1.1'

		def do_POST(self):
			self.rfile.read(int(self.headers.get('content-length', 0)))
			self.send_response(200)
			self.send_header('content-type', 'application/json')
			self.send_header('content-length', '2')
			self.end_headers()
			self.wfile.write(b'{}')

		def log_message(self, *args):
			pass

	server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
	threading.Thread(target=server.serve_forever, daemon=True).start()
	return server


def test_use_client_closes_its_connections(monkeypatch):
	"""An unclosed client held a keep-alive socket until the garbage collector freed it; a long
	import of evaluation gates ran out of file descriptors that way."""
	server = _local_postgrest()
	monkeypatch.setattr(db.settings, 'SUPABASE_URL', f'http://127.0.0.1:{server.server_port}')
	try:
		with db.use_client('a.b.c') as client:
			client.rpc('store_evaluation_gate', {}).execute()
			sessions = [client.postgrest.session, client.auth._http_client]
		assert all(s.is_closed for s in sessions)
	finally:
		server.shutdown()


def test_login_closes_its_client(fake_auth, monkeypatch):
	closed = []
	monkeypatch.setattr(db, 'close_client', closed.append)
	db.login('a@example.com', 'secret-a', use_cached_session=False)
	with pytest.raises(Exception, match='Login failed'):
		db.login('a@example.com', 'wrong', use_cached_session=False)
	assert len(closed) == 2


def test_clients_do_not_read_the_ca_bundle_again(monkeypatch):
	"""Each read costs about 13 ms of CPU, and every API route and processor log row opens a client."""
	monkeypatch.setattr(db.settings, 'SUPABASE_KEY', 'a.b.key')
	monkeypatch.setattr(db.settings, 'SUPABASE_ANON_KEY', 'a.b.anon')
	monkeypatch.setattr(db.settings, 'SUPABASE_SERVICE_ROLE_KEY', 'a.b.service')
	reads = []
	monkeypatch.setattr(ssl, 'create_default_context', lambda **kwargs: reads.append(kwargs) or ssl.SSLContext())

	for open_client in (lambda: db.use_client('user-token'), db.use_anon_client, db.use_service_client):
		with open_client() as client:
			client.table('v2_logs')

	assert reads == []


def test_clients_share_no_token_and_auth_keeps_its_short_timeout(monkeypatch):
	monkeypatch.setattr(db.settings, 'SUPABASE_KEY', 'a.b.key')
	sent = []

	def record(transport, request):
		service = 'auth' if '/auth/v1/' in request.url.path else 'rest'
		sent.append((service, request.headers['authorization'], request.extensions['timeout']['read']))
		return httpx.Response(401 if service == 'auth' else 200, json=[], request=request)

	monkeypatch.setattr(httpx.HTTPTransport, 'handle_request', record)
	with db.use_client('token-a') as a, db.use_client('token-b') as b:
		a.table('v2_logs').select('id').execute()
		b.table('v2_logs').select('id').execute()
		assert db.verify_token('token-c') is False
		a.table('v2_logs').select('id').execute()

	assert sent == [
		('rest', 'Bearer token-a', 120),
		('rest', 'Bearer token-b', 120),
		('auth', 'Bearer token-c', 5),
		('rest', 'Bearer token-a', 120),
	]
