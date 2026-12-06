// A link from an issue to the error it surfaced from (IIssue.rootCause) holds this long after it
// was last seen in a trace. Then the issue counts as an issue of its own again: what made it a
// symptom may have been fixed while it still happens for another reason.
export const ISSUE_ROOT_CAUSE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Whether an issue currently counts as a symptom of another one */
export const isActiveRootCause = (
  rootCause?: { componentHash?: string, linkedAt?: Date | string } | null,
  now: number = Date.now(),
): boolean => !!rootCause?.componentHash
  && !!rootCause.linkedAt
  && new Date(rootCause.linkedAt).getTime() >= now - ISSUE_ROOT_CAUSE_MAX_AGE_MS
