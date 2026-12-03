import { Collapse } from "antd";
import type { IBenchmarkProduct, IBenchmarkSite } from "./types";
import { orderedBenchmarkProducts, planetGccMethod } from "./benchmarkData";
import { PRODUCT_REFERENCES } from "./productReferences";
import { useBenchmarkAsset } from "./BenchmarkAccess";

interface BenchmarkMethodsProps {
  downloadsReady: boolean;
  site: IBenchmarkSite;
  products: IBenchmarkProduct[];
}
export default function BenchmarkMethods({
  site,
  products,
  downloadsReady,
}: BenchmarkMethodsProps) {
  const asset = useBenchmarkAsset();
  return (
    <Collapse
      className="db-methods"
      items={[
        {
          key: "methods",
          label: "Methods, source definitions and limitations",
          children: (
            <div>
              <h3>Imagery sources and licences</h3>
              <p>
                This benchmark presents imagery for non-commercial scientific
                research and comparison of forest-disturbance products.
              </p>
              <p>
                Open drone imagery is linked to its original{" "}
                <a
                  href={site.datasetUrl || "https://deadtrees.earth/"}
                  target="_blank"
                  rel="noreferrer"
                >
                  deadtrees.earth dataset submission
                </a>
                . Reuse follows the licence and contributor attribution shown on
                each record, under the platform’s{" "}
                <a
                  href="https://deadtrees.earth/terms-of-service"
                  target="_blank"
                  rel="noreferrer"
                >
                  licensing terms
                </a>
                . Public drone imagery is normally licensed under{" "}
                <a
                  href="https://creativecommons.org/licenses/by/4.0/"
                  target="_blank"
                  rel="noreferrer"
                >
                  CC BY 4.0
                </a>
                ; the individual dataset’s stated licence takes precedence.
              </p>
              <p>
                Planet context imagery was accessed through Planet’s Education
                and Research programme. Citation: Planet Team (2026). Planet
                Application Program Interface: In Space for Life on Earth. San
                Francisco, CA.{" "}
                <a
                  href="https://api.planet.com"
                  target="_blank"
                  rel="noreferrer"
                >
                  Planet API
                </a>
                . The displayed RGB previews remain subject to Planet’s{" "}
                <a
                  href="https://support.planet.com/hc/en-us/articles/22540409084701-Dataset-Sharing-Guidelines-for-the-Education-and-Research-Basic-Program"
                  target="_blank"
                  rel="noreferrer"
                >
                  imagery-sharing terms
                </a>
                .
              </p>
              <p>
                Google imagery source: Google Earth historical imagery. Credit:
                Google and contributing imagery providers, such as Maxar
                Technologies (providers vary by image). Reuse is governed by{" "}
                <a
                  href="https://about.google/brand-resource-center/products-and-services/geo-guidelines/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Google’s Geo Guidelines
                </a>
                . These third-party images are not covered by the drone
                datasets’ open licence.
              </p>
              <p>
                Esri context imagery: © 2026 Esri and its licensors. All rights
                reserved. Contributing imagery providers vary by location and
                image; supplied image-specific credits are retained where
                available. Reuse is subject to Esri’s{" "}
                <a
                  href="https://doc.arcgis.com/en/arcgis-online/reference/static-maps.htm"
                  target="_blank"
                  rel="noreferrer"
                >
                  terms for static maps
                </a>
                . These images are not covered by the drone datasets’ open
                licence.
              </p>
              <h3>Spatial reference and predictions</h3>
              <p>
                The displayed binary reference and predictions are aligned to
                the drone orthomosaic extent in UTM. The saved evaluation grid
                and its metadata are retained separately. Display resampling
                does not increase the native resolution of satellite products.
                Saved evaluations do not demonstrate full geographic or temporal
                product coverage.
              </p>
              <h3>Products considered</h3>
              <p>
                Products appear in a fixed order, starting with deadtrees.earth;
                comparison cards show products with supplied raster values for
                the selected site. The order does not indicate performance.
              </p>
              <dl>
                {orderedBenchmarkProducts(products).map((product) => (
                  <div key={product.id}>
                    <dt>
                      <a
                        href={PRODUCT_REFERENCES[product.id]?.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {product.name} —{" "}
                        {PRODUCT_REFERENCES[product.id]?.fullName ||
                          product.name}{" "}
                        ↗
                      </a>
                    </dt>
                    <dd>
                      {PRODUCT_REFERENCES[product.id]?.description ||
                        product.definition}
                      {PRODUCT_REFERENCES[product.id] && (
                        <p>{product.definition}</p>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
              <p>
                Drone imagery and temporal context come from the imagery version
                recorded below. Satellite overlays use the supplied binary
                classifications for the preceding year OR flight year (b+y);
                following-year products are excluded. Product settings are
                recorded in the product definitions. Scores use the original
                evaluation grids, before display resampling or clipping. Missing
                coverage remains unavailable. Precision and recall are undefined
                when their denominators are zero; F1 is 2TP / (2TP + FP + FN),
                including zero when there are missed reference positives and no
                detections. Display reference polygons can differ from the
                product-specific raster references used for evaluation. Consult
                the export audit for count verification.
              </p>
              <h3>Temporal evidence</h3>
              <p>
                Planet GCC is an RGB greenness proxy, G / (R + G + B).{" "}
                {planetGccMethod(site.planetSeriesBasis)} GCC is not NDVI.
                Planet records are monthly and quarterly composites; their
                periods can overlap. Sentinel index aggregation footprints may
                differ from the displayed drone extent. Dated imagery provides
                context, rather than an exact disturbance date.
              </p>
              <h3>Data provenance</h3>
              <p>
                Imagery: {site.provenance.imageryVersion}. Evaluation:{" "}
                {site.provenance.evaluationVersion}. Window:{" "}
                {site.provenance.window}. Classification: supplied binary masks.
                CRS: {site.crs}.
              </p>
              {site.notes?.length > 0 && (
                <ul>
                  {site.notes.map((note, index) => (
                    <li key={index}>{note}</li>
                  ))}
                </ul>
              )}
              {site.datasetUrl && (
                <a href={site.datasetUrl} target="_blank" rel="noreferrer">
                  View the drone dataset and attribution ↗
                </a>
              )}
            </div>
          ),
        },
        {
          key: "downloads",
          label: "Benchmark data download",
          children: (
            <div>
              <p>
                The GeoPackage contains the reference polygons for all 112 sites
                in WGS 84 (EPSG:4326). Filter by <code>site_id</code> or numeric{" "}
                <code>dataset_id</code>. The four layers contain tree-cover loss
                (tcl), standing dead trees (sdt), their union (all), and the
                survey extent (ext). Area fields are site totals repeated on
                each feature.
              </p>
              {downloadsReady ? (
                <ul>
                  <li>
                    <a
                      download
                      href={asset("downloads/reference-polygons.gpkg")}
                    >
                      Download all sites (GeoPackage)
                    </a>
                  </li>
                  <li>
                    <a download href={asset(`downloads/sites/${site.id}.zip`)}>
                      Download {site.id} (zipped Shapefiles, local UTM)
                    </a>
                  </li>
                </ul>
              ) : (
                <p>
                  The download links will appear when the reference files are
                  available.
                </p>
              )}
            </div>
          ),
        },
      ]}
    />
  );
}
