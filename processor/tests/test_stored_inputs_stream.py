"""The stages read the stored COG streamed (range requests) and copy it only as a fallback (DT-1561, DT-1713)."""

import subprocess
import sys
from pathlib import Path

import httpx
import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from processor.src.utils import stored_inputs
from shared.logging import LogContext, LogCategory
from shared.models import Cog

pytestmark = pytest.mark.unit

COG = Cog(
	dataset_id=7,
	cog_file_name='a.tif',
	cog_path='7/a.tif',
	version=1,
	cog_info={},
	cog_processing_runtime=0,
	cog_file_size=1,
)
CTX = LogContext(category=LogCategory.PROCESS, dataset_id=7)


class Response:
	def __init__(self, files):
		self.files = files

	def raise_for_status(self):
		pass

	def json(self):
		return {'files': self.files}


def test_a_private_cog_gets_its_signed_link_and_a_public_one_its_static_url(monkeypatch):
	monkeypatch.setattr(stored_inputs.settings, 'API_ENDPOINT', 'https://data2.example/api/v1/')
	monkeypatch.setattr(
		stored_inputs.httpx, 'post', lambda *a, **k: Response({'7': {'cog_url': '/datasets/7/files/cog/T'}})
	)
	assert stored_inputs.cog_url(COG, 'tok', 7) == 'https://data2.example/api/v1/datasets/7/files/cog/T'
	monkeypatch.setattr(stored_inputs.httpx, 'post', lambda *a, **k: Response({}))
	assert stored_inputs.cog_url(COG, 'tok', 7) == 'https://data2.example/cogs/v1/7/a.tif'

	def down(*a, **k):
		raise stored_inputs.httpx.ConnectError('down')

	monkeypatch.setattr(stored_inputs.httpx, 'post', down)
	assert stored_inputs.cog_url(COG, 'tok', 7) is None


def _tif(path: Path, overviews: bool = True) -> Path:
	with rasterio.open(
		path,
		'w',
		driver='GTiff',
		width=4,
		height=4,
		count=3,
		dtype='uint8',
		crs='EPSG:32632',
		transform=from_origin(0, 4, 1, 1),
	) as dst:
		dst.write(np.zeros((3, 4, 4), 'uint8'))
	if overviews:
		with rasterio.open(path, 'r+') as dst:
			dst.build_overviews([2])
	return path


@pytest.fixture
def copies(monkeypatch, tmp_path):
	"""The paths of the copies of the whole COG; the copy is tmp_path/copy.tif."""
	made = []
	monkeypatch.setattr(stored_inputs, 'local_cog', lambda *a: made.append(1) or tmp_path / 'copy.tif')
	return made


def _read(read, tmp_path):
	return stored_inputs.read_stored_cog(read, COG, tmp_path, 'tok', 7, CTX)


def test_the_link_is_streamed_and_the_file_copied_only_when_the_link_fails(monkeypatch, tmp_path, copies):
	def opens(source):
		with rasterio.open(source):
			return source

	streamed = str(_tif(tmp_path / 'streamed.tif'))
	copy = str(_tif(tmp_path / 'copy.tif'))
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: streamed)
	assert _read(opens, tmp_path) == streamed and not copies
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: str(tmp_path / 'missing.tif'))
	assert _read(opens, tmp_path) == copy and len(copies) == 1
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: None)
	assert _read(opens, tmp_path) == copy and len(copies) == 2
	flat = str(_tif(tmp_path / 'flat.tif', overviews=False))  # streaming it would fetch every tile
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: flat)
	assert _read(opens, tmp_path) == copy and len(copies) == 3


def test_the_cog_this_run_wrote_is_read_without_asking_for_a_link(monkeypatch, tmp_path):
	written = _tif(tmp_path / COG.cog_file_name)
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: pytest.fail('asked for a link'))
	assert _read(str, tmp_path) == str(written)


def test_an_error_while_streaming_does_not_carry_the_signed_link(monkeypatch, tmp_path, copies):
	monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: str(_tif(tmp_path / 'ticket-SECRET.tif')))

	def fails(source):
		raise ValueError(f'could not read {source}')

	with pytest.raises(RuntimeError) as raised:
		_read(fails, tmp_path)
	assert 'SECRET' not in str(raised.value) and stored_inputs.STREAMED in str(raised.value)
	assert not copies  # the read failed, not the stream


# Serves argv[1] with range requests and prints its port. A path /<n>/<fault>/x.tif breaks the n-th
# range request of that path: 403, or a connection reset halfway through the body. Its own process,
# because rasterio holds the GIL in some calls that read the network.
RANGE_SERVER = """
import re, socket, struct, sys
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
data, seen = open(sys.argv[1], 'rb').read(), Counter()
class Handler(BaseHTTPRequestHandler):
	protocol_version = 'HTTP/1.1'
	def log_message(self, *a): pass
	def answer(self, status, body=b'', length=None, extra=()):
		self.send_response(status)
		for k, v in (('Content-Length', len(body) if length is None else length), *extra): self.send_header(k, str(v))
		self.end_headers()
		self.wfile.write(body)
	def do_HEAD(self): self.answer(200, length=len(data), extra=[('Accept-Ranges', 'bytes')])
	def do_GET(self):
		if self.path.startswith('/seen'): return self.answer(200, str(seen[self.path[5:]]).encode())
		_, n, fault, _ = self.path.split('/')
		seen[self.path] += 1
		broken = seen[self.path] == int(n)
		if broken and fault == '403': return self.answer(403)
		start, end = map(int, re.match(r'bytes=(\\d+)-(\\d+)', self.headers['Range']).groups())
		body = data[start:end + 1]
		sent = body[:len(body) // 2] if broken else body
		self.answer(206, sent, len(body), [('Content-Range', f'bytes {start}-{start + len(body) - 1}/{len(data)}')])
		if broken:
			self.wfile.flush()
			self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
			self.connection.close()
			self.close_connection = True
server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
print(server.server_port, flush=True)
server.serve_forever()
"""


@pytest.mark.parametrize('fault', ['403', 'reset'])
def test_a_request_that_fails_never_gives_a_wrong_image(monkeypatch, tmp_path, copies, fault):
	# 16 px tiles: the overview's tile index lies beyond the first request, and GDAL reads the
	# tiles as no data, without an exception, when it cannot fetch that index
	pixels = np.random.default_rng(1).integers(1, 255, (1, 2048, 2048), 'uint8')
	copy = tmp_path / 'copy.tif'
	with rasterio.open(
		copy, 'w', driver='GTiff', width=2048, height=2048, count=1, dtype='uint8', nodata=0,
		tiled=True, blockxsize=16, blockysize=16, compress='deflate',
		crs='EPSG:32632', transform=from_origin(0, 2048, 1, 1),
	) as dst:  # fmt: skip
		dst.write(pixels)
	with rasterio.open(copy, 'r+') as dst:
		dst.build_overviews([2])

	def read(source):
		with rasterio.open(source) as src:
			return src.read(out_shape=(1, 1024, 1024))

	expected = read(copy)

	server = subprocess.Popen([sys.executable, '-c', RANGE_SERVER, str(copy)], stdout=subprocess.PIPE, text=True)
	try:
		base = f'http://127.0.0.1:{int(server.stdout.readline())}'

		def stream(n):
			monkeypatch.setattr(stored_inputs, 'cog_url', lambda *a: f'{base}/{n}/{fault}/x.tif')
			return _read(read, tmp_path)

		assert np.array_equal(stream(0), expected) and not copies
		requests = int(httpx.get(f'{base}/seen/0/{fault}/x.tif').text)
		assert requests >= 3  # the header, the tile index and the tiles
		for n in range(1, requests + 1):
			assert np.array_equal(stream(n), expected), f'request {n} of {requests}'
		assert copies  # at least the tile index could not be recovered
	finally:
		server.kill()
		server.wait()


def test_a_runs_images_share_one_sftp_session_and_a_broken_one_is_opened_again(monkeypatch):
	from contextlib import contextmanager

	from processor.src.utils import ssh

	opened, pushed = [], []

	@contextmanager
	def session(token, dataset_id):
		opened.append(1)
		yield f'sftp-{len(opened)}'

	def push_over(sftp, local, remote, token, dataset_id):
		if remote == 'breaks' and sftp == 'sftp-1':
			raise EOFError('connection closed')
		pushed.append((sftp, remote))

	monkeypatch.setattr(ssh, '_storage_sftp', session)
	monkeypatch.setattr(ssh, '_push_over', push_over)
	connection = ssh.StorageConnection()
	for remote in ('a', 'b', 'c'):
		connection.push('/tmp/x', remote, 'tok', 7)
	assert len(opened) == 1 and [r for _, r in pushed] == ['a', 'b', 'c']
	connection.push('/tmp/x', 'breaks', 'tok', 7)
	assert len(opened) == 2 and pushed[-1] == ('sftp-2', 'breaks')
