"""Download requests and file builds must not hold up the API's other requests (DT-1719)."""

import asyncio
import inspect
import os
import signal
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.routing import APIRoute

from api.src.download import build_process
from api.src.download.build_process import run_in_build_process
from api.src.download.jobs import INTERRUPTED_MESSAGE, ExportKind, JobState, Manifest, PreparedFileJob
from api.src.routers import download

MANIFEST = Manifest(ExportKind.LABELS, (1,))


# =============================================================================
# Builds run in their own process
# =============================================================================


def _write_pid(target: Path) -> None:
	target.write_text(f'{os.getpid()} {os.nice(0)}')


def _raise(target: Path) -> None:
	target.write_bytes(b'partial')
	raise ValueError('No labels found for dataset 1')


def _die(target: Path) -> None:
	target.write_bytes(b'partial')
	Path(tempfile.mkdtemp(), 'scratch.gpkg').write_bytes(b'scratch')
	os.kill(os.getpid(), signal.SIGKILL)  # what the kernel does when memory runs out


def _run(job: PreparedFileJob, build) -> None:
	assert job.claim()
	asyncio.run(run_in_build_process(job, build, MANIFEST))


def test_build_runs_in_a_low_priority_process(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	_run(job, _write_pid)

	assert job.status().state == JobState.COMPLETED
	pid, nice = map(int, job.path.read_text().split())
	assert pid != os.getpid()
	assert nice > os.nice(0)


def test_build_error_keeps_its_message(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	_run(job, _raise)

	assert job.status().state == JobState.FAILED
	assert job.status().message == 'No labels found for dataset 1'


def test_killed_build_is_a_failed_job_without_leftovers(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	_run(job, _die)

	assert job.status().state == JobState.FAILED
	assert job.status().message == INTERRUPTED_MESSAGE
	assert [path.name for path in tmp_path.iterdir()] == ['labels.gpkg.error']

	_run(job, _write_pid)  # and the next request builds it
	assert job.status().state == JobState.COMPLETED


def test_build_waits_for_a_free_slot(tmp_path, monkeypatch):
	slots = threading.BoundedSemaphore(1)
	monkeypatch.setattr(build_process, '_build_slots', slots)
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	slots.acquire()
	waiting = threading.Thread(target=_run, args=(job, _write_pid))
	waiting.start()
	waiting.join(0.5)
	assert job.status().state == JobState.PROCESSING

	slots.release()
	waiting.join(30)
	assert job.status().state == JobState.COMPLETED


# =============================================================================
# Requests
# =============================================================================


def test_no_download_route_runs_on_the_event_loop():
	"""They call Supabase synchronously, so they must be plain functions, which FastAPI runs in threads."""
	routes = [route for route in download.download_app.routes if isinstance(route, APIRoute)]
	assert routes
	assert [route.path for route in routes if inspect.iscoroutinefunction(route.endpoint)] == []


@pytest.fixture
def most_at_once(monkeypatch):
	"""Replace the sign-in check with a slow one; returns a function giving the most checks that ran at once."""
	lock, running, most = threading.Lock(), 0, 0

	def slow_check(**_):
		nonlocal running, most
		with lock:
			running += 1
			most = max(most, running)
		time.sleep(0.1)
		with lock:
			running -= 1
		return SimpleNamespace(id='user')

	monkeypatch.setattr(download, 'validate_user_and_limit', slow_check)
	return lambda: most


async def _poll(ip: str) -> int:
	transport = httpx.ASGITransport(app=download.download_app, client=(ip, 1234))
	async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
		response = await client.get('/bundle/status', params={'job_id': '0' * 28}, headers={'Authorization': 'Bearer t'})
	return response.status_code


async def _poll_all(ips: list[str]) -> list[int]:
	return await asyncio.gather(*map(_poll, ips))


def test_requests_of_one_ip_take_turns(most_at_once):
	"""Several tabs or users behind one address are all answered, but never use more than one thread."""
	assert asyncio.run(_poll_all(['203.0.113.7'] * 5)) == [200] * 5
	assert most_at_once() == 1
	assert len(download._ip_turns) == 0


def test_requests_of_different_ips_run_in_parallel(most_at_once):
	assert asyncio.run(_poll_all([f'203.0.113.{host}' for host in range(5)])) == [200] * 5
	assert most_at_once() > 1
