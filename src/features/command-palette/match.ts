import { normalize } from '@/features/notes/searchNotes'

/**
 * How well something matches a search, best first. Exact text anywhere is
 * better than a guess: a name that only resembles what was typed comes last.
 */
export const TIER = { name: 0, folder: 1, content: 2, similarName: 3, similarFolder: 4 } as const

export interface Match {
  /** The worst tier among the terms. */
  tier: number
  /** Sum of the tiers of all terms. */
  total: number
  /** Higher is better: whole phrase, beginning of words. */
  quality: number
}

export const compareMatches = (a: Match, b: Match) => a.tier - b.tier || a.total - b.total || b.quality - a.quality

/** Each word is looked for on its own, in any order and in any field. */
export const searchTerms = (query: string): string[] => [...new Set(normalize(query).split(/\s+/).filter(Boolean))]

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch)

/** 0 = absent, 1 = inside a word, 2 = at the beginning of a word, 3 = at the beginning of the text. Both already normalized. */
function exactQuality(text: string, term: string): number {
  let at = text.indexOf(term)
  if (at <= 0) return at === 0 ? 3 : 0
  for (; at !== -1; at = text.indexOf(term, at + 1)) if (!isWordChar(text[at - 1])) return 2
  return 1
}

/** Typing mistakes between `term` and the beginning of `word` (swapped letters count as one). */
function prefixDistance(term: string, word: string): number {
  let before: number[] = []
  let previous = Array.from({ length: word.length + 1 }, (_, i) => i)
  for (let i = 1; i <= term.length; i++) {
    const row = [i]
    for (let j = 1; j <= word.length; j++) {
      const same = term[i - 1] === word[j - 1]
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (same ? 0 : 1))
      if (i > 1 && j > 1 && term[i - 1] === word[j - 2] && term[i - 2] === word[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1)
    }
    before = previous
    previous = row
  }
  return Math.min(...previous)
}

/** "cmpras" or "comprsa" for "compras". Numbers are never guessed: 2024 is not 2025. */
function resembles(text: string, term: string): boolean {
  if (term.length < 3 || /\p{N}/u.test(term)) return false
  const mistakes = term.length < 4 ? 0 : term.length < 8 ? 1 : 2
  return text.split(/[^\p{L}\p{N}]+/u).some((word) => {
    if (!word) return false
    if (word[0] === term[0] && term.length >= word.length * 0.4) {
      let found = 0
      for (const ch of word) if (ch === term[found]) found++
      if (found === term.length) return true
    }
    return mistakes > 0 && word.length >= term.length - mistakes && prefixDistance(term, word.slice(0, term.length + mistakes)) <= mistakes
  })
}

/** All fields already normalized. `content` is only asked for when the names are not enough. */
export interface Fields {
  name: string
  folder: string
  content?: () => string
}

/** Null unless every term is found somewhere. */
export function matchFields(terms: readonly string[], { name, folder, content }: Fields): Match | null {
  const match: Match = { tier: 0, total: 0, quality: 0 }
  for (const term of terms) {
    let tier: number = TIER.name
    let quality = exactQuality(name, term)
    if (!quality) {
      tier = TIER.folder
      quality = exactQuality(folder, term)
    }
    if (!quality && content?.().includes(term)) {
      tier = TIER.content
      quality = 1
    }
    if (!quality && resembles(name, term)) {
      tier = TIER.similarName
      quality = 1
    }
    if (!quality && resembles(folder, term)) {
      tier = TIER.similarFolder
      quality = 1
    }
    if (!quality) return null
    match.tier = Math.max(match.tier, tier)
    match.total += tier
    match.quality += quality
  }
  if (terms.length > 1 && name.includes(terms.join(' '))) match.quality += terms.length * 3
  return match
}

/** Normalizing can change the length of a text: this finds where a position came from. */
export function sourceIndex(text: string, normalizedIndex: number): number {
  let source = 0
  let normalized = 0
  // In large steps first: the texts can be long.
  for (;;) {
    let end = source + 1024
    if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
    const length = normalize(text.slice(source, end)).length
    if (end >= text.length || normalized + length >= normalizedIndex) break
    source = end
    normalized += length
  }
  for (const ch of text.slice(source, source + 1025)) {
    if (normalized >= normalizedIndex) break
    normalized += normalize(ch).length
    source += ch.length
  }
  return source
}

/** The text in pieces, telling which ones are what was searched for. */
export function highlight(text: string, terms: readonly string[]): { text: string; hit: boolean }[] {
  const chars = Array.from(text)
  let folded = ''
  const owner: number[] = []
  chars.forEach((ch, i) => {
    const plain = normalize(ch)
    folded += plain
    for (let n = 0; n < plain.length; n++) owner.push(i)
  })
  const hits = new Set<number>()
  for (const term of terms) {
    for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + term.length)) {
      for (let i = owner[at]; i <= owner[at + term.length - 1]; i++) hits.add(i)
    }
  }
  const parts: { text: string; hit: boolean }[] = []
  chars.forEach((ch, i) => {
    const hit = hits.has(i)
    const last = parts.at(-1)
    if (last?.hit === hit) last.text += ch
    else parts.push({ text: ch, hit })
  })
  return parts
}
