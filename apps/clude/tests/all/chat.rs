//! The chat: answers with memory, learning, taking back, stopping, files and the budget.

mod gateway;

use std::time::Duration;

use clude::{models::Spent, upkeep};
use reqwest::Response;
use serde_json::{Value, json};
use tokio::time::sleep;

use crate::{
    stand_ins::{Planned, Step},
    world::{Customer, MODEL, World},
};

/// Reads an answer while it is written.
struct Reading {
    response: Response,
    buffer: String,
    pub events: Vec<Value>,
}

impl Reading {
    /// The next event, or nothing at the end.
    async fn next(&mut self) -> Option<Value> {
        loop {
            if let Some((block, rest)) = self.buffer.split_once("\n\n") {
                let event = block.lines().find_map(|line| line.strip_prefix("data: ")).map(|data| serde_json::from_str(data).unwrap());
                self.buffer = rest.to_owned();
                if let Some(event) = event {
                    self.events.push(event);
                    return self.events.last().cloned();
                }
                continue;
            }
            let piece = self.response.chunk().await.unwrap()?;
            self.buffer.push_str(std::str::from_utf8(&piece).unwrap());
        }
    }

    async fn whole(mut self) -> Self {
        while self.next().await.is_some() {}
        self
    }

    fn all(&self, kind: &str) -> Vec<&Value> {
        self.events.iter().filter(|e| e["type"] == kind).collect()
    }

    fn one(&self, kind: &str) -> &Value {
        let all = self.all(kind);
        assert_eq!(all.len(), 1, "{kind}: {:?}", self.events);
        all[0]
    }

    fn text(&self) -> String {
        self.all("text").iter().filter_map(|e| e["text"].as_str()).collect()
    }

    fn chat(&self) -> String {
        format!("/chats/{}", self.one("start")["chat"].as_str().unwrap())
    }

    fn id(&self, name: &str) -> &Value {
        &self.one("start")[name]
    }

    fn state(&self) -> &str {
        self.one("answer")["state"].as_str().unwrap()
    }

    /// What was learned: the kind of change and the text.
    fn learned(&self) -> Vec<(String, String)> {
        what_was_learned(&self.one("learned")["learned"])
    }

    /// How the lesson has ended.
    fn lesson(&self) -> &str {
        self.one("learned")["lesson"].as_str().unwrap()
    }
}

fn what_was_learned(list: &Value) -> Vec<(String, String)> {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    list.as_array().unwrap().iter().map(|l| (text(&l["event"]), text(&l["memory"]))).collect()
}

impl World {
    async fn begin(&self, who: &Customer, path: &str, mut body: Value) -> Reading {
        body.as_object_mut().unwrap().entry("model").or_insert(MODEL.into());
        let request = self.http.post(format!("{}/api/app{path}", self.site)).header("cookie", self.cookie(who));
        let response = request.header("origin", &self.site).body(body.to_string()).send().await.unwrap();
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        Reading { response, buffer: String::new(), events: Vec::new() }
    }

    async fn ask(&self, who: &Customer, path: &str, body: Value) -> Reading {
        self.begin(who, path, body).await.whole().await
    }

    async fn remember(&self, who: &Customer, memory: &str) {
        self.app(who, "POST", "/memories", json!({ "memory": memory })).await.ok();
    }

    /// Everything known about the person, oldest first.
    async fn known(&self, who: &Customer) -> Vec<String> {
        let list = self.app(who, "GET", "/memories", None).await.ok();
        list["results"].as_array().unwrap().iter().rev().map(|m| m["memory"].as_str().unwrap().to_owned()).collect()
    }

    async fn messages(&self, who: &Customer, chat: &str) -> Vec<Value> {
        self.app(who, "GET", chat, None).await.ok()["messages"].as_array().unwrap().clone()
    }

    async fn number(&self, who: &Customer, sql: &str) -> i64 {
        self.app.db.one(sql, clude::params![who.account]).await.unwrap().get(0)
    }

    async fn upload(&self, who: &Customer, name: &str, bytes: impl Into<Vec<u8>>) -> crate::world::Answer {
        self.raw(who, "POST", &format!("/files?name={name}"), bytes.into()).await
    }
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and then some more";

#[tokio::test]
async fn an_answer_uses_what_is_known_and_says_so() {
    let world = World::new().await;
    let ana = world.customer().await;
    world.remember(&ana, "Is allergic to peanuts").await;
    world.remember(&ana, "Works as a nurse").await;

    let answer = world.ask(&ana, "/chats", json!({ "text": "What should I cook tonight?" })).await;
    assert_eq!(answer.events[0]["type"], "start");
    assert_eq!(answer.events[0]["title"], "What should I cook tonight?");
    assert_eq!(answer.events.last().unwrap()["type"], "end");
    assert_eq!(answer.state(), "done");
    let text = answer.text();
    assert!(text.starts_with("How about a vegetable curry") && text.ends_with("15 minutes."), "{text}");
    let recalled = &answer.one("answer")["recalled"];
    assert_eq!(recalled.as_array().unwrap().len(), 1, "only what it is based on: {recalled}");
    assert_eq!(recalled[0]["memory"], "Is allergic to peanuts");
    assert_eq!(answer.learned(), []);
    assert_eq!(answer.one("title")["title"], "About: What should I cook");
    assert!(answer.one("usage")["usage"]["chat"].as_f64().unwrap() > 0.0);

    // Later it is all still there.
    let messages = world.messages(&ana, &answer.chat()).await;
    assert_eq!(messages.len(), 2);
    assert_eq!((&messages[0]["role"], &messages[0]["content"]), (&json!("user"), &json!("What should I cook tonight?")));
    assert_eq!(messages[1]["content"], json!(text));
    assert_eq!(messages[1]["state"], "done");
    assert_eq!(messages[1]["recalled"], *recalled);
    assert_eq!(messages[1]["model"], MODEL);
    let list = world.app(&ana, "GET", "/chats", None).await.ok();
    assert_eq!(list["results"][0]["title"], "About: What should I cook");
    assert_eq!(list["results"][0]["memory"], true);
}

#[tokio::test]
async fn it_learns_from_what_people_say_and_reads_the_whole_chat() {
    let world = World::new().await;
    let ben = world.customer().await;
    let first = world.ask(&ben, "/chats", json!({ "text": "I live in Lisbon and I have a dog." })).await;
    assert_eq!(first.learned(), [("ADD".into(), "Lives in Lisbon".into()), ("ADD".into(), "Has a dog".into())]);
    let second = world.ask(&ben, &first.chat(), json!({ "text": "I moved to Porto.", "time_zone": "Asia/Singapore" })).await;
    assert_eq!(second.learned(), [("UPDATE".into(), "Lives in Porto".into())]);
    assert!(second.all("title").is_empty(), "only a new chat needs a title");
    assert_eq!(world.known(&ben).await, ["Lives in Porto", "Has a dog"]);
    assert_eq!(what_was_learned(&world.messages(&ben, &first.chat()).await[3]["learned"]), second.learned());

    let asked = world.outside.seen("chat");
    let messages = asked[1]["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[0]["content"][0]["text"], "I live in Lisbon and I have a dog.");
    assert_eq!(messages[1]["role"], "assistant");
    let context = messages[2]["content"][0]["text"].as_str().unwrap();
    assert!(context.contains("(Asia/Singapore)") && context.contains("Lives in Lisbon"), "{context}");
    assert_eq!(asked[0]["fallbacks"], "default");
    // The reader gets the answer before, to know what "yes" means.
    let lesson = world.outside.seen("claude")[1].to_string();
    assert!(lesson.contains("Good to know. You said") && lesson.contains("Only the last message is new"), "{lesson}");
    // Nothing is left to do.
    let left = "SELECT count(*) FROM clude.jobs j JOIN clude.messages m ON m.id::text = j.about
                  JOIN clude.chats c ON c.id = m.chat_id WHERE c.account_id = $1";
    assert_eq!(world.number(&ben, left).await, 0);
}

#[tokio::test]
async fn a_chat_without_memory_neither_looks_nor_learns() {
    let world = World::new().await;
    let cleo = world.customer().await;
    world.remember(&cleo, "Is allergic to peanuts").await;
    let answer = world.ask(&cleo, "/chats", json!({ "text": "I live in Rome. What should I cook?", "memory": false })).await;
    assert!(answer.text().contains("crushed peanuts"), "{}", answer.text());
    assert_eq!(answer.one("answer")["recalled"], json!([]));
    assert!(answer.all("learned").is_empty());
    let again = world.ask(&cleo, &answer.chat(), json!({ "text": "My name is Cleo." })).await;
    assert!(again.all("learned").is_empty(), "it stays that way in this chat");
    assert_eq!(world.known(&cleo).await, ["Is allergic to peanuts"]);
    assert!(world.outside.seen("claude").is_empty());
}

#[tokio::test]
async fn what_was_learned_can_be_undone() {
    let world = World::new().await;
    let dora = world.customer().await;
    world.remember(&dora, "Lives in Lisbon").await;
    let answer = world.ask(&dora, "/chats", json!({ "text": "I moved to Porto and I have a cat." })).await;
    let learned = answer.one("learned")["learned"].clone();
    let undo = async |place: usize| {
        let body = json!({ "answer": answer.id("answer"), "memory": learned[place]["id"] });
        world.app(&dora, "POST", &format!("{}/undo", answer.chat()), body).await
    };
    let left = undo(0).await.ok();
    assert_eq!((&left["learned"][0]["undone"], &left["learned"][1]["undone"]), (&json!(true), &Value::Null));
    assert_eq!(world.known(&dora).await, ["Lives in Lisbon", "Has a cat"]);
    assert_eq!(undo(0).await.refused(404), "not_found");

    // Corrected by hand in the meantime, so there is nothing to go back to.
    let path = format!("/memories/{}", learned[1]["id"].as_str().unwrap());
    world.app(&dora, "PATCH", &path, json!({ "memory": "Has two cats" })).await.ok();
    assert_eq!(undo(1).await.refused(409), "changed_since");
    assert_eq!(world.known(&dora).await, ["Lives in Lisbon", "Has two cats"]);
    assert_eq!(world.messages(&dora, &answer.chat()).await[1]["learned"][0]["undone"], true);
}

#[tokio::test]
async fn a_new_note_that_is_taken_back_leaves_nothing_behind() {
    let world = World::new().await;
    let gus = world.customer().await;
    let answer = world.ask(&gus, "/chats", json!({ "text": "I have a cat and I love jam." })).await;
    let learned = answer.one("learned")["learned"].clone();
    for (place, left) in [(0, 1), (1, 0)] {
        let body = json!({ "answer": answer.id("answer"), "memory": learned[place]["id"] });
        let path = format!("{}/undo", answer.chat());
        // It is shown as undone for as long as the page is open.
        let shown = world.app(&gus, "POST", &path, body.clone()).await.ok()["learned"].clone();
        let one = shown.as_array().unwrap().iter().find(|it| it["id"] == learned[place]["id"]).unwrap();
        assert_eq!((&one["undone"], &one["memory"]), (&json!(true), &learned[place]["memory"]));
        assert_eq!(world.known(&gus).await.len(), left);
        assert_eq!(world.messages(&gus, &answer.chat()).await[1]["learned"].as_array().unwrap().len(), left);
        assert_eq!(world.app(&gus, "POST", &path, body).await.refused(404), "not_found");
    }
}

#[tokio::test]
async fn something_forgotten_by_mistake_comes_back() {
    let world = World::new().await;
    let eli = world.customer().await;
    world.remember(&eli, "Has a dog called Max").await;
    let id = world.app(&eli, "GET", "/memories", None).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    world.app(&eli, "PATCH", &format!("/memories/{id}"), json!({ "memory": "Has a dog called Rex" })).await.ok();
    let answer = world.ask(&eli, "/chats", json!({ "text": "Please forget my dog." })).await;
    assert_eq!(answer.learned(), [("DELETE".into(), String::new())]);
    assert!(world.known(&eli).await.is_empty());
    let body = json!({ "answer": answer.id("answer"), "memory": answer.one("learned")["learned"][0]["id"] });
    world.app(&eli, "POST", &format!("{}/undo", answer.chat()), body).await.ok();
    assert_eq!(world.known(&eli).await, ["Has a dog called Rex"]);
    let versions = world.app(&eli, "GET", &format!("/memories/{id}/history"), None).await.ok();
    let texts: Vec<_> = versions["results"].as_array().unwrap().iter().map(|it| it["memory"].as_str().unwrap()).collect();
    assert_eq!(texts, ["Has a dog called Max", "Has a dog called Rex"]);
}

#[tokio::test]
async fn a_deleted_note_also_goes_from_the_answers_it_was_in() {
    let world = World::new().await;
    let fay = world.customer().await;
    world.remember(&fay, "Is allergic to peanuts").await;
    let answer = world.ask(&fay, "/chats", json!({ "text": "What should I cook tonight? I have a dog." })).await;
    let chat = answer.chat();
    let shown = async || {
        let messages = world.messages(&fay, &chat).await;
        let many = |name: &str| messages.iter().filter_map(|m| m[name].as_array()).map(Vec::len).sum::<usize>();
        (many("recalled"), many("learned"))
    };
    assert_eq!(shown().await, (1, 1));
    // What the chat was asked to forget stays in the list of that answer, there it can be brought back.
    let forgotten = world.ask(&fay, &chat, json!({ "text": "Please forget my dog." })).await;
    assert_eq!((forgotten.learned(), shown().await), (vec![("DELETE".into(), String::new())], (1, 1)));
    let nut = answer.one("answer")["recalled"][0]["id"].as_str().unwrap().to_owned();
    world.app(&fay, "DELETE", &format!("/memories/{nut}"), None).await.ok();
    assert_eq!(shown().await, (0, 1));
    world.app(&fay, "DELETE", "/memories", None).await.ok();
    assert_eq!(shown().await, (0, 0));
}

#[tokio::test]
async fn a_lesson_says_how_it_has_ended() {
    let world = World::new().await;
    let gil = world.customer().await;
    world.set(&gil, "max_memories = 1").await;
    let first = world.ask(&gil, "/chats", json!({ "text": "I live in Rome and I have a dog." })).await;
    let chat = first.chat();
    assert_eq!((first.learned(), first.lesson()), (vec![("ADD".into(), "Lives in Rome".into())], "full"));
    // Without any room left, what is there can still be corrected.
    let second = world.ask(&gil, &chat, json!({ "text": "I moved to Bern." })).await;
    assert_eq!((second.learned(), second.lesson()), (vec![("UPDATE".into(), "Lives in Bern".into())], "done"));
    world.outside.plan(Planned::stopped("refusal"));
    assert_eq!(world.ask(&gil, &chat, json!({ "text": "I live in secret." })).await.lesson(), "failed");
    world.outside.plan(Planned::failed(400));
    assert_eq!(world.ask(&gil, &chat, json!({ "text": "I live in Oslo." })).await.lesson(), "later");
    let stored: Vec<_> = world.messages(&gil, &chat).await.iter().skip(1).step_by(2).map(|m| m["lesson"].clone()).collect();
    assert_eq!(stored, ["full", "done", "failed", "later"]);
    let left = "SELECT count(*) FROM clude.jobs j JOIN clude.messages m ON m.id::text = j.about
                  JOIN clude.chats c ON c.id = m.chat_id WHERE c.account_id = $1";
    // The last one is still to be learned from, and to be kept word for word after that. Of the first two
    // there is only room for the newer one.
    assert_eq!((world.number(&gil, left).await, world.number(&gil, PASSAGES).await), (2, 1));
}

#[tokio::test]
async fn a_late_lesson_changes_nothing_that_was_said_since() {
    let world = World::alone().await;
    let gus = world.customer().await;
    world.outside.plan(Planned::failed(400));
    let first = world.ask(&gus, "/chats", json!({ "text": "I live in Rome and I have a dog and I love jam." })).await;
    assert_eq!(first.lesson(), "later");
    world.ask(&gus, &first.chat(), json!({ "text": "I live in Bern." })).await;
    // One of the things was typed in and deleted by hand since.
    world.remember(&gus, "Has a dog").await;
    let dog = world.app(&gus, "GET", "/memories", None).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    world.app(&gus, "DELETE", &format!("/memories/{dog}"), None).await.ok();
    let due = "UPDATE clude.jobs SET run_at = now(), attempts = $1";
    let again = async |attempts: i32| {
        world.app.db.rows(due, clude::params![attempts]).await.unwrap();
        upkeep::round(&world.app).await.unwrap();
        world.messages(&gus, &first.chat()).await[1]["lesson"].as_str().unwrap().to_owned()
    };
    world.outside.plan(Planned::failed(529));
    for _ in 0..2 {
        world.outside.plan(Planned::failed(529));
    }
    assert_eq!(again(2).await, "later");
    assert_eq!(again(3).await, "done");
    assert_eq!(world.known(&gus).await, ["Lives in Bern", "Loves jam"]);

    // After two days nobody tries any more.
    world.outside.plan(Planned::failed(400));
    let last = world.ask(&gus, "/chats", json!({ "text": "I like tea." })).await;
    world.outside.plan(Planned::failed(400));
    again(8).await;
    assert_eq!(world.messages(&gus, &last.chat()).await[1]["lesson"], "failed");
    assert_eq!(world.app.db.one("SELECT count(*) FROM clude.jobs WHERE kind <> 'dream'", &[]).await.unwrap().get::<_, i64>(0), 0);
}

#[tokio::test]
async fn a_question_put_differently_replaces_what_the_first_one_taught() {
    let world = World::new().await;
    let finn = world.customer().await;
    let first = world.ask(&finn, "/chats", json!({ "text": "I live in Lisbon." })).await;
    let second = world.ask(&finn, &first.chat(), json!({ "text": "I have a dog." })).await;
    let retry = format!("{}/retry", first.chat());

    // Only another answer: nothing is learned twice, and what was learned stays with the question.
    let again = world.ask(&finn, &retry, json!({ "question": second.id("question") })).await;
    assert_eq!(what_was_learned(again.id("learned")), [("ADD".into(), "Has a dog".into())]);
    assert!(again.all("learned").is_empty());
    assert_ne!(again.id("answer"), second.id("answer"));
    assert_eq!(world.messages(&finn, &first.chat()).await.len(), 4);

    let edited = world.ask(&finn, &retry, json!({ "question": first.id("question"), "text": "I live in Porto." })).await;
    assert_eq!(edited.learned(), [("ADD".into(), "Lives in Porto".into())]);
    // What came after it is gone, but it was true all the same.
    assert_eq!(world.known(&finn).await, ["Has a dog", "Lives in Porto"]);
    let messages = world.messages(&finn, &first.chat()).await;
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["content"], "I live in Porto.");
}

#[tokio::test]
async fn an_edited_question_loses_nothing() {
    let world = World::new().await;
    let ana = world.customer().await;
    world.remember(&ana, "Lives in Lisbon").await;
    let first = world.ask(&ana, "/chats", json!({ "text": "My name is Ana and I moved to Porto and I have a cat." })).await;
    assert_eq!(world.known(&ana).await, ["Lives in Porto", "Is called Ana", "Has a cat"]);

    // Before anything is learned from it, everything is as it was before the question.
    let retry = format!("{}/retry", first.chat());
    let change = async |answer: &Reading, text: &str, found: Value| {
        world.outside.plan(Planned::changes(found).after(Duration::from_millis(400)));
        let mut reading = world.begin(&ana, &retry, json!({ "question": answer.id("question"), "text": text })).await;
        reading.next().await.unwrap();
        let known = world.known(&ana).await;
        (reading.whole().await, known)
    };
    let found = json!([
        { "action": "add", "number": null, "memory": "Is called Ana", "date": null },
        { "action": "replace", "number": 1, "memory": "Lives in Faro", "date": null },
        { "action": "add", "number": null, "memory": "Has a cat", "date": null },
    ]);
    let (second, between) = change(&first, "My name is Ana and I moved to Faro and I have a cat.", found).await;
    assert_eq!(between, ["Lives in Lisbon"]);
    // Most of the question was right the first time, too.
    let learned = |answer: &Reading| answer.learned().into_iter().map(|(_, text)| text).collect::<Vec<_>>();
    assert_eq!(learned(&second), ["Is called Ana", "Lives in Faro", "Has a cat"]);
    assert_eq!(second.one("learned")["learned"][1]["previous_memory"], "Lives in Lisbon");
    let found = world.app(&ana, "POST", "/memories/search", json!({ "query": "Which town?" })).await.ok();
    assert_eq!(found["results"][0]["memory"], "Lives in Faro");

    // What was also typed in by hand stays. What had come back is found, so it has its numbers.
    world.remember(&ana, "Has a cat").await;
    let (third, between) = change(&second, "Hello!", json!([])).await;
    assert_eq!((between.as_slice(), learned(&third).len()), (&["Lives in Lisbon".to_owned(), "Has a cat".to_owned()][..], 0));
    let bare = "SELECT count(*) FROM clude.memories WHERE account_id = $1 AND embedding IS NULL";
    assert_eq!(world.number(&ana, bare).await, 0);
}

#[tokio::test]
async fn an_edited_wish_to_forget_gives_the_note_back_also_without_vectors() {
    let world = World::alone().await;
    let eli = world.customer().await;
    world.remember(&eli, "Has a dog called Rex").await;
    let first = world.ask(&eli, "/chats", json!({ "text": "Please forget my dog." })).await;
    assert!(world.known(&eli).await.is_empty());

    let same = world.app.config.database_url.clone();
    let broken = World::with(|config| {
        config.database_url = same;
        config.embedding.as_mut().unwrap().url = "http://127.0.0.1:9".into();
    })
    .await;
    let body = json!({ "question": first.id("question"), "text": "Please say hello to my dog." });
    broken.ask(&eli, &format!("{}/retry", first.chat()), body).await;
    assert_eq!(world.known(&eli).await, ["Has a dog called Rex"]);
    let bare = "SELECT count(*) FROM clude.memories WHERE account_id = $1 AND embedding IS NULL";
    assert_eq!(world.number(&eli, bare).await, 1);
    world.app.db.rows("UPDATE clude.jobs SET run_at = now()", &[]).await.unwrap();
    upkeep::round(&world.app).await.unwrap();
    assert_eq!((world.number(&eli, bare).await, world.known(&eli).await.len()), (0, 1));
}

/// The passages of earlier chats that came with the question Claude was asked last.
fn from_earlier(world: &World) -> Vec<String> {
    let asked = world.outside.seen("chat");
    let newest = asked.last().unwrap()["messages"].as_array().unwrap().last().unwrap()["content"].as_array().unwrap().clone();
    let context = newest.iter().filter_map(|block| block["text"].as_str()).find(|text| text.starts_with("<context>")).unwrap();
    let Some((_, said)) = context.split_once("From earlier chats, word for word:\n") else { return Vec::new() };
    let lines = said.lines().take_while(|line| line.starts_with('{'));
    lines.map(|line| serde_json::from_str::<Value>(line).unwrap()["text"].as_str().unwrap().to_owned()).collect()
}

const PASSAGES: &str = "SELECT count(*) FROM clude.passages WHERE account_id = $1";

#[tokio::test]
async fn what_was_said_in_an_earlier_chat_is_found() {
    let world = World::new().await;
    let ana = world.customer().await;
    let first = world.ask(&ana, "/chats", json!({ "text": "Which telescope shows the rings of Saturn?" })).await;
    assert!(from_earlier(&world).is_empty());
    let kept = |answer: &Reading, question: &str| format!("user: {question}\nassistant: {}", answer.text());
    let saturn = kept(&first, "Which telescope shows the rings of Saturn?");

    let second = world.ask(&ana, "/chats", json!({ "text": "What telescope was it that shows Saturn?" })).await;
    assert_eq!(from_earlier(&world), [&*saturn]);
    let again = kept(&second, "What telescope was it that shows Saturn?");
    world.ask(&ana, "/chats", json!({ "text": "How do I whistle?" })).await;
    assert!(from_earlier(&world).is_empty(), "only what fits");

    // What stands in the chat itself does not come twice.
    world.ask(&ana, &first.chat(), json!({ "text": "And does the telescope show rings of Saturn in winter?" })).await;
    assert_eq!(from_earlier(&world), [&*again]);

    // Another answer takes the place of the first one, and what came after that is gone.
    let retry = json!({ "question": first.id("question") });
    let other = world.ask(&ana, &format!("{}/retry", first.chat()), retry).await;
    assert_eq!((from_earlier(&world), world.number(&ana, PASSAGES).await), (vec![again.clone()], 3));
    // Nobody else gets to see it, and it is not on the page with the notes.
    let ben = world.customer().await;
    world.ask(&ben, "/chats", json!({ "text": "Which telescope shows the rings of Saturn?" })).await;
    assert!(from_earlier(&world).is_empty());
    assert!(world.known(&ana).await.is_empty());

    // It goes with its chat.
    world.app(&ana, "DELETE", &first.chat(), None).await;
    world.ask(&ana, "/chats", json!({ "text": "Which telescope shows the rings of Saturn?" })).await;
    assert_eq!(from_earlier(&world), [again]);
    assert_eq!(other.state(), "done");
    let counted = "SELECT passages_stored - (SELECT count(*) FROM clude.passages WHERE account_id = $1) FROM clude.accounts WHERE id = $1";
    assert_eq!((world.number(&ana, PASSAGES).await, world.number(&ana, counted).await), (3, 0));
}

#[tokio::test]
async fn what_is_private_is_not_kept_word_for_word() {
    let world = World::new().await;
    let dora = world.customer().await;
    let secret = world.ask(&dora, "/chats", json!({ "text": "My telescope password is hunter2." })).await;
    assert_eq!(world.number(&dora, PASSAGES).await, 0);
    // Not with another answer either, for which nothing is read again.
    let retry = format!("{}/retry", secret.chat());
    let second = world.ask(&dora, &retry, json!({ "question": secret.id("question") })).await;
    assert_eq!((second.state(), world.number(&dora, PASSAGES).await), ("done", 0));
    world.ask(&dora, &retry, json!({ "question": secret.id("question"), "text": "My telescope is red." })).await;
    assert_eq!(world.number(&dora, PASSAGES).await, 1);

    // What somebody wants to have forgotten goes, and so does the wish.
    world.ask(&dora, "/chats", json!({ "text": "How do I whistle?" })).await;
    world.ask(&dora, "/chats", json!({ "text": "Forget my red telescope." })).await;
    world.ask(&dora, "/chats", json!({ "text": "Which telescope is red? And how do I whistle?" })).await;
    let found = from_earlier(&world);
    assert!(found.len() == 1 && found[0].starts_with("user: How do I whistle?"), "{found:?}");

    // Nothing of a chat without memory.
    let before = world.number(&dora, PASSAGES).await;
    world.ask(&dora, "/chats", json!({ "text": "My bicycle is green.", "memory": false })).await;
    let left = "SELECT count(*) FROM clude.jobs j JOIN clude.messages m ON m.id::text = j.about
                  JOIN clude.chats c ON c.id = m.chat_id WHERE c.account_id = $1";
    assert_eq!((world.number(&dora, PASSAGES).await, world.number(&dora, left).await), (before, 0));
}

#[tokio::test]
async fn a_deleted_note_takes_what_was_said_about_it_along() {
    let world = World::new().await;
    let finn = world.customer().await;
    world.ask(&finn, "/chats", json!({ "text": "I have a dog. Which leash is best for long walks?" })).await;
    world.ask(&finn, "/chats", json!({ "text": "How do I whistle?" })).await;
    assert_eq!((world.known(&finn).await, world.number(&finn, PASSAGES).await), (vec!["Has a dog".to_owned()], 2));
    let id = world.app(&finn, "GET", "/memories", None).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    world.app(&finn, "DELETE", &format!("/memories/{id}"), None).await;
    assert_eq!(world.number(&finn, PASSAGES).await, 1);
}

#[tokio::test]
async fn what_could_not_be_kept_at_once_is_kept_later() {
    let world = World::alone().await;
    let gus = world.customer().await;
    // Not before it is known what there was to learn: it might be a password.
    world.outside.plan(Planned::failed(400));
    let answer = world.ask(&gus, "/chats", json!({ "text": "I live in Turin." })).await;
    assert_eq!((answer.lesson(), world.number(&gus, PASSAGES).await), ("later", 0));
    let cost = async || world.number(&gus, "SELECT chat_cost FROM clude.usage WHERE account_id = $1").await;
    let before = (cost().await, vectors(&world));
    for _ in 0..2 {
        world.app.db.rows("UPDATE clude.jobs SET run_at = now()", &[]).await.unwrap();
        upkeep::round(&world.app).await.unwrap();
    }
    assert_eq!((world.known(&gus).await, world.number(&gus, PASSAGES).await), (vec!["Lives in Turin".to_owned()], 1));
    assert_eq!(cost().await - before.0, 20 + vectors(&world) - before.1, "it is paid from the chat all the same");
    let taught = "SELECT count(*) FROM clude.passages p JOIN clude.memories m ON p.taught = ARRAY[m.id] WHERE p.account_id = $1";
    let left = "SELECT count(*) FROM clude.jobs WHERE kind <> 'dream' AND $1::uuid IS NOT NULL";
    assert_eq!((world.number(&gus, taught).await, world.number(&gus, left).await), (1, 0));

    // An answer that broke off is not worth keeping.
    world.outside.say([Step::Say("Turin has".into()), Step::Break("overloaded_error")]);
    let broken = world.ask(&gus, "/chats", json!({ "text": "Tell me about bicycles." })).await;
    assert_eq!((broken.state(), world.number(&gus, PASSAGES).await, world.number(&gus, left).await), ("failed", 1, 0));
}

/// A lesson that got something done and then failed is given once more, now.
async fn once_more(world: &World, who: &Customer, answer: &Reading) {
    let sql = "WITH again AS (UPDATE clude.messages m SET lesson = 'later' FROM clude.chats c
                               WHERE m.id = $2 AND c.id = m.chat_id AND c.account_id = $1 RETURNING m.id)
               INSERT INTO clude.jobs (kind, about, run_at) SELECT 'learn', id::text, now() FROM again";
    let id: uuid::Uuid = answer.id("answer").as_str().unwrap().parse().unwrap();
    world.app.db.rows(sql, clude::params![who.account, id]).await.unwrap();
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.messages(who, &answer.chat()).await[1]["lesson"], "done");
}

#[tokio::test]
async fn what_somebody_undoes_is_not_done_again() {
    let world = World::alone().await;
    let eli = world.customer().await;
    world.remember(&eli, "Has a dog").await;
    let answer = world.ask(&eli, "/chats", json!({ "text": "Please forget my dog." })).await;
    let undo = async |place: usize| {
        let learned = world.messages(&eli, &answer.chat()).await[1]["learned"].clone();
        let body = json!({ "answer": answer.id("answer"), "memory": learned[place]["id"] });
        world.app(&eli, "POST", &format!("{}/undo", answer.chat()), body).await.ok()["learned"].clone()
    };
    undo(0).await;
    once_more(&world, &eli, &answer).await;
    assert_eq!(world.known(&eli).await, ["Has a dog"]);
}

#[tokio::test]
async fn what_changed_twice_is_undone_step_by_step() {
    let world = World::alone().await;
    let dora = world.customer().await;
    let answer = world.ask(&dora, "/chats", json!({ "text": "I live in Porto." })).await;
    world.outside.plan(Planned::changes(json!([{ "action": "replace", "number": 1, "memory": "Lives in Faro", "date": null }])));
    once_more(&world, &dora, &answer).await;
    assert_eq!(world.known(&dora).await, ["Lives in Faro"]);
    let id = world.messages(&dora, &answer.chat()).await[1]["learned"][0]["id"].clone();
    let undo = async || {
        let body = json!({ "answer": answer.id("answer"), "memory": id });
        world.app(&dora, "POST", &format!("{}/undo", answer.chat()), body).await.ok()["learned"].clone()
    };
    let left = undo().await;
    assert_eq!((&left[0]["undone"], &left[1]["undone"]), (&Value::Null, &json!(true)));
    assert_eq!(world.known(&dora).await, ["Lives in Porto"]);
    undo().await;
    assert!(world.known(&dora).await.is_empty());
}

#[tokio::test]
async fn a_wish_to_forget_holds_against_earlier_lessons() {
    let world = World::alone().await;
    let ida = world.customer().await;
    world.outside.plan(Planned::failed(400));
    let first = world.ask(&ida, "/chats", json!({ "text": "I have a dog and I love jam." })).await;
    assert_eq!(first.lesson(), "later");
    world.remember(&ida, "Has a dog").await;
    world.ask(&ida, "/chats", json!({ "text": "Please forget my dog." })).await;
    world.app.db.rows("UPDATE clude.jobs SET run_at = now()", &[]).await.unwrap();
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.messages(&ida, &first.chat()).await[1]["lesson"], "done");
    assert_eq!(world.known(&ida).await, ["Loves jam"]);
    // Whoever says it again wants it known again.
    world.ask(&ida, "/chats", json!({ "text": "I have a dog." })).await;
    assert_eq!(world.known(&ida).await, ["Loves jam", "Has a dog"]);
}

#[tokio::test]
async fn an_answer_can_be_stopped() {
    let world = World::new().await;
    let gwen = world.customer().await;
    let mut steps = vec![Step::Say("One two three four five".into())];
    steps.extend((0..200).flat_map(|_| [Step::Wait(Duration::from_millis(50)), Step::Say(" and more".into())]));
    world.outside.say(steps);
    let mut reading = world.begin(&gwen, "/chats", json!({ "text": "Count" })).await;
    while reading.text().is_empty() {
        reading.next().await.unwrap();
    }
    let chat = reading.chat();
    let body = json!({ "answer": reading.id("answer"), "seen": 13 });
    // While it is written, nothing else happens in this chat.
    assert_eq!(world.app(&gwen, "POST", &chat, json!({ "text": "Hello?", "model": MODEL })).await.refused(409), "writing");
    assert_eq!(world.app(&gwen, "POST", &format!("{chat}/stop"), body).await.status, 204);
    let reading = reading.whole().await;
    assert_eq!(reading.state(), "stopped");
    let answer = &world.messages(&gwen, &chat).await[1];
    assert_eq!((&answer["content"], &answer["state"]), (&json!("One two three"), &json!("stopped")));
    // Claude does not go on writing for nobody.
    for _ in 0..40 {
        sleep(Duration::from_millis(50)).await;
        if !world.outside.seen("hung up").is_empty() {
            break;
        }
    }
    assert_eq!(world.outside.seen("hung up").len(), 1);
    world.ask(&gwen, &chat, json!({ "text": "Go on" })).await;
}

#[tokio::test]
async fn an_answer_is_finished_when_the_browser_has_left() {
    let world = World::new().await;
    let hugo = world.customer().await;
    world.outside.say([
        Step::Say("Still ".into()),
        Step::Wait(Duration::from_millis(1_500)),
        Step::Say("here.".into()),
        Step::Stop("end_turn"),
    ]);
    let mut reading = world.begin(&hugo, "/chats", json!({ "text": "I live in Bern." })).await;
    while reading.text().is_empty() {
        reading.next().await.unwrap();
    }
    let chat = reading.chat();
    drop(reading);
    sleep(Duration::from_millis(1_350)).await;
    let answer = &world.messages(&hugo, &chat).await[1];
    // The space is held back until it is certain that something follows.
    assert_eq!((&answer["content"], &answer["state"]), (&json!("Still"), &json!("writing")), "somebody who comes back can follow it");
    sleep(Duration::from_millis(700)).await;
    let answer = &world.messages(&hugo, &chat).await[1];
    assert_eq!((&answer["content"], &answer["state"]), (&json!("Still here."), &json!("done")));
    assert_eq!(world.known(&hugo).await, ["Lives in Bern"]);
}

#[tokio::test]
async fn when_claude_has_problems_the_person_is_told() {
    let world = World::new().await;
    let ida = world.customer().await;
    let answers = async |steps: Vec<Step>| {
        world.outside.say(steps);
        let answer = world.ask(&ida, "/chats", json!({ "text": "Hello", "memory": false })).await;
        let stored = world.messages(&ida, &answer.chat()).await[1].clone();
        assert_eq!(stored["state"], answer.one("answer")["state"]);
        let problem = answer.one("answer")["problem"].as_str().unwrap_or_default().to_owned();
        (answer.state().to_owned(), stored["content"].as_str().unwrap().to_owned(), problem)
    };
    let half = || Step::Say("Half an answer".into());

    let (state, text, problem) = answers(vec![half(), Step::Break("overloaded_error")]).await;
    assert_eq!((&*state, &*text), ("failed", "Half an answer"));
    assert!(problem.starts_with("Claude is very busy"), "{problem}");
    let (state, text, _) = answers(vec![half(), Step::HangUp]).await;
    assert_eq!((&*state, &*text), ("failed", "Half an answer"));
    let (state, text, _) = answers(vec![Step::Refuse(400, "invalid_request_error")]).await;
    assert_eq!((&*state, &*text), ("failed", ""));
    let (state, text, _) = answers(vec![half(), Step::Stop("refusal")]).await;
    assert_eq!((&*state, &*text), ("declined", ""), "a half answer is not shown when Claude thinks better of it");
    let (state, text, _) = answers(vec![half(), Step::Stop("max_tokens")]).await;
    assert_eq!((&*state, &*text), ("cut", "Half an answer"));
    // Nothing had come yet, so we simply asked once more.
    let (state, _, _) = answers(vec![Step::Break("api_error")]).await;
    assert_eq!(state, "done");
}

#[tokio::test]
async fn the_answer_comes_without_the_memory_when_that_is_down() {
    let world = World::with(|config| config.embedding.as_mut().unwrap().url = "http://127.0.0.1:9/nobody".into()).await;
    let jim = world.customer().await;
    let answer = world.ask(&jim, "/chats", json!({ "text": "What should I cook?" })).await;
    assert_eq!(answer.state(), "done");
    assert_eq!(answer.one("answer")["without_memory"], true);
}

#[tokio::test]
async fn the_budget_holds_and_only_real_costs_count() {
    let world = World::new().await;
    let kim = world.customer().await;
    let answer = world.ask(&kim, "/chats", json!({ "text": "I live in Oslo." })).await;
    let counted = "SELECT chat_cost FROM clude.usage WHERE account_id = $1";
    let spent = "SELECT sum(cost)::bigint FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id WHERE account_id = $1";
    let cost = world.number(&kim, spent).await;
    assert!(cost > 0);
    assert_eq!(world.number(&kim, counted).await, cost, "what was set aside is given back");

    // Four fifths are for the big models.
    world.set(&kim, "chat_budget = 30000").await;
    let refused = world.app(&kim, "POST", &answer.chat(), json!({ "text": "Hi", "model": MODEL })).await;
    assert_eq!(refused.refused(402), "model_used_up");
    assert!(refused.text.contains("Haiku 5.5"), "{}", refused.text);
    let fast = json!({ "text": "Hi", "model": "claude-haiku-5-5" });
    assert_eq!(world.ask(&kim, &answer.chat(), fast.clone()).await.one("answer")["model"], "claude-haiku-5-5");
    world.set(&kim, "chat_budget = 1000").await;
    let refused = world.app(&kim, "POST", &answer.chat(), fast).await;
    assert_eq!(refused.refused(402), "chat_used_up");
    // Nothing was put down for the refused ones.
    assert_eq!(world.messages(&kim, &answer.chat()).await.len(), 4);
}

/// What all texts have cost together that were turned into vectors so far.
fn vectors(world: &World) -> i64 {
    let tokens = |text: &Value| text.as_str().unwrap().chars().count().div_ceil(4) as i64;
    let cost = |asked: &Value| {
        let tokens = asked["input"].as_array().unwrap().iter().map(tokens).sum();
        Spent::for_vectors(asked["model"].as_str().unwrap(), tokens).cost
    };
    world.outside.seen("vectors").iter().map(cost).sum()
}

#[tokio::test]
async fn everything_an_answer_needs_is_paid_from_the_chat() {
    let world = World::new().await;
    let kim = world.customer().await;
    world.remember(&kim, "Is allergic to peanuts").await;
    // With the first question of all, the server also prepares something for itself.
    world.ask(&kim, "/chats", json!({ "text": "Hi" })).await;
    let counted = async || world.number(&kim, "SELECT chat_cost FROM clude.usage WHERE account_id = $1").await;
    let before = (counted().await, vectors(&world), world.outside.seen("chat").len());

    for _ in 0..2 {
        world.outside.say([Step::Say("Yes.".into()), Step::Stop("end_turn")]);
    }
    let chat = world.ask(&kim, "/chats", json!({ "text": "I live in Oslo. Can I get peanuts there?" })).await.chat();
    world.ask(&kim, &chat, json!({ "text": "And almonds?" })).await;
    let answer = |asked: &Value| Spent::of(MODEL, asked["messages"].to_string().len() as i64 / 4, 0, 0, 2).cost;
    let answers: i64 = world.outside.seen("chat").iter().skip(before.2).map(answer).sum();
    let vectors = vectors(&world) - before.1;
    assert!(vectors >= 5, "both questions, the fact, and what was said each time");
    // Finding the title, and twice what there was to learn, are 20 each.
    assert_eq!(counted().await - before.0, answers + 3 * 20 + vectors);
}

#[tokio::test]
async fn three_answers_at_once_cannot_use_more_than_there_is() {
    let world = World::new().await;
    let kim = world.customer().await;
    world.set(&kim, "chat_budget = 300000").await;
    for _ in 0..3 {
        world.outside.say([Step::Hesitate(Duration::from_millis(500)), Step::Say("Yes.".into()), Step::Stop("end_turn")]);
    }
    let ask = || async { world.ask(&kim, "/chats", json!({ "text": "Hi", "memory": false })).await };
    tokio::join!(ask(), ask(), ask());
    let allowed = world.outside.seen("chat").iter().map(|asked| asked["max_tokens"].as_i64().unwrap()).collect::<Vec<_>>();
    // Four fifths of 0.30 dollars, at 20 dollars for a million, are 12,000.
    assert_eq!(allowed.len(), 3);
    assert!(allowed.iter().sum::<i64>() <= 12_000, "{allowed:?}");
}

#[tokio::test]
async fn what_a_silent_answer_has_cost_is_counted_once() {
    let world = World::alone().await;
    let kai = world.customer().await;
    let chat = world.ask(&kai, "/chats", json!({ "text": "Hello", "memory": false })).await.chat();
    let day = async || world.app.db.one("SELECT sum(cost)::bigint FROM clude.free_days", &[]).await.unwrap().get::<_, i64>(0);
    let before = day().await;
    let wait = Step::Wait(Duration::from_millis(1_500));
    world.outside.say([Step::Say("Still ".into()), wait, Step::Say("here.".into()), Step::Stop("end_turn")]);
    let mut reading = world.begin(&kai, &chat, json!({ "text": "Are you there?" })).await;
    while reading.text().is_empty() {
        reading.next().await.unwrap();
    }
    world.sql(&kai, "UPDATE clude.held h SET alive_at = now() - interval '1 minute', cost = 7 WHERE h.account_id = $1").await;
    for _ in 0..2 {
        world.app.db.rows("SELECT clude.clean()", &[]).await.unwrap();
        assert_eq!(day().await, before + 7);
    }
    reading.whole().await;
    let last =
        "SELECT cost FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id WHERE account_id = $1 ORDER BY position DESC LIMIT 1";
    assert_eq!(day().await, before + world.number(&kai, last).await);
}

#[tokio::test]
async fn what_was_set_aside_comes_back_when_a_server_falls_silent() {
    let world = World::new().await;
    let kai = world.customer().await;
    let pause = || Step::Wait(Duration::from_millis(1_600));
    let (one, two, three) = (Step::Say("Still ".into()), Step::Say("here ".into()), Step::Say("and done.".into()));
    world.outside.say([one, pause(), two, pause(), three, Step::Stop("end_turn")]);
    let mut reading = world.begin(&kai, "/chats", json!({ "text": "Hello", "memory": false })).await;
    while reading.text().is_empty() {
        reading.next().await.unwrap();
    }
    let chat = reading.chat();
    let counted = "SELECT chat_cost FROM clude.usage WHERE account_id = $1";
    let set_aside = world.number(&kai, counted).await;
    // As if nothing had been heard of it for a while.
    for table in [
        "held h SET alive_at = now() - interval '1 minute' WHERE h.account_id = $1",
        "messages m SET alive_at = now() - interval '1 minute' FROM clude.chats c
                    WHERE c.id = m.chat_id AND c.account_id = $1 AND m.alive_at IS NOT NULL",
    ] {
        world.sql(&kai, &format!("UPDATE clude.{table}")).await;
    }
    world.sql(&kai, "SELECT clude.let_go($1)").await;
    assert_eq!(world.messages(&kai, &chat).await[1]["state"], "failed");
    assert!(world.number(&kai, counted).await < set_aside / 10);
    // But its server is still there.
    let reading = reading.whole().await;
    assert_eq!((reading.state(), &*reading.text()), ("done", "Still here and done."));
    let stored = &world.messages(&kai, &chat).await[1];
    assert_eq!((&stored["state"], &stored["content"]), (&json!("done"), &json!("Still here and done.")));
    let spent = "SELECT sum(cost)::bigint FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id WHERE account_id = $1";
    assert_eq!(world.number(&kai, counted).await, world.number(&kai, spent).await);
    assert_eq!(world.number(&kai, "SELECT count(*) FROM clude.held WHERE account_id = $1").await, 0);
}

#[tokio::test]
async fn an_answer_stopped_before_it_has_begun_is_not_free() {
    let world = World::new().await;
    let lou = world.customer().await;
    world.outside.say([Step::Hesitate(Duration::from_secs(8)), Step::Say("Too late".into())]);
    let mut reading = world.begin(&lou, "/chats", json!({ "text": "Hello", "memory": false })).await;
    reading.next().await.unwrap();
    let body = json!({ "answer": reading.id("answer"), "seen": 0 });
    assert_eq!(world.app(&lou, "POST", &format!("{}/stop", reading.chat()), body).await.status, 204);
    let reading = reading.whole().await;
    assert_eq!((reading.state(), &*reading.text()), ("stopped", ""));
    // Claude reads a question even when nobody waits for the answer. About 2,000 tokens here.
    let cost = world.number(&lou, "SELECT chat_cost FROM clude.usage WHERE account_id = $1").await;
    assert!((6_000..12_000).contains(&cost), "{cost}");
}

#[tokio::test]
async fn files_are_read_shown_and_deleted_with_the_chat() {
    let world = World::new().await;
    let lea = world.customer().await;
    let picture = world.upload(&lea, "Cat.png", PNG).await.ok();
    assert_eq!((&picture["name"], &picture["kind"], &picture["preview"]), (&json!("Cat.png"), &json!("image"), &json!(false)));
    assert_eq!(picture.get("provider_id"), None);
    let text = world.upload(&lea, "notes.txt", "Milk, eggs").await.ok();

    let preview = format!("/files/{}/preview", picture["id"].as_str().unwrap());
    assert_eq!(world.app(&lea, "GET", &preview, None).await.refused(404), "not_found");
    assert_eq!(world.raw(&lea, "PUT", &preview, b"<svg/>".to_vec()).await.refused(400), "invalid_request");
    assert_eq!(world.raw(&lea, "PUT", &preview, PNG.to_vec()).await.status, 204);
    let shown = world.app(&lea, "GET", &preview, None).await;
    assert_eq!((shown.header("content-type"), shown.status), ("image/png", 200));
    assert!(shown.header("cache-control").starts_with("private"));

    // In the order in which the person sees them, not in that of the uploads.
    let answer = world.ask(&lea, "/chats", json!({ "files": [text["id"], picture["id"]] })).await;
    assert_eq!(answer.one("start")["title"], "notes.txt");
    assert_eq!(answer.text(), "I have read 2 files. What would you like to know about it?");
    assert!(answer.all("learned").is_empty(), "what is in files is not learned");
    let messages = world.messages(&lea, &answer.chat()).await;
    assert_eq!((&messages[0]["files"][0]["kind"], &messages[0]["files"][1]["preview"]), (&json!("text"), &json!(true)));

    // The next question comes with the files, too. They are read from the cache.
    world.ask(&lea, &answer.chat(), json!({ "text": "And now?" })).await;
    let asked = &world.outside.seen("chat")[1]["messages"];
    assert_eq!(asked[0]["content"][1]["source"], json!({ "type": "file", "file_id": "file_1" }));
    // A file belongs to one message.
    let twice = world.app(&lea, "POST", "/chats", json!({ "text": "x", "files": [text["id"]], "model": MODEL })).await;
    assert_eq!(twice.refused(409), "files_gone");

    // One of them is lost at Anthropic. The rest can be answered all the same.
    world.outside.remove_file("file_1");
    assert_eq!(world.ask(&lea, &answer.chat(), json!({ "text": "Still there?" })).await.state(), "done");
}

#[tokio::test]
async fn files_that_cannot_be_used_are_refused() {
    let world = World::with(|config| config.largest_file = 4_000_000).await;
    let mo = world.customer().await;
    assert_eq!(world.upload(&mo, "a.zip", &b"PK\x03\x04\0\0"[..]).await.refused(415), "unsupported_file");
    assert_eq!(world.upload(&mo, "a.pdf", "%PDF-broken").await.refused(422), "unreadable_file");
    assert_eq!(world.upload(&mo, "a.txt", "x".repeat(500_000)).await.refused(422), "file_too_long");
    assert_eq!(world.upload(&mo, "a.pdf", format!("%PDF-{}", "x".repeat(600_000))).await.refused(422), "file_too_long");
    assert_eq!(world.upload(&mo, "a.txt", "x".repeat(4_100_000)).await.refused(413), "too_large");
    assert_eq!(world.number(&mo, "SELECT count(*) FROM clude.files WHERE account_id = $1").await, 0);

    // Taking one off again does not make room for another one on the same day.
    let nearly = "UPDATE clude.uploads SET files = 99 WHERE account_id = $1 AND files < 99";
    world.sql(&mo, nearly).await;
    let last = world.upload(&mo, "last.txt", "one").await.ok()["id"].as_str().unwrap().to_owned();
    world.app(&mo, "DELETE", &format!("/files/{last}"), None).await;
    let refused = world.upload(&mo, "more.txt", "two").await;
    assert_eq!((refused.refused(429), refused.header("retry-after")), ("too_many_requests".into(), "3600"));
}

#[tokio::test]
async fn chats_can_be_found_renamed_and_deleted() {
    let world = World::new().await;
    let nia = world.customer().await;
    let rice = world.ask(&nia, "/chats", json!({ "text": "Rice or noodles?" })).await;
    let trip = world.ask(&nia, "/chats", json!({ "text": "A trip to Rome" })).await;
    let titles = async |query: &str| {
        let list = world.app(&nia, "GET", &format!("/chats{query}"), None).await.ok();
        list["results"].as_array().unwrap().iter().map(|c| c["title"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    assert_eq!(titles("").await, ["About: A trip to Rome", "About: Rice or noodles?"]);
    assert_eq!(titles("?q=NOODLES").await, ["About: Rice or noodles?"]);
    assert_eq!(titles("?q=100%25").await, [""; 0]);
    let page = world.app(&nia, "GET", "/chats?limit=1", None).await.ok();
    assert_eq!(titles(&format!("?limit=1&cursor={}", page["next_cursor"].as_str().unwrap())).await, ["About: Rice or noodles?"]);

    assert_eq!(world.app(&nia, "PATCH", &rice.chat(), json!({ "title": " Dinner\nplans " })).await.status, 204);
    assert_eq!(titles("").await, ["About: A trip to Rome", "Dinner plans"]);
    assert_eq!(world.app(&nia, "DELETE", &trip.chat(), None).await.status, 204);
    assert_eq!(world.app(&nia, "GET", &trip.chat(), None).await.refused(404), "not_found");
    assert_eq!(world.app(&nia, "DELETE", "/chats", None).await.ok()["deleted"], 1);
    assert!(titles("").await.is_empty());
}

#[tokio::test]
async fn long_chats_are_shortened_for_claude_and_shown_in_pages() {
    let world = World::new().await;
    let olga = world.customer().await;
    let chat = world.ask(&olga, "/chats", json!({ "text": "The very beginning" })).await.chat();
    // 130 further messages of about 700 tokens each.
    let many = "INSERT INTO clude.messages (chat_id, position, role, content)
                SELECT c.id, n + 2, CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END, n || repeat(' word', 420)
                  FROM clude.chats c, generate_series(1, 130) n WHERE c.account_id = $1";
    world.sql(&olga, many).await;
    let page = world.app(&olga, "GET", &chat, None).await.ok();
    assert_eq!(page["messages"].as_array().unwrap().len(), 100);
    let before = world.app(&olga, "GET", &format!("{chat}?cursor={}", page["next_cursor"].as_str().unwrap()), None).await.ok();
    assert_eq!(before["messages"].as_array().unwrap().len(), 32);
    assert_eq!((&before["messages"][0]["content"], &before["next_cursor"]), (&json!("The very beginning"), &Value::Null));

    let beginning = async |text: &str| {
        world.ask(&olga, &chat, json!({ "text": text })).await;
        let asked = world.outside.seen("chat").last().unwrap()["messages"].clone();
        assert_eq!(asked[0]["role"], "user");
        assert!(asked[0]["content"][0]["text"].as_str().unwrap().contains("no longer shown"), "{}", asked[0]);
        let length = asked.to_string().len() / 3;
        assert!((20_000..45_000).contains(&length), "{length}");
        asked[0]["content"][1]["text"].as_str().unwrap()[..5].to_owned()
    };
    // It keeps beginning at the same place for a while, so that the cache is of use.
    assert_eq!(beginning("One").await, beginning("Two").await);
}

#[tokio::test]
async fn other_people_get_nowhere() {
    let world = World::new().await;
    let (pat, eve) = (world.customer().await, world.customer().await);
    let file = world.upload(&pat, "secret.txt", "secret").await.ok()["id"].clone();
    let picture = world.upload(&pat, "me.png", PNG).await.ok()["id"].as_str().unwrap().to_owned();
    world.raw(&pat, "PUT", &format!("/files/{picture}/preview"), PNG.to_vec()).await;
    let answer = world.ask(&pat, "/chats", json!({ "text": "I live in Kyiv." })).await;
    let chat = answer.chat();
    let memory = &answer.one("learned")["learned"][0]["id"];

    let nothing = [
        ("GET", chat.clone(), None),
        ("POST", chat.clone(), Some(json!({ "text": "Hi", "model": MODEL }))),
        ("PATCH", chat.clone(), Some(json!({ "title": "x" }))),
        ("DELETE", chat.clone(), None),
        ("POST", format!("{chat}/retry"), Some(json!({ "question": answer.id("question"), "model": MODEL }))),
        ("POST", format!("{chat}/undo"), Some(json!({ "answer": answer.id("answer"), "memory": memory }))),
        ("GET", format!("/files/{picture}/preview"), None),
        ("GET", "/chats/nonsense".into(), None),
    ];
    for (method, path, body) in nothing {
        assert_eq!(world.app(&eve, method, &path, body).await.refused(404), "not_found", "{method} {path}");
    }
    let stolen = world.app(&eve, "POST", "/chats", json!({ "text": "Read this", "files": [file], "model": MODEL })).await;
    assert_eq!(stolen.refused(409), "files_gone");
    world.app(&eve, "DELETE", &format!("/files/{}", file.as_str().unwrap()), None).await;
    world.app(&eve, "POST", &format!("{chat}/stop"), json!({ "answer": answer.id("answer"), "seen": 0 })).await;
    assert_eq!(world.app(&eve, "DELETE", "/chats", None).await.ok()["deleted"], 0);
    assert_eq!(world.app(&eve, "GET", "/chats?q=Kyiv", None).await.ok()["results"], json!([]));

    assert_eq!(world.messages(&pat, &chat).await.len(), 2);
    assert_eq!(world.ask(&pat, &chat, json!({ "files": [file] })).await.state(), "done");
    // Without a cookie there is not even a door.
    assert_eq!(world.call("GET", "/api/app/chats", &[], None).await.refused(401), "not_signed_in");
}

#[tokio::test]
async fn a_chat_goes_on_after_its_server_has_died() {
    let world = World::new().await;
    let quinn = world.customer().await;
    let chat = world.ask(&quinn, "/chats", json!({ "text": "Hello" })).await.chat();
    let set = |alive: &str| {
        format!(
            "UPDATE clude.messages m SET state = 'writing', alive_at = {alive} FROM clude.chats c
              WHERE c.id = m.chat_id AND c.account_id = $1 AND m.role = 'assistant'"
        )
    };
    world.sql(&quinn, &set("now() - interval '10 seconds'")).await;
    assert_eq!(world.app(&quinn, "POST", &chat, json!({ "text": "Hi", "model": MODEL })).await.refused(409), "writing");
    assert_eq!(world.messages(&quinn, &chat).await[1]["state"], "writing");
    world.sql(&quinn, &set("now() - interval '2 minutes'")).await;
    assert_eq!(world.messages(&quinn, &chat).await[1]["state"], "failed");
    assert_eq!(world.ask(&quinn, &chat, json!({ "text": "Hi" })).await.state(), "done");
}

#[tokio::test]
async fn wrong_calls_are_explained() {
    let world = World::new().await;
    let rui = world.customer().await;
    for (body, about) in [
        (json!({ "model": MODEL }), "Send a text or a file"),
        (json!({ "text": "x" }), "model is missing"),
        (json!({ "text": "  " }), "text must be a text of 1 to 32,000"),
        (json!({ "text": "x", "model": "gpt" }), "model is not one of the models"),
        (json!({ "text": "x", "files": ["1"] }), "files must be a list"),
        (json!({ "text": "x", "file": [], "model": MODEL }), "Unknown field: file"),
    ] {
        let answer = world.app(&rui, "POST", "/chats", body).await;
        assert_eq!(answer.refused(400), "invalid_request");
        assert!(answer.text.contains(about), "{}", answer.text);
    }
}

/// All in one test, because a round takes up whatever has to be done, also for other tests.
#[tokio::test]
async fn upkeep_does_what_nobody_got_to() {
    let world = World::with(|config| config.cron_secret = Some("a-long-secret".into())).await;
    let sam = world.customer().await;

    // A lesson that failed is still on the list, and learned later.
    world.outside.plan(Planned::failed(400));
    let answer = world.ask(&sam, "/chats", json!({ "text": "I live in Turin." })).await;
    assert_eq!((answer.learned(), answer.lesson()), (Vec::new(), "later"));
    assert_eq!(world.messages(&sam, &answer.chat()).await[1]["lesson"], "later");
    assert!(world.known(&sam).await.is_empty());
    let due = "UPDATE clude.jobs j SET run_at = now() FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id
                WHERE j.about = m.id::text AND c.account_id = $1";
    world.sql(&sam, due).await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.known(&sam).await, ["Lives in Turin"]);
    let stored = &world.messages(&sam, &answer.chat()).await[1];
    assert_eq!(what_was_learned(&stored["learned"]), [("ADD".into(), "Lives in Turin".into())]);
    assert_eq!(stored["lesson"], "done");

    // The same question again, before anybody got to learn from it.
    world.outside.plan(Planned::failed(400));
    let second = world.ask(&sam, &answer.chat(), json!({ "text": "I have a dog." })).await;
    let again = world.ask(&sam, &format!("{}/retry", answer.chat()), json!({ "question": second.id("question") })).await;
    assert_eq!(again.learned(), [("ADD".into(), "Has a dog".into())]);

    // Files go with their chat, also at Anthropic. So do those that could not be used, and those nobody sent.
    let file = world.upload(&sam, "a.txt", "one").await.ok()["id"].clone();
    world.ask(&sam, &answer.chat(), json!({ "files": [file] })).await;
    world.upload(&sam, "b.pdf", "%PDF-broken").await.refused(422);
    world.upload(&sam, "c.txt", "forgotten").await.ok();
    world.sql(&sam, "UPDATE clude.files SET created_at = now() - interval '2 days' WHERE account_id = $1 AND message_id IS NULL").await;
    let taken_off = world.upload(&sam, "d.txt", "two").await.ok()["id"].as_str().unwrap().to_owned();
    assert_eq!(world.app(&sam, "DELETE", &format!("/files/{taken_off}"), None).await.status, 204);
    assert_eq!(world.outside.files(), 4);
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.outside.files(), 1);
    world.app(&sam, "DELETE", &answer.chat(), None).await;

    // Hosts that stop us in between call an address instead.
    let knock = async |secret: &str| world.call("GET", "/internal/cron", &[("authorization", secret)], None).await.status;
    assert_eq!((knock("Bearer wrong").await, knock("").await), (404, 404));
    assert_eq!(knock("Bearer a-long-secret").await, 204);
    assert_eq!(world.outside.files(), 0);

    // With the account goes everything.
    world.upload(&sam, "e.txt", "three").await.ok();
    world.accounts().delete(sam.account, false).await.unwrap();
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.outside.files(), 0);
}
