//! Cuts a conversation into the passages that are kept word for word next to what was learned from it.
//!
//! A question and its answer stay together, because an answer alone rarely says what it is about. What is
//! too long is cut into pieces, and each of them begins with the start of the question. An app that hands in
//! the whole conversation again after every message gets the same passages again, and those are kept once.
//!
//! Tried out with LongMemEval: passages of this length find more than whole answers do, for the same amount
//! of text.

use super::{
    Message, Role,
    text::{cut, length},
};

/// How long a passage is, in characters. One that is a little longer stays whole.
const LENGTH: usize = 1_200;
/// So much of the question stands at the start of every piece of a long answer.
const LEAD: usize = 200;

#[derive(Debug, Default)]
pub struct Passages {
    pub texts: Vec<String>,
    /// Shorter forms of these, from an app that hands in each question before there is an answer.
    pub outgrown: Vec<String>,
}

/// `without` are the places of messages of which nothing may be kept.
pub fn passages(conversation: &[Message], without: &[usize]) -> Passages {
    let mut found = Passages::default();
    let mut open: Option<&Message> = None;
    let close = |found: &mut Passages, question: Option<&Message>| {
        if let Some(question) = question {
            add(&mut found.texts, whole_or_cut(question, None));
        }
    };
    for (place, message) in conversation.iter().enumerate() {
        if without.contains(&place) || message.content.trim().is_empty() {
            close(&mut found, open.take());
            continue;
        }
        match (message.role, open.take()) {
            (Role::User, before) => {
                close(&mut found, before);
                open = Some(message);
            }
            (Role::Assistant, Some(question)) => {
                add(&mut found.texts, whole_or_cut(question, Some(message)));
                add(&mut found.outgrown, whole_or_cut(question, None));
            }
            (Role::Assistant, None) => add(&mut found.texts, whole_or_cut(message, None)),
        }
    }
    close(&mut found, open);
    let Passages { texts, outgrown } = &mut found;
    outgrown.retain(|shorter| !texts.contains(shorter));
    found
}

fn add(texts: &mut Vec<String>, more: Vec<String>) {
    for text in more {
        if !texts.contains(&text) {
            texts.push(text);
        }
    }
}

/// What one message and the answer to it become.
fn whole_or_cut(first: &Message, answer: Option<&Message>) -> Vec<String> {
    let question = format!("{}: {}", name(first), first.content.trim());
    let whole = match answer {
        Some(answer) => format!("{question}\n{}: {}", name(answer), answer.content.trim()),
        None => question,
    };
    if length(&whole) <= LENGTH + LENGTH / 4 {
        return vec![whole];
    }
    let asked = first.content.trim();
    let start = cut(asked, LEAD);
    let long = start.len() < asked.len();
    let mut pieces = Vec::new();
    // A short question stands at the start of every piece of its answer already.
    if long || answer.is_none() {
        pieces = pieces_of(first, "");
    }
    if let Some(answer) = answer {
        pieces.extend(pieces_of(answer, &format!("{}: {start}{}\n", name(first), if long { " …" } else { "" })));
    }
    pieces
}

fn pieces_of(message: &Message, intro: &str) -> Vec<String> {
    let name = name(message);
    let room = LENGTH - length(intro) - length(name) - 4;
    let mut pieces = Vec::new();
    let mut rest = message.content.trim();
    while !rest.is_empty() {
        let piece = beginning(rest, room);
        let on = if pieces.is_empty() { "" } else { "… " };
        pieces.push(format!("{intro}{name}: {on}{}", piece.trim_end()));
        rest = rest[piece.len()..].trim_start();
    }
    pieces
}

/// As much of a text as there is room for, up to where a line or a sentence ends, or at least a word.
fn beginning(text: &str, room: usize) -> &str {
    let most = cut(text, room);
    if most.len() == text.len() {
        return text;
    }
    let half = cut(most, room / 2).len();
    let (mut sentence, mut word) = (None, None);
    let mut before = ' ';
    let mut chars = text.char_indices().take_while(|(at, _)| *at <= most.len()).peekable();
    while let Some((at, c)) = chars.next() {
        let end = at + c.len_utf8();
        let next = chars.peek().map(|&(_, next)| next);
        if (half..=most.len()).contains(&end) {
            match c {
                '\n' | '。' | '！' | '？' => sentence = Some(end),
                // "1. Fry an onion": the full stop after a number is not the end of a sentence.
                '.' if before.is_ascii_digit() => {}
                '.' | '!' | '?' if next.is_some_and(char::is_whitespace) => sentence = Some(end),
                _ if c.is_whitespace() => word = Some(end),
                _ => {}
            }
        }
        before = c;
    }
    &text[..sentence.or(word).unwrap_or(most.len())]
}

fn name(message: &Message) -> &str {
    message.name.as_deref().filter(|name| !name.is_empty()).unwrap_or_else(|| message.role.name())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(conversation: &[Message]) -> Vec<String> {
        passages(conversation, &[]).texts
    }

    /// Sentences of 40 characters.
    fn long(sentences: usize) -> String {
        (0..sentences).map(|i| format!("This is sentence number {i:04} of the text. ")).collect::<String>().trim().to_owned()
    }

    #[test]
    fn a_question_stays_with_its_answer() {
        let talk = [
            Message::assistant("Hello! How can I help?"),
            Message::user(" Where is Lisbon? "),
            Message::assistant("In Portugal."),
            Message::user("Thanks."),
            Message::user("And Porto?"),
        ];
        assert_eq!(
            texts(&talk),
            ["assistant: Hello! How can I help?", "user: Where is Lisbon?\nassistant: In Portugal.", "user: Thanks.", "user: And Porto?"]
        );
        let mut named = [Message::user("I am tired"), Message::assistant("Me too")];
        named[0].name = Some("Ana".into());
        named[1].name = Some(String::new());
        assert_eq!(texts(&named), ["Ana: I am tired\nassistant: Me too"]);
    }

    #[test]
    fn a_long_answer_is_cut_where_sentences_end_and_every_piece_says_what_it_is_about() {
        let answer = long(80);
        let pieces = texts(&[Message::user("Tell me a story"), Message::assistant(&answer)]);
        assert_eq!(pieces.len(), 3);
        assert!(pieces[0].starts_with("user: Tell me a story\nassistant: This is sentence number 0000"));
        for piece in &pieces {
            assert!(length(piece) <= LENGTH && piece.ends_with("of the text."), "{piece}");
        }
        for piece in &pieces[1..] {
            assert!(piece.starts_with("user: Tell me a story\nassistant: … This is sentence number"), "{piece}");
        }
        let back: Vec<&str> = pieces.iter().map(|p| p.rsplit("assistant: ").next().unwrap().trim_start_matches("… ")).collect();
        assert_eq!(back.join(" "), answer);
    }

    #[test]
    fn a_long_question_is_kept_too_but_only_its_start_is_repeated() {
        let pieces = texts(&[Message::user(&long(50)), Message::assistant(&long(35))]);
        assert_eq!(pieces.len(), 4);
        assert!(pieces[0].starts_with("user: This is sentence number 0000") && !pieces[0].contains("assistant"));
        assert!(pieces[1].starts_with("user: … This is"));
        assert!(pieces[2].contains(" …\nassistant: This is sentence number 0000"));
        assert!(pieces[3].contains(" …\nassistant: … This is"));
        // A little longer than usual: that stays whole.
        assert_eq!(texts(&[Message::user(&long(30))]).len(), 1);
        assert_eq!(texts(&[Message::user(&long(40))]).len(), 2);
    }

    #[test]
    fn cuts_somewhere_sensible() {
        assert_eq!(beginning("One two. Three four", 14), "One two.");
        assert_eq!(beginning("Step\n1. Fry an onion", 12), "Step\n1. Fry ");
        assert_eq!(beginning("a b. cdefghijklm", 12), "a b. cdefghi");
        assert_eq!(beginning("今日は雨です。明日は晴れ", 10), "今日は雨です。");
        assert_eq!(beginning("xxxxxxxxxx", 4), "xxxx");
        assert_eq!(beginning("😀😀😀😀", 2), "😀😀");
        // Nothing gets lost, whatever it is.
        let odd = format!("{}\n\n{}。{}", "x".repeat(3_000), "é ".repeat(900), "語".repeat(2_000));
        let pieces = texts(&[Message::user(&odd)]);
        assert!(pieces.iter().all(|p| length(p) <= LENGTH));
        let kept: String = pieces.iter().map(|p| p.trim_start_matches("user: ").trim_start_matches("… ")).collect();
        let letters = |text: &str| text.chars().filter(|c| !c.is_whitespace()).collect::<String>();
        assert_eq!(letters(&kept), letters(&odd));
    }

    #[test]
    fn nothing_is_kept_of_what_must_not_be() {
        let talk = [
            Message::user("I live in Lisbon"),
            Message::user("My PIN is 1234"),
            Message::assistant("I will not keep that"),
            Message::user("  "),
            Message::assistant("Anything else?"),
        ];
        assert_eq!(passages(&talk, &[1]).texts, ["user: I live in Lisbon", "assistant: I will not keep that", "assistant: Anything else?"]);
        assert!(passages(&talk, &[0, 1, 2, 4]).texts.is_empty());
    }

    #[test]
    fn a_conversation_that_is_handed_in_again_gives_the_same_passages_again() {
        let talk = [Message::user("One?"), Message::assistant("Yes"), Message::user("Two?"), Message::assistant(&long(60))];
        let first = passages(&talk[..1], &[]);
        assert_eq!((first.texts.as_slice(), first.outgrown.len()), (["user: One?".to_owned()].as_slice(), 0));
        let second = passages(&talk[..2], &[]);
        assert_eq!(second.outgrown, first.texts);
        let third = passages(&talk[..3], &[]);
        assert_eq!(third.texts, ["user: One?\nassistant: Yes", "user: Two?"]);
        let all = passages(&talk, &[]);
        assert_eq!(all.texts[0], second.texts[0]);
        assert_eq!(all.outgrown, ["user: One?", "user: Two?"]);
        // The same words twice are one passage.
        assert_eq!(texts(&[Message::user("Hi"), Message::user("Hi")]), ["user: Hi"]);
        // The pieces of a long question are the same with an answer and without.
        let question = [Message::user(&long(60)), Message::assistant("Yes")];
        let alone = passages(&question[..1], &[]).texts;
        assert_eq!(passages(&question, &[]).texts[..alone.len()], alone);
        assert!(passages(&question, &[]).outgrown.is_empty());
        // But asked last and answered before, it stays.
        assert!(passages(&[talk[0].clone(), talk[1].clone(), talk[0].clone()], &[]).outgrown.is_empty());
    }
}
