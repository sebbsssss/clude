//! Which notes an answer has used. The model says so at the end of its answer, in a line that nobody
//! gets to see: `<used-notes>2, 5</used-notes>`.

const OPEN: &str = "<used-notes>";
const CLOSE: &str = "</used-notes>";

/// Lets an answer through piece by piece and keeps the marks to itself.
#[derive(Default)]
pub struct Marks {
    /// Not shown yet: the end of what has arrived, when it may be the beginning of a mark.
    held: String,
    inside: bool,
    used: Vec<usize>,
}

impl Marks {
    /// The next piece of the answer. Returns what may be shown by now.
    pub fn push(&mut self, piece: &str) -> String {
        self.held.push_str(piece);
        let mut shown = String::new();
        loop {
            if self.inside {
                let Some(end) = self.held.find(CLOSE) else { return shown };
                self.used.extend(numbers(&self.held[..end]));
                self.held.drain(..end + CLOSE.len());
                self.inside = false;
            } else if let Some(start) = self.held.find(OPEN) {
                shown.push_str(self.held[..start].trim_end());
                self.held.drain(..start + OPEN.len());
                self.inside = true;
            } else {
                shown.extend(self.held.drain(..certain(&self.held)));
                return shown;
            }
        }
    }

    /// The answer has ended. Returns what was still held back, and the numbers of the notes it used.
    pub fn finish(mut self) -> (String, Vec<usize>) {
        let rest = self.held.trim_end();
        if self.inside {
            self.used.extend(numbers(rest));
        }
        let broken_off = rest.trim_start().len() > 2 && OPEN.starts_with(rest.trim_start());
        let rest = if self.inside || broken_off { String::new() } else { rest.to_owned() };
        self.used.sort_unstable();
        self.used.dedup();
        (rest, self.used)
    }
}

/// How much of the text cannot belong to a mark, nor to the empty line before it.
fn certain(text: &str) -> usize {
    let begun = (1..OPEN.len()).rev().find(|&length| text.ends_with(&OPEN[..length])).unwrap_or(0);
    text[..text.len() - begun].trim_end().len()
}

fn numbers(text: &str) -> impl Iterator<Item = usize> {
    text.split(|c: char| !c.is_ascii_digit()).filter_map(|digits| digits.parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The answer in pieces of this many characters.
    fn through(answer: &str, size: usize) -> (String, Vec<usize>) {
        let (mut marks, mut shown) = (Marks::default(), String::new());
        let letters: Vec<char> = answer.chars().collect();
        for piece in letters.chunks(size) {
            shown.push_str(&marks.push(&piece.iter().collect::<String>()));
        }
        let (rest, used) = marks.finish();
        (shown + &rest, used)
    }

    #[test]
    fn marks_are_read_and_never_shown() {
        for size in 1..30 {
            let ends = "Hello Mia.\n\nHow about pasta?\n\n<used-notes>5, 2</used-notes>\n";
            assert_eq!(through(ends, size), ("Hello Mia.\n\nHow about pasta?".into(), vec![2, 5]), "{size}");
            let begins = "<used-notes>1</used-notes>Hello";
            assert_eq!(through(begins, size), ("Hello".into(), vec![1]), "{size}");
            let between = "One. <used-notes>3</used-notes>\n\nTwo.<used-notes>[4], 3</used-notes>";
            assert_eq!(through(between, size), ("One.\n\nTwo.".into(), vec![3, 4]), "{size}");
        }
    }

    #[test]
    fn all_other_text_comes_through_unchanged() {
        for text in ["", "a", "1 < 2 and <used> is a word", "Two\n\nlines", "<b>é😀</b>", "a <", "<used-note>"] {
            for size in 1..12 {
                assert_eq!(through(text, size), (text.into(), vec![]), "{size}");
            }
        }
    }

    #[test]
    fn an_answer_that_was_cut_off_shows_no_half_marks() {
        assert_eq!(through("Hello\n\n<used-no", 4), ("Hello".into(), vec![]));
        assert_eq!(through("Hello\n\n<used-notes>1, 2", 4), ("Hello".into(), vec![1, 2]));
    }
}
