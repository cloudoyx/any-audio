/**
 * Inline bilingual copy for the surfaces this work rebuilt.
 *
 * The shared translation table (`../i18n.js`) is the right home for text that all
 * three hosts show; it is also a 46 KB file that expects one key per sentence and
 * is checked by `test:ui`. The clip bay's new panels are still being iterated in
 * this worktree, so their wording is written where it is drawn — Chinese first,
 * English second — and switches on the same `language()` the rest of the plugin
 * uses. Nothing here adds a key to the shared table.
 */
import { language } from '../i18n.js'

/** `zh` text normally, `en` when the page is showing English. */
export function tr(zh, en) {
  return language() === 'en' ? en : zh
}
