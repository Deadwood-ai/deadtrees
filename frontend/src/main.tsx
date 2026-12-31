import "ol/ol.css";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import AuthProvider from "./hooks/useAuthProvider";
import DataProvider from "./hooks/useDataProvider";
import DatasetMapProvider from "./hooks/useDatasetMapProvider";
import DatasetDetailsMapProvider from "./hooks/useDatasetDetailsMapProvider";
import { DatasetFilterProvider } from "./hooks/useDatasetFilterProvider";
import DownloadProvider from "./hooks/useDownloadProvider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CookieBanner } from "./components/cookieBanner/CookieBanner";
import { applyThemeCssVariables } from "./theme/cssVariables";
import { BrowserRouter } from "react-router-dom";
import { registerPriwaServiceWorker } from "./pwa/priwaServiceWorker";
import { handlePreloadError } from "./utils/staleBuild";

applyThemeCssVariables();
registerPriwaServiceWorker();

window.addEventListener("vite:preloadError", (event) => handlePreloadError(event));

const queryClient = new QueryClient();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <BrowserRouter>
      <AuthProvider>
        <DataProvider>
          <DatasetMapProvider>
            <DatasetDetailsMapProvider>
              <DatasetFilterProvider>
                <DownloadProvider>
                  <App />
                  <CookieBanner />
                </DownloadProvider>
              </DatasetFilterProvider>
            </DatasetDetailsMapProvider>
          </DatasetMapProvider>
        </DataProvider>
      </AuthProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
