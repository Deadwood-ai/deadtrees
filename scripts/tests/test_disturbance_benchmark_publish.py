import json
import os
import shutil
import sys
from pathlib import Path

import pytest

Image = pytest.importorskip('PIL.Image')

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import disturbance_benchmark_publish as publish


def _jpeg(path: Path, size: tuple[int, int], noisy: bool) -> None:
	path.parent.mkdir(parents=True, exist_ok=True)
	pixels = os.urandom(size[0] * size[1] * 3) if noisy else bytes(size[0] * size[1] * 3)
	Image.frombytes('RGB', size, pixels).save(path, quality=95)


def _run(tmp_path: Path, extra_reference: str | None = None) -> Path:
	export = tmp_path / 'runs' / 'run-1' / 'export'
	_jpeg(export / 'Site_A' / 'drone.jpg', (1200, 900), noisy=True)
	_jpeg(export / 'Site_A' / 'planet_monthly-0.jpg', (80, 60), noisy=False)
	mask = Image.new('RGBA', (40, 30), (0, 0, 0, 0))
	mask.putpixel((3, 4), (255, 128, 0, 255))
	mask.save(export / 'Site_A' / 'dte-prediction.png')
	site = {
		'id': 'Site_A',
		'drone': '/data/Site_A/drone.jpg',
		'products': [{'id': 'dte', 'prediction': '/data/Site_A/dte-prediction.png'}],
		'contexts': {'planet': [{'date': '2024-01', 'image': '/data/Site_A/planet_monthly-0.jpg'}]},
		'referencePolygons': {'features': [{'geometry': {'coordinates': [[[0.123456789, 0.987654321]]]}}]},
		'series': [{'date': '2024-01-01', 'ndvi': 0.123456789}],
	}
	if extra_reference:
		site['notes'] = [extra_reference]
	(export / 'Site_A' / 'site.json').write_text(json.dumps(site))
	(export / 'catalog.json').write_text(json.dumps({'sites': [{'id': 'Site_A', 'detail': '/data/Site_A/site.json'}]}))
	(export.parent / 'handoff-audit.json').write_text(json.dumps({'missingReferences': []}))
	return export.parent


def test_build_converts_images_and_rewrites_paths(tmp_path, monkeypatch):
	monkeypatch.setattr(publish, 'PREVIEW_MIN_BYTES', 10_000)
	run = _run(tmp_path)
	out = publish.build(run, builds_root=tmp_path / 'builds', workers=2)

	site = json.loads((out / 'Site_A' / 'site.json').read_text())
	assert site['drone'] == '/data/Site_A/drone.webp'
	assert site['dronePreview'] == '/data/Site_A/drone.preview.webp'
	assert site['products'][0]['prediction'] == '/data/Site_A/dte-prediction.webp'
	frame = site['contexts']['planet'][0]
	assert frame['image'] == '/data/Site_A/planet_monthly-0.webp'
	assert 'preview' not in frame  # small frames are cheaper without a second copy
	# Display geometry is rounded; measurements are left as supplied.
	assert site['referencePolygons']['features'][0]['geometry']['coordinates'] == [[[0.12346, 0.98765]]]
	assert site['series'][0]['ndvi'] == 0.123456789

	with Image.open(out / 'Site_A' / 'drone.preview.webp') as preview:
		assert max(preview.size) == publish.PREVIEW_MAX_SIDE
	with Image.open(out / 'Site_A' / 'dte-prediction.webp') as mask:
		assert mask.convert('RGBA').getpixel((3, 4)) == (255, 128, 0, 255)  # lossless
		assert mask.convert('RGBA').getpixel((0, 0))[3] == 0
	assert not list(out.rglob('*.jpg')) and not list(out.rglob('*.png'))
	assert json.loads((out / 'build.json').read_text())['previews'] == 1


def test_build_refuses_a_run_with_dangling_references(tmp_path):
	run = _run(tmp_path, extra_reference='/data/Site_A/missing.jpg')
	with pytest.raises(SystemExit, match='1 referenced files are missing'):
		publish.build(run, builds_root=tmp_path / 'builds', workers=2)
	assert not (tmp_path / 'builds' / 'run-1').exists()


def test_newest_run_skips_runs_with_missing_references(tmp_path):
	good = _run(tmp_path)
	bad = tmp_path / 'runs' / 'run-2'
	(bad / 'export').mkdir(parents=True)
	(bad / 'export' / 'catalog.json').write_text('{}')
	(bad / 'handoff-audit.json').write_text(json.dumps({'missingReferences': ['x']}))
	assert publish.newest_run(tmp_path / 'runs') == good


needs_sftp = pytest.mark.skipif(
	not shutil.which('sftp') or not Path(publish.SFTP_SERVER).is_file(),
	reason='needs the OpenSSH sftp client and server',
)


@pytest.fixture
def remote(tmp_path, monkeypatch):
	"""A local folder served by sftp-server: the same SFTP commands as on data2."""
	folder = tmp_path / 'remote'
	folder.mkdir()
	monkeypatch.setattr(publish, 'REMOTE', f'{folder}/')
	monkeypatch.setattr(publish, 'BUILDS_ROOT', tmp_path / 'builds')
	return folder


def _summary(out: str) -> dict:
	return next(json.loads(line) for line in out.splitlines() if '"dryRun"' in line)


def _inode(path: Path) -> int:
	return path.stat().st_ino


@needs_sftp
def test_publish_links_unchanged_files_and_switch_rolls_back(tmp_path, remote, capsys):
	first = _run(tmp_path)
	publish.publish(first)
	assert os.readlink(remote / 'current') == 'run-1'  # relative, like the existing link
	assert publish.remote_current() == 'run-1'

	second = tmp_path / 'runs' / 'run-2'
	(tmp_path / 'runs' / 'run-1').rename(second)
	capsys.readouterr()
	publish.publish(second)
	summary = _summary(capsys.readouterr().out)
	assert summary['previous'] == 'run-1' and summary['upload'] == 1 and summary['link'] == 6
	assert os.readlink(remote / 'current') == 'run-2'
	# Unchanged files share storage with the previous version.
	assert _inode(remote / 'run-2' / 'Site_A' / 'drone.webp') == _inode(remote / 'run-1' / 'Site_A' / 'drone.webp')

	publish.switch('run-1')
	assert os.readlink(remote / 'current') == 'run-1'
	assert not [path.name for path in remote.iterdir() if path.name.startswith('.current')]
	with pytest.raises(publish.SftpError):
		publish.switch('never-uploaded')
	assert os.readlink(remote / 'current') == 'run-1'


@needs_sftp
def test_publish_resumes_an_interrupted_upload(tmp_path, remote, capsys):
	run = _run(tmp_path)
	publish.publish(run)
	uploaded = remote / 'run-1' / 'Site_A'
	(uploaded / 'drone.webp').write_bytes(b'cut off')  # interrupted put
	(uploaded / 'site.json').unlink()
	kept = _inode(uploaded / 'dte-prediction.webp')

	capsys.readouterr()
	publish.publish(run)
	summary = _summary(capsys.readouterr().out)
	assert (summary['upload'], summary['link']) == (2, 0)
	build = tmp_path / 'builds' / 'run-1' / 'Site_A'
	assert (uploaded / 'drone.webp').read_bytes() == (build / 'drone.webp').read_bytes()
	assert (uploaded / 'site.json').read_bytes() == (build / 'site.json').read_bytes()
	assert _inode(uploaded / 'dte-prediction.webp') == kept  # complete files are not sent again


@needs_sftp
def test_publish_dry_run_writes_nothing(tmp_path, remote, capsys):
	publish.publish(_run(tmp_path))
	second = tmp_path / 'runs' / 'run-2'
	(tmp_path / 'runs' / 'run-1').rename(second)
	before = sorted(path.relative_to(remote) for path in remote.rglob('*'))

	capsys.readouterr()
	publish.publish(second, dry_run=True)
	out = capsys.readouterr().out
	summary = _summary(out)
	assert summary['dryRun'] and summary['link'] == 6 and summary['upload'] == 1
	assert 'current -> run-2 (dry run)' in out
	assert sorted(path.relative_to(remote) for path in remote.rglob('*')) == before
	assert os.readlink(remote / 'current') == 'run-1'


@needs_sftp
def test_publish_uploads_when_the_previous_build_is_not_local(tmp_path, remote, capsys):
	publish.publish(_run(tmp_path))
	shutil.rmtree(tmp_path / 'builds' / 'run-1')
	second = tmp_path / 'runs' / 'run-2'
	(tmp_path / 'runs' / 'run-1').rename(second)

	capsys.readouterr()
	publish.publish(second)
	summary = _summary(capsys.readouterr().out)
	assert (summary['upload'], summary['link']) == (7, 0)
	assert _inode(remote / 'run-2' / 'Site_A' / 'drone.webp') != _inode(remote / 'run-1' / 'Site_A' / 'drone.webp')


@needs_sftp
def test_republishing_a_run_never_changes_files_it_shares_with_another(tmp_path, remote):
	publish.publish(_run(tmp_path))
	second = tmp_path / 'runs' / 'run-2'
	(tmp_path / 'runs' / 'run-1').rename(second)
	publish.publish(second)
	shared = remote / 'run-1' / 'Site_A' / 'drone.webp'
	original = shared.read_bytes()
	assert _inode(shared) == _inode(remote / 'run-2' / 'Site_A' / 'drone.webp')

	(tmp_path / 'builds' / 'run-2' / 'Site_A' / 'drone.webp').write_bytes(b'rebuilt')  # a new size
	publish.publish(second)
	assert (remote / 'run-2' / 'Site_A' / 'drone.webp').read_bytes() == b'rebuilt'
	assert shared.read_bytes() == original


@needs_sftp
def test_reviewer_password_is_stored_as_a_hash_outside_the_served_runs(tmp_path, remote, monkeypatch):
	import hashlib
	import re
	import stat

	password_file = tmp_path / 'operator' / 'password'
	monkeypatch.setattr(publish, 'REVIEWER_HANDOFF', password_file)
	stored = tmp_path / 'disturbance-benchmark-access' / 'reviewer.json'
	assert not publish.reviewer_password_is_set()

	publish.set_reviewer_password()
	assert stat.S_IMODE(password_file.stat().st_mode) == 0o600
	password = password_file.read_text().strip()
	assert re.fullmatch(r'([a-z2-9]{4}-){3}[a-z2-9]{4}', password)
	record = json.loads(stored.read_text())
	assert password not in stored.read_text()
	digest = hashlib.scrypt(
		password.encode(),
		salt=bytes.fromhex(record['salt']),
		n=record['n'],
		r=record['r'],
		p=record['p'],
		maxmem=64 * 1024 * 1024,
		dklen=32,
	)
	assert digest.hex() == record['hash'] and record['scheme'] == 'scrypt'
	assert publish.reviewer_password_is_set()

	publish.set_reviewer_password()  # a new one replaces it in one rename
	assert password_file.read_text().strip() != password
	assert json.loads(stored.read_text())['id'] != record['id']
	assert [path.name for path in stored.parent.iterdir()] == ['reviewer.json']

	publish.revoke_reviewer_password()
	assert not stored.exists() and not publish.reviewer_password_is_set()
	publish.revoke_reviewer_password()  # revoking twice is fine
