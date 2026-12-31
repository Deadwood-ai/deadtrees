"""Build prepared download files in a child process.

Writing a large export keeps a CPU core busy for minutes. Inside the API process that
work holds the GIL, so every other request waits. PreparedFileJob stays in the API
process and keeps the markers, the heartbeat and the work directory, so a child that dies
is reported as a failed job and leaves nothing behind.
"""

import contextlib
import multiprocessing
import os
import tempfile
import threading
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from functools import partial
from pathlib import Path
from typing import Callable, Optional

import anyio

from api.src.download.jobs import INTERRUPTED_MESSAGE, Manifest, PreparedFileJob
from shared.logging import UnifiedLogger

logger = UnifiedLogger(__name__)

# Children are forked from a small helper process that has only imported the export code (about
# 180 MB, started by the first build). Forking the API itself is unsafe with its many threads,
# and a fresh interpreter per build adds more than a second to every small export.
_context = multiprocessing.get_context('forkserver')
_context.set_forkserver_preload(['__main__', 'api.src.download.downloads'])

# Each build takes a core and a few hundred MB. Further builds wait; their job stays "processing".
MAX_PARALLEL_BUILDS = 4
_build_slots = threading.BoundedSemaphore(MAX_PARALLEL_BUILDS)


async def run_in_build_process(job: PreparedFileJob, build: Callable[[Path], object], manifest: Manifest) -> None:
	"""Background task: run a claimed job. ``build`` must be picklable, so no local function or lambda.

	The waiting thread has its own limiter, so builds never use up the threads that serve requests.
	"""
	await anyio.to_thread.run_sync(
		job.run, partial(_build_in_child, build), manifest, limiter=anyio.CapacityLimiter(1)
	)


def _build_in_child(build: Callable[[Path], object], target: Path) -> None:
	with _build_slots, ProcessPoolExecutor(max_workers=1, mp_context=_context) as pool:
		try:
			error = pool.submit(_child_build, build, target).result()
		except BrokenProcessPool as e:
			logger.error(f'The build process of {target.name} died: {e}')
			raise RuntimeError(INTERRUPTED_MESSAGE) from e
	if error is not None:
		raise RuntimeError(error)


def _child_build(build: Callable[[Path], object], target: Path) -> Optional[str]:
	"""Runs in the child. Returns the error text, because not every exception survives pickling."""
	os.nice(10)
	# When memory runs out, the kernel should stop this build and not the API or the database.
	with contextlib.suppress(OSError):
		Path('/proc/self/oom_score_adj').write_text('1000')
	# Scratch files go into the job's work directory, which is removed even if this process is killed.
	tempfile.tempdir = str(target.parent)
	try:
		build(target)
	except Exception as e:
		return str(e)
	return None
