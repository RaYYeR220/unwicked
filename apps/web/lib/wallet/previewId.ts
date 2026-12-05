/** Identity of the preview wallet (fixture mode). Kept apart from the wallet itself so the filter costs nothing. */
export const PREVIEW_WALLET_NAME = "Preview wallet";

// the brand mark on the ground (colours as in styles/tokens.css: an image can't read CSS variables)
const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22"><rect width="22" height="22" fill="#0a0d0c"/><g fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 9.5 L6 11 L9 15.2" stroke="#e8ecea"/><path d="M9 15.2 L13 9 L20 5" stroke="#4fe0a0"/><path d="M11 15.2 H14" stroke="#747c78"/></g></svg>';

export const PREVIEW_WALLET_ICON = `data:image/svg+xml;base64,${btoa(ICON_SVG)}` as const;
