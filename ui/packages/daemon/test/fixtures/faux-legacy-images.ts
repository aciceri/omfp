// Echo historical image-bearing messages as seen by pi's faux provider (DMN-1479).

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

export default {
  model: { id: "faux-1", input: ["text", "image"] },
  responses: [
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      const user = messages.find((message) => message.role === "user");
      return fauxAssistantMessage(JSON.stringify([user?.content, result?.content]));
    },
  ],
} satisfies FauxScript;
