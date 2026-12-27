import { makeClient } from "@runvo/client";
import { browserPlatform } from "@runvo/client/browser";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { browserDevice } from "./device";
import "./styles.css";

const client = makeClient(location.origin, browserPlatform());
const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <App client={client} device={browserDevice} />
    </StrictMode>,
  );
}
