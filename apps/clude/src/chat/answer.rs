//! Writes one answer: looks up what is known, asks Claude, passes on what comes, and keeps the books.

use std::{
    sync::{Mutex, PoisonError},
    time::Duration,
};

use anthropic::{
    ApiErrorKind, CallError, StreamError,
    types::beta::messages::{BetaMessage, BetaStopReason, MessageCreateParams},
};
use jiff::ZonedDateTime;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep, timeout};

use super::{Chat, Event, Listener, OFTEN, State, Turn, kind_of, marks::Marks, request::request};
use crate::{
    memory::{Memory, Recalled, Role, text},
    models::{Model, Spent, ours},
};

/// No answer takes longer.
const PATIENCE: Duration = Duration::from_secs(12 * 60);
/// Claude has to begin within this time, and to say something at least this often after that.
const SILENCE: Duration = Duration::from_secs(90);
/// About how many tokens Claude writes in a second. For what is not shown, when an answer is stopped.
const TOKENS_PER_SECOND: f64 = 50.0;

/// What is there of an answer while it grows.
#[derive(Default)]
struct Draft {
    text: String,
    /// What looking in the memory has cost.
    looked_up: Spent,
    /// Claude has got the question, which costs something from then on.
    asked: bool,
    /// What was read for it, and since when it is written. Known once Claude has begun.
    begun: Option<(Spent, Instant)>,
}

struct Written {
    state: State,
    model: String,
    /// The notes it is based on.
    recalled: Vec<Value>,
    without_memory: bool,
    problem: Option<&'static str>,
    /// None when the answer broke off: then nobody tells us.
    spent: Option<Spent>,
}

impl Written {
    fn broken(state: State, model: &Model, problem: Option<&'static str>) -> Self {
        Self { state, model: model.id.into(), recalled: Vec::new(), without_memory: false, problem, spent: None }
    }
}

/// Why Claude did not answer.
struct Problem {
    /// None when we did not even get to hear a reason.
    kind: Option<ApiErrorKind>,
    text: String,
}

impl From<CallError> for Problem {
    fn from(error: CallError) -> Self {
        Self { kind: kind_of(&error), text: error.to_string() }
    }
}

impl From<StreamError> for Problem {
    fn from(error: StreamError) -> Self {
        let kind = if let StreamError::Event(event) = &error { Some(event.kind()) } else { None };
        Self { kind, text: error.to_string() }
    }
}

impl Problem {
    fn shown(&self) -> &'static str {
        match self.kind {
            Some(ApiErrorKind::RateLimit | ApiErrorKind::Overloaded) => "Claude is very busy at the moment. Try again in a minute",
            Some(ApiErrorKind::ContentTooLarge | ApiErrorKind::BadRequest) => {
                "Claude could not read this chat. A new chat, or fewer attachments, may help"
            }
            _ => "The answer broke off. Try again in a moment",
        }
    }
}

impl Chat {
    pub(super) async fn write(&self, turn: &Turn, model: &Model, now: &ZonedDateTime, listener: &Listener) {
        let draft = Mutex::new(Draft::default());
        let written = tokio::select! {
            written = timeout(PATIENCE, self.compose(turn, model, now, &draft, listener)) => {
                written.unwrap_or_else(|_| Written::broken(State::Failed, model, Some("The answer took too long")))
            }
            () = self.watch(turn, model, &draft) => Written::broken(State::Stopped, model, None),
        };
        let draft = draft.into_inner().unwrap_or_else(PoisonError::into_inner);
        let mut spent = written.spent.unwrap_or_else(|| estimate(turn, &written.model, &draft));
        spent.add(draft.looked_up);
        let recalled = Value::Array(written.recalled);

        // It is written and paid for, so do not give up on it easily.
        let mut state = written.state;
        for pause in [1, 4, 0] {
            match self.store.finish(turn, written.state, &draft.text, &written.model, &recalled, spent).await {
                Ok(ended) => {
                    state = ended;
                    break;
                }
                Err(error) => tracing::error!(%error, answer = %turn.answer, "an answer could not be stored"),
            }
            sleep(Duration::from_secs(pause)).await;
        }
        let _ = listener.send(Event::Answer {
            state,
            model: written.model,
            recalled,
            without_memory: written.without_memory,
            problem: written.problem,
        });
    }

    /// Puts down what is written so far, again and again. Returns when nobody wants to read on: the
    /// person has stopped it or deleted the chat.
    async fn watch(&self, turn: &Turn, model: &Model, draft: &Mutex<Draft>) {
        loop {
            sleep(OFTEN).await;
            let (text, spent) = {
                let draft = draft.lock().unwrap_or_else(PoisonError::into_inner);
                let mut spent = estimate(turn, model.id, &draft);
                spent.add(draft.looked_up);
                (draft.text.clone(), spent)
            };
            match self.store.save(turn.answer, text, spent).await {
                Ok(Some(State::Writing)) => {}
                Ok(_) => return,
                Err(error) => tracing::warn!(%error, "an answer could not be saved on the way"),
            }
        }
    }

    async fn compose(&self, turn: &Turn, model: &Model, now: &ZonedDateTime, draft: &Mutex<Draft>, listener: &Listener) -> Written {
        let mut memory = Recalled::default();
        let mut without_memory = false;
        if turn.uses_memory {
            // What stands in the chat itself does not have to be found.
            let shown = turn.history.iter().map(|said| said.id).collect();
            let mut spent = Spent::default();
            let recalled = self.engine.recall(turn.account, &looked_for(turn), shown, &mut spent).await;
            draft.lock().unwrap_or_else(PoisonError::into_inner).looked_up = spent;
            match recalled {
                Ok(found) => memory = found,
                // An answer without the memory is better than none.
                Err(error) => {
                    tracing::warn!(%error, "an answer is written without the memory");
                    without_memory = true;
                }
            }
        }

        let has_files = !turn.files.is_empty() || turn.history.iter().any(|said| !said.files.is_empty());
        let (mut with_files, mut tries) = (has_files, 0);
        loop {
            tries += 1;
            let params = request(turn, model, self.way, now, &memory, with_files);
            let problem = match self.listen_to_claude(&params, model, draft, listener).await {
                Ok((answer, used)) => {
                    let mut written = judge(&answer, model, draft);
                    written.recalled = used.iter().filter_map(|number| shown(memory.notes.get(number.checked_sub(1)?)?)).collect();
                    written.without_memory = without_memory;
                    return written;
                }
                Err(problem) => problem,
            };
            tracing::warn!(kind = ?problem.kind, error = problem.text, "Claude did not answer");
            let nothing_yet = {
                let mut draft = draft.lock().unwrap_or_else(PoisonError::into_inner);
                draft.asked = false;
                draft.text.is_empty()
            };
            let refused = matches!(problem.kind, Some(ApiErrorKind::BadRequest | ApiErrorKind::NotFound));
            if nothing_yet && with_files && refused {
                // Perhaps one of the files is gone. The rest can be answered all the same.
                with_files = false;
            } else if nothing_yet && !refused && tries == 1 {
                sleep(Duration::from_secs(1)).await;
            } else {
                return Written { without_memory, ..Written::broken(State::Failed, model, Some(problem.shown())) };
            }
        }
    }

    /// Passes on what Claude writes. Returns the whole answer and the numbers of the notes it used.
    async fn listen_to_claude(
        &self,
        params: &MessageCreateParams,
        model: &Model,
        draft: &Mutex<Draft>,
        listener: &Listener,
    ) -> Result<(BetaMessage, Vec<usize>), Problem> {
        let write_down = |piece: String| {
            if !piece.is_empty() {
                draft.lock().unwrap_or_else(PoisonError::into_inner).text.push_str(&piece);
                let _ = listener.send(Event::Text { text: piece });
            }
        };
        draft.lock().unwrap_or_else(PoisonError::into_inner).asked = true;
        let call = self.claude.beta().messages().create_stream(params).timeout(SILENCE).read_timeout(SILENCE).accumulate();
        let mut stream = call.await?;
        let mut marks = Marks::default();
        let mut begun = false;
        while let Some(event) = stream.try_next().await? {
            if !begun && let Some(answer) = stream.message_so_far() {
                begun = true;
                draft.lock().unwrap_or_else(PoisonError::into_inner).begun = Some((Spent::by_all(model.id, answer), Instant::now()));
            }
            if let Some(piece) = event.text_delta() {
                write_down(marks.push(piece));
            }
        }
        let answer = stream.final_message().await?;
        let (rest, used) = marks.finish();
        write_down(rest);
        Ok((answer, used))
    }
}

/// How the answer has ended.
fn judge(answer: &BetaMessage, model: &Model, draft: &Mutex<Draft>) -> Written {
    let mut draft = draft.lock().unwrap_or_else(PoisonError::into_inner);
    let (state, problem) = match &answer.stop_reason {
        // What came before the model changed its mind is not to be used.
        Some(BetaStopReason::Refusal) => {
            draft.text.clear();
            (State::Declined, None)
        }
        Some(BetaStopReason::MaxTokens | BetaStopReason::ModelContextWindowExceeded) if !draft.text.is_empty() => (State::Cut, None),
        Some(BetaStopReason::EndTurn | BetaStopReason::StopSequence) if !draft.text.is_empty() => (State::Done, None),
        reason => {
            tracing::warn!(?reason, "Claude ended without an answer");
            (State::Failed, Some("The answer broke off. Try again in a moment"))
        }
    };
    let spent = Some(Spent::by_all(model.id, answer));
    Written { state, model: ours(answer.model.as_ref()), recalled: Vec::new(), without_memory: false, problem, spent }
}

/// What an answer has cost that broke off, or is not done yet. Thinking is not shown, so the time counts too.
fn estimate(turn: &Turn, model: &str, draft: &Draft) -> Spent {
    let Some((read, since)) = draft.begun else {
        return if draft.asked { Spent { cost: turn.asking, ..Spent::default() } } else { Spent::default() };
    };
    let tokens = (draft.text.len() as f64 / 3.0).max(since.elapsed().as_secs_f64() * TOKENS_PER_SECOND);
    let mut spent = read;
    spent.add(Spent::of(model, 0, 0, 0, tokens as i64));
    spent
}

fn shown(note: &Memory) -> Option<Value> {
    Some(json!({ "id": note.id, "memory": note.memory }))
}

/// What to look for in the memory. A short question often only makes sense with the one before.
fn looked_for(turn: &Turn) -> String {
    let before = turn.history.iter().rev().find(|said| said.role == Role::User).map_or("", |said| said.content.as_str());
    if text::length(&turn.text) < 60 && !before.is_empty() {
        format!("{}\n{}", text::ends(before, 1_000), turn.text)
    } else {
        text::ends(&turn.text, 2_000).into_owned()
    }
}
