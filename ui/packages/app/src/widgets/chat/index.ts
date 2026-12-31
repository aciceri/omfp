/** The conversation widgets (`omfp:chat`, `omfp:thinking`, `omfp:transcript`, `omfp:interactions`, `omfp:composer`); the default export
 * is `omfp:chat`. Copyable (AGT-021): value imports only from `react`, `omfp/sdk`, `omfp/kit` and this folder. */

import type { ComponentType } from "react";
import { ChatWidget as Chat, ThinkingWidget as Thinking } from "./chat.tsx";
import { ComposerWidget as Composer } from "./composer.tsx";
import { InteractionsWidget as Interactions } from "./interactions.tsx";
import type { WidgetProps } from "./props.ts";
import { TranscriptWidget as Transcript } from "./transcript.tsx";

/** `omfp:chat`: transcript with the pending interactions inline, queue chips and composer. */
export const ChatWidget: ComponentType<WidgetProps> = Chat;
/** `omfp:thinking`: the conversation with every call's input and output and the thinking (UI-2133). */
export const ThinkingWidget: ComponentType<WidgetProps> = Thinking;
/** `omfp:transcript`: the virtualized transcript of the selected thread. */
export const TranscriptWidget: ComponentType<WidgetProps> = Transcript;
/** `omfp:interactions`: the selected thread's pending requests and closed rows. */
export const InteractionsWidget: ComponentType<WidgetProps> = Interactions;
/** `omfp:composer`: queue chips and the composer of the selected thread. */
export const ComposerWidget: ComponentType<WidgetProps> = Composer;

export default ChatWidget;
