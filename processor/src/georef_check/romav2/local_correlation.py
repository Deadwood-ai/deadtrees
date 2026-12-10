from typing import Literal
import torch
import torch.nn.functional as F
try:
    import local_corr
except ImportError:
    local_corr = None


def local_corr_wrapper(
    feature0: torch.Tensor,
    feature1: torch.Tensor,
    coords: torch.Tensor,
    local_window: torch.Tensor,
    B,
    K,
    c,
    r,
    h,
    w,
    device,
    padding_mode="zeros",
    sample_mode: Literal["bilinear", "nearest"] = "bilinear",
    dtype=torch.float32,
):
    assert local_corr is not None
    assert padding_mode == "zeros"
    warp = (coords[..., None, :] + local_window[:, None, None]).reshape(B, h * w, K, 2)
    corr = (
        local_corr.local_corr(
            feature0.reshape(B, c, h * w).permute(0, 2, 1).float() / (c**0.5),
            feature1.permute(0, 2, 3, 1).clone().detach().float(),
            warp.clone().detach(),
            mode=sample_mode,
            normalized_coords=True,
        )
        .permute(0, 2, 1)
        .reshape(B, K, h, w)
    )
    return corr


# Deadtrees change: the sampled window features and their product with feature0
# are each c*h*w*K floats, 3.6 GiB for the stride-4 refiner at 1280 px, so the
# unchunked version needed about 10.7 GiB and failed on 11 GB GPUs (DT-1665).
# Rows are now processed in chunks of at most this many elements; every output
# pixel depends only on its own row, so the result is unchanged.
CHUNK_ELEMENTS = 2**26  # 256 MiB of float32 per chunk tensor


def native_torch_local_corr(
    feature0,
    feature1,
    warp,
    local_window,
    B,
    K,
    c,
    r,
    h,
    w,
    device,
    padding_mode="zeros",
    sample_mode="bilinear",
    dtype=torch.float32,
    chunk_elements=CHUNK_ELEMENTS,
):
    corr = torch.empty((B, K, h, w), device=device, dtype=dtype)
    rows = max(1, chunk_elements // (c * w * K))
    for _ in range(B):
        for top in range(0, h, rows):
            bottom = min(h, top + rows)
            n = bottom - top
            with torch.no_grad():
                local_window_coords = (
                    warp[_, top:bottom, :, None] + local_window[:, None, None]
                ).reshape(1, n, w * K, 2)
                window_feature = F.grid_sample(
                    feature1[_ : _ + 1],
                    local_window_coords,
                    padding_mode=padding_mode,
                    align_corners=False,
                    mode=sample_mode,  #
                )
                window_feature = window_feature.reshape(c, n, w, K)
            corr[_, :, top:bottom] = (
                (feature0[_, :, top:bottom, :, None] / (c**0.5) * window_feature)
                .sum(dim=0)
                .permute(2, 0, 1)
            )
    return corr


def local_correlation(
    feature0: torch.Tensor,  # (B x C x H x W)
    feature1: torch.Tensor,  # (B x C x H x W)
    local_radius: int,
    warp: torch.Tensor,  # (B x H x W x 2)
    scale_factor: torch.Tensor,
    padding_mode="zeros",
    sample_mode: Literal["bilinear", "nearest"] = "bilinear",
):
    r = local_radius
    K = (2 * r + 1) ** 2
    B, c, h, w = feature0.size()
    local_h, local_w = h, w
    device = feature0.device
    dtype = feature0.dtype
    local_window = torch.meshgrid(
        [
            torch.linspace(
                -2 * local_radius / local_h,
                2 * local_radius / local_h,
                2 * r + 1,
                device=device,
            ),
            torch.linspace(
                -2 * local_radius / local_w,
                2 * local_radius / local_w,
                2 * r + 1,
                device=device,
            ),
        ],
        indexing="ij",
    )
    local_window = (
        torch.stack((local_window[1], local_window[0]), dim=-1)[None]
        .expand(1, 2 * r + 1, 2 * r + 1, 2)
        .reshape(1, K, 2)
    )
    if local_corr is None:
        corr = native_torch_local_corr(
            feature0,
            feature1,
            warp,
            local_window,
            B,
            K,
            c,
            r,
            h,
            w,
            device,
            padding_mode,
            sample_mode,
            dtype,
        )
    else:
        corr = local_corr_wrapper(
            feature0,
            feature1,
            warp,
            local_window,
            B,
            K,
            c,
            r,
            h,
            w,
            device,
            padding_mode,
            sample_mode,
            dtype,
        )
    return corr
