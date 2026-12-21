"""Every license a dataset can carry must ship its text and a CITATION.cff identifier."""

import pytest

from api.src.download.downloads import SPDX_LICENSE_IDS, create_license_file
from shared.models import LicenseEnum


pytestmark = pytest.mark.unit


@pytest.mark.parametrize('license_enum', list(LicenseEnum))
def test_every_license_has_text_and_spdx_id(license_enum):
	assert create_license_file(license_enum).strip()
	assert SPDX_LICENSE_IDS[license_enum]


def test_unlicensed_datasets_ship_a_no_license_note():
	from api.src.download.downloads import create_citation_file, create_license_text
	from shared.models import Dataset

	def dataset(dataset_id, license):
		return Dataset(id=dataset_id, user_id='u', file_name='a.tif', license=license, platform='drone', authors=['A'])

	unlicensed = dataset(1, None)
	assert 'No license' in create_license_text([unlicensed])
	assert 'license' not in create_citation_file(unlicensed).getvalue()

	mixed = [unlicensed, dataset(2, LicenseEnum.cc_by)]
	text = create_license_text(mixed)
	assert '- No license: datasets 1' in text and '- CC BY: datasets 2' in text
	assert 'license: CC-BY-4.0' in create_citation_file(mixed).getvalue()
