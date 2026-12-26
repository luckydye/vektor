/** Readable text for speech, stripped of Markdown syntax and fenced code. */
export function speechText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Words that start speech before the reply's first phrase has ended. */
const FIRST_WORDS = 3;
/** Shorter phrases sound choppy and distracting. */
const MIN_WORDS = 3;
/** Longest phrase without punctuation before it is streamed anyway. */
const MAX_WORDS = 10;
const MARKS = ".!?,;:—–";

/**
 * Cuts a streamed reply into phrases to speak as soon as they are complete: the opening words
 * once there are a few, then each phrase ending in a sentence or clause mark followed by
 * whitespace, outside fenced code. Each phrase is voiced on its own, so it needs a few words.
 */
export type PhraseSplitter = {
  /** Adds streamed text; returns the phrases it completed, ready to speak. */
  push(chunk: string): string[];
  /** The rest of the reply, once it has ended. */
  flush(): string;
};

export function createPhraseSplitter(): PhraseSplitter {
  let text = "";
  let spokenUpTo = 0;

  function take(end: number): string {
    const phrase = speechText(text.slice(spokenUpTo, end));
    spokenUpTo = end;
    return phrase;
  }

  return {
    push(chunk) {
      text += chunk;
      const phrases: string[] = [];
      let words = 0;
      for (let index = spokenUpTo; index < text.length - 1; index++) {
        const current = text.charAt(index);
        const space = /\s/.test(text.charAt(index + 1));
        if (space && !/\s/.test(current)) words++;
        const mark = current === "\n" || (space && MARKS.includes(current));
        const opening = spokenUpTo === 0 && space && words >= FIRST_WORDS;
        const maxed = space && words >= MAX_WORDS;
        if (!mark && !opening && !maxed) continue;
        if (words < MIN_WORDS || insideCodeFence(text, index)) continue;
        const phrase = take(index + 1);
        if (phrase) phrases.push(phrase);
        words = 0;
      }
      return phrases;
    },
    flush() {
      return take(text.length);
    },
  };
}

function insideCodeFence(text: string, index: number): boolean {
  let fences = 0;
  for (
    let at = text.indexOf("```");
    at !== -1 && at < index;
    at = text.indexOf("```", at + 3)
  ) {
    fences++;
  }
  return fences % 2 === 1;
}
