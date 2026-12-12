/** `path` with a flash message for the next page (`?flash=`). */
export const withFlash = (path: string, flash: string) => `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}`;
