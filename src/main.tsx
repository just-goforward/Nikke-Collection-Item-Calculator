import RootCandidateApp from "./RootCandidateApp";
import {rootCandidate,assertRootCandidateOrigin} from "./lib/rootCandidate";
import {initializeDecisionProduction} from "./analytics/decisionBootstrap";
import { productionBStats } from "./lib/statsRuntime";
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { detectInitialLocale, I18nProvider, prepareInitialLocale, translate } from "./i18n/locale";
import "./styles.css";

function boot(Calculator: ComponentType) {
  const app = document.getElementById("app");
  if (!app) throw new Error("App root element was not found.");
  document.documentElement.dataset["buildRevision"] = __APP_REVISION__;
  prepareInitialLocale();

  const root = createRoot(app);
  root.render(
    <I18nProvider>
      <AppErrorBoundary>
        <Calculator />
      </AppErrorBoundary>
    </I18nProvider>,
  );
}

function renderBootFailure(error: unknown) {
  console.error("Calculator boot failed.", error);
  const app = document.getElementById("app");
  if (!app) return;
  app.replaceChildren();
  const panel = document.createElement("main");
  panel.className = "boot-error";
  panel.setAttribute("role", "alert");
  const title = document.createElement("h1");
  const locale = detectInitialLocale();
  title.textContent = translate(locale, "boot.title");
  const detail = document.createElement("p");
  detail.textContent = translate(locale, "boot.detail");
  panel.append(title, detail);
  app.append(panel);
}

// The stats successor uses its compiled B port; the predecessor keeps its original bootstrap.
if (rootCandidate) {
  try {
    assertRootCandidateOrigin();
    if (productionBStats) boot(App);
    else void initializeDecisionProduction().then(() => boot(RootCandidateApp)).catch(renderBootFailure);
  } catch (error) { renderBootFailure(error); }
} else { try { boot(App); } catch (error) { renderBootFailure(error); } }
