"""Every license a dataset can carry must ship its text and a CITATION.cff identifier."""

import pytest

from api.src.download.downloads import SPDX_LICENSE_IDS, create_license_file
from shared.models import LicenseEnum


pytestmark = pytest.mark.unit


@pytest.mark.parametrize('license_enum', list(LicenseEnum))
def test_every_license_has_text_and_spdx_id(license_enum):
	assert create_license_file(license_enum).strip()
	assert SPDX_LICENSE_IDS[license_enum]
