"""The views the gate scores and their hand statistics.

Two kinds of views, placed on the overview's footprint (its valid area with small dark specks
closed); the depth of a point is its distance to the footprint edge over the largest such
distance (0 edge, 1 centre):
- patch: up to N_PATCH squares of 24 m read at 7.5 cm (or native when coarser) on a regular
  grid over the footprint, for smear, blur, exposure and colour;
- native: NAT_N windows of NAT_PX at native resolution spread over the deeper half of the
  footprint, for detail lost to upsampling or blur, block edges and exposure.
A view with less than MIN_VALID valid pixels is dropped.

The statistics are the training features of the gate (dataset evaluation benchmark, Dec 2026):
any change here changes the scores and needs a new model version.
"""

from collections.abc import Iterator
from dataclasses import dataclass, field

import cv2
import numpy as np
from rasterio.enums import Resampling
from rasterio.windows import Window

N_PATCH = 48
PATCH_PX = 320
PATCH_MPP = 0.075
NAT_N = 8
NAT_PX = 512
MIN_VALID = 0.7
VIEW_PX = 256  # a view as the model saw it: shortest side to 256 px and a centre crop
CLIP_PX = 224
TENSOR_BLOCK = 64
EPS = 1e-6
Y = np.array([0.299, 0.587, 0.114], np.float32)

PATCH_STATS = (
	'coh_w', 'coh_share06', 'bcoh_mean', 'bcoh_share04', 'lap_ratio', 'grad_rel', 'orient_entropy', 'y_p50', 'y_p95',
	'dark30', 'bright235', 'magenta_share', 'green_share', 'grey_share', 'log_rg', 'log_bg',
)  # fmt: skip
NATIVE_STATS = (
	'dl2', 'dl4', 'dl8', 'dl2_4', 'dl4_8', 'block8', 'grad_abs', 'n_white250', 'n_clip254', 'n_dark40', 'n_dark25',
	'n_y_p10', 'n_y_p50', 'n_y_p90', 'n_vegy_p50', 'n_veg_share', 'n_veg_chroma_p50',
)  # fmt: skip


@dataclass
class View:
	kind: str  # patch or native
	x: int  # centre on the overview (px)
	y: int
	depth: float
	window: tuple[int, int, int, int]  # col, row, width, height on the COG
	image: np.ndarray  # RGB uint8 as read
	stats: dict = field(default_factory=dict)


# ---------------------------------------------------------------- footprint


def masks(x: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
	"""Raw valid mask, valid with small dark specks closed, and the eroded interior for gradients."""
	raw = (x.sum(2) > 3).astype(np.uint8)
	closed = cv2.morphologyEx(raw, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
	inner = cv2.erode(closed, np.ones((9, 9), np.uint8))
	return raw > 0, closed > 0, inner > 0


def footprint(ov: np.ndarray) -> np.ndarray:
	"""Distance of each overview pixel to the footprint edge (the image border is an edge too)."""
	_, closed, _ = masks(ov.astype(np.float32))
	padded = np.pad(closed.astype(np.uint8), 1)
	return cv2.distanceTransform(padded, cv2.DIST_L2, 5)[1:-1, 1:-1]


def grid_points(dist: np.ndarray, half_ov: float, n: int) -> tuple[list[tuple[int, int]], float]:
	"""Up to about n points on a regular grid over pixels at least 0.8 half-patch from the edge.
	When the footprint is narrower than a patch the patch shrinks to the footprint."""
	if dist.max() < 1:
		return [], half_ov
	if dist.max() < 0.8 * half_ov:
		half_ov = dist.max() / 0.8
	cand = dist >= 0.8 * half_ov
	step = max(1.0, np.sqrt(cand.sum() / n))
	ys, xs = np.mgrid[step / 2 : dist.shape[0] : step, step / 2 : dist.shape[1] : step]
	pts = [(int(x), int(y)) for x, y in zip(xs.ravel(), ys.ravel()) if cand[int(y), int(x)]]
	if not pts:
		y, x = np.unravel_index(np.argmax(dist), dist.shape)
		pts = [(int(x), int(y))]
	if len(pts) > int(1.5 * n):
		pts = [pts[i] for i in np.linspace(0, len(pts) - 1, int(1.5 * n)).astype(int)]
	return pts, half_ov


def native_points(dist: np.ndarray, n: int, half_ov: float) -> list[tuple[int, int]]:
	"""n points spread over the deeper half of the footprint (farthest-point sampling)."""
	cand = np.argwhere(dist >= max(half_ov, 0.5 * dist.max()))
	if len(cand) == 0:
		cand = np.argwhere(dist >= dist.max() * 0.9)
	if len(cand) == 0:
		return []
	rng = np.random.default_rng(0)
	if len(cand) > 4000:
		cand = cand[rng.choice(len(cand), 4000, replace=False)]
	first = int(np.argmax(dist[cand[:, 0], cand[:, 1]]))
	pts = [cand[first]]
	d = np.full(len(cand), np.inf)
	for _ in range(n - 1):
		d = np.minimum(d, ((cand - pts[-1]) ** 2).sum(1))
		if d.max() <= 0:
			break
		pts.append(cand[int(np.argmax(d))])
	return [(int(p[1]), int(p[0])) for p in pts]


# ---------------------------------------------------------------- reading


def _window(src, x: int, y: int, scale: float, size: int) -> Window:
	# integer windows shifted inside the raster: boundless reads are 50 times slower
	col = int(np.clip((x + 0.5) * scale - size / 2, 0, src.width - size))
	row = int(np.clip((y + 0.5) * scale - size / 2, 0, src.height - size))
	return Window(col, row, size, size)


def _rgb(data: np.ndarray) -> np.ndarray:
	if data.shape[0] < 3:
		data = np.repeat(data[:1], 3, 0)
	return np.ascontiguousarray(data.transpose(1, 2, 0)).astype(np.uint8)


def read_patches(src, ov_shape, pts, half_ov: float, ov_mpp: float) -> Iterator[tuple[Window, np.ndarray]]:
	"""Grid patches of 2 half_ov overview pixels, read at PATCH_MPP or native when coarser, one
	at a time, so the caller stops reading once it has enough."""
	scale = src.width / ov_shape[1]
	native = ov_mpp / scale
	mpp = max(PATCH_MPP, native)
	half_native = half_ov * scale
	px = int(np.clip(round(2 * half_native * native / mpp), 16, PATCH_PX))
	bands = list(range(1, min(src.count, 3) + 1))
	size = int(min(2 * half_native, src.width, src.height))
	for x, y in pts:
		window = _window(src, x, y, scale, size)
		yield (
			window,
			_rgb(src.read(bands, window=window, out_shape=(len(bands), px, px), resampling=Resampling.bilinear)),
		)


def read_native(src, ov_shape, pts) -> Iterator[tuple[Window, np.ndarray]]:
	scale = src.width / ov_shape[1]
	size = int(min(NAT_PX, src.width, src.height))
	bands = list(range(1, min(src.count, 3) + 1))
	for x, y in pts:
		window = _window(src, x, y, scale, size)
		data = src.read(bands, window=window)
		if data.dtype != np.uint8:
			data = np.clip(data, 0, 255)
		yield window, _rgb(data)


# ---------------------------------------------------------------- patch statistics


def _blocks(a: np.ndarray, s: int) -> np.ndarray:
	"""(H, W) -> (H // s, W // s, s * s) non-overlapping blocks."""
	h, w = a.shape[0] // s * s, a.shape[1] // s * s
	return a[:h, :w].reshape(h // s, s, w // s, s).swapaxes(1, 2).reshape(h // s, w // s, s * s)


def _gradients(y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
	return cv2.Sobel(y, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(y, cv2.CV_32F, 0, 1, ksize=3)


def _exposure(y: np.ndarray) -> dict:
	q = np.percentile(y, [1, 5, 25, 50, 75, 95, 99])
	return {
		'y_p50': float(q[3]),
		'y_p95': float(q[5]),
		'dark30': float((y < 30).mean()),
		'bright235': float((y > 235).mean()),
	}


def _colour(v: np.ndarray) -> dict:
	r, g, b = v[:, 0], v[:, 1], v[:, 2]
	chroma = v.max(1) - v.min(1)
	chromatic = chroma > 15
	return {
		'grey_share': float((chroma < 6).mean()),
		'green_share': float((chromatic & (g >= r) & (g >= b)).mean()),
		'magenta_share': float((chromatic & (np.minimum(r, b) > g + 10)).mean()),
		'log_rg': float(np.log((r.mean() + 1) / (g.mean() + 1))),
		'log_bg': float(np.log((b.mean() + 1) / (g.mean() + 1))),
	}


def _sharpness(y: np.ndarray, inner: np.ndarray, lstd: float) -> dict:
	gx, gy = _gradients(y)
	mag = np.sqrt(gx**2 + gy**2)[inner]
	lap = cv2.Laplacian(y, cv2.CV_32F)[inner]
	half = cv2.resize(y, (y.shape[1] // 2, y.shape[0] // 2), interpolation=cv2.INTER_AREA)
	inner_half = cv2.resize(inner.astype(np.uint8), half.shape[::-1], interpolation=cv2.INTER_NEAREST) > 0
	lap_half = cv2.Laplacian(half, cv2.CV_32F)[inner_half]
	return {
		'grad_rel': float(mag.mean() / (lstd + 1)),
		'lap_ratio': float(np.log((lap.var() + 1) / (lap_half.var() + 1))) if inner_half.sum() > 10 else 0.0,
	}


def _tensor(y: np.ndarray, inner: np.ndarray) -> dict:
	"""Structure-tensor coherence per pixel (weighted by its trace) and per 64 px block
	(0 isotropic, 1 one direction): smeared and stretched texture is coherent."""
	gx, gy = _gradients(y)
	jxx = cv2.GaussianBlur(gx * gx, (0, 0), 4)
	jyy = cv2.GaussianBlur(gy * gy, (0, 0), 4)
	jxy = cv2.GaussianBlur(gx * gy, (0, 0), 4)
	tr = jxx + jyy
	coh = np.sqrt((jxx - jyy) ** 2 + 4 * jxy**2) / (tr + EPS)
	c, t = coh[inner], tr[inner]
	if len(c) < 100:
		return {}
	textured = t > np.median(t)
	if textured.sum() < 10:  # flat image
		textured = np.ones_like(textured)
	ok = _blocks(inner, TENSOR_BLOCK).all(2)
	a, b, d = (_blocks(g, TENSOR_BLOCK).sum(2)[ok] for g in (gx * gx, gy * gy, gx * gy))
	bc = np.sqrt((a - b) ** 2 + 4 * d**2) / (a + b + EPS)
	out = {'coh_w': float((c * t).sum() / (t.sum() + EPS)), 'coh_share06': float((c[textured] > 0.6).mean())}
	if len(bc):
		out.update({'bcoh_mean': float(bc.mean()), 'bcoh_share04': float((bc > 0.4).mean())})
	return out


def _orientation_entropy(y: np.ndarray, inner: np.ndarray) -> float:
	"""Entropy of the magnitude-weighted gradient orientation histogram (1 uniform, 0 one direction)."""
	gx, gy = _gradients(y)
	ang = np.arctan2(gy, gx)[inner] % np.pi
	hist = np.histogram(ang, 18, (0, np.pi), weights=np.sqrt(gx**2 + gy**2)[inner])[0] + EPS
	hist /= hist.sum()
	return float(-(hist * np.log(hist)).sum() / np.log(18))


def patch_stats(img: np.ndarray) -> dict:
	"""Statistics of a patch inside its valid area; `valid` is the share of valid pixels."""
	x = img.astype(np.float32)
	_, closed, inner = masks(x)
	out = {'valid': float(closed.mean())}
	if inner.sum() < 400:
		return out
	y = x @ Y
	out.update(_exposure(y[closed]))
	out.update(_colour(x[closed]))
	out.update(_sharpness(y, inner, float(y[closed].std())))
	out.update(_tensor(y, inner))
	out['orient_entropy'] = _orientation_entropy(y, inner)
	return out


# ---------------------------------------------------------------- native statistics


def _quantiles(v: np.ndarray, pre: str, qs=(10, 25, 50, 75, 90)) -> dict:
	if v.size < 50:
		return {f'{pre}_p{q}': np.nan for q in qs}
	return {f'{pre}_p{q}': float(x) for q, x in zip(qs, np.percentile(v, qs))}


def _native_exposure(img: np.ndarray, m: np.ndarray) -> dict:
	"""Darkness, overexposure and vegetation brightness inside mask m."""
	v = img[m].astype(np.int16)
	if len(v) < 50:
		return {}
	y = v.astype(np.float32) @ Y
	mn, mx = v.min(1), v.max(1)
	x = img.astype(np.int16)
	r, g, b = x[..., 0], x[..., 1], x[..., 2]
	veg = ((g >= r) & (g >= b) & ((x.max(2) - x.min(2)) >= 6))[m]  # green-dominant, works when dim
	out = {
		'n_white250': float((mn >= 250).mean()),
		'n_clip254': float((mx >= 254).mean()),
		'n_dark40': float((y < 40).mean()),
		'n_dark25': float((y < 25).mean()),
		'n_veg_share': float(veg.mean()),
	}
	out.update(_quantiles(y, 'n_y'))
	out.update(_quantiles(y[veg], 'n_vegy', (25, 50, 90)))
	chroma = (mx - mn)[veg]
	out['n_veg_chroma_p50'] = float(np.median(chroma)) if chroma.size >= 50 else np.nan
	return out


def _detail_loss(y: np.ndarray, valid: np.ndarray) -> dict:
	"""Log relative energy lost when the window is shrunk k times and enlarged again (an image
	upsampled by f keeps nearly all detail for k < f), 8 px block edges and gradient energy."""
	out = {}
	inner = cv2.erode(valid.astype(np.uint8), np.ones((17, 17), np.uint8)) > 0
	if inner.sum() < 1000:
		return out
	var = float(y[inner].var()) + 1.0
	for k in (2, 4, 8):
		h, w = y.shape[0] // k * k, y.shape[1] // k * k
		yy = y[:h, :w]
		small = cv2.resize(yy, (w // k, h // k), interpolation=cv2.INTER_AREA)
		up = cv2.resize(small, (w, h), interpolation=cv2.INTER_CUBIC)
		d = (yy - up)[inner[:h, :w]]
		out[f'dl{k}'] = float(np.log(np.mean(d * d) / var + EPS))
	out['dl2_4'] = out['dl2'] - out['dl4']
	out['dl4_8'] = out['dl4'] - out['dl8']
	dx = np.abs(np.diff(y, axis=1))[inner[:, 1:]]
	gm = float(np.mean(np.abs(np.diff(y, axis=1)))) + EPS
	cols = np.abs(np.diff(y, axis=1))[:, 7::8]
	rows = np.abs(np.diff(y, axis=0))[7::8, :]
	out['block8'] = float((cols.mean() + rows.mean()) / 2 / gm)
	out['grad_abs'] = float(np.log(dx.mean() + EPS))
	return out


def native_stats(img: np.ndarray) -> dict | None:
	"""Statistics of a native window, or None when under MIN_VALID of it is valid."""
	_, closed, _ = masks(img.astype(np.float32))
	if closed.mean() < MIN_VALID:
		return None
	out = _detail_loss(img.astype(np.float32) @ Y, closed)
	out.update(_native_exposure(img, closed))
	return out


# ---------------------------------------------------------------- views


def model_view(img: np.ndarray) -> np.ndarray:
	"""Shortest side to VIEW_PX and a centre crop: the view as stored for training."""
	h, w = img.shape[:2]
	f = VIEW_PX / min(h, w)
	r = cv2.resize(
		img,
		(max(VIEW_PX, round(w * f)), max(VIEW_PX, round(h * f))),
		interpolation=cv2.INTER_AREA if f < 1 else cv2.INTER_CUBIC,
	)
	y0, x0 = (r.shape[0] - VIEW_PX) // 2, (r.shape[1] - VIEW_PX) // 2
	return np.ascontiguousarray(r[y0 : y0 + VIEW_PX, x0 : x0 + VIEW_PX])


def clip_input(img: np.ndarray) -> np.ndarray:
	"""The 224 px CLIP input of a view: the stored view resized, as the model was trained."""
	return cv2.resize(model_view(img), (CLIP_PX, CLIP_PX), interpolation=cv2.INTER_AREA)


def cut_views(src, ov: np.ndarray, ov_mpp: float) -> list[View]:
	"""The native windows and grid patches of one COG, in that order, with their statistics."""
	dist = footprint(ov)
	depth = dist / max(float(dist.max()), 1.0)
	scale = src.width / ov.shape[1]
	views = []
	pts = native_points(dist, NAT_N, NAT_PX / 2 / scale)
	for (x, y), (window, img) in zip(pts, read_native(src, ov.shape, pts)):
		stats = native_stats(img)
		if stats is not None:
			views.append(View('native', x, y, float(depth[y, x]), _box(window), img, stats))
	half_ov = PATCH_PX * PATCH_MPP / 2 / ov_mpp
	pts, half_ov = grid_points(dist, half_ov, N_PATCH)
	n = 0
	for (x, y), (window, img) in zip(pts, read_patches(src, ov.shape, pts, half_ov, ov_mpp)):
		stats = patch_stats(img)
		if stats['valid'] < MIN_VALID:
			continue
		views.append(View('patch', x, y, float(depth[y, x]), _box(window), img, stats))
		n += 1
		if n >= N_PATCH:
			break
	return views


def _box(window: Window) -> tuple[int, int, int, int]:
	return int(window.col_off), int(window.row_off), int(window.width), int(window.height)
