import { cut } from './text';
import type { Message } from './types';

const PIECE_LENGTH = 300;
export const MAX_PIECES = 16;
/** "3.5 km" is not the end of a sentence, but Chinese and Japanese put no space after one. */
const SENTENCE_END = /(?<=[.!?])\s+|(?<=[。！？\n])\s*/u;

/**
 * Cuts a conversation into short pieces to look up what is already known about each topic in it.
 * One vector for a whole conversation would blur its topics together. Everything is covered: a very
 * long conversation gets longer pieces, not fewer.
 */
export function lookupPieces(conversation: Message[]): string[] {
  const total = conversation.reduce((sum, m) => sum + m.content.length, 0);
  const size = Math.max(PIECE_LENGTH, Math.ceil(total / (MAX_PIECES / 2)));
  const pieces: string[] = [];
  let piece = '';
  const close = (): void => {
    if (piece.trim()) pieces.push(piece.trim());
    piece = '';
  };

  for (const message of conversation) {
    for (const sentence of message.content.split(SENTENCE_END)) {
      if (piece && piece.length + sentence.length > size) close();
      piece += `${sentence} `;
      while (piece.length > size * 1.5) {
        const start = cut(piece, size);
        pieces.push(start);
        piece = piece.slice(start.length);
      }
    }
    if (piece.length > PIECE_LENGTH / 2) close();
  }
  close();

  // Many short messages can still give more pieces than wanted: join neighbours evenly.
  if (pieces.length <= MAX_PIECES) return pieces;
  const joined: string[] = [];
  const perPiece = Math.ceil(pieces.length / MAX_PIECES);
  for (let i = 0; i < pieces.length; i += perPiece) joined.push(pieces.slice(i, i + perPiece).join(' '));
  return joined;
}
