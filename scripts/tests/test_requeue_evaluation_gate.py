import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from requeue_evaluation_gate import MODEL_VERSION, needs_gate

SHA = 'a' * 64


def gate(model_version: str = MODEL_VERSION, ortho_sha256: str = SHA) -> dict:
	return {'model_version': model_version, 'ortho_sha256': ortho_sha256}


class RequeueEvaluationGateTest(unittest.TestCase):
	def test_a_dataset_without_a_gate_is_queued(self) -> None:
		self.assertEqual(needs_gate(None, SHA, MODEL_VERSION), 'missing')

	def test_a_gate_of_another_model_is_queued(self) -> None:
		self.assertEqual(needs_gate(gate('older@2026-11-01'), SHA, MODEL_VERSION), 'model_version')

	def test_a_gate_of_an_earlier_ortho_is_queued(self) -> None:
		self.assertEqual(needs_gate(gate(), 'b' * 64, MODEL_VERSION), 'other_ortho')

	def test_a_current_gate_is_kept(self) -> None:
		self.assertIsNone(needs_gate(gate(), SHA, MODEL_VERSION))

	def test_a_dataset_whose_ortho_has_no_hash_is_never_queued(self) -> None:
		# the stage refuses it (NO_ORTHO_HASH) and would mark the dataset failed
		for ortho_sha256 in (None, ''):
			self.assertIsNone(needs_gate(None, ortho_sha256, MODEL_VERSION))
			self.assertIsNone(needs_gate(gate(), ortho_sha256, MODEL_VERSION, everything=True))

	def test_all_queues_every_dataset_with_a_hash(self) -> None:
		self.assertEqual(needs_gate(gate(), SHA, MODEL_VERSION, everything=True), 'all')


if __name__ == '__main__':
	unittest.main()
