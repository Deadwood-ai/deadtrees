"""Evaluation gate: the first step of the automated audit (DT-1659).

Per upload: cut about 56 views from the COG (48 grid patches of 24 m at 7.5 cm and 8 windows at
native resolution, spread over the footprint), score each with a CLIP embedding, CLIP prompt
scores and hand statistics through a gradient-boosting model, and store the mean as the
upload's score with every view's score. The database decides: below the threshold the upload
is kept, at or above it a person reviews it. The gate never excludes. See
docs/evaluation-gate.md.
"""
