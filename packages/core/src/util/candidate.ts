/** Normalizes a candidate id into a filesystem-safe stem (`[A-Za-z0-9_-]`). */
export function toSafeCandidateId(candidateId: string): string {
  return candidateId.replace(/[^a-zA-Z0-9_-]/g, '_');
}
