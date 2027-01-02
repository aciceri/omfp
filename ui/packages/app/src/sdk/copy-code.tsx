/** UI-2198. Gives every block of code a button that copies it, whichever widget shows the block. */
import { type CodeAction, CodeActionScope } from "@omfp/kit";
import { type ReactNode, useCallback } from "react";
import { strings } from "../strings/index.ts";
import { useConversationActions } from "./conversation.ts";
import { CopyButton } from "./copy-button.tsx";

export function CodeCopying({ children }: { children: ReactNode }): ReactNode {
  const { copyCode } = useConversationActions();
  const button = useCallback<CodeAction>(
    (text) => (
      <CopyButton
        label={strings.shell.conversation.code}
        icon="copy"
        data-testid="copy-code"
        copy={(confirm) => copyCode(text(), confirm)}
      />
    ),
    [copyCode],
  );
  return <CodeActionScope value={button}>{children}</CodeActionScope>;
}
