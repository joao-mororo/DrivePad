import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { Tree } from '@lezer/common'

/** A block cut by the end of the parsed text reads as something else (a table without its second row…). */
const MARGIN = 2000

/** How long drawing may wait for the parser. What is late is drawn as soon as the background parse gets there. */
export const DRAW_BUDGET_MS = 500

/**
 * The syntax tree, complete at least up to `upTo`. CodeMirror stops parsing
 * after 20 ms per key and then gives a tree that ends early, which in a large
 * document (or a slow phone) can be before the caret. Marks are invisible, so
 * an edit decided on such a tree would leave half of one behind: by default
 * this waits for the parser. A late key is better than a wrong one.
 */
export function treeUpTo(state: EditorState, upTo: number, budget = Infinity): Tree {
  return ensureSyntaxTree(state, Math.min(state.doc.length, upTo + MARGIN), budget) ?? syntaxTree(state)
}
