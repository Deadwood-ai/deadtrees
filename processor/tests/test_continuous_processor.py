import pytest

import processor.src.continuous_processor as continuous_processor_module
import processor.src.utils.drain_control as drain_control_module
import shared.logging as shared_logging
from processor.src.utils.drain_control import BackgroundProcessResult

pytestmark = pytest.mark.unit


class StopLoop(Exception):
	pass


def test_loop_unhealthy_marker_persists_release_and_clears(monkeypatch, tmp_path):
	marker = tmp_path / 'loop-unhealthy.json'
	monkeypatch.setattr(drain_control_module.settings, 'PROCESSOR_UNHEALTHY_PATH', str(marker))
	monkeypatch.setattr(drain_control_module.settings, 'PROCESSOR_RELEASE_SHA', 'release-a')

	drain_control_module.mark_loop_unhealthy(3)

	payload = drain_control_module._read_json(marker)
	assert payload is not None
	assert payload['failure_count'] == 3
	assert payload['release_sha'] == 'release-a'
	drain_control_module.clear_loop_unhealthy()
	assert not marker.exists()


def _patch_startup(monkeypatch, *, exception_messages=None):
	monkeypatch.setattr(continuous_processor_module, 'install_dns_retry', lambda: None)
	monkeypatch.setattr(continuous_processor_module, 'login', lambda username, password: 'token')
	monkeypatch.setattr(continuous_processor_module, 'get_worker_id', lambda: 'host-test')
	monkeypatch.setattr(continuous_processor_module, 'cleanup_orphaned_resources', lambda token: None)
	monkeypatch.setattr(continuous_processor_module, 'cleanup_old_temp_directories', lambda token: None)
	monkeypatch.setattr(continuous_processor_module.logger, 'info', lambda *args, **kwargs: None)
	monkeypatch.setattr(continuous_processor_module.logger, 'error', lambda *args, **kwargs: None)
	monkeypatch.setattr(continuous_processor_module.logger, 'warning', lambda *args, **kwargs: None)
	monkeypatch.setattr(continuous_processor_module, 'mark_loop_unhealthy', lambda failure_count: None)
	if exception_messages is None:
		monkeypatch.setattr(continuous_processor_module.logger, 'exception', lambda *args, **kwargs: None)
	else:
		monkeypatch.setattr(
			continuous_processor_module.logger,
			'exception',
			lambda *args, **kwargs: exception_messages.append(args[0]),
		)


def test_run_continuous_drains_back_to_back_before_sleeping(monkeypatch):
	_patch_startup(monkeypatch)
	results = iter([
		BackgroundProcessResult.WORKED,
		BackgroundProcessResult.WORKED,
		BackgroundProcessResult.IDLE,
	])
	sleep_calls = []

	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: False)
	monkeypatch.setattr(continuous_processor_module, 'background_process', lambda: next(results))
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_IDLE_BACKOFF_SECONDS', 7)

	def fake_sleep(seconds):
		sleep_calls.append(seconds)
		raise StopLoop

	monkeypatch.setattr(continuous_processor_module.time, 'sleep', fake_sleep)

	with pytest.raises(StopLoop):
		continuous_processor_module.run_continuous()

	assert sleep_calls == [7]


def test_run_continuous_backs_off_while_drained(monkeypatch):
	_patch_startup(monkeypatch)
	sleep_calls = []

	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: True)
	monkeypatch.setattr(continuous_processor_module, 'background_process', lambda: BackgroundProcessResult.IDLE)
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_IDLE_BACKOFF_SECONDS', 9)

	def fake_sleep(seconds):
		sleep_calls.append(seconds)
		raise StopLoop

	monkeypatch.setattr(continuous_processor_module.time, 'sleep', fake_sleep)

	with pytest.raises(StopLoop):
		continuous_processor_module.run_continuous()

	assert sleep_calls == [9]


def test_run_continuous_backs_off_after_claimed_task_failures(monkeypatch):
	_patch_startup(monkeypatch)
	results = iter([BackgroundProcessResult.FAILED])
	sleep_calls = []

	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: False)
	monkeypatch.setattr(continuous_processor_module, 'background_process', lambda: next(results))
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_IDLE_BACKOFF_SECONDS', 11)

	def fake_sleep(seconds):
		sleep_calls.append(seconds)
		raise StopLoop

	monkeypatch.setattr(continuous_processor_module.time, 'sleep', fake_sleep)

	with pytest.raises(StopLoop):
		continuous_processor_module.run_continuous()

	assert sleep_calls == [11]


def test_run_continuous_logs_tracebacks_and_backs_off_on_loop_errors(monkeypatch):
	exception_messages = []
	_patch_startup(monkeypatch, exception_messages=exception_messages)
	sleep_calls = []

	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: False)
	monkeypatch.setattr(
		continuous_processor_module,
		'background_process',
		lambda: (_ for _ in ()).throw(RuntimeError('boom')),
	)
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_IDLE_BACKOFF_SECONDS', 5)

	def fake_sleep(seconds):
		sleep_calls.append(seconds)
		raise StopLoop

	monkeypatch.setattr(continuous_processor_module.time, 'sleep', fake_sleep)

	with pytest.raises(StopLoop):
		continuous_processor_module.run_continuous()

	assert exception_messages == ['Error in processor loop']
	assert sleep_calls == [5]


def test_run_continuous_exits_after_bounded_loop_errors(monkeypatch):
	exception_messages = []
	unhealthy_counts = []
	_patch_startup(monkeypatch, exception_messages=exception_messages)

	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: False)
	monkeypatch.setattr(
		continuous_processor_module,
		'background_process',
		lambda: (_ for _ in ()).throw(RuntimeError('queue contract broken')),
	)
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_LOOP_FAILURE_LIMIT', 2)
	monkeypatch.setattr(continuous_processor_module.time, 'sleep', lambda seconds: None)
	monkeypatch.setattr(continuous_processor_module, 'mark_loop_unhealthy', unhealthy_counts.append)

	with pytest.raises(RuntimeError, match='queue contract broken'):
		continuous_processor_module.run_continuous()

	assert exception_messages == ['Error in processor loop', 'Error in processor loop']
	assert unhealthy_counts == [2]


@pytest.mark.parametrize(
	('problem', 'expected_warnings'),
	[
		(
			'BREVO_API_KEY is not configured',
			[
				(
					'Processing result emails will not be sent from this worker: BREVO_API_KEY is not configured',
					{'worker_id': 'host-test'},
				)
			],
		),
		(None, []),
	],
)
def test_run_continuous_warns_when_result_emails_cannot_be_sent(monkeypatch, problem, expected_warnings):
	_patch_startup(monkeypatch)
	warnings = []
	monkeypatch.setattr(
		continuous_processor_module.logger,
		'warning',
		lambda message, *args, **kwargs: warnings.append((message, dict(shared_logging._process_log_fields))),
	)
	monkeypatch.setattr(continuous_processor_module, 'processing_email_config_problem', lambda: problem)
	monkeypatch.setattr(continuous_processor_module, 'is_drain_requested', lambda: False)

	def stop():
		raise StopLoop

	monkeypatch.setattr(continuous_processor_module, 'background_process', stop)
	monkeypatch.setattr(continuous_processor_module.settings, 'PROCESSOR_LOOP_FAILURE_LIMIT', 1)

	with pytest.raises(StopLoop):
		continuous_processor_module.run_continuous()

	assert warnings == expected_warnings
