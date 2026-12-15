from __future__ import annotations


DEADWOOD_V1_MODEL_CHECKPOINT_NAME = 'segformer_b5_full_epoch_100.safetensors'
COMBINED_MODEL_CHECKPOINT_NAME = 'ckpt_weighted_brownweight15_goldentestweight7.safetensors'
AOI_V1_MODEL_CHECKPOINT_NAME = 'b1_50epoch_best_macro_f1.safetensors'
AOI_V2_MODEL_CHECKPOINT_NAME = 'b1_exp10_epoch15_outside_recall_balanced.safetensors'
# acquisition-date model: two 5-seed ensembles (with / without Sentinel-2),
# their calibration in manifest.json, and the frozen DINOv2 backbone. The
# directory name is the model version stored with every estimate; v2 is not
# public (see docs/doy-estimation.md#model-assets)
DOY_ESTIMATION_MODEL_DIR_NAME = 'doy_estimation_v2'
DOY_ESTIMATION_TASK_TYPE = 'doy_estimation_v1'
DOY_ESTIMATION_MODEL_FILES = (
	'manifest.json',
	'dinov2_vitb14_reg4.safetensors',
	*(f'{kind}_seed{seed}.safetensors' for kind in ('s2', 'nos2') for seed in range(5)),
)
# georeferencing check: per version (task type = model directory, see
# processor/src/georef_check/versions.py) the RoMa v2 matcher checkpoint and a
# local copy of the DINOv3 hub repository its backbone code is loaded from
GEOREF_CHECK_VERSIONS = ('georef_check_v1', 'georef_check_v2')
GEOREF_CHECK_MODEL_FILES = ('manifest.json', 'romav2.safetensors', 'dinov3/hubconf.py')
# evaluation gate: the view classifier as plain arrays and CLIP ViT-B/16
# (scripts/package_evaluation_gate_model.py)
EVALUATION_GATE_MODEL_DIR_NAME = 'evaluation_gate_v1'
EVALUATION_GATE_TASK_TYPE = 'evaluation_gate_v1'
EVALUATION_GATE_MODEL_FILES = (
	'manifest.json',
	'gate.npz',
	*(
		f'clip/{name}'
		for name in (
			'config.json',
			'model.safetensors',
			'preprocessor_config.json',
			'tokenizer.json',
			'tokenizer_config.json',
			'special_tokens_map.json',
			'vocab.json',
			'merges.txt',
		)
	),
)
# patch classifier (prediction quality per tile): the frozen DINOv2 backbone and three heads
# (scripts/package_patch_quality_model.py)
PATCH_QUALITY_MODEL_DIR_NAME = 'patch_quality_v1'
PATCH_QUALITY_TASK_TYPE = 'patch_quality_v1'
PATCH_QUALITY_MODEL_FILES = (
	'manifest.json',
	'dinov2_vitb14_reg4.safetensors',
	*(f'head_s{seed}.safetensors' for seed in range(3)),
)

GADM_ASSET_PATH = 'gadm/gadm_410.gpkg'
BIOME_ASSET_PATH = 'biom/terres_ecosystems.gpkg'
PHENOLOGY_ASSET_PATH = 'pheno/modispheno_aggregated_normalized_filled.zarr'
GEOPACKAGE_SPECS = {
	GADM_ASSET_PATH: ('gadm_410', ('geom', 'GID_0', 'NAME_0', 'NAME_2', 'NAME_4', 'CONTINENT')),
	BIOME_ASSET_PATH: ('terres_ecosystems', ('geom', 'ECO_NAME', 'REALM', 'BIOME')),
}
METADATA_TASK_TYPE = 'metadata'
PHENOLOGY_ARRAY_SPECS = {
	'day': ((366,), (366,), ()),
	'nan_mask': ((1680, 4320), (420, 1080), ()),
	'phenology': (
		(1680, 4320, 366),
		(105, 540, 46),
		(
			'14.3.0', '14.3.1', '14.6.0', '14.6.1', '14.6.2', '14.6.7',
			'15.1.0', '15.1.1', '15.1.2', '15.1.7', '15.2.0', '15.2.1',
			'15.2.2', '15.2.7', '15.3.0', '15.3.1', '15.3.2', '15.3.7',
			'15.4.0', '15.4.1', '15.4.2', '15.4.7', '15.5.0', '15.5.1',
			'15.5.2', '15.5.6', '15.5.7', '15.6.0', '15.6.1', '15.6.2',
			'15.6.7',
		),
	),
	'x': ((4320,), (4320,), ()),
	'y': ((1680,), (1680,), ()),
}


def processor_model_checkpoint_specs(
	task_blacklist: set[str] | frozenset[str] = frozenset(),
) -> dict[str, tuple[int, tuple[str, ...]]]:
	specs = {
		DEADWOOD_V1_MODEL_CHECKPOINT_NAME: (1000, ('_orig_mod.decoder.blocks.0.conv1.1.num_batches_tracked',)),
		COMBINED_MODEL_CHECKPOINT_NAME: (600, ('model.decode_head.batch_norm.bias',)),
		AOI_V1_MODEL_CHECKPOINT_NAME: (200, ('model.decode_head.batch_norm.bias',)),
		AOI_V2_MODEL_CHECKPOINT_NAME: (200, ('model.decode_head.batch_norm.bias',)),
	}
	tasks = {
		DEADWOOD_V1_MODEL_CHECKPOINT_NAME: 'deadwood_v1',
		COMBINED_MODEL_CHECKPOINT_NAME: 'deadwood_treecover_combined_v2',
		AOI_V1_MODEL_CHECKPOINT_NAME: 'aoi_v1',
		AOI_V2_MODEL_CHECKPOINT_NAME: 'aoi_v2',
	}
	return {name: spec for name, spec in specs.items() if tasks[name] not in task_blacklist}


def required_processor_asset_files(task_blacklist: set[str] | frozenset[str] = frozenset()) -> tuple[str, ...]:
	files = [f'models/{name}' for name in processor_model_checkpoint_specs(task_blacklist)]
	if DOY_ESTIMATION_TASK_TYPE not in task_blacklist:
		files.extend(f'models/{DOY_ESTIMATION_MODEL_DIR_NAME}/{name}' for name in DOY_ESTIMATION_MODEL_FILES)
	for version in GEOREF_CHECK_VERSIONS:
		if version not in task_blacklist:
			files.extend(f'models/{version}/{name}' for name in GEOREF_CHECK_MODEL_FILES)
	if EVALUATION_GATE_TASK_TYPE not in task_blacklist:
		files.extend(f'models/{EVALUATION_GATE_MODEL_DIR_NAME}/{name}' for name in EVALUATION_GATE_MODEL_FILES)
	if PATCH_QUALITY_TASK_TYPE not in task_blacklist:
		files.extend(f'models/{PATCH_QUALITY_MODEL_DIR_NAME}/{name}' for name in PATCH_QUALITY_MODEL_FILES)
	if METADATA_TASK_TYPE not in task_blacklist:
		files.extend(GEOPACKAGE_SPECS)
		files.extend((f'{PHENOLOGY_ASSET_PATH}/.zgroup', f'{PHENOLOGY_ASSET_PATH}/.zmetadata'))
		files.extend(f'{PHENOLOGY_ASSET_PATH}/{name}/.zarray' for name in PHENOLOGY_ARRAY_SPECS)
	return tuple(files)


def required_processor_asset_directories(task_blacklist: set[str] | frozenset[str] = frozenset()) -> tuple[str, ...]:
	if METADATA_TASK_TYPE in task_blacklist:
		return ()
	return tuple(f'{PHENOLOGY_ASSET_PATH}/{name}' for name in PHENOLOGY_ARRAY_SPECS)
