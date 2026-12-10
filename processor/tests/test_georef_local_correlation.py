import pytest

pytestmark = pytest.mark.unit


def test_local_correlation_in_row_chunks_equals_the_whole_image_at_once():
	"""DT-1665: the stride-4 refiner ran out of memory on an 11 GB GPU, so the
	local correlation is computed in row chunks; chunking must not change it."""
	import torch

	from processor.src.georef_check_v1.romav2 import local_correlation as lc

	torch.manual_seed(0)
	B, c, h, w, r = 2, 8, 13, 11, 1
	K = (2 * r + 1) ** 2
	feature0 = torch.randn(B, c, h, w)
	feature1 = torch.randn(B, c, h, w)
	warp = torch.rand(B, h, w, 2) * 2 - 1
	window = torch.stack(torch.meshgrid([torch.linspace(-0.2, 0.2, 2 * r + 1)] * 2, indexing='ij'), dim=-1).reshape(
		1, K, 2
	)
	args = (feature0, feature1, warp, window, B, K, c, r, h, w, 'cpu')

	whole = lc.native_torch_local_corr(*args, chunk_elements=c * h * w * K)
	# 3 rows per chunk: 13 rows give four full chunks and one of a single row
	chunked = lc.native_torch_local_corr(*args, chunk_elements=c * w * K * 3)

	assert chunked.shape == (B, K, h, w)
	torch.testing.assert_close(chunked, whole, rtol=0, atol=1e-6)


def test_the_stride_4_refiner_at_1280_px_is_split_into_chunks_of_at_most_256_mib():
	from processor.src.georef_check_v1.romav2.local_correlation import CHUNK_ELEMENTS

	c, h, w, K = 192, 320, 320, 49  # the tensor that failed: 3.59 GiB
	rows = CHUNK_ELEMENTS // (c * w * K)
	assert 1 <= rows < h
	assert c * rows * w * K * 4 <= 256 * 2**20
