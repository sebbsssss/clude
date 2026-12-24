//! Cuts a conversation into short pieces to look up what is already known about each topic in it.

use super::{
    Message,
    text::{cut, length},
};

const PIECE_LENGTH: usize = 300;
pub const MAX_PIECES: usize = 16;

/// One lookup for a whole conversation would blur its topics together. Everything is covered: a very
/// long conversation gets longer pieces, not fewer.
pub fn lookup_pieces(conversation: &[Message]) -> Vec<String> {
    let total: usize = conversation.iter().map(|m| length(&m.content)).sum();
    let size = PIECE_LENGTH.max(total.div_ceil(MAX_PIECES / 2));
    let mut pieces: Vec<String> = Vec::new();
    let mut piece = String::new();

    fn close(piece: &mut String, pieces: &mut Vec<String>) {
        if !piece.trim().is_empty() {
            pieces.push(piece.trim().to_owned());
        }
        piece.clear();
    }

    for message in conversation {
        for sentence in sentences(&message.content) {
            if !piece.is_empty() && length(&piece) + length(sentence) > size {
                close(&mut piece, &mut pieces);
            }
            piece.push_str(sentence);
            piece.push(' ');
            while length(&piece) > size + size / 2 {
                let start = cut(&piece, size).len();
                pieces.push(piece.drain(..start).collect());
            }
        }
        if length(&piece) > PIECE_LENGTH / 2 {
            close(&mut piece, &mut pieces);
        }
    }
    close(&mut piece, &mut pieces);

    // Many short messages can still give more pieces than wanted: join neighbours evenly.
    if pieces.len() <= MAX_PIECES {
        return pieces;
    }
    pieces.chunks(pieces.len().div_ceil(MAX_PIECES)).map(|p| p.join(" ")).collect()
}

/// "3.5 km" is not the end of a sentence, but Chinese and Japanese put no space after one.
fn sentences(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut start = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        let next = chars.peek().map(|&(_, n)| n);
        let ends = match c {
            '。' | '！' | '？' | '\n' => true,
            '.' | '!' | '?' => next.is_some_and(char::is_whitespace),
            _ => false,
        };
        if ends {
            found.push(&text[start..at + c.len_utf8()]);
            while chars.next_if(|&(_, n)| n.is_whitespace()).is_some() {}
            start = chars.peek().map_or(text.len(), |&(next_at, _)| next_at);
        }
    }
    found.push(&text[start..]);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(texts: &[&str]) -> Vec<Message> {
        texts.iter().map(|t| Message::user(t)).collect()
    }

    #[test]
    fn a_short_conversation_is_one_piece() {
        assert_eq!(lookup_pieces(&said(&["I moved.", "To Lisbon."])), ["I moved. To Lisbon."]);
        assert!(lookup_pieces(&said(&[" ", "\n"])).is_empty());
    }

    #[test]
    fn splits_between_sentences_but_not_inside_numbers() {
        assert_eq!(sentences("It is 3.5 km. Far!  Yes"), ["It is 3.5 km.", "Far!", "Yes"]);
        assert_eq!(sentences("今日は。明日も"), ["今日は。", "明日も"]);
    }

    #[test]
    fn everything_is_covered_however_long_it_is() {
        let long = (0..3_000).map(|i| format!("Sentence number {i} is here.")).collect::<Vec<_>>().join(" ");
        let pieces = lookup_pieces(&said(&[&long]));
        assert!(pieces.len() <= MAX_PIECES, "{}", pieces.len());
        assert!(pieces.join(" ").contains("number 0 ") && pieces.join(" ").contains("number 2999 "));

        let without_a_break = "x".repeat(20_000);
        let pieces = lookup_pieces(&said(&[&without_a_break]));
        assert!(pieces.len() <= MAX_PIECES);
        assert_eq!(pieces.concat().len(), 20_000);

        let many = vec![
            "Quite a long message, long enough to stand alone, because it has so many words in it that it is above the limit of one hundred and fifty characters. Really.";
            100
        ];
        assert!(lookup_pieces(&said(&many)).len() <= MAX_PIECES);
    }
}
