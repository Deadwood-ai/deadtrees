"""Versions of the georeferencing check.

A version is a processing stage (its task type) and the model asset of the same
name (assets/models/<name>). Every stored check records the version's matcher
weights (model_version) and rules (rules_version), so reruns are traceable and
rows of different versions can be told apart. No heavy imports: the processor
reads these to pick a stage.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class CheckVersion:
	name: str  # task type and model asset directory
	model_version: str  # the matcher weights
	rules_version: str


# RoMa v2.0.1 as released
V1 = CheckVersion('georef_check_v1', 'romav2.0.1', 'georef-rules-v1')
# RoMa v2.0.1 fine-tuned on drone orthophotos and their reference imagery (DT-1661);
# rules v3: stored only with every provider answering, without MapTiler and Yandex (DT-1667);
# rules v4: without the Esri Wayback captures (DT-1675);
# rules v5: matches drawn only from the drone image's valid data (DT-1694)
V2 = CheckVersion('georef_check_v2', 'romav2.0.1-ft1', 'georef-rules-v5')

# keep in step with shared.asset_manifest.GEOREF_CHECK_VERSIONS
VERSIONS = {v.name: v for v in (V1, V2)}
