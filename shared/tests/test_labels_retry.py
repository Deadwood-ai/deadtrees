from contextlib import contextmanager
from types import SimpleNamespace

import httpx
import pytest
from shapely.geometry import Polygon

from shared.labels import create_label_with_geometries, upload_geometry_chunk
from shared.models import LabelDataEnum, LabelPayloadData, LabelSourceEnum, LabelTypeEnum


class _FakeSelect:
	"""Models ``select('id', count='exact').eq('label_id', ...).limit(1).execute()``."""

	def __init__(self, table):
		self._table = table

	def eq(self, field, value):
		return self

	def limit(self, n):
		return self

	def execute(self):
		self._table.count_requests = getattr(self._table, 'count_requests', 0) + 1
		return SimpleNamespace(count=len(self._table.rows))


class _FakeInsert:
	def __init__(self, table, records):
		self._table = table
		self._records = records

	def execute(self):
		t = self._table
		outcome = t.behavior[t.insert_attempts] if t.insert_attempts < len(t.behavior) else 'ok'
		t.insert_attempts += 1
		if outcome == 'fail':
			# Connection dropped before the write committed: no rows added.
			raise Exception('The write operation timed out')
		if outcome == 'commit_then_fail':
			# Rows committed server-side, but the response was lost.
			t.rows.extend(self._records)
			raise Exception('Server disconnected without sending a response.')
		t.rows.extend(self._records)
		return None


class _FakeTable:
	def __init__(self, behavior):
		self.behavior = behavior
		self.rows = []
		self.insert_attempts = 0

	def select(self, *args, **kwargs):
		return _FakeSelect(self)

	def insert(self, records, **kwargs):
		return _FakeInsert(self, records)


class _FakeClient:
	def __init__(self, behavior):
		self._table = _FakeTable(behavior)

	def table(self, name):
		return self._table


_STATEMENT_TIMEOUT = "{'message': 'canceling statement due to statement timeout', 'code': '57014'}"


class _GatedTable:
	"""Insert succeeds only for batches of ``max_ok_batch`` rows or fewer; larger
	batches raise a Postgres statement timeout, which the uploader must resolve by
	splitting the batch."""

	def __init__(self, max_ok_batch):
		self.max_ok_batch = max_ok_batch
		self.rows = []
		self.insert_attempts = 0
		self.timeout_count = 0
		self.ok_batches = []

	def select(self, *args, **kwargs):
		return _FakeSelect(self)

	def insert(self, records, **kwargs):
		return _GatedInsert(self, records)


class _GatedInsert:
	def __init__(self, table, records):
		self._table = table
		self._records = list(records)

	def execute(self):
		t = self._table
		t.insert_attempts += 1
		if len(self._records) > t.max_ok_batch:
			t.timeout_count += 1
			raise Exception(_STATEMENT_TIMEOUT)
		t.rows.extend(self._records)
		t.ok_batches.append(len(self._records))
		return None


class _GatedClient:
	def __init__(self, max_ok_batch):
		self._table = _GatedTable(max_ok_batch)

	def table(self, name):
		return self._table


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
	monkeypatch.setattr('shared.retry.time.sleep', lambda d: None)


def _polygon():
	return Polygon([(0, 0), (0, 1), (1, 1), (1, 0), (0, 0)])


def _upload(client, count=1, existing_count=0):
	return upload_geometry_chunk(
		client,
		table='v2_deadwood_geometries',
		label_id=1,
		geometries=[_polygon() for _ in range(count)],
		properties=None,
		token='token',
		existing_count=existing_count,
	)


def test_upload_geometry_chunk_retries_transient_error():
	client = _FakeClient(behavior=['fail', 'fail', 'ok'])

	_upload(client)

	assert client._table.insert_attempts == 3
	assert len(client._table.rows) == 1


def test_upload_geometry_chunk_gives_up_after_max_attempts():
	client = _FakeClient(behavior=['fail', 'fail', 'fail', 'fail'])

	with pytest.raises(Exception, match='Error uploading geometry chunk'):
		_upload(client)

	# Default max_attempts is 4.
	assert client._table.insert_attempts == 4
	assert client._table.rows == []


def test_upload_geometry_chunk_does_not_duplicate_when_commit_response_lost():
	"""The committed-but-response-lost case must not insert the chunk twice."""
	client = _FakeClient(behavior=['commit_then_fail'])

	_upload(client)

	# Insert was issued once; the retry detected the rows already landed and
	# skipped re-inserting, so there is exactly one geometry, not two.
	assert client._table.insert_attempts == 1
	assert len(client._table.rows) == 1


def test_upload_splits_batch_on_statement_timeout():
	"""A batch that hits statement_timeout is halved recursively until it fits."""
	client = _GatedClient(max_ok_batch=1)  # only single-row inserts succeed

	_upload(client, count=4)

	t = client._table
	# All four geometries landed, committed one row at a time.
	assert len(t.rows) == 4
	assert t.ok_batches == [1, 1, 1, 1]
	# The oversized batches — insert(4), then insert(2) for each half — each timed
	# out exactly once (no wasteful retries of the same too-large statement).
	assert t.timeout_count == 3


def test_upload_splits_only_as_far_as_needed():
	"""Splitting stops as soon as a sub-batch fits the budget."""
	client = _GatedClient(max_ok_batch=2)  # batches of 2 succeed

	_upload(client, count=4)

	t = client._table
	assert len(t.rows) == 4
	# insert(4) times out once, then the two halves of 2 both commit.
	assert t.timeout_count == 1
	assert t.ok_batches == [2, 2]


def test_upload_reraises_when_single_record_still_times_out():
	"""A single geometry that still times out is a real error, not something to split."""
	client = _GatedClient(max_ok_batch=0)  # even one row times out

	with pytest.raises(Exception, match='Error uploading geometry chunk'):
		_upload(client, count=2)

	# Nothing committed, and it did not spin forever: 2 -> 1 (still fails) -> raise.
	assert client._table.rows == []


class _RpcClient:
	"""Plain inserts time out like a single huge row does; the RPC stores the row."""

	def __init__(self):
		self.table_rows = []
		self.rpc_calls = []

	def table(self, name):
		client = self

		class _Table:
			def select(self, *args, **kwargs):
				return _FakeSelect(SimpleNamespace(rows=client.table_rows))

			def insert(self, records, **kwargs):
				raise AssertionError('an oversized geometry must not use a plain insert')

		return _Table()

	def rpc(self, name, params):
		self.rpc_calls.append((name, params))
		self.table_rows.append(params)
		return SimpleNamespace(execute=lambda: None)


def test_single_oversized_geometry_uses_the_large_geometry_rpc(monkeypatch):
	import shared.labels as labels

	monkeypatch.setattr(labels, 'MAX_CHUNK_SIZE', 1_000)
	ring = [(i * 1e-6, (i % 2) * 1e-6) for i in range(200)] + [(0.0, 1.0)]
	huge = Polygon(ring)
	client = _RpcClient()

	upload_geometry_chunk(
		client,
		'v2_forest_cover_geometries',
		7,
		[huge],
		{'source': 'model'},
		'token',
		existing_count=3,
		large_geometry_rpc=True,
	)

	assert [name for name, _ in client.rpc_calls] == ['insert_large_label_geometry']
	params = client.rpc_calls[0][1]
	assert params['p_label_id'] == 7
	assert params['p_properties'] == {'source': 'model'}
	assert params['p_expected_existing_count'] == 3
	assert len(params['p_geometry']) > 2 * labels.MAX_CHUNK_SIZE


def test_oversized_geometry_without_the_rpc_flag_uses_the_plain_insert(monkeypatch):
	import shared.labels as labels

	monkeypatch.setattr(labels, 'MAX_CHUNK_SIZE', 1_000)
	ring = [(i * 1e-6, (i % 2) * 1e-6) for i in range(200)] + [(0.0, 1.0)]
	client = _FakeClient(['ok'])

	upload_geometry_chunk(client, 'v2_deadwood_geometries', 7, [Polygon(ring)], None, 'token', existing_count=0)

	assert client._table.insert_attempts == 1


def test_clean_upload_never_counts_the_label():
	"""Counting a large label can exceed the statement budget (DT-721), so a clean
	upload relies on the count the uploader tracks."""
	client = _FakeClient(behavior=['ok', 'ok'])

	assert _upload(client, count=2) == 2
	assert _upload(client, count=3, existing_count=2) == 5

	assert getattr(client._table, 'count_requests', 0) == 0
	assert len(client._table.rows) == 5


def test_split_batches_carry_the_committed_count():
	client = _GatedClient(max_ok_batch=2)

	assert _upload(client, count=4, existing_count=10) == 14
	assert getattr(client._table, 'count_requests', 0) == 0


def test_lost_response_is_verified_against_the_tracked_count():
	"""After an unknown outcome the label is counted once and compared with the
	count the uploader tracked before the batch."""
	client = _FakeClient(behavior=['commit_then_fail'])
	client._table.rows.extend([{'earlier': i} for i in range(5)])

	assert _upload(client, count=2, existing_count=5) == 7

	assert client._table.insert_attempts == 1
	assert client._table.count_requests == 1
	assert len(client._table.rows) == 7


def test_unexpected_label_count_stops_the_retry():
	client = _FakeClient(behavior=['fail'])
	client._table.rows.extend([{'earlier': i} for i in range(4)])

	with pytest.raises(Exception, match='count changed unexpectedly'):
		_upload(client, count=1, existing_count=5)

	assert client._table.insert_attempts == 1


class _LabelRowClient:
	"""Only the label row's insert, whose first attempts raise ``failures``."""

	def __init__(self, failures):
		self.failures = list(failures)
		self.attempts = 0
		self.rows = []

	def table(self, name):
		return self

	def insert(self, row):
		self._row = row
		return self

	def execute(self):
		self.attempts += 1
		if self.failures:
			raise self.failures.pop(0)
		self.rows.append(self._row)
		return SimpleNamespace(data=[{**self._row, 'id': 7}])


def _create_inactive_label(monkeypatch, client):
	@contextmanager
	def use_client(token):
		yield client

	monkeypatch.setattr('shared.labels.use_client', use_client)
	monkeypatch.setattr('shared.labels.upload_geometry_chunk', lambda *args, **kwargs: 1)
	payload = LabelPayloadData(
		dataset_id=1,
		label_source=LabelSourceEnum.model_prediction,
		label_type=LabelTypeEnum.semantic_segmentation,
		label_data=LabelDataEnum.forest_cover,
		label_quality=3,
		geometry={'type': 'MultiPolygon', 'coordinates': [[[[0, 0], [0, 1], [1, 1], [0, 0]]]]},
	)
	return create_label_with_geometries(payload, 'user', 'token', is_active=False)


def test_label_row_survives_a_short_dns_failure(monkeypatch):
	# Datasets 18512, 19080 and 19974 lost a finished prediction to this (DT-1701).
	dns = httpx.ConnectError('[Errno -3] Temporary failure in name resolution')
	client = _LabelRowClient([dns, dns])

	label = _create_inactive_label(monkeypatch, client)

	assert label.id == 7
	assert client.attempts == 3 and len(client.rows) == 1


def test_label_row_is_not_repeated_when_the_server_may_have_stored_it(monkeypatch):
	lost_response = httpx.RemoteProtocolError('Server disconnected without sending a response.')
	client = _LabelRowClient([lost_response])

	with pytest.raises(Exception, match='Error creating label: Server disconnected'):
		_create_inactive_label(monkeypatch, client)

	assert client.attempts == 1
