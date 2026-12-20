// Notes: the user's own words, a page per folder and a general one. Only the user writes them; the
// daemon (daemon/src/notes.ts) keeps them as files and shows a folder's page to its sessions.

/** The page that belongs to no folder. Every other page goes by its folder's id. */
export const GENERAL = "general";

export interface NotePage {
  /** A folder's id, GENERAL, or `archive/<file>` for the page of a folder since deleted. */
  id: string;
  name: string;
  text: string;
  /** Changes with the text; a save says which one it was written over. */
  version: string;
  archived?: true;
  /** Days (YYYY-MM-DD) with a copy of the page as it was before that day's first change. */
  days: string[];
}

/** The pages with anything on them, for the rail: the lines pinned on each. */
export type NotesIndex = Record<string, { pins: string[] }>;

const PIN = /^\s*!\s+(\S.*)$/;

/** Lines starting with "! " are pinned. */
export const pinsOf = (text: string): string[] => text.split(/\r?\n/).flatMap((l) => PIN.exec(l)?.[1]?.trim() ?? []);
