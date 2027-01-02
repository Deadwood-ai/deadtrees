"""Paged reads for PostgREST queries."""

from collections import defaultdict
from typing import Callable, Dict, Iterator, List

# PostgREST caps every response at `max_rows` (1000, supabase/config.toml).
PAGE_SIZE = 1000

# Ids per block of the rows iter_pages_by_update has read.
SEEN_BLOCK = 1 << 16


def iter_pages(build_query: Callable[[], object], page_size: int = PAGE_SIZE) -> Iterator[List[Dict]]:
	"""Yield every page of a deterministically ordered PostgREST query.

	`build_query` must return a fresh query with a stable order. Paging stops only at
	an empty page, so a server cap below `page_size` cannot truncate the result.
	"""
	offset = 0
	while True:
		page = build_query().range(offset, offset + page_size - 1).execute().data or []
		if not page:
			return
		yield page
		offset += len(page)


def fetch_all_rows(build_query: Callable[[], object], page_size: int = PAGE_SIZE) -> List[Dict]:
	"""Read every row of a deterministically ordered PostgREST query."""
	return [row for page in iter_pages(build_query, page_size) for row in page]


def iter_pages_by_id(
	build_query: Callable[[str], object], columns: str, page_size: int = PAGE_SIZE
) -> Iterator[List[Dict]]:
	"""Yield every page of one owner's rows in id order, where an index on (owner, id) exists
	(a dataset's CLIP tiles). `build_query(select)` must return a fresh query of the owner's rows
	selecting `select`; the pages hold `columns`.

	Each page is two reads: the next ids after the last one, which the index alone answers, then
	the rows from the first to the last of those ids. Asked for the rows after the last id
	directly, Postgres underestimated how many were left, read and sorted all of them for every
	page, and a dataset of 53,000 tiles ran past the statement timeout. An offset reads every
	earlier row again.
	"""
	last = None
	while True:
		query = build_query('id')
		if last is not None:
			query = query.gt('id', last)
		ids = [row['id'] for row in query.order('id').limit(page_size).execute().data or []]
		if not ids:
			return
		yield build_query(columns).gte('id', ids[0]).lte('id', ids[-1]).order('id').execute().data or []
		last = ids[-1]


def iter_pages_by_update(
	build_query: Callable[[], object], next_page_size: Callable[[List[Dict]], int] = lambda page: PAGE_SIZE
) -> Iterator[List[Dict]]:
	"""Yield one owner's rows of a table of many million rows (a label's geometries) in
	(updated_at, id) order, each row once, where an index on (owner, updated_at) exists.

	Each page continues after the last row, so the index gives Postgres the next page alone. An
	offset, or an order the index does not have, reads and sorts all of the owner's rows for every
	page. Paging by id alone lets Postgres walk the primary key through other owners' rows, for
	minutes once the owner's rows end. `build_query` must return a fresh query that selects
	`updated_at` and `id`. `next_page_size` gets each page and says how many rows to read next.

	A row changed while the pages are read gets a newer `updated_at` and comes up again at the
	end, so ids already yielded are left out there. A row inserted meanwhile comes at the end too.
	"""
	limit = PAGE_SIZE

	def read(query) -> List[Dict]:
		return query.order('updated_at').order('id').limit(limit).execute().data or []

	# One byte per id in blocks of consecutive ids: a set of a million ids takes 100 MB.
	seen = defaultdict(lambda: bytearray(SEEN_BLOCK))

	def first_read(row: Dict) -> bool:
		block, offset = divmod(row['id'], SEEN_BLOCK)
		new = not seen[block][offset]
		seen[block][offset] = True
		return new

	at, run = None, 0
	page = read(build_query())
	while page:
		# Rows written by one statement share their `updated_at`, up to a whole label of 374,000.
		run = run + len(page) if at == page[0]['updated_at'] == page[-1]['updated_at'] else 0
		consecutive = page[-1]['id'] - page[0]['id'] < 2 * len(page)
		at, row_id = page[-1]['updated_at'], page[-1]['id']
		limit = next_page_size(page)

		page = [row for row in page if first_read(row)]
		if page:
			yield page

		page = []
		if at is not None and consecutive and run > PAGE_SIZE:
			# The index cannot order these by id, but their ids are consecutive, so a window of
			# ids saves reading all the rest of them for every page.
			page = read(build_query().eq('updated_at', at).gt('id', row_id).lte('id', row_id + 2 * limit))
		if at is not None and not page:
			after_last = f'updated_at.gt."{at}",and(updated_at.eq."{at}",id.gt.{row_id})'
			# The index range needs the plain lower bound; Postgres does not derive it from the OR.
			page = read(build_query().gte('updated_at', at).or_(after_last))
		if not page:
			# The column is nullable and no comparison above matches NULL.
			page = read(build_query().is_('updated_at', 'null').gt('id', row_id if at is None else 0))
