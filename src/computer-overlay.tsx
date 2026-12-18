import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/app.css";
import { followReduceTransparency } from "./lib/glass";
import { DesktopOverlay } from "./components/computer/DesktopOverlay";

document.documentElement.style.background = "transparent";
document.body.style.background = "transparent";
followReduceTransparency();

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
root.render(
  <React.StrictMode>
    <DesktopOverlay />
  </React.StrictMode>,
);
