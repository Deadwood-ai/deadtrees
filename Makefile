# Variables
ASSETS_DIR := assets
TEST_DATA_DIR := $(ASSETS_DIR)/test_data
TEST_RAW_DRONE_IMAGES_DIR := $(TEST_DATA_DIR)/raw_drone_images
DTE_TEST_DIR := data/assets/dte_maps
MODELS_DIR := $(ASSETS_DIR)/models
GADM_DIR := $(ASSETS_DIR)/gadm
BIOME_DIR := $(ASSETS_DIR)/biom
PHENO_DIR := $(ASSETS_DIR)/pheno
LOCAL_TEST_SSH_DIR := .local/ssh
LOCAL_TEST_SSH_KEY := $(LOCAL_TEST_SSH_DIR)/processing-to-storage
LOCAL_TEST_SSH_PUB_KEY := $(LOCAL_TEST_SSH_KEY).pub
LOCAL_TEST_SSH_HOST_KEY := $(LOCAL_TEST_SSH_DIR)/storage-host
LOCAL_TEST_SSH_HOST_PUB_KEY := $(LOCAL_TEST_SSH_HOST_KEY).pub
LOCAL_TEST_SSH_KNOWN_HOSTS := $(LOCAL_TEST_SSH_DIR)/known_hosts

# URLs for assets
ASSETS_BASE_URL := https://data2.deadtrees.earth/assets/v1
TEST_DATA_BASE_URL := https://data2.deadtrees.earth/assets/v1/test_data
TEST_DATA_URL := $(TEST_DATA_BASE_URL)/test-data.tif
TEST_DATA_SMALL_URL := $(TEST_DATA_BASE_URL)/test-data-small.tif
TEST_DATA_REAL_LABELS_URL := $(TEST_DATA_BASE_URL)/yanspain_crop_124_polygons.gpkg
TEST_RAW_DRONE_ZIP_URL := $(TEST_DATA_BASE_URL)/raw_drone_images/test_no_rtk_3_images.zip
TEST_ODM_MINIMAL_ZIP_URL := $(TEST_DATA_BASE_URL)/raw_drone_images/test_minimal_5_images.zip
WORLDVIEW_FIXTURE_URL := $(TEST_DATA_BASE_URL)/worldview_uint16_crop.tif
MODEL_URL := $(ASSETS_BASE_URL)/models/segformer_b5_full_epoch_100.safetensors
COMBINED_MODEL_URL := $(ASSETS_BASE_URL)/models/ckpt_weighted_brownweight15_goldentestweight7.safetensors
GADM_URL := $(ASSETS_BASE_URL)/gadm/gadm_410.gpkg
BIOME_URL := $(ASSETS_BASE_URL)/biom/terres_ecosystems.gpkg
PHENOLOGY_ARCHIVE_URL := $(ASSETS_BASE_URL)/pheno/modispheno_aggregated_normalized_filled.zarr.tar.gz
# acquisition-date model (scripts/package_doy_estimation_model.py): manifest, 10 seed files, DINOv2 backbone
DOY_MODEL_ARCHIVE_URL := $(ASSETS_BASE_URL)/models/doy_estimation_v2.tar.gz
# georeferencing-check matchers, one archive per check version (scripts/package_georef_check_model.py):
# RoMa v2 safetensors + DINOv3 hub code, at $(ASSETS_BASE_URL)/models/<version>.tar.gz
# evaluation gate (scripts/package_evaluation_gate_model.py): view classifier arrays + CLIP ViT-B/16
GATE_MODEL_ARCHIVE_URL := $(ASSETS_BASE_URL)/models/evaluation_gate_v1.tar.gz
# patch classifier (scripts/package_patch_quality_model.py): DINOv2 ViT-B/14 + three heads
PATCH_QUALITY_MODEL_ARCHIVE_URL := $(ASSETS_BASE_URL)/models/patch_quality_v1.tar.gz

# Target files
TEST_DATA := $(TEST_DATA_DIR)/test-data.tif
TEST_DATA_SMALL := $(TEST_DATA_DIR)/test-data-small.tif
TEST_DATA_REAL_LABELS := $(TEST_DATA_DIR)/yanspain_crop_124_polygons.gpkg
TEST_RAW_DRONE_ZIP := $(TEST_RAW_DRONE_IMAGES_DIR)/test_no_rtk_3_images.zip
TEST_ODM_MINIMAL_ZIP := $(TEST_RAW_DRONE_IMAGES_DIR)/test_minimal_5_images.zip
WORLDVIEW_FIXTURE := $(TEST_DATA_DIR)/worldview_uint16_crop.tif
MODEL := $(MODELS_DIR)/segformer_b5_full_epoch_100.safetensors
COMBINED_MODEL := $(MODELS_DIR)/ckpt_weighted_brownweight15_goldentestweight7.safetensors
# one checkpoint per AOI model version (processor/src/aoi_segmentation/versions.py)
AOI_MODELS := $(MODELS_DIR)/b1_50epoch_best_macro_f1.safetensors $(MODELS_DIR)/b1_exp10_epoch15_outside_recall_balanced.safetensors
GADM := $(GADM_DIR)/gadm_410.gpkg
BIOME := $(BIOME_DIR)/terres_ecosystems.gpkg
PHENOLOGY_DATA := $(PHENO_DIR)/modispheno_aggregated_normalized_filled.zarr
PHENOLOGY_ARCHIVE := $(PHENO_DIR)/modispheno_aggregated_normalized_filled.zarr.tar.gz
DOY_MODEL := $(MODELS_DIR)/doy_estimation_v2/manifest.json
DOY_MODEL_ARCHIVE := $(MODELS_DIR)/doy_estimation_v2.tar.gz
GEOREF_MODELS := $(foreach v,georef_check_v1 georef_check_v2,$(MODELS_DIR)/$(v)/manifest.json)
GATE_MODEL := $(MODELS_DIR)/evaluation_gate_v1/manifest.json
GATE_MODEL_ARCHIVE := $(MODELS_DIR)/evaluation_gate_v1.tar.gz
PATCH_QUALITY_MODEL := $(MODELS_DIR)/patch_quality_v1/manifest.json
PATCH_QUALITY_MODEL_ARCHIVE := $(MODELS_DIR)/patch_quality_v1.tar.gz

# Download URL $(2) to file $(1). An HTTP error fails the target, and an
# interrupted or empty download never takes the target's name, so a later
# make run cannot mistake an error page or a partial file for a finished asset.
download = curl -fL --retry 3 -o $(1).part "$(2)" && test -s $(1).part && mv $(1).part $(1) || { rm -f $(1).part; exit 1; }
DTE_TEST_FILENAMES := \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_deadwood_2020.cog.tif \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_deadwood_2022.cog.tif \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_deadwood_2025.cog.tif \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_forest_2020.cog.tif \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_forest_2022.cog.tif \
	run_v1004_v1000_crop_half_fold_None_checkpoint_199_forest_2025.cog.tif
DTE_TEST_FILES := $(addprefix $(DTE_TEST_DIR)/,$(DTE_TEST_FILENAMES))

.PHONY: all clean setup-dirs create-dirs symlinks setup-local-test-ssh download-processor-assets download-combined-model download-aoi-model

all: setup-dirs download-assets

setup-dirs:
	mkdir -p $(TEST_DATA_DIR)
	mkdir -p $(TEST_RAW_DRONE_IMAGES_DIR)
	mkdir -p $(DTE_TEST_DIR)
	mkdir -p $(MODELS_DIR)
	mkdir -p $(GADM_DIR)
	mkdir -p $(BIOME_DIR)
	mkdir -p $(PHENO_DIR)

create-dirs:
	@echo "Creating data directories..."
	@mkdir -p $(ASSETS_DIR)
	@mkdir -p $(TEST_RAW_DRONE_IMAGES_DIR)
	@mkdir -p data/archive
	@mkdir -p data/cogs
	@mkdir -p $(DTE_TEST_DIR)
	@mkdir -p data/thumbnails
	@mkdir -p data/label_objects
	@mkdir -p data/trash

download-assets: create-dirs $(TEST_DATA) $(TEST_DATA_SMALL) $(MODEL) $(COMBINED_MODEL) $(AOI_MODELS) $(GADM) $(TEST_DATA_REAL_LABELS) $(TEST_RAW_DRONE_ZIP) $(TEST_ODM_MINIMAL_ZIP) $(DTE_TEST_FILES)
download-processor-assets: create-dirs $(BIOME) $(PHENOLOGY_DATA) $(WORLDVIEW_FIXTURE) $(DOY_MODEL) $(GEOREF_MODELS) $(GATE_MODEL) $(PATCH_QUALITY_MODEL)
download-combined-model: $(COMBINED_MODEL)
download-aoi-model: $(AOI_MODELS)
download-doy-model: $(DOY_MODEL)
download-georef-model: $(GEOREF_MODELS)
download-gate-model: $(GATE_MODEL)
download-patch-quality-model: $(PATCH_QUALITY_MODEL)

setup-local-test-ssh:
	@mkdir -p $(LOCAL_TEST_SSH_DIR)
	@if [ ! -f $(LOCAL_TEST_SSH_KEY) ] || [ ! -f $(LOCAL_TEST_SSH_PUB_KEY) ]; then \
		echo "Generating local processor test SSH key..."; \
		ssh-keygen -t ed25519 -N "" -C "deadtrees-local-test" -f $(LOCAL_TEST_SSH_KEY) >/dev/null; \
	else \
		echo "Local processor test SSH key already exists at $(LOCAL_TEST_SSH_KEY)"; \
	fi
	@chmod 600 $(LOCAL_TEST_SSH_KEY)
	@chmod 644 $(LOCAL_TEST_SSH_PUB_KEY)
	@if [ ! -f $(LOCAL_TEST_SSH_HOST_KEY) ] || [ ! -f $(LOCAL_TEST_SSH_HOST_PUB_KEY) ]; then \
		echo "Generating local storage test SSH host key..."; \
		ssh-keygen -t ed25519 -N "" -C "deadtrees-local-storage-test" -f $(LOCAL_TEST_SSH_HOST_KEY) >/dev/null; \
	else \
		echo "Local storage test SSH host key already exists at $(LOCAL_TEST_SSH_HOST_KEY)"; \
	fi
	@chmod 600 $(LOCAL_TEST_SSH_HOST_KEY)
	@chmod 644 $(LOCAL_TEST_SSH_HOST_PUB_KEY)
	@awk '{print "[nginx]:2222 " $$1 " " $$2}' $(LOCAL_TEST_SSH_HOST_PUB_KEY) > $(LOCAL_TEST_SSH_KNOWN_HOSTS)
	@chmod 644 $(LOCAL_TEST_SSH_KNOWN_HOSTS)

$(TEST_DATA) $(TEST_DATA_SMALL) $(TEST_DATA_REAL_LABELS) $(TEST_RAW_DRONE_ZIP) $(TEST_ODM_MINIMAL_ZIP) $(WORLDVIEW_FIXTURE) $(MODEL) $(COMBINED_MODEL) $(AOI_MODELS) $(GADM) $(BIOME) $(PHENOLOGY_ARCHIVE) $(DTE_TEST_FILES): | setup-dirs

$(TEST_DATA):
	@echo "Downloading test data..."
	$(call download,$@,$(TEST_DATA_URL))

$(TEST_DATA_SMALL):
	@echo "Downloading small test data..."
	$(call download,$@,$(TEST_DATA_SMALL_URL))

$(MODEL):
	@echo "Downloading model..."
	$(call download,$@,$(MODEL_URL))

$(COMBINED_MODEL):
	@echo "Downloading combined deadwood/treecover model..."
	$(call download,$@,$(COMBINED_MODEL_URL))

$(AOI_MODELS):
	@echo "Downloading AOI (SegFormer-B1) model $(notdir $@)..."
	$(call download,$@,$(ASSETS_BASE_URL)/models/$(notdir $@))

$(TEST_DATA_REAL_LABELS):
	@echo "Downloading real labels..."
	$(call download,$@,$(TEST_DATA_REAL_LABELS_URL))

$(TEST_RAW_DRONE_ZIP):
	@echo "Downloading upload ZIP test data..."
	$(call download,$@,$(TEST_RAW_DRONE_ZIP_URL))

$(TEST_ODM_MINIMAL_ZIP):
	@echo "Downloading minimal ODM ZIP test data..."
	$(call download,$@,$(TEST_ODM_MINIMAL_ZIP_URL))

$(WORLDVIEW_FIXTURE):
	@echo "Downloading WorldView scaling fixture..."
	$(call download,$@,$(WORLDVIEW_FIXTURE_URL))

$(DTE_TEST_DIR)/%.tif:
	@echo "Downloading DTE test clip $(@F)..."
	$(call download,$@,$(TEST_DATA_BASE_URL)/dte_maps/$(@F))

$(GADM):
	@if [ ! -f $@ ]; then \
		echo "Downloading GADM data..." && \
		$(call download,$@,$(GADM_URL)); \
	else \
		echo "GADM data already exists at $(GADM), skipping extraction"; \
	fi

$(BIOME):
	@echo "Downloading biome support data..."
	$(call download,$@,$(BIOME_URL))

$(PHENOLOGY_ARCHIVE):
	@echo "Downloading phenology support data..."
	$(call download,$@,$(PHENOLOGY_ARCHIVE_URL))

$(PHENOLOGY_DATA): $(PHENOLOGY_ARCHIVE)
	@if [ ! -d $@ ]; then \
		echo "Extracting phenology support data..." && \
		tar -xzf $< -C $(PHENO_DIR); \
	else \
		echo "Phenology data already exists at $(PHENOLOGY_DATA), skipping extraction"; \
	fi

$(DOY_MODEL):
	@mkdir -p $(MODELS_DIR)
	@echo "Downloading acquisition-date model..."
	@$(call download,$(DOY_MODEL_ARCHIVE),$(DOY_MODEL_ARCHIVE_URL))
	@rm -rf $(DOY_MODEL_ARCHIVE).extract && mkdir -p $(DOY_MODEL_ARCHIVE).extract
	@tar -xzf $(DOY_MODEL_ARCHIVE) -C $(DOY_MODEL_ARCHIVE).extract
	@test -s $(DOY_MODEL_ARCHIVE).extract/doy_estimation_v2/manifest.json
	@rm -rf $(dir $@) && mv $(DOY_MODEL_ARCHIVE).extract/doy_estimation_v2 $(dir $@)
	@rm -rf $(DOY_MODEL_ARCHIVE) $(DOY_MODEL_ARCHIVE).extract

$(MODELS_DIR)/georef_check_%/manifest.json:
	@mkdir -p $(MODELS_DIR)
	@echo "Downloading georeferencing-check matcher georef_check_$*..."
	@$(call download,$(MODELS_DIR)/georef_check_$*.tar.gz,$(ASSETS_BASE_URL)/models/georef_check_$*.tar.gz)
	@rm -rf $(MODELS_DIR)/georef_check_$*.tar.gz.extract && mkdir -p $(MODELS_DIR)/georef_check_$*.tar.gz.extract
	@tar -xzf $(MODELS_DIR)/georef_check_$*.tar.gz -C $(MODELS_DIR)/georef_check_$*.tar.gz.extract
	@test -s $(MODELS_DIR)/georef_check_$*.tar.gz.extract/georef_check_$*/manifest.json
	@rm -rf $(dir $@) && mv $(MODELS_DIR)/georef_check_$*.tar.gz.extract/georef_check_$* $(dir $@)
	@rm -rf $(MODELS_DIR)/georef_check_$*.tar.gz $(MODELS_DIR)/georef_check_$*.tar.gz.extract

$(GATE_MODEL):
	@mkdir -p $(MODELS_DIR)
	@echo "Downloading evaluation gate model..."
	@$(call download,$(GATE_MODEL_ARCHIVE),$(GATE_MODEL_ARCHIVE_URL))
	@rm -rf $(GATE_MODEL_ARCHIVE).extract && mkdir -p $(GATE_MODEL_ARCHIVE).extract
	@tar -xzf $(GATE_MODEL_ARCHIVE) -C $(GATE_MODEL_ARCHIVE).extract
	@test -s $(GATE_MODEL_ARCHIVE).extract/evaluation_gate_v1/manifest.json
	@rm -rf $(dir $@) && mv $(GATE_MODEL_ARCHIVE).extract/evaluation_gate_v1 $(dir $@)
	@rm -rf $(GATE_MODEL_ARCHIVE) $(GATE_MODEL_ARCHIVE).extract

$(PATCH_QUALITY_MODEL):
	@mkdir -p $(MODELS_DIR)
	@echo "Downloading patch classifier model..."
	@$(call download,$(PATCH_QUALITY_MODEL_ARCHIVE),$(PATCH_QUALITY_MODEL_ARCHIVE_URL))
	@rm -rf $(PATCH_QUALITY_MODEL_ARCHIVE).extract && mkdir -p $(PATCH_QUALITY_MODEL_ARCHIVE).extract
	@tar -xzf $(PATCH_QUALITY_MODEL_ARCHIVE) -C $(PATCH_QUALITY_MODEL_ARCHIVE).extract
	@test -s $(PATCH_QUALITY_MODEL_ARCHIVE).extract/patch_quality_v1/manifest.json
	@rm -rf $(dir $@) && mv $(PATCH_QUALITY_MODEL_ARCHIVE).extract/patch_quality_v1 $(dir $@)
	@rm -rf $(PATCH_QUALITY_MODEL_ARCHIVE) $(PATCH_QUALITY_MODEL_ARCHIVE).extract

clean:
	rm -rf $(ASSETS_DIR)/*

# Create symlinks for test data in legacy locations
symlinks: download-assets
	mkdir -p api/tests/test_data
	mkdir -p processor/tests/test_data
	mkdir -p processor/src/deadwood_segmentation/models
	ln -sf $(abspath $(TEST_DATA_SMALL)) api/tests/test_data/
	ln -sf $(abspath $(TEST_DATA_SMALL)) processor/tests/test_data/
	ln -sf $(abspath $(MODEL)) processor/src/deadwood_segmentation/models/
