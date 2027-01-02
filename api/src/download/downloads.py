import zipfile
import io
import tempfile
import json
from pathlib import Path
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from typing import Dict, List, Optional, Set, Tuple, Union

import geopandas as gpd
import yaml
import pandas as pd
import shapely

from shared.logging import UnifiedLogger
from shared.settings import settings
from shared.db import use_service_client
from shared.pagination import PAGE_SIZE, fetch_all_rows, iter_pages_by_update
from shared.models import Label, Dataset, LicenseEnum, LabelDataEnum, LabelSourceEnum
from shared.labels import get_model_preferences

TEMPLATE_PATH = Path(__file__).parent / 'templates'

# Base URL for deadtrees dataset links
DEADTREES_BASE_URL = 'https://deadtrees.earth/datasets'

# Create a proper logger
logger = UnifiedLogger(__name__)


EXPORTABLE_LABEL_SOURCES = {
	LabelSourceEnum.model_prediction,
	LabelSourceEnum.visual_interpretation,
}


@dataclass(frozen=True)
class ExportScope:
	"""The labels and AOIs of one dataset that the requesting user may read.

	Read with the user's token, so the label policies (archived datasets, datasets
	excluded by their audit) decide what a download contains. The background build
	has no user session and reads only the geometries of these labels.
	"""

	labels: List[Label]
	aois: List[Dict]


def read_export_scope(client, dataset_id: int) -> ExportScope:
	"""Read the labels visible to the client's user and the dataset's effective AOI."""
	labels = fetch_all_rows(lambda: client.table(settings.labels_table).select('*').eq('dataset_id', dataset_id).order('id'))
	aois = client.table(settings.dataset_aoi_view).select('*').eq('dataset_id', dataset_id).execute().data
	return ExportScope(labels=[Label(**label) for label in labels], aois=aois)


# =============================================================================
# Multi-Dataset Bundle Helpers
# =============================================================================


def get_unique_archive_name(base_name: str, used_names: Set[str]) -> str:
	"""
	Return a unique filename, adding _2, _3, etc. suffix if collision exists.
	
	Args:
		base_name: The desired filename (e.g., "flight_data.tif")
		used_names: Set of already-used names in the archive
		
	Returns:
		Unique filename (original if no collision, or with suffix)
	"""
	if base_name not in used_names:
		return base_name
	
	# Split into stem and suffix
	path = Path(base_name)
	stem = path.stem
	suffix = path.suffix
	
	# Find next available number
	counter = 2
	while True:
		candidate = f"{stem}_{counter}{suffix}"
		if candidate not in used_names:
			return candidate
		counter += 1


def get_ortho_base_filename(dataset: Dataset, use_original: bool = True) -> str:
	"""
	Get the base filename for an ortho file.
	
	Args:
		dataset: The dataset object
		use_original: If True, use original filename; if False, use ID-based name
		
	Returns:
		Base filename with .tif extension
	"""
	if not use_original:
		return f"ortho_{dataset.id}.tif"
	
	if dataset.file_name:
		# Get stem (handles both .tif and .zip files from ODM)
		stem = Path(dataset.file_name).stem.strip()
		if stem:
			return f"{stem}.tif"
	
	# Fallback to ID-based name
	return f"ortho_{dataset.id}.tif"


def build_dataset_metadata_row(
	dataset: Dataset,
	ortho: Dict,
	metadata: Optional[Dict],
) -> Dict:
	"""
	Build a single row of metadata for one dataset in a multi-dataset bundle.
	
	Args:
		dataset: The Dataset object
		ortho: The ortho record from v2_orthos
		metadata: The metadata record from v2_metadata (optional)
		
	Returns:
		Dict with all metadata fields for this dataset
	"""
	# Extract structured metadata fields for download bundles.
	metadata_blob = metadata.get('metadata') if isinstance(metadata, dict) else None
	metadata_blob = metadata_blob if isinstance(metadata_blob, dict) else {}
	gadm = metadata_blob.get('gadm') if isinstance(metadata_blob.get('gadm'), dict) else {}
	biome = metadata_blob.get('biome') if isinstance(metadata_blob.get('biome'), dict) else {}
	phenology = metadata_blob.get('phenology') if isinstance(metadata_blob.get('phenology'), dict) else {}

	admin_levels = {
		'admin_level_0': gadm.get('admin_level_1'),  # Country (GADM naming is off-by-one)
		'admin_level_1': gadm.get('admin_level_2'),
		'admin_level_2': gadm.get('admin_level_3'),
		'admin_level_3': gadm.get('admin_level_4'),
	}
	
	# Extract centroid from ortho bbox
	centroid_lat = None
	centroid_lon = None
	if ortho and ortho.get('bbox'):
		bbox_str = ortho['bbox']
		# Parse BOX(left bottom, right top) format
		if bbox_str and bbox_str.startswith('BOX('):
			try:
				coords = bbox_str.replace('BOX(', '').replace(')', '')
				ll, ur = coords.split(',')
				left, bottom = map(float, ll.strip().split(' '))
				right, top = map(float, ur.strip().split(' '))
				centroid_lon = (left + right) / 2
				centroid_lat = (bottom + top) / 2
			except (ValueError, IndexError):
				pass
	
	# Extract GSD from ortho_info if available
	gsd_cm = None
	if ortho and ortho.get('ortho_info'):
		ortho_info = ortho['ortho_info']
		if isinstance(ortho_info, dict):
			# GSD might be in different places depending on processing
			gsd_cm = ortho_info.get('gsd_cm') or ortho_info.get('gsd')
	
	# Format capture date
	capture_date = None
	if dataset.aquisition_year:
		parts = [str(dataset.aquisition_year)]
		if dataset.aquisition_month:
			parts.append(f"{dataset.aquisition_month:02d}")
			if dataset.aquisition_day:
				parts.append(f"{dataset.aquisition_day:02d}")
		capture_date = '-'.join(parts)
	
	return {
		'deadtrees_id': dataset.id,
		'deadtrees_url': f"{DEADTREES_BASE_URL}/{dataset.id}",
		'file_name': dataset.file_name,
		'capture_date': capture_date,
		'gsd_cm': gsd_cm,
		'sensor_platform': dataset.platform.value if dataset.platform else None,
		'license': dataset.license.value if dataset.license else None,
		'authors': ', '.join(dataset.authors) if dataset.authors else None,
		'admin_level_0': admin_levels.get('admin_level_0'),
		'admin_level_1': admin_levels.get('admin_level_1'),
		'admin_level_2': admin_levels.get('admin_level_2'),
		'admin_level_3': admin_levels.get('admin_level_3'),
		'gadm_source': gadm.get('source'),
		'gadm_version': gadm.get('version'),
		'biome_id': biome.get('biome_id'),
		'biome_name': biome.get('biome_name'),
		'biome_source': biome.get('source'),
		'biome_version': biome.get('version'),
		'phenology_source': phenology.get('source'),
		'phenology_version': phenology.get('version'),
		'has_phenology_curve': isinstance(phenology.get('phenology_curve'), list)
		and len(phenology['phenology_curve']) > 0,
		'metadata_version': metadata.get('version') if isinstance(metadata, dict) else None,
		'metadata_created_at': metadata.get('created_at') if isinstance(metadata, dict) else None,
		'centroid_lat': centroid_lat,
		'centroid_lon': centroid_lon,
		'additional_information': dataset.additional_information,
	}


def build_single_dataset_metadata_row(
	dataset: Dataset,
	ortho: Optional[Dict],
	metadata: Optional[Dict],
) -> Dict:
	"""Build the METADATA row for a single-dataset ZIP bundle."""
	row = dataset.model_dump(exclude={'created_at'})
	row.update(build_dataset_metadata_row(dataset, ortho or {}, metadata))

	# Keep the raw metadata blob accessible without forcing callers to query the DB separately.
	metadata_blob = metadata.get('metadata') if isinstance(metadata, dict) else None
	if metadata_blob is not None:
		row['metadata_json'] = json.dumps(metadata_blob, sort_keys=True)
	else:
		row['metadata_json'] = None

	return row


# A spreadsheet runs a cell as a formula when its text starts with one of these.
_CSV_FORMULA_TRIGGERS = ('=', '+', '-', '@', '\t', '\r')


def _neutralize_csv_formula(value):
	"""Prefix user text that a spreadsheet would run as a formula with an apostrophe."""
	if isinstance(value, str) and value.startswith(_CSV_FORMULA_TRIGGERS):
		return "'" + value
	return value


def _write_metadata_tables(archive: zipfile.ZipFile, df: pd.DataFrame, include_parquet: bool) -> None:
	# Only the CSV is neutralized; Parquet keeps the exact values.
	csv_df = df.copy()
	for column in csv_df.columns:
		# Text columns are object or (pandas 3) str dtype; numbers stay untouched.
		if pd.api.types.is_object_dtype(csv_df[column]) or pd.api.types.is_string_dtype(csv_df[column]):
			csv_df[column] = csv_df[column].map(_neutralize_csv_formula)
	archive.writestr('METADATA.csv', csv_df.to_csv(index=False))
	if include_parquet:
		archive.writestr('METADATA.parquet', df.to_parquet(index=False))


def _write_license_and_citation(archive: zipfile.ZipFile, datasets: List[Dataset]) -> None:
	archive.writestr('LICENSE.txt', create_license_text(datasets))
	citation_buffer = io.StringIO()
	create_citation_file(datasets, citation_buffer)
	archive.writestr('CITATION.cff', citation_buffer.getvalue())


def _write_label_geopackages(archive: zipfile.ZipFile, dataset_id: int, scope: ExportScope) -> None:
	"""Add one GeoPackage per label type (with the dataset's AOI layer) to the archive."""
	labels = get_exportable_labels(scope)
	with tempfile.TemporaryDirectory() as temp_dir:
		for label_type in sorted({label.label_data for label in labels}, key=lambda value: value.value):
			label_file = Path(temp_dir) / f'{label_type.value}_{dataset_id}.gpkg'
			for label in labels:
				if label.label_data == label_type:
					label_to_geopackage(str(label_file), label)
			export_dataset_aois(scope.aois, str(label_file))
			archive.write(label_file, arcname=f'labels_{label_type.value}_{dataset_id}.gpkg')
			logger.info(f'Added {label_type.value} labels to bundle for dataset {dataset_id}')


def bundle_multi_dataset(
	target_path: str,
	datasets_info: List[Tuple[Dataset, Dict, Optional[Dict], str]],
	label_scopes: Optional[Dict[int, ExportScope]] = None,
	include_parquet: bool = False,
	use_original_filename: bool = True,
) -> str:
	"""
	Bundle multiple datasets into a single ZIP archive.

	Args:
		target_path: Path to write the ZIP file
		datasets_info: List of tuples (dataset, ortho_dict, metadata_dict, archive_file_path)
		label_scopes: Per dataset ID, the labels and AOIs to include; None bundles no labels
		include_parquet: Whether to include METADATA.parquet
		use_original_filename: If True, use original filenames for orthos; if False, use ortho_{id}.tif

	Returns:
		Path to the created ZIP file

	Raises:
		FileNotFoundError: If an ortho file is missing; an incomplete bundle is never produced.
	"""
	if not datasets_info:
		raise ValueError("No datasets provided for bundling")

	missing = [dataset.id for dataset, _, _, file_path in datasets_info if not Path(file_path).exists()]
	if missing:
		raise FileNotFoundError(f'Ortho file missing for datasets {missing}')

	# Track used filenames to handle collisions
	used_names: Set[str] = set()
	metadata_rows = []
	ortho_entries = []  # (archive_name, file_path)

	for dataset, ortho, metadata, archive_file_path in datasets_info:
		unique_name = get_unique_archive_name(get_ortho_base_filename(dataset, use_original_filename), used_names)
		used_names.add(unique_name)
		ortho_entries.append((unique_name, archive_file_path))

		row = build_dataset_metadata_row(dataset, ortho, metadata)
		row['citation_doi'] = dataset.citation_doi
		row['bundle_filename'] = unique_name  # Track which file in bundle
		metadata_rows.append(row)

	with zipfile.ZipFile(target_path, 'w', zipfile.ZIP_STORED) as archive:
		for archive_name, file_path in ortho_entries:
			archive.write(file_path, arcname=archive_name)
			logger.info(f"Added {archive_name} to multi-dataset bundle")

		_write_metadata_tables(archive, pd.DataFrame(metadata_rows), include_parquet)
		_write_license_and_citation(archive, [dataset for dataset, _, _, _ in datasets_info])

		if label_scopes is not None:
			for dataset, _, _, _ in datasets_info:
				_write_label_geopackages(archive, dataset.id, label_scopes[dataset.id])

	logger.info(f"Created multi-dataset bundle with {len(datasets_info)} datasets at {target_path}")
	return target_path


# Geometry reads run with the service client: the background build has no user
# session, and it only reads geometries of labels in the user's ExportScope.


def _geometries_table(label: Label) -> str:
	if label.label_data == LabelDataEnum.deadwood:
		return settings.deadwood_geometries_table
	return settings.forest_cover_geometries_table


def count_label_geometries(label: Label) -> int:
	"""How many geometries label_to_geopackage will write for ``label``."""
	with use_service_client() as client:
		response = (
			client.table(_geometries_table(label))
			.select('id', count='exact')
			.eq('label_id', label.id)
			.not_.is_('is_deleted', 'true')
			.limit(1)
			.execute()
		)
	return response.count or 0


# Geometry text (WKB as hex, 32 characters per vertex) held in memory: the size a page is kept to
# and the size written to the file at once. Every write opens the file and commits, so one per
# page was slow.
GEOMETRY_BATCH_CHARS = 8 * 1024 * 1024


def _geometry_chars(rows: List[Dict]) -> int:
	return sum(len(row['geometry']) for row in rows)


def _next_page_size(page: List[Dict]) -> int:
	"""Fewer rows after a page of huge polygons: 1,000 polygons cut in blocks are 75 MB of text."""
	return min(PAGE_SIZE, max(1, len(page) * GEOMETRY_BATCH_CHARS // _geometry_chars(page)))


def _write_batches(pages: Iterable[List[Dict]], on_page: Callable[[int], None]) -> Iterator[List[Dict]]:
	"""Group pages of geometry rows into batches of about GEOMETRY_BATCH_CHARS."""
	batch, chars = [], 0
	for page in pages:
		batch += page
		chars += _geometry_chars(page)
		on_page(len(page))
		if chars >= GEOMETRY_BATCH_CHARS:
			yield batch
			batch, chars = [], 0
	if batch:
		yield batch


def label_to_geopackage(label_file, label: Label, on_page: Callable[[int], None] = lambda rows: None) -> io.BytesIO:
	"""Convert a single label to GeoPackage format, calling ``on_page`` with the rows of each page read"""
	# Geometries of a label from the user's ExportScope (service client, see note above)
	with use_service_client() as client:
		geom_table = _geometries_table(label)

		# Check if file already exists to determine if we need to append
		path = Path(label_file)
		file_exists = path.exists()

		# Create a layer name based on label type and source to group similar labels
		# This allows us to have separate layers for visual_interpretation and model_prediction
		layer_name = f'{label.label_data.value}_{label.label_source.value}'

		# Check if this layer already exists in the file
		existing_layers = []
		if file_exists:
			try:
				import fiona

				existing_layers = fiona.listlayers(label_file)
			except Exception:
				# File might exist but not be a valid GeoPackage yet
				pass

		layer_exists = layer_name in existing_layers
		total_geometries = 0

		# Stream the pages to disk in batches to keep memory bounded. Each page continues after
		# the last row: with an offset in id order, Postgres walked the whole table's id index for
		# the first pages of a large label and ran past the statement timeout (DT-1685).
		pages = iter_pages_by_update(
			lambda: client.table(geom_table)
			# As text a geometry is its WKB in hex. As JSON it is GeoJSON, slower to write and to parse.
			.select('id,updated_at,properties,geometry::text')
			.eq('label_id', label.id)
			# Treat NULL as "not deleted" (IS NOT TRUE); the column has no NOT NULL constraint.
			.not_.is_('is_deleted', 'true'),
			_next_page_size,
		)
		for batch in _write_batches(pages, on_page):
			total_geometries += len(batch)

			label_gdf = gpd.GeoDataFrame(
				[
					{
						'geometry': geometry,
						'source': label.label_source,
						'type': label.label_type,
						'quality': label.label_quality,
						'label_id': label.id,
						**(row['properties'] or {}),
					}
					for row, geometry in zip(batch, shapely.from_wkb([bytes.fromhex(row['geometry']) for row in batch]))
				],
				crs='EPSG:4326',
			)

			if layer_exists:
				try:
					# Fast path: append batch to existing layer without re-reading old rows
					label_gdf.to_file(label_file, driver='GPKG', layer=layer_name, mode='a')
				except Exception as append_error:
					# Fallback for environments where append mode is unsupported
					logger.warning(
						f'Append mode failed for layer {layer_name}, falling back to read+concat: {append_error}'
					)
					existing_gdf = gpd.read_file(label_file, layer=layer_name)
					combined_gdf = pd.concat([existing_gdf, label_gdf], ignore_index=True)
					combined_gdf.to_file(label_file, driver='GPKG', layer=layer_name)
			else:
				label_gdf.to_file(label_file, driver='GPKG', layer=layer_name)
				layer_exists = True

			logger.info(f'Fetched and wrote {total_geometries} geometries for label {label.id}')

		if total_geometries == 0:
			raise ValueError(f'No geometries found for label {label.id}')

		logger.info(f'Successfully fetched and wrote {total_geometries} geometries for label {label.id}')

		# Get AOI data only if aoi_id exists, and only from the label's own dataset
		if label.aoi_id is not None:
			aoi_response = (
				client.table(settings.aois_table)
				.select('*')
				.eq('id', label.aoi_id)
				.eq('dataset_id', label.dataset_id)
				.execute()
			)
			if aoi_response.data:
				aoi = aoi_response.data[0]
				aoi_gdf = gpd.GeoDataFrame.from_features(
					[
						{
							'type': 'Feature',
							'geometry': aoi['geometry'],
							'properties': {
								'dataset_id': label.dataset_id,
								'image_quality': aoi.get('image_quality'),
								'notes': aoi.get('notes'),
								'label_id': label.id,
							},
						}
					]
				)
				aoi_gdf.set_crs('EPSG:4326', inplace=True)

				# Use a consistent layer name for AOI - aoi_{label_data}
				aoi_layer_name = f'aoi_{label.label_data.value}'

				# Check if AOI layer already exists
				if aoi_layer_name in existing_layers:
					# Skip adding duplicate AOI since we only need one per label type
					pass
				else:
					aoi_gdf.to_file(label_file, driver='GPKG', layer=aoi_layer_name)

	return label_file


def filter_exportable_dataset_labels(
	labels: List[Label], preferences: Dict[LabelDataEnum, Dict]
) -> List[Label]:
	"""Keep only exportable label sources, and for model predictions only the preferred model version."""
	result = []
	for label in labels:
		if not label.is_active:
			continue
		if label.label_source not in EXPORTABLE_LABEL_SOURCES:
			continue
		if label.label_source == LabelSourceEnum.model_prediction:
			if label.label_data not in preferences:
				# No preference configured - skip model predictions for this layer type.
				continue
			preferred = preferences[label.label_data]
			if label.model_metadata != preferred:
				continue
		result.append(label)

	skipped_count = len(labels) - len(result)
	if skipped_count:
		logger.info(f'Skipping {skipped_count} non-exportable labels during bundle generation')

	return result


def get_exportable_labels(scope: ExportScope) -> List[Label]:
	"""Drop unsupported sources and non-preferred model versions from the user's labels."""
	return filter_exportable_dataset_labels(scope.labels, get_model_preferences())


# CITATION.cff expects SPDX license identifiers
SPDX_LICENSE_IDS = {
	LicenseEnum.cc_by: 'CC-BY-4.0',
	LicenseEnum.cc_by_sa: 'CC-BY-SA-4.0',
	LicenseEnum.cc_by_nc_sa: 'CC-BY-NC-SA-4.0',
	LicenseEnum.mit: 'MIT',
	LicenseEnum.cc_by_nc: 'CC-BY-NC-4.0',
	LicenseEnum.odc_by: 'ODC-By-1.0',
	LicenseEnum.odbl: 'ODbL-1.0',
}


def create_citation_file(datasets: Union[Dataset, List[Dataset]], filestream=None) -> str:
	"""Write CITATION.cff; a multi-dataset bundle cites every dataset's authors, DOI and license."""
	datasets = [datasets] if isinstance(datasets, Dataset) else datasets

	# load the template
	with open(TEMPLATE_PATH / 'CITATION.cff', 'r') as f:
		template = yaml.safe_load(f)

	if len(datasets) == 1:
		template['title'] = f'Deadwood Training Dataset: {datasets[0].file_name}'
	else:
		template['title'] = f'Deadwood Training Datasets ({len(datasets)} datasets)'

	# authors of every dataset (first occurrence wins), then the authors defined in the template
	authors = dict.fromkeys(author for dataset in datasets for author in (dataset.authors or []))
	template['authors'] = [*({'name': author} for author in authors), *template['authors']]

	identifiers = [
		{'type': 'doi', 'value': dataset.citation_doi, 'description': f'The DOI of the original dataset {dataset.id}.'}
		for dataset in datasets
		if dataset.citation_doi is not None
	]
	if identifiers:
		template['identifiers'] = identifiers

	# Unlicensed datasets (private core-team uploads) add no license entry.
	licenses = list(dict.fromkeys(SPDX_LICENSE_IDS[dataset.license] for dataset in datasets if dataset.license))
	if licenses:
		template['license'] = licenses[0] if len(licenses) == 1 else licenses
	else:
		template.pop('license', None)

	# create a buffer to write to
	if filestream is None:
		filestream = io.StringIO()
	yaml.dump(template, filestream)

	return filestream


NO_LICENSE_TEXT = (
	'No license has been chosen for this dataset. All rights remain with its authors:\n'
	'ask them before you share or reuse the data.\n'
)


def create_license_file(license_enum: Optional[LicenseEnum]) -> str:
	"""Create license file content based on the license type"""
	if license_enum is None:
		return NO_LICENSE_TEXT
	license_file = TEMPLATE_PATH / f'{license_enum.value.replace(" ", "-")}.txt'
	if not license_file.exists():
		raise ValueError(f'License template file not found for {license_enum.value}')

	with open(license_file, 'r') as f:
		return f.read()


def create_license_text(datasets: List[Dataset]) -> str:
	"""LICENSE.txt content: the license text, or for mixed licenses each text with its datasets."""
	dataset_ids_by_license: Dict[Optional[LicenseEnum], List[int]] = {}
	for dataset in datasets:
		dataset_ids_by_license.setdefault(dataset.license, []).append(dataset.id)

	if len(dataset_ids_by_license) == 1:
		return create_license_file(next(iter(dataset_ids_by_license)))

	summary = ['This bundle contains datasets under different licenses.', 'Each dataset is licensed as follows:', '']
	sections = []
	for license_enum, dataset_ids in dataset_ids_by_license.items():
		ids = ', '.join(str(dataset_id) for dataset_id in dataset_ids)
		name = license_enum.value if license_enum else 'No license'
		summary.append(f'- {name}: datasets {ids}')
		sections.append(f'{"=" * 72}\n{name} (datasets {ids})\n{"=" * 72}\n\n{create_license_file(license_enum)}')
	return '\n'.join(summary) + '\n\n' + '\n\n'.join(sections)


def bundle_dataset(
	target_path: str,
	archive_file_path: str,
	dataset: Dataset,
	ortho: Optional[Dict] = None,
	metadata: Optional[Dict] = None,
	include_parquet: bool = True,
	labels: Optional[ExportScope] = None,
	use_original_filename: bool = False,
):
	"""Bundle dataset files into a ZIP archive, with the given labels when there are any"""
	# Generate formatted filename base
	base_filename = f'ortho_{dataset.id}'
	if use_original_filename and dataset.file_name:
		stem = Path(dataset.file_name).stem.strip()
		if stem:
			base_filename = stem

	with zipfile.ZipFile(target_path, 'w', zipfile.ZIP_STORED) as archive:
		archive.write(archive_file_path, arcname=f'{base_filename}.tif')

		# Include both dataset columns and extracted v2_metadata fields in the bundle metadata.
		df = pd.DataFrame([build_single_dataset_metadata_row(dataset, ortho, metadata)])
		_write_metadata_tables(archive, df, include_parquet)
		_write_license_and_citation(archive, [dataset])

		if labels is not None:
			_write_label_geopackages(archive, dataset.id, labels)

	return target_path


def export_dataset_aois(aois: List[Dict], gpkg_file: str):
	"""Write the given AOIs to the 'aoi' layer of a GeoPackage"""
	if not aois:
		logger.info('No AOIs to export')
		return

	features = [
		{
			'type': 'Feature',
			'geometry': aoi['geometry'],
			'properties': {
				'dataset_id': aoi['dataset_id'],
				'image_quality': aoi.get('image_quality'),
				'notes': aoi.get('notes'),
				'is_whole_image': aoi.get('is_whole_image'),
				'aoi_id': aoi['id'],
				'source': aoi.get('source', 'manual'),
				'corrected_from_aoi_id': aoi.get('corrected_from_aoi_id'),
				'model_version': aoi.get('model_version'),
				'is_selected': aoi.get('is_selected'),
			},
		}
		for aoi in aois
	]
	aoi_gdf = gpd.GeoDataFrame.from_features(features)
	aoi_gdf.set_crs('EPSG:4326', inplace=True)
	aoi_gdf.to_file(gpkg_file, driver='GPKG', layer='aoi')
	logger.info(f'Added AOI layer with {len(features)} features to geopackage')


def create_consolidated_geopackage(
	dataset_id: int,
	scope: ExportScope,
	gpkg_file: Path,
	progress: Callable[[int, int], None] = lambda done, total: None,
) -> Path:
	"""Write a single GeoPackage with one layer per label type/source plus the AOI layer.

	Args:
		dataset_id: The dataset ID to export
		scope: The labels and AOIs the requesting user may read
		gpkg_file: Where to write the GeoPackage (must not exist yet)
		progress: Called with the geometries written so far and the total, after every page

	Raises:
		ValueError: If the user can read no exportable labels of the dataset
	"""
	if not scope.labels:
		raise ValueError(f'No labels found for dataset {dataset_id}')

	filtered_labels = get_exportable_labels(scope)
	if not filtered_labels:
		raise ValueError(
			f'No labels with target sources (model_prediction, visual_interpretation) found for dataset {dataset_id}'
		)

	logger.info(f'Processing {len(filtered_labels)} labels for dataset {dataset_id}')
	total = sum(count_label_geometries(label) for label in filtered_labels)
	written = 0
	progress(written, total)

	def page_written(rows: int) -> None:
		nonlocal written
		written += rows
		progress(written, total)

	for label in filtered_labels:
		label_to_geopackage(str(gpkg_file), label, page_written)
	export_dataset_aois(scope.aois, str(gpkg_file))

	logger.info(f'Created consolidated geopackage for dataset {dataset_id} at {gpkg_file}')
	return gpkg_file
