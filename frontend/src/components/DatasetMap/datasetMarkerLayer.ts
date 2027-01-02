import type Feature from "ol/Feature";
import type { FeatureLike } from "ol/Feature";
import type OLMap from "ol/Map";
import type { FrameState } from "ol/Map";
import { wrapX } from "ol/coordinate";
import { containsExtent, getWidth } from "ol/extent";
import type Point from "ol/geom/Point";
import VectorLayer from "ol/layer/Vector";
import VectorImageLayer from "ol/layer/VectorImage";
import type { Pixel } from "ol/pixel";
import CanvasVectorImageLayerRenderer from "ol/renderer/canvas/VectorImageLayer";
import VectorSource from "ol/source/Vector";

export type DatasetMarker = Feature<Point>;

const MAX_ZOOM = 11;

// The painted picture is this much wider and taller than the map, so short
// drags only move it. Its memory grows with the square of this number.
const IMAGE_RATIO = 1.25;

/**
 * OpenLayers repaints a VectorImageLayer only after a gesture ends, which cuts
 * markers off at the edge of the picture on long drags and swells them on a
 * pinch. This also repaints it during the gesture, once the view leaves the
 * painted area or has zoomed in to twice the picture's scale.
 */
class MarkerImageRenderer extends CanvasVectorImageLayerRenderer {
  override prepareFrame(frameState: FrameState): boolean {
    const painted = this.image?.getExtent();
    const { extent, viewState } = frameState;
    const usable =
      painted &&
      extent &&
      viewState.resolution >= this.renderedResolution / 2 &&
      (viewState.rotation !== 0 || this.renderedRotation !== 0 || containsExtent(painted, extent));
    return super.prepareFrame(usable ? frameState : { ...frameState, viewHints: [0, 0] });
  }
}

class MarkerImageLayer extends VectorImageLayer<VectorSource<DatasetMarker>> {
  override createRenderer() {
    return new MarkerImageRenderer(this);
  }
}

/** Lower dataset IDs lie on top, whatever the list is sorted or filtered by. */
export const stackOrder = (a: FeatureLike, b: FeatureLike): number => b.get("id") - a.get("id");

/**
 * Whether OpenLayers' hit detection sees a circle, whose center lies (dx, dy)
 * CSS pixels from the pointer, on the pointer's pixel. It snaps the circle's
 * image to whole pixels and ignores pixels the circle barely touches.
 */
const circleCoversPixel = (radius: number, dx: number, dy: number): boolean => {
  const imageSize = Math.ceil(2 * radius);
  const gapToCenter = (offset: number): number => {
    const pixelStart = -Math.round(offset + 0.5 - imageSize / 2) - imageSize / 2;
    return pixelStart < 0 ? Math.min(pixelStart + 1, 0) : pixelStart;
  };
  return Math.hypot(gapToCenter(dx), gapToCenter(dy)) < radius - 0.1;
};

/** Swaps the features of a source, unless it already holds exactly these. */
export const replaceFeatures = <T extends Feature>(source: VectorSource<T>, features: T[]): boolean => {
  if (source.getFeatures().length === features.length && features.every((feature) => source.hasFeature(feature))) {
    return false;
  }
  source.clear(true);
  source.addFeatures(features);
  return true;
};

/**
 * The archive's dataset markers. All of them are painted once into a picture
 * that is reused until the map moves or the datasets change. The highlighted
 * marker is drawn on a layer of its own, so a hover never repaints the others.
 */
export const createDatasetMarkerLayer = ({
  radius,
  highlightedRadius,
}: {
  /** Painted radius in CSS pixels, stroke included; also the hover and click target. */
  radius: number;
  highlightedRadius: number;
}) => {
  const source = new VectorSource<DatasetMarker>();
  const layer = new MarkerImageLayer({
    source,
    maxZoom: MAX_ZOOM,
    imageRatio: IMAGE_RATIO,
    renderOrder: stackOrder,
  });
  const highlightSource = new VectorSource<DatasetMarker>();
  const highlightLayer = new VectorLayer({ source: highlightSource, maxZoom: MAX_ZOOM });
  let markersById = new Map<number, DatasetMarker>();
  let highlighted: DatasetMarker | undefined;

  return {
    layers: [layer, highlightLayer],

    setMarkers: (markers: DatasetMarker[]) => {
      markersById = new Map(markers.map((marker) => [marker.get("id"), marker]));
      replaceFeatures(source, markers);
    },

    highlight: (id: number | null) => {
      highlighted = id === null ? undefined : markersById.get(id);
      highlightSource.clear(true);
      if (!highlighted) return;
      const enlarged = highlighted.clone();
      enlarged.setStyle(highlighted.get("hoverStyle"));
      highlightSource.addFeature(enlarged);
    },

    /**
     * The topmost marker under a map pixel. Finds in the spatial index what
     * map.forEachFeatureAtPixel finds by replaying every marker.
     */
    markerAt: (map: OLMap, pixel: Pixel): DatasetMarker | undefined => {
      const view = map.getView();
      if ((view.getZoom() ?? 0) > MAX_ZOOM) return undefined;
      const [x, y] = wrapX(map.getCoordinateFromPixel(pixel), view.getProjection());
      const world = getWidth(view.getProjection().getExtent());
      const reach = (highlightedRadius + 1) * (view.getResolution() ?? 1);

      // A marker at the date line is also visible from the other side of it.
      for (const worldX of [x, x - world, x + world]) {
        const pointer = map.getPixelFromCoordinate([worldX, y]);
        let top: DatasetMarker | undefined;
        source.forEachFeatureInExtent([worldX - reach, y - reach, worldX + reach, y + reach], (marker) => {
          if (top && stackOrder(top, marker) > 0) return;
          const center = map.getPixelFromCoordinate(marker.getGeometry()!.getFlatCoordinates());
          const target = marker === highlighted ? highlightedRadius : radius;
          if (circleCoversPixel(target, center[0] - pointer[0], center[1] - pointer[1])) top = marker;
        });
        if (top) return top;
      }
      return undefined;
    },
  };
};
