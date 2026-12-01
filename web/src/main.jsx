import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import "@flatwork-ui/react/styles/flatwork-saas.css";
import "@xyflow/react/dist/style.css";
import "./styles.css";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
