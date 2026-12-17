/**
 * What a text of somebody else could do to the line it is shown in: the control characters, of which the orders to
 * a terminal are made, the ends of line, and the marks that turn around the direction of what comes after.
 */
const CONTROLS = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;

/** `text`, which came in a file or from anybody, for one line of a terminal, of the log or of a message: only what can be seen, at most `max` characters of it. */
export function plainText(text: string, max = Infinity): string {
  const shown = text.slice(0, max).replace(CONTROLS, '\ufffd');
  return text.length > max ? `${shown}…` : shown;
}
