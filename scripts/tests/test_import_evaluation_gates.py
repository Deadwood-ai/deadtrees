import contextlib
import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import import_evaluation_gates as importer
from import_evaluation_gates import missing_images, scored, why_not

COG = {'cog_path': '0b6f3c2e-5d1a-4c8e-9f7a-2b1d3e4f5a6b/12_cog.tif'}
ORTHO = {'sha256': 'a' * 64}
MANIFEST = {'version': 'simple_b16_nocrop_mean@2026-12-08', 'thresholds': {'90': 0.415}}


def row(dataset_id: int = 12, **fields) -> dict:
	views = [
		{'kind': 'native', 'score': 0.2, 'depth': 0.9, 'window': [0, 0, 512, 512], 'image': 'native-1'},
		{'kind': 'patch', 'score': 0.1, 'depth': 0.5, 'window': [0, 0, 320, 320], 'image': None},
	]
	return {'dataset_id': dataset_id, 'score': 0.15, 'empty': False, 'views': views, 'metadata': {}, **COG, **fields}


def write_images(images: Path, dataset_id: int = 12) -> None:
	(images / str(dataset_id)).mkdir(parents=True, exist_ok=True)
	for stem in ('overview', 'native-1'):
		(images / str(dataset_id) / f'{stem}.jpg').write_bytes(stem.encode())


class ImportEvaluationGatesTest(unittest.TestCase):
	def test_a_row_of_the_present_cog_is_imported(self) -> None:
		self.assertIsNone(why_not(row(), COG, ORTHO, None, force=False))

	def test_a_row_of_another_cog_is_skipped(self) -> None:
		self.assertEqual(
			why_not(row(cog_path='9d2e1f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a/12_cog.tif'), COG, ORTHO, None, force=False),
			'other_cog',
		)
		self.assertEqual(why_not(row(), None, ORTHO, None, force=False), 'no_cog_or_ortho')

	def test_a_scored_dataset_is_replaced_only_when_forced(self) -> None:
		self.assertEqual(why_not(row(), COG, ORTHO, {'dataset_id': 12}, force=False), 'already_scored')
		self.assertIsNone(why_not(row(), COG, ORTHO, {'dataset_id': 12}, force=True))

	def test_the_overview_and_every_native_view_need_their_image(self) -> None:
		with tempfile.TemporaryDirectory() as tmp:
			images = Path(tmp)
			(images / '12').mkdir()
			self.assertEqual(missing_images(row(), images), ['overview', 'native-1'])
			write_images(images)
			self.assertEqual(missing_images(row(), images), [])

	def test_a_row_reads_as_the_stages_result_with_its_images(self) -> None:
		with tempfile.TemporaryDirectory() as tmp:
			write_images(Path(tmp))
			result = scored(row(), Path(tmp))
		self.assertEqual((result.score, result.empty, result.overview), (0.15, False, b'overview'))
		self.assertEqual([(i.stem, i.data) for i in result.images], [('native-1', b'native-1')])
		self.assertEqual(result.views, row()['views'])


class ReadRowsTest(unittest.TestCase):
	def test_rows_are_json_lines_with_views_and_metadata_as_objects_or_text(self) -> None:
		with tempfile.TemporaryDirectory() as tmp:
			path = Path(tmp) / 'gates.jsonl'
			path.write_text(
				json.dumps({'dataset_id': 1, 'views': json.dumps([{'kind': 'patch'}]), 'metadata': '{"device": "cpu"}'})
				+ '\n\n'
				+ json.dumps({'dataset_id': 2, 'views': [], 'metadata': None})
				+ '\n'
			)
			rows = importer.read_rows(path)
		self.assertEqual([r['dataset_id'] for r in rows], [1, 2])
		self.assertEqual(rows[0]['views'], [{'kind': 'patch'}])
		self.assertEqual(rows[0]['metadata'], {'device': 'cpu'})
		self.assertEqual((rows[1]['views'], rows[1]['metadata']), ([], {}))


class ImportMainTest(unittest.TestCase):
	"""main() stores rows the way the stage does: a new folder, the stage's row, its store()."""

	def run_main(
		self, rows: list[dict], *flags: str, gates: dict | None = None, stored=True
	) -> tuple[int, types.SimpleNamespace]:
		"""main() on these rows; gates: the datasets with a gate row (the snapshot), stored:
		what store() returns (a list for one value per call). The output is stage.output."""
		stage = types.SimpleNamespace(
			gate_row=mock.Mock(
				side_effect=lambda d, sha, version, thresholds, result, folder: {'dataset_id': d, 'folder': folder}
			),
			new_image_folder=lambda d: f'audit/evaluation_gate/{d}/new',
			store=mock.Mock(**({'side_effect': stored} if isinstance(stored, list) else {'return_value': stored})),
		)
		ssh = types.SimpleNamespace(StorageConnection=mock.Mock())
		settings = types.SimpleNamespace(
			PROCESSOR_USERNAME='processor', PROCESSOR_PASSWORD='x', cogs_table='v2_cogs', orthos_table='v2_orthos'
		)
		db = types.SimpleNamespace(
			login=lambda user, password: 'token', use_client=lambda token: contextlib.nullcontext(None)
		)
		tables = {
			'v2_cogs': {r['dataset_id']: {'dataset_id': r['dataset_id'], **COG} for r in rows},
			'v2_orthos': {r['dataset_id']: {'dataset_id': r['dataset_id'], **ORTHO} for r in rows},
			'v2_evaluation_gates': gates or {},
		}
		with tempfile.TemporaryDirectory() as tmp:
			images, manifest = Path(tmp) / 'images', Path(tmp) / 'manifest.json'
			manifest.write_text(json.dumps(MANIFEST))
			for r in rows:
				write_images(images, r['dataset_id'])
			modules = {
				'processor.src.process_evaluation_gate': stage,
				'processor.src.utils.ssh': ssh,
				'shared.db': db,
				'shared.settings': types.SimpleNamespace(settings=settings),
			}
			argv = [
				'import_evaluation_gates.py',
				'gates.jsonl',
				'--images',
				str(images),
				'--manifest',
				str(manifest),
				*flags,
			]
			with (
				mock.patch.dict(sys.modules, modules),
				mock.patch.object(importer, 'read_rows', return_value=rows),
				mock.patch.object(importer, 'present', side_effect=lambda client, table, columns, ids: tables[table]),
				mock.patch.object(sys, 'argv', argv),
				contextlib.redirect_stdout(io.StringIO()) as output,
				contextlib.redirect_stderr(io.StringIO()),
			):
				code = importer.main()
		stage.connection, stage.output = ssh.StorageConnection.return_value, output.getvalue()
		return code, stage

	def test_each_row_is_stored_in_a_new_folder_and_force_replaces_the_stored_rows(self) -> None:
		code, stage = self.run_main([row(12), row(13)], '--force', gates={12: {'dataset_id': 12}})
		self.assertEqual(code, 0)
		self.assertEqual(
			[c.args[5] for c in stage.gate_row.call_args_list],
			['audit/evaluation_gate/12/new', 'audit/evaluation_gate/13/new'],
		)
		first = stage.gate_row.call_args_list[0].args
		self.assertEqual(first[1:4], (ORTHO['sha256'], MANIFEST['version'], MANIFEST['thresholds']))
		self.assertEqual(first[4].overview, b'overview')
		# store() puts the images up, stores the row and removes the replaced row's images
		self.assertEqual(
			[(c.args[:3], c.args[3].overview, c.kwargs) for c in stage.store.call_args_list],
			[
				(
					(stage.connection, 'token', {'dataset_id': d, 'folder': f'audit/evaluation_gate/{d}/new'}),
					b'overview',
					{'replace': True},
				)
				for d in (12, 13)
			],
		)
		self.assertIn('imported 2, kept the existing row 0, failed 0', stage.output)
		stage.connection.close.assert_called_once()

	def test_without_force_a_row_stored_meanwhile_is_kept(self) -> None:
		# 13 had no row in the snapshot, but the stage stored one before the import got to it
		code, stage = self.run_main([row(12), row(13)], stored=[True, False])
		self.assertEqual(code, 0)
		self.assertEqual([c.kwargs for c in stage.store.call_args_list], [{'replace': False}] * 2)
		self.assertIn('imported 1, kept the existing row 1, failed 0', stage.output)

	def test_a_dry_run_and_a_scored_dataset_store_nothing(self) -> None:
		code, stage = self.run_main([row(12)], '--dry-run')
		self.assertEqual(code, 0)
		stage.store.assert_not_called()
		code, stage = self.run_main([row(12)], gates={12: {'dataset_id': 12}})
		self.assertEqual(code, 0)
		stage.store.assert_not_called()

	def test_rows_of_another_model_are_refused(self) -> None:
		code, stage = self.run_main([row(12, model_version='older@2026-11-01')])
		self.assertEqual(code, 2)
		stage.store.assert_not_called()

	def test_a_failing_dataset_does_not_stop_the_import(self) -> None:
		read = [OSError('unreadable'), types.SimpleNamespace(overview=b'')]
		with mock.patch.object(importer, 'scored', side_effect=read):
			code, stage = self.run_main([row(12), row(13)])
		self.assertEqual(code, 4)
		self.assertEqual(stage.store.call_count, 1)
		self.assertIn('imported 1, kept the existing row 0, failed 1', stage.output)


if __name__ == '__main__':
	unittest.main()
