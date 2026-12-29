import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// No browser context menu (Reload, Inspect…) outside text fields.
document.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target?.closest("input, textarea, .selectable")) e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
