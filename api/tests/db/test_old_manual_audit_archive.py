"""The manual audits saved before the Audit Review sit in the archive schema; nothing reads them."""

import pytest

from api.tests.db.test_acquisition_date_estimates import create_dataset, create_user, db  # noqa: F401


def test_the_old_audit_is_archived_and_its_readers_are_gone(db):
	assert db.execute("SELECT to_regclass('archive.dataset_audit_legacy') IS NOT NULL").fetchone() == (True,)
	for name in ('public.dataset_audit', 'public.dataset_audit_legacy', 'audit.legacy_decisions'):
		assert db.execute('SELECT to_regclass(%s)', (name,)).fetchone() == (None,), name
	for name in ('public.get_dataset_audits_with_emails()', 'public.get_dataset_audit_with_emails(integer)'):
		assert db.execute('SELECT to_regprocedure(%s)', (name,)).fetchone() == (None,), name
	# the decision is a person's review or the gate's
	assert db.execute(
		"SELECT pg_get_viewdef('audit.evaluation_decisions'::regclass) LIKE '%legacy%'"
	).fetchone() == (False,)


@pytest.mark.parametrize('role', ['anon', 'authenticated', 'service_role', 'analyst'])
def test_no_api_role_reads_the_archive(db, role):
	assert db.execute(
		"SELECT has_schema_privilege(%s, 'archive', 'USAGE'), has_table_privilege(%s, 'archive.dataset_audit_legacy', 'SELECT')",
		(role, role),
	).fetchone() == (False, False)


def test_deleting_a_dataset_deletes_its_archived_audit(db):
	dataset = create_dataset(db, create_user(db))
	db.execute("INSERT INTO archive.dataset_audit_legacy(dataset_id,final_assessment) VALUES (%s,'no_issues')", (dataset,))
	db.execute('DELETE FROM public.v2_datasets WHERE id=%s', (dataset,))
	assert db.execute('SELECT count(*) FROM archive.dataset_audit_legacy WHERE dataset_id=%s', (dataset,)).fetchone() == (0,)
