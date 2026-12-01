"""The judge prompt and answer parsing.

Prompt v5 = the DT-1272 benchmark prompt v4 (failure modes m1-m7, no m8, lying wood never
deadwood) with an area % next to each mode's likelihood, because adding the model's size to the
likelihood ranked the reviewer's major crops better on the gold set (plan, session 4). Model
calls are not made here: a backend is any function (prompt, images) -> answer text, so the
subscription worker (DT-1482) and the benchmark harness share the same prompt and parser.

Prompt v6 (DT-1560) adds each layer's share of the crop: a crop the forest fills shows a gold
frame and tint without an inner edge, which the judges took for "no gold". It also splits gaps
between crowns that the forest covers (m9, common in forest cover; Janusch, 16 Nov 2026) from
non-tree areas marked as forest (m6); gaps alone make the forest layer minor at most
(Janusch, 18 Nov 2026).

Prompt v7 adds the verdict ambiguous, as reviewers answer it.

Prompt v8 (DT-1643) adds the partly labeled modes reviewers answer since DT-1642: dead branches
not fully labeled (m10) and parts of trees not labeled (m11). Dead trees missed (m1) and trees
missed (m5) now mean no blue or gold at all, so a partly covered tree has one mode.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Callable, Sequence

from PIL import Image

PROMPT_VERSION = 'pq-v8'
LAYERS = ('deadwood', 'forest')
VERDICTS = ('ok', 'minor', 'major', 'ambiguous')
MODES = {
	'deadwood': {
		'm1_dead_missed': 'Dead trees missed: clearly visible standing dead or dying trees (grey, white, burnt or brown), or large dead parts of crowns, have no blue at all.',
		'm2_dw_on_live_vegetation': 'Live vegetation marked dead: blue covers living trees, shrubs, grass or crops with green or coloured foliage.',
		'm3_dw_on_non_vegetation': 'Non-vegetation marked dead: blue covers ground, rock, roads, roofs, water, snow or deep shadow.',
		'm4_dw_on_lying_wood': 'Lying wood marked dead: blue covers lying trunks, logs or debris on the ground.',
		'm7_dw_artifact': 'Processing artifact in the deadwood layer: straight tile seams, rectangular holes or blocks, or the blue cut off or missing.',
		'm10_dw_branches_partial': 'Dead branches not fully labeled: a dead tree or dead crown part has blue, but only on part of it; some of its dead branches or crown lie outside the blue.',
	},
	'forest': {
		'm5_fc_trees_missed': 'Trees missed: clearly visible trees have no gold at all.',
		'm6_fc_on_non_trees': 'Non-trees marked as forest: gold covers areas without trees, such as shrubs, fields, grass, bare ground, roads or roofs, outside the stand.',
		'm9_fc_gaps_filled': 'Gaps not identified: gold also covers the open gaps between crowns inside a stand, where ground, grass or shadow shows between the trees.',
		'm7_fc_artifact': 'Processing artifact in the forest layer: straight tile seams, rectangular holes or blocks, or the gold cut off or missing.',
		'm11_fc_trees_partial': 'Parts of trees not labeled: a tree has gold, but only on part of its crown; the rest of the crown lies outside the gold.',
	},
}

_MODE_LINES = '\n'.join(f'- {k}: {text}' for layer in MODES.values() for k, text in layer.items())
_MODE_JSON = {
	layer: '{' + ', '.join(f'"{k}": {{"likelihood": n, "area_pct": n}}' for k in modes) + '}'
	for layer, modes in MODES.items()
}

PROMPT = f"""Aerial drone image crop, about 51 m by 51 m at about 5 cm per pixel. Image 1 is raw RGB,
Image 2 the DEADWOOD prediction (blue fill with outline), Image 3 the FOREST prediction (gold
fill with outline). A layer that reaches the crop border is outlined along the border too, so a
crop the forest fills completely shows a gold frame and a gold tint everywhere.
Darkened areas are outside the area of interest; ignore them.
{{cover}}

Rules: deadwood means standing dead trees and dead parts of standing trees (grey, white, brown
or burnt crowns and branches); lying trunks, logs and debris are never deadwood. Forest means
all tree canopy (whether standing dead trees are included is not judged); grass, crops, low shrubs
and open gaps between crowns are not forest.

The predictions feed a satellite product that maps deadwood cover and forest cover per 10 m
pixel; this crop is 5 x 5 such pixels. Judge each layer separately. Compare the overlay with the
raw image region by region, list the errors you see, then give the verdict for that layer:
- "ok": no relevant error.
- "minor": errors exist, but together they would not noticeably change the satellite cover here.
- "major": all errors in this layer together would noticeably bias the satellite cover here, so
  this layer should be excluded.
- "ambiguous": no one could reliably tell what is right here, e.g. the shrub to tree transition or
  an unusual kind of dieback. Use it only then, not when you are merely unsure.
Count overlapping errors once. Gaps between crowns that the forest covers (m9) are recorded but
make the forest layer at most "minor": they never make it "major" on their own, so judge "major"
only from the other forest errors. A tree with no blue (or gold) at all is m1 (or m5); a tree the
layer covers only in part is m10 (or m11).
For each error type below, give its likelihood, 0 to 100, that the error is clearly present in the
layer, and area_pct, the share of the whole crop it affects (0 if absent):
{_MODE_LINES}
Also give major_likelihood, 0 to 100, that the layer has a major error, and a summary: one
sentence for data users on how well the layer fits the image, without pixel positions.

Return only JSON: {{"assessable": true|false,
 "deadwood": {{"errors": ["..."], "modes": {_MODE_JSON['deadwood']}, "verdict": "ok|minor|major|ambiguous", "major_likelihood": n, "summary": "..."}},
 "forest": {{"errors": ["..."], "modes": {_MODE_JSON['forest']}, "verdict": "ok|minor|major|ambiguous", "major_likelihood": n, "summary": "..."}}}}"""

Backend = Callable[[str, Sequence[Image.Image]], str]


class AnswerError(ValueError):
	"""The judge's text is not a valid answer to the prompt."""


@dataclass
class LayerAnswer:
	verdict: str
	major_likelihood: float
	modes: dict = field(default_factory=dict)  # mode -> {'likelihood': float, 'area_pct': float}
	errors: list = field(default_factory=list)
	# one sentence for data users, without pixel positions (the dataset page shows it)
	summary: str = ''

	@property
	def area_pct(self) -> float:
		"""Error area over all modes, capped at 100 (modes may overlap)."""
		return min(100.0, sum(m['area_pct'] for m in self.modes.values()))


@dataclass
class Answer:
	judge: str
	assessable: bool
	layers: dict  # layer -> LayerAnswer
	raw: str


def _number(value, name) -> float:
	try:
		x = float(value)
	except (TypeError, ValueError):
		raise AnswerError(f'{name} is not a number') from None
	if not 0 <= x <= 100:
		raise AnswerError(f'{name} out of 0-100')
	return x


def parse(judge: str, text: str) -> Answer:
	"""Validate one judge's answer; unknown modes are dropped, missing modes count as absent."""
	found = re.search(r'\{.*\}', text, re.S) if isinstance(text, str) else None
	if not found:
		raise AnswerError('no JSON object')
	try:
		values = json.loads(found.group(0))
	except json.JSONDecodeError as e:
		raise AnswerError(f'invalid JSON: {e}') from None
	if not isinstance(values, dict):
		raise AnswerError('not a JSON object')
	layers = {}
	for layer in LAYERS:
		v = values.get(layer)
		if not isinstance(v, dict) or v.get('verdict') not in VERDICTS:
			raise AnswerError(f'{layer}: missing or bad verdict')
		modes = {}
		for k in MODES[layer]:
			given = v.get('modes')
			m = (given.get(k) if isinstance(given, dict) else None) or {}
			if isinstance(m, (int, float)):  # older shape: likelihood only
				m = {'likelihood': m, 'area_pct': 0}
			if not isinstance(m, dict):
				raise AnswerError(f'{k}: not a likelihood')
			modes[k] = {'likelihood': _number(m.get('likelihood', 0), k), 'area_pct': _number(m.get('area_pct', 0), k)}
		layers[layer] = LayerAnswer(
			verdict=v['verdict'],
			major_likelihood=_number(v.get('major_likelihood'), f'{layer} major_likelihood'),
			modes=modes,
			errors=[str(e)[:200] for e in (v.get('errors') if isinstance(v.get('errors'), list) else [])][:10],
			summary=str(v.get('summary') or '').strip()[:300],
		)
	assessable = values.get('assessable', True)
	if isinstance(assessable, str):
		assessable = assessable.strip().lower() != 'false'
	return Answer(judge=judge, assessable=bool(assessable), layers=layers, raw=text)


def cover_line(cover: dict | None) -> str:
	"""The layers' shares of the crop, measured on the masks the overlays are drawn from."""
	if not cover:
		return ''
	return (
		f'Measured on the predictions: deadwood covers {round(cover["deadwood"] * 100)}% of the crop, '
		f'forest covers {round(cover["forest"] * 100)}%.'
	)


def prompt_for(cover: dict | None = None) -> str:
	"""The prompt with the crop's measured layer shares."""
	return PROMPT.replace('{cover}', cover_line(cover))


def ask(judge: str, backend: Backend, images: Sequence[Image.Image], retries: int = 1, cover: dict | None = None) -> Answer:
	"""One judge on one crop; a malformed answer is retried, then raised. `cover` holds each
	layer's share of the crop (0-1), stated in the prompt."""
	last = None
	prompt = prompt_for(cover)
	for _ in range(retries + 1):
		text = backend(prompt, images)
		try:
			return parse(judge, text)
		except AnswerError as e:
			last = e
	raise last
