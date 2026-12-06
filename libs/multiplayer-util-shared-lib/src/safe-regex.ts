export const MAX_USER_REGEX_LENGTH = 200
// Regular expressions a project's issue ignore rules may hold: each runs on every error
export const MAX_REGEX_IGNORE_RULES = 10

// Escapes RE2 has no equivalent of: back-references (\1, \k<name>), A, \cA and \Z
const UNSUPPORTED_ESCAPES: Record<string, string> = {
  k: 'must not use back-references',
  u: 'must write a code point as \\x{41}, not \\u0041',
  c: 'must not use control escapes such as \\cA',
  Z: 'must use $ or \\z, not \\Z',
}

const getUnsupportedSyntax = (pattern: string): string | undefined => {
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]

    if (char === '\\') {
      const next = pattern[i + 1] || ''
      if (/[1-9]/.test(next)) {
        return 'must not use back-references'
      }
      if (UNSUPPORTED_ESCAPES[next]) {
        return UNSUPPORTED_ESCAPES[next]
      }
      // The escaped character is a literal: `\(?=` is not a lookahead
      i++
    } else if (char === '(' && /^\(\?(?:=|!|<=|<!)/.test(pattern.slice(i, i + 4))) {
      return 'must not use lookahead or lookbehind'
    }
  }

  return undefined
}

/**
 * Why a regular expression a user wrote can't be used as a server-side rule, or undefined when it
 * can. The server runs these patterns with RE2, whose matching time is linear in the input, so no
 * pattern can hang it: this check only keeps out what RE2 can't run (back-references, lookaround)
 * so that a rule that saves also matches.
 */
export const getUserRegexError = (pattern: string): string | undefined => {
  if (pattern.length > MAX_USER_REGEX_LENGTH) {
    return `must be at most ${MAX_USER_REGEX_LENGTH} characters`
  }

  try {
    new RegExp(pattern)
  } catch (error: any) {
    return `is not a valid regular expression: ${error.message}`
  }

  return getUnsupportedSyntax(pattern)
}
