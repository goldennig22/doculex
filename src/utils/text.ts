/** Lower case, one kind of apostrophe, whitespace collapsed: how quotes are compared with the text they come from. */
export const norm = (s: string): string => s.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
