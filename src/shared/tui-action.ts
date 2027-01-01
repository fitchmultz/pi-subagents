import { MouseRegion, TruncatedText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { createTuiActions } from "./tui-action-factory.ts";

export const { actionText, fitLabel, packedHints } = createTuiActions({
  MouseRegion,
  TruncatedText,
  truncateToWidth,
  visibleWidth,
});
