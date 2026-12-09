"""Core-team access to the internal forest disturbance benchmark viewer.

The benchmark export (site catalogue, site JSON, drone, satellite and context
imagery) is a static folder on the storage server. It contains third-party
imagery that may not be redistributed, so its files are served only on a
short-lived signed link that is issued to, and rechecked for, core-team users and,
with the shared reviewer password, reviewers (see ``access.benchmark_reviewers``).
"""

from ipaddress import ip_address, ip_network
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import OAuth2PasswordBearer
from pydantic import BaseModel, Field

from shared.settings import settings

from ..access.benchmark_reviewers import ReviewerCheckBusy, can_read_benchmark, reviewer_for_password
from ..access.core_team_files import core_team_file_response, sign_core_team_ticket
from ..access.tickets import sign_ticket
from ..utils.request_ip import get_client_ip
from ..utils.sliding_window import SlidingWindowLimiter
from .dataset_access import require_user

router = APIRouter()
oauth2_scheme = OAuth2PasswordBearer(tokenUrl='token')

TICKET_RESOURCE = 'disturbance-benchmark'
# A reviewer asks about once an hour; this only slows down guessing.
_reviewer_limiter = SlidingWindowLimiter(limit=10, window_seconds=600, detail='Too many attempts. Try again later.')


def attempt_key(client_ip: str | None) -> str:
	"""Rate-limit bucket for password attempts: the IPv4 address, or the IPv6 /64.

	One IPv6 host usually controls a whole /64, so exact addresses would give it
	endless fresh buckets.
	"""
	try:
		address = ip_address(client_ip or '')
	except ValueError:
		return client_ip or 'unknown'
	return str(ip_network(f'{address}/64', strict=False)) if address.version == 6 else str(address)


class BenchmarkAccess(BaseModel):
	files_url: str
	expires_at: int


class ReviewerPassword(BaseModel):
	password: str = Field(min_length=1, max_length=200)


@router.post('/disturbance-benchmark/access', response_model=BenchmarkAccess)
def issue_benchmark_access(token: Annotated[str, Depends(oauth2_scheme)]):
	"""A signed link prefix for the benchmark files, for core-team users only."""
	user = require_user(token)
	ticket, expires_at = sign_core_team_ticket(user.id, TICKET_RESOURCE, 'The benchmark is limited to the core team')
	return BenchmarkAccess(files_url=f'/disturbance-benchmark/files/{ticket}', expires_at=expires_at)


@router.post('/disturbance-benchmark/reviewer-access', response_model=BenchmarkAccess)
def issue_reviewer_access(payload: ReviewerPassword, request: Request):
	"""The same signed link prefix for anyone with the shared reviewer password."""
	_reviewer_limiter.check(attempt_key(get_client_ip(request)))
	try:
		subject = reviewer_for_password(payload.password)
	except ReviewerCheckBusy:
		raise HTTPException(status_code=503, detail='Busy. Try again in a moment.', headers={'Retry-After': '5'})
	if not subject:
		raise HTTPException(status_code=401, detail='Wrong password')
	ticket, expires_at = sign_ticket(subject, TICKET_RESOURCE)
	return BenchmarkAccess(files_url=f'/disturbance-benchmark/files/{ticket}', expires_at=expires_at)


@router.api_route('/disturbance-benchmark/files/{ticket}/{relative_path:path}', methods=['GET', 'HEAD'])
def serve_benchmark_file(ticket: str, relative_path: str):
	"""Hand one benchmark file to nginx. Every failure is the same 404."""
	return core_team_file_response(
		ticket,
		TICKET_RESOURCE,
		settings.base_path / settings.DISTURBANCE_BENCHMARK_DIR,
		relative_path,
		may_read=can_read_benchmark,
	)
