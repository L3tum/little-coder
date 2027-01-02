// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only

/** Fixed-size model prompt chunks keep request fan-out predictable. */
export const TRANSCRIPT_CHUNK_SIZE = 25_000;
/** At most four chunk requests are needed for one long-session summary. */
export const MAX_TRANSCRIPT_CHUNKS = 4;
export const MAX_TRANSCRIPT_CHARS =
  TRANSCRIPT_CHUNK_SIZE * MAX_TRANSCRIPT_CHUNKS;

/** Split text without creating an unbounded chunk array. */
export function splitTranscriptChunks(
  text: string,
  chunkSize: number = TRANSCRIPT_CHUNK_SIZE,
): string[] {
  const size = Math.max(1, Math.floor(chunkSize) || TRANSCRIPT_CHUNK_SIZE);
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

/**
 * Keep both the beginning and the recent tail of a long transcript while
 * enforcing a fixed character budget. The omission marker is included in the
 * budget, so the resulting text always splits into at most MAX_TRANSCRIPT_CHUNKS.
 */
export function boundTranscript(text: string): string {
  if (text.length <= MAX_TRANSCRIPT_CHARS) return text;
  const marker =
    "\n\n[... middle of transcript omitted for bounded insights ...]\n\n";
  const contentBudget = MAX_TRANSCRIPT_CHARS - marker.length;
  const headLength = Math.floor(contentBudget / 2);
  const tailLength = contentBudget - headLength;
  return (
    text.slice(0, headLength) + marker + text.slice(text.length - tailLength)
  );
}

/** Bound and split a transcript for the long-session summarization path. */
export function transcriptChunks(text: string): string[] {
  return splitTranscriptChunks(boundTranscript(text));
}
