/** Identity of the preview wallet (fixture mode). Kept apart from the wallet itself so the filter costs nothing. */
export const PREVIEW_WALLET_NAME = "Preview wallet";

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#141414"/><path d="M5 12 L11 9 L15 18 L19 11 L27 14" fill="none" stroke="#f2f0ea" stroke-width="1.6"/><path d="M5 22 H27" stroke="#1f5c45" stroke-width="1.6"/></svg>';

export const PREVIEW_WALLET_ICON = `data:image/svg+xml;base64,${btoa(ICON_SVG)}` as const;
