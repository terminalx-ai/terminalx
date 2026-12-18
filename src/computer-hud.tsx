import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/app.css";
import { followReduceTransparency } from "./lib/glass";
import { DiveBarHud } from "./components/computer/DiveBarHud";

document.documentElement.style.background = "transparent";
document.body.style.background = "transparent";
followReduceTransparency();

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
root.render(
  <React.StrictMode>
    <DiveBarHud />
  </React.StrictMode>,
);
