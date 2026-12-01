import type Map from "ol/Map";
import { Attribution, Zoom } from "ol/control";
import { DragZoom } from "ol/interaction";

/**
 * Puts a map into label-editing mode: Shift+drag selects polygons instead of zooming to a box,
 * the zoom buttons hide (the wheel and keys still zoom), and the attribution shrinks to an info
 * button that opens on click. Returns the function that restores the map.
 */
export function enterEditingMapMode(map: Map): () => void {
  const dragZooms = map
    .getInteractions()
    .getArray()
    .filter((i): i is DragZoom => i instanceof DragZoom && i.getActive());
  dragZooms.forEach((i) => i.setActive(false));

  const controls = map.getControls().getArray();
  const zooms = controls.filter((c): c is Zoom => c instanceof Zoom);
  const attributions = controls
    .filter((c): c is Attribution => c instanceof Attribution)
    .map((control) => ({ control, collapsible: control.getCollapsible(), collapsed: control.getCollapsed() }));
  zooms.forEach((c) => map.removeControl(c));
  attributions.forEach(({ control }) => {
    control.setCollapsible(true);
    control.setCollapsed(true);
  });

  return () => {
    dragZooms.forEach((i) => i.setActive(true));
    zooms.forEach((c) => map.addControl(c));
    attributions.forEach(({ control, collapsible, collapsed }) => {
      control.setCollapsed(collapsed);
      control.setCollapsible(collapsible);
    });
  };
}
