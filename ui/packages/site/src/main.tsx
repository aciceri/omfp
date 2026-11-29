import "@omfp/kit/tokens.css";
import "@omfp/kit/themes.css";
import "@omfp/kit/kit.css";
import "./styles.css";

import { createRoot } from "react-dom/client";
import { Site } from "./site.tsx";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("index.html has no #root");
}

createRoot(container).render(<Site />);
