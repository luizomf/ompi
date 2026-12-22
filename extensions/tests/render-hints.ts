import type { MessageRenderOptions } from "@earendil-works/pi-coding-agent";

/** The parts of Pi's render options that the message renderers under test ignore. */
export const RENDER_HINTS: Omit<MessageRenderOptions, "expanded"> = {
  outputPad: 0,
  keyText: () => "",
  keyHint: () => "",
};
