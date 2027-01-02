from typing import Union, Literal, Optional, Generator, Any
from contextlib import contextmanager
import hmac
import time
import logging

from pydantic import BaseModel
from shared.models import StatusEnum
import httpx
from supabase import create_client, ClientOptions, Client
from shared.settings import settings

# Create logger instance at module level
logger = logging.getLogger(__name__)

# An httpx client without a context reads the whole CA bundle again (about 13 ms of CPU), and
# supabase builds one for auth and one for the REST API. The context holds only the trusted
# certificates, no connection, key or token, so every client in the process can use this one.
_TLS_CONTEXT = httpx.create_ssl_context()
# httpcore sets this same protocol list before every handshake. On a shared context that frees the
# list while OpenSSL may be copying it for a handshake in another thread, so it is set once, here.
_TLS_CONTEXT.set_alpn_protocols(['http/1.1', 'h2'])
_TLS_CONTEXT.set_alpn_protocols = lambda protocols: None

_AUTH_TIMEOUT = httpx.Timeout(5)


def _limit_auth_requests(request: httpx.Request) -> None:
	"""Auth shares the REST API's HTTP client but keeps its own short timeout, so checking a
	token fails quickly when the auth service hangs."""
	if '/auth/v1/' in request.url.path:
		request.extensions['timeout'] = _AUTH_TIMEOUT.as_dict()


def _new_client(key: str) -> Client:
	"""A supabase client with an HTTP client of its own: connections and tokens are never
	shared between clients, only the TLS context is."""
	options = ClientOptions(auto_refresh_token=False)
	options.httpx_client = httpx.Client(
		verify=_TLS_CONTEXT,
		timeout=options.postgrest_client_timeout,
		follow_redirects=True,
		http2=True,
		event_hooks={'request': [_limit_auth_requests]},
	)
	return create_client(settings.SUPABASE_URL, key, options=options)


def close_client(client: Client) -> None:
	"""Close the client's HTTP connections. An unclosed client keeps its keep-alive sockets
	open until the garbage collector frees it, so a long run of calls runs out of file descriptors."""
	for part in (getattr(client, name, None) for name in ('auth', '_postgrest', '_storage', '_functions')):
		for name in ('_http_client', 'session', '_client'):
			http = getattr(part, name, None)
			if isinstance(http, httpx.Client):
				try:
					http.close()
				except Exception:
					pass


# Sessions of service accounts (the processor), by email, together with the
# password they were created with. A different password never matches, so one
# account can never receive another account's token or skip the password check.
_cached_sessions: dict[str, tuple[str, Any]] = {}


def login(user: str, password: str, use_cached_session: bool = True) -> str:
	"""
	Sign in with email and password and return an access token.

	With ``use_cached_session`` a still-valid session for the same credentials is
	reused, so long-running service accounts do not sign in on every call.
	Requests on behalf of end users must pass ``use_cached_session=False``.
	"""
	threshold = 60 * 20  # renew 20 minutes before expiration

	if use_cached_session and user in _cached_sessions:
		cached_password, cached = _cached_sessions[user]
		if hmac.compare_digest(cached_password.encode(), password.encode()) and cached.session.expires_at > int(time.time()) + threshold:
			return cached.session.access_token

	# Imported here: shared.retry logs through shared.logging, which imports this module.
	from shared.retry import retry_on_transient_error

	client = _new_client(settings.SUPABASE_KEY)
	# A sign-in has no side effect, so a brief network or DNS failure is retried.
	sign_in = retry_on_transient_error(client.auth.sign_in_with_password)
	try:
		auth_response = sign_in({'email': user, 'password': password})
	except Exception as e:
		raise Exception(f'Login failed: {str(e)}')
	finally:
		close_client(client)
	if use_cached_session:
		_cached_sessions[user] = (password, auth_response)
	return auth_response.session.access_token


def login_verified(user: str, password: str) -> tuple[str, Union[Literal[False], Any]]:
	"""
	Log in and verify the resulting token, retrying once without using the cached
	session if the first token is stale or invalid.
	"""
	token = login(user, password)
	user_obj = verify_token(token)
	if user_obj:
		return token, user_obj

	token = login(user, password, use_cached_session=False)
	user_obj = verify_token(token)
	return token, user_obj


def verify_token(jwt: str) -> Union[Literal[False], Any]:
	"""Verifies a user jwt token string against the active supabase sessions

	Args:
	    jwt (str): A jwt token string

	Returns:
	    Union[Literal[False], Any]: Returns true if user session is active, false if not
	"""
	try:
		with use_client(jwt) as client:
			response = client.auth.get_user(jwt)
		return response.user
	except Exception:
		# A rejected token must not be served from the cache again.
		for user, (_, cached) in list(_cached_sessions.items()):
			if cached.session.access_token == jwt:
				_cached_sessions.pop(user, None)
		return False


def open_client(access_token: Optional[str] = None) -> Client:
	"""A supabase client for a long-lived caller (a worker that keeps one for its whole run),
	which closes it with close_client. Everyone else uses use_client."""
	client = _new_client(settings.SUPABASE_KEY)
	# set the access token to the postgrest (rest-api) client if available
	if access_token is not None:
		client.postgrest.auth(token=access_token)
	return client


@contextmanager
def use_client(access_token: Optional[str] = None) -> Generator[Client, None, None]:
	"""Creates and returns a supabase client session, closed when the block ends

	Args:
	    access_token (Optional[str], optional): Optional access token. Defaults to None.

	Yields:
	    Generator[Client, None, None]: A supabase client session
	"""
	client = open_client(access_token)
	try:
		yield client
	finally:
		close_client(client)


@contextmanager
def use_anon_client() -> Generator[Client, None, None]:
	"""Creates a Supabase client that acts as an anonymous (logged-out) visitor.

	``use_client()`` without a token uses SUPABASE_KEY, which is the service-role
	key in the test stack, so it cannot stand in for the anon role.
	"""
	if not settings.SUPABASE_ANON_KEY:
		raise ValueError('SUPABASE_ANON_KEY is required for anonymous database access')

	client = _new_client(settings.SUPABASE_ANON_KEY)

	try:
		yield client
	finally:
		close_client(client)


@contextmanager
def use_service_client() -> Generator[Client, None, None]:
	"""Creates a Supabase service-role client for server-side privileged writes."""
	if not settings.SUPABASE_SERVICE_ROLE_KEY:
		raise ValueError('SUPABASE_SERVICE_ROLE_KEY is required for service-role database access')

	client = _new_client(settings.SUPABASE_SERVICE_ROLE_KEY)

	try:
		yield client
	finally:
		close_client(client)


@contextmanager
def use_anon_client(access_token: Optional[str] = None) -> Generator[Client, None, None]:
	"""Creates a Supabase client that behaves like an anonymous/public caller."""
	if not settings.SUPABASE_ANON_KEY:
		raise ValueError('SUPABASE_ANON_KEY is required for anonymous/public client access')

	client = _new_client(settings.SUPABASE_ANON_KEY)

	try:
		if access_token is not None:
			client.postgrest.auth(token=access_token)

		yield client
	finally:
		close_client(client)


class SupabaseReader(BaseModel):
	Model: type[BaseModel]
	table: str
	token: str | None = None

	def by_id(self, dataset_id: int) -> BaseModel | None:
		"""Reads an instance from the bound model from
		supabase.
		"""
		# figure out the primary field - prioritize dataset_id over id
		if 'dataset_id' in self.Model.model_fields:
			id_field = 'dataset_id'
		elif 'id' in self.Model.model_fields:
			id_field = 'id'
		else:
			raise AttributeError('Model does not have an id field')

		with use_client(self.token) as client:
			result = client.table(self.table).select('*').eq(id_field, dataset_id).execute()

		if len(result.data) == 0:
			return None

		return self.Model(**result.data[0])
