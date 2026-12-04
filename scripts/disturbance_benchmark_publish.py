#!/usr/bin/env python3
"""Publish a forest disturbance benchmark export from the lab NAS to the storage server.

Each conversion run on the NAS (``.../11-Webviewer_visuals/runs/<run-id>/export``)
becomes one web build: JPEGs and PNG masks are converted to WebP (masks lossless),
heavy RGB images (drone, Google, Esri) get a small preview for tiles and strips, the JSON paths are
rewritten, and every referenced file is checked. The build is uploaded over SFTP
next to the earlier ones (files identical to the current version are hard-linked,
files already uploaded are skipped, so an interrupted publish can be rerun) and then
``current`` is switched to it in one rename. Switching back to an older run is the rollback.

    disturbance_benchmark_publish.py build [RUN_DIR]
    disturbance_benchmark_publish.py publish [RUN_DIR] [--dry-run]
    disturbance_benchmark_publish.py switch RUN_ID
    disturbance_benchmark_publish.py status
    disturbance_benchmark_publish.py reviewer-password set|revoke

Without RUN_DIR the newest run with a clean handoff audit is used. Needs Pillow
with WebP support and the processing server's storage key; see
docs/releases/disturbance-benchmark-internal.md.
"""

from __future__ import annotations

import argparse
import filecmp
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path

RUNS_ROOT = Path(
	os.environ.get(
		'BENCHMARK_RUNS_ROOT', '/mnt/gsdata/projects/deadtrees/disturbances/11-Webviewer_visuals/runs'
	)
)
BUILDS_ROOT = Path(os.environ.get('BENCHMARK_BUILDS_ROOT', '~/data/disturbance-benchmark/builds')).expanduser()
# The release folder on the storage server, reached over SFTP with the processing
# server's existing storage key (the one the processors upload with; SFTP only).
REMOTE = os.environ.get('BENCHMARK_REMOTE', 'dendro@data2.deadtrees.earth:/data/releases/disturbance-benchmark/')
SSH_KEY = Path(os.environ.get('BENCHMARK_SSH_KEY', '~/.ssh/processing-to-storage')).expanduser()
# Used only when REMOTE is a local folder (tests).
SFTP_SERVER = os.environ.get('BENCHMARK_SFTP_SERVER', '/usr/lib/openssh/sftp-server')

# The shared reviewer password's hash, next to the release folder and outside the
# served run (the API reads it as DISTURBANCE_BENCHMARK_REVIEWER_FILE).
REVIEWER_FILE = 'disturbance-benchmark-access/reviewer.json'
# 16 characters from 32 unambiguous ones: 80 bits, typed in groups of four.
PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
SCRYPT = {'n': 2**15, 'r': 8, 'p': 1}
# Where `reviewer-password set` leaves the new password for the operator (mode 600),
# so it never lands in terminal scrollback, logs or agent transcripts.
REVIEWER_HANDOFF = Path(
	os.environ.get('BENCHMARK_REVIEWER_HANDOFF', '~/.config/deadtrees/benchmark-reviewer-password')
).expanduser()

JPEG_QUALITY = 80
PREVIEW_MAX_SIDE = 640
# Only images heavier than this get a preview; small Planet frames are cheaper as they are.
PREVIEW_MIN_BYTES = 100_000
COORDINATE_DECIMALS = 5
DATA_PREFIX = '/data/'


@dataclass(frozen=True)
class Converted:
	source: str
	target: str
	preview: str | None
	bytes_in: int
	bytes_out: int


def webp_name(relative: str, suffix: str = '') -> str:
	return str(Path(relative).with_suffix('')) + suffix + '.webp'


def convert_image(job: tuple[Path, Path, str]) -> Converted:
	from PIL import Image

	source_root, out_root, relative = job
	source = source_root / relative
	target = webp_name(relative)
	(out_root / target).parent.mkdir(parents=True, exist_ok=True)
	preview = None
	with Image.open(source) as image:
		if source.suffix.lower() == '.png':
			# Masks stay exact: lossless WebP keeps every pixel and the alpha channel.
			image.save(out_root / target, 'WEBP', lossless=True, method=6)
		else:
			rgb = image if image.mode == 'RGB' else image.convert('RGB')
			rgb.save(out_root / target, 'WEBP', quality=JPEG_QUALITY, method=6)
			if (out_root / target).stat().st_size > PREVIEW_MIN_BYTES and max(rgb.size) > PREVIEW_MAX_SIDE:
				preview = webp_name(relative, '.preview')
				rgb.thumbnail((PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE))  # full size is already saved
				rgb.save(out_root / preview, 'WEBP', quality=JPEG_QUALITY, method=6)
	bytes_out = (out_root / target).stat().st_size
	return Converted(relative, target, preview, source.stat().st_size, bytes_out)


def round_coordinates(value, decimals: int = COORDINATE_DECIMALS):
	if isinstance(value, list):
		return [round_coordinates(item, decimals) for item in value]
	return round(value, decimals) if isinstance(value, float) else value


def rewrite(value, paths: dict[str, Converted]):
	"""Point image paths at their WebP files and add ``preview`` next to large images."""
	if isinstance(value, str):
		converted = paths.get(value.removeprefix(DATA_PREFIX)) if value.startswith(DATA_PREFIX) else None
		return DATA_PREFIX + converted.target if converted else value
	if isinstance(value, list):
		return [rewrite(item, paths) for item in value]
	if not isinstance(value, dict):
		return value
	result = {}
	for key, item in value.items():
		if key == 'referencePolygons' or key == 'coordinates':
			item = round_coordinates(item)
		result[key] = rewrite(item, paths)
		previews = {'image': 'preview', 'drone': 'dronePreview'}
		if key in previews and isinstance(item, str) and item.startswith(DATA_PREFIX):
			converted = paths.get(item.removeprefix(DATA_PREFIX))
			if converted and converted.preview:
				result[previews[key]] = DATA_PREFIX + converted.preview
	return result


def referenced_paths(value) -> set[str]:
	if isinstance(value, str):
		return {value.removeprefix(DATA_PREFIX)} if value.startswith(DATA_PREFIX) else set()
	items = value.values() if isinstance(value, dict) else value if isinstance(value, list) else []
	return set().union(*(referenced_paths(item) for item in items))


def newest_run(runs_root: Path) -> Path:
	candidates = []
	for run in runs_root.iterdir():
		audit = run / 'handoff-audit.json'
		if (run / 'export' / 'catalog.json').is_file() and audit.is_file():
			missing = json.loads(audit.read_text()).get('missingReferences')
			if not missing:
				candidates.append(run)
	if not candidates:
		raise SystemExit(f'No run with export/catalog.json and a clean handoff-audit.json under {runs_root}')
	return max(candidates, key=lambda run: (run / 'export' / 'catalog.json').stat().st_mtime)


def build(run: Path, builds_root: Path | None = None, workers: int = 16) -> Path:
	builds_root = builds_root or BUILDS_ROOT
	source_root = run / 'export'
	out = builds_root / run.name
	if (out / 'build.json').is_file():
		print(f'Build {out} exists; reusing it.')
		return out
	staging = builds_root / f'.{run.name}.partial'
	shutil.rmtree(staging, ignore_errors=True)
	staging.mkdir(parents=True)

	files = sorted(path.relative_to(source_root).as_posix() for path in source_root.rglob('*') if path.is_file())
	images = [relative for relative in files if Path(relative).suffix.lower() in {'.jpg', '.jpeg', '.png'}]
	documents = [relative for relative in files if relative.endswith('.json')]
	others = sorted(set(files) - set(images) - set(documents))

	with ProcessPoolExecutor(max_workers=workers) as pool:
		converted = list(pool.map(convert_image, [(source_root, staging, relative) for relative in images], chunksize=32))
	paths = {item.source: item for item in converted}
	for relative in others:
		(staging / relative).parent.mkdir(parents=True, exist_ok=True)
		shutil.copy2(source_root / relative, staging / relative)

	referenced: set[str] = set()
	for relative in documents:
		document = rewrite(json.loads((source_root / relative).read_text()), paths)
		referenced |= referenced_paths(document)
		(staging / relative).parent.mkdir(parents=True, exist_ok=True)
		(staging / relative).write_text(json.dumps(document, separators=(',', ':')))
	missing = {path for path in referenced if not (staging / path).is_file()}
	if missing:
		raise SystemExit(f'{len(missing)} referenced files are missing, e.g. {sorted(missing)[:5]}')

	summary = {
		'run': run.name,
		'source': str(source_root),
		'files': sum(1 for path in staging.rglob('*') if path.is_file()),
		'imageBytesIn': sum(item.bytes_in for item in converted),
		'imageBytesOut': sum(item.bytes_out for item in converted),
		'previews': sum(1 for item in converted if item.preview),
		'bytes': sum(path.stat().st_size for path in staging.rglob('*') if path.is_file()),
	}
	(staging / 'build.json').write_text(json.dumps(summary, indent=1))
	staging.rename(out)
	print(json.dumps(summary))
	return out


def remote_root() -> tuple[str | None, str]:
	"""``(host, folder)`` of ``REMOTE``; a plain local folder has no host (tests)."""
	host, _, folder = REMOTE.rpartition(':')
	return host or None, folder.rstrip('/')


def quote(path: str | Path) -> str:
	path = str(path)
	if '\n' in path:
		raise SystemExit(f'Refusing a path with a line break: {path!r}')
	return '"' + path.replace('\\', '\\\\').replace('"', '\\"') + '"'


class SftpError(RuntimeError):
	pass


def sftp(commands: list[str]) -> str:
	"""Run commands in one batch SFTP session and return its output.

	The storage key allows SFTP only. Batch mode stops at the first failing command
	unless it starts with ``-``. A ``REMOTE`` without a host talks to a local
	sftp-server instead (tests).
	"""
	host, _ = remote_root()
	target = (
		['-i', str(SSH_KEY), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', host] if host else ['-D', SFTP_SERVER]
	)
	result = subprocess.run(
		['sftp', '-q', '-b', '-', *target],
		input=''.join(f'{command}\n' for command in commands),
		text=True,
		capture_output=True,
	)
	if result.returncode:
		raise SftpError(result.stderr.strip() or result.stdout[-2000:])
	return result.stdout


def remote_sizes(run_id: str, folders: set[str]) -> dict[str, int]:
	"""Sizes of the files in ``folders`` (relative to the run) on the storage server."""
	_, root = remote_root()
	prefix = f'{root}/{run_id}/'
	paths = [prefix.rstrip('/') if folder == '.' else prefix + folder for folder in sorted(folders)]
	listing = sftp([f'-ls -ln {quote(path)}' for path in paths])
	sizes = {}
	for line in listing.splitlines():
		fields = line.split(None, 8)
		if len(fields) == 9 and fields[0].startswith('-') and fields[8].startswith(prefix):
			sizes[fields[8].removeprefix(prefix)] = int(fields[4])
	return sizes


@dataclass(frozen=True)
class UploadPlan:
	upload: list[str]  # missing or incomplete on the server
	replace: list[str]  # the incomplete ones: removed before the upload
	link: list[str]  # identical to the previous run: hard-linked on the server
	present: list[str]  # already uploaded (an earlier, interrupted publish)

	def summary(self, out: Path) -> dict:
		return {
			'upload': len(self.upload),
			'uploadBytes': sum((out / relative).stat().st_size for relative in self.upload),
			'link': len(self.link),
			'present': len(self.present),
		}


def plan_upload(out: Path, run_id: str, previous: str | None) -> UploadPlan:
	files = sorted(path.relative_to(out).as_posix() for path in out.rglob('*') if path.is_file())
	folders = {str(Path(relative).parent) for relative in files}
	size = {relative: (out / relative).stat().st_size for relative in files}
	uploaded = remote_sizes(run_id, folders)
	present = [relative for relative in files if uploaded.get(relative) == size[relative]]
	missing = [relative for relative in files if relative not in uploaded]
	incomplete = [relative for relative in files if relative in uploaded and uploaded[relative] != size[relative]]

	# Link a file only if the previous run's local build has the same bytes and the
	# server's copy of that run has the same size; otherwise upload it.
	link: list[str] = []
	previous_build = BUILDS_ROOT / previous if previous and previous != run_id else None
	if previous_build and previous_build.is_dir():
		same = [
			relative
			for relative in missing
			if (previous_build / relative).is_file()
			and filecmp.cmp(out / relative, previous_build / relative, shallow=False)
		]
		if same:
			linked = remote_sizes(previous, {str(Path(relative).parent) for relative in same})
			link = [relative for relative in same if linked.get(relative) == size[relative]]
	upload = sorted(set(missing) - set(link)) + incomplete
	return UploadPlan(upload=sorted(upload), replace=incomplete, link=link, present=present)


def remote_current() -> str | None:
	"""Run id that ``current`` points at on the storage server, if any."""
	_, root = remote_root()
	# The sftp client has no readlink; cd resolves the link on the server.
	lines = sftp([f'cd {quote(root)}', 'pwd', f'-cd {quote(root + "/current")}', 'pwd']).splitlines()
	folder, target = [Path(line.split(': ', 1)[1]) for line in lines if line.startswith('Remote working directory: ')]
	return target.name if target.parent == folder else None


def switch(run_id: str, dry_run: bool = False) -> None:
	_, root = remote_root()
	if not dry_run:
		temporary = f'{root}/.current-{os.getpid()}'
		# The new link replaces ``current`` in one rename (posix-rename@openssh.com).
		sftp(
			[
				f'ls {quote(f"{root}/{run_id}/catalog.json")}',  # fails if that run was never uploaded
				f'-rm {quote(temporary)}',
				f'symlink {quote(run_id)} {quote(temporary)}',
				f'rename {quote(temporary)} {quote(root + "/current")}',
			]
		)
	print(f'current -> {run_id}' + (' (dry run)' if dry_run else ''))


def publish(run: Path, dry_run: bool = False) -> None:
	out = build(run)
	previous = remote_current()
	plan = plan_upload(out, run.name, previous)
	print(json.dumps({'run': run.name, 'previous': previous, **plan.summary(out), 'dryRun': dry_run}))
	if not dry_run:
		_, root = remote_root()
		target = f'{root}/{run.name}'
		folders = sorted(
			{str(Path(relative).parent) for relative in plan.upload + plan.link} - {'.'}, key=lambda f: f.count('/')
		)
		sftp(
			[f'-mkdir {quote(target)}']
			+ [f'-mkdir {quote(f"{target}/{folder}")}' for folder in folders]
			+ [f'ln {quote(f"{root}/{previous}/{relative}")} {quote(f"{target}/{relative}")}' for relative in plan.link]
			# put truncates an existing file in place; that file may be hard-linked into
			# another run, so remove this run's name first and upload a new file.
			+ [f'rm {quote(f"{target}/{relative}")}' for relative in plan.replace]
			+ [f'put {quote(out / relative)} {quote(f"{target}/{relative}")}' for relative in plan.upload]
		)
		left = plan_upload(out, run.name, None)
		if left.upload:
			raise SystemExit(
				f'{len(left.upload)} files did not reach the server, e.g. {left.upload[:5]}; run publish again'
			)
	switch(run.name, dry_run=dry_run)
	if previous and previous != run.name:
		print(f'Rollback: {Path(sys.argv[0]).name} switch {previous}')


def reviewer_path() -> str:
	_, root = remote_root()
	return f'{root.rsplit("/", 1)[0]}/{REVIEWER_FILE}'


def reviewer_record(password: str) -> dict:
	salt = secrets.token_bytes(16)
	digest = hashlib.scrypt(password.encode(), salt=salt, maxmem=64 * 1024 * 1024, dklen=32, **SCRYPT)
	return {'id': secrets.token_hex(8), 'scheme': 'scrypt', **SCRYPT, 'salt': salt.hex(), 'hash': digest.hex()}


def set_reviewer_password() -> None:
	"""Store the hash of a new reviewer password; the previous one stops working at once.

	The password itself goes only to the ``REVIEWER_HANDOFF`` file (mode 600) on this machine.
	"""
	password = '-'.join(''.join(secrets.choice(PASSWORD_ALPHABET) for _ in range(4)) for _ in range(4))
	target = reviewer_path()
	temporary = f'{target}.{os.getpid()}'
	with tempfile.TemporaryDirectory() as folder:
		local = Path(folder) / 'reviewer.json'
		local.write_text(json.dumps(reviewer_record(password)))
		local.chmod(0o644)  # a hash only; the API reads it
		sftp(
			[
				f'-mkdir {quote(target.rsplit("/", 1)[0])}',
				f'put {quote(local)} {quote(temporary)}',
				f'rename {quote(temporary)} {quote(target)}',
			]
		)
	REVIEWER_HANDOFF.parent.mkdir(parents=True, exist_ok=True)
	REVIEWER_HANDOFF.unlink(missing_ok=True)
	descriptor = os.open(REVIEWER_HANDOFF, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
	with os.fdopen(descriptor, 'w') as handle:
		handle.write(password + '\n')


def revoke_reviewer_password() -> None:
	sftp([f'-rm {quote(reviewer_path())}'])


def reviewer_password_is_set() -> bool:
	return any(line.startswith('-') for line in sftp([f'-ls -l {quote(reviewer_path())}']).splitlines())


def status() -> None:
	_, root = remote_root()
	listing = sftp([f'ls -l {quote(root)}']).splitlines()
	print('\n'.join(line for line in listing if not line.startswith('sftp> ')))
	print(f'current -> {remote_current()}')
	print(f'reviewer password: {"set" if reviewer_password_is_set() else "not set"}')


def main(argv: list[str] | None = None) -> None:
	parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	commands = parser.add_subparsers(dest='command', required=True)
	for name in ('build', 'publish'):
		command = commands.add_parser(name)
		command.add_argument('run', nargs='?', type=Path, help='NAS run folder (default: newest clean run)')
		if name == 'publish':
			command.add_argument('--dry-run', action='store_true')
	switch_command = commands.add_parser('switch')
	switch_command.add_argument('run_id')
	switch_command.add_argument('--dry-run', action='store_true')
	commands.add_parser('status')
	reviewer = commands.add_parser('reviewer-password', help='shared password for reviewers outside the core team')
	reviewer.add_argument('action', choices=['set', 'revoke'])
	args = parser.parse_args(argv)

	if args.command == 'status':
		status()
	elif args.command == 'reviewer-password' and args.action == 'set':
		set_reviewer_password()
		print(f'New reviewer password is in {REVIEWER_HANDOFF} (mode 600); the previous one no longer works.')
	elif args.command == 'reviewer-password':
		revoke_reviewer_password()
		print(f'reviewer password: {"set" if reviewer_password_is_set() else "not set"}')
	elif args.command == 'switch':
		switch(args.run_id, dry_run=args.dry_run)
	else:
		run = args.run or newest_run(RUNS_ROOT)
		build(run) if args.command == 'build' else publish(run, dry_run=args.dry_run)


if __name__ == '__main__':
	main()
