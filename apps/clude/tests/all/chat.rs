//! The chat: answers with memory, learning, taking back, stopping, files and the budget.

use std::time::Duration;

use clude::{models::CHAT, upkeep};
use reqwest::Response;
use serde_json::{Value, json};
use tokio::time::sleep;

use crate::{
    stand_ins::{Planned, Step},
    world::{Customer, World},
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
}

fn what_was_learned(list: &Value) -> Vec<(String, String)> {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    list.as_array().unwrap().iter().map(|l| (text(&l["event"]), text(&l["memory"]))).collect()
}

impl World {
    async fn begin(&self, who: &Customer, path: &str, body: Value) -> Reading {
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
    assert_eq!(messages[1]["model"], CHAT[0].id);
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
async fn something_forgotten_by_mistake_comes_back() {
    let world = World::new().await;
    let eli = world.customer().await;
    world.remember(&eli, "Has a dog called Rex").await;
    let answer = world.ask(&eli, "/chats", json!({ "text": "Please forget my dog." })).await;
    assert_eq!(answer.learned(), [("DELETE".into(), String::new())]);
    assert!(world.known(&eli).await.is_empty());
    let body = json!({ "answer": answer.id("answer"), "memory": answer.one("learned")["learned"][0]["id"] });
    world.app(&eli, "POST", &format!("{}/undo", answer.chat()), body).await.ok();
    assert_eq!(world.known(&eli).await, ["Has a dog called Rex"]);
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
    assert_eq!(world.app(&gwen, "POST", &chat, json!({ "text": "Hello?" })).await.refused(409), "writing");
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
    let refused = world.app(&kim, "POST", &answer.chat(), json!({ "text": "Hi" })).await;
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
    let twice = world.app(&lea, "POST", "/chats", json!({ "text": "x", "files": [text["id"]] })).await;
    assert_eq!(twice.refused(409), "files_gone");

    // One of them is lost at Anthropic. The rest can be answered all the same.
    world.outside.remove_file("file_1");
    assert_eq!(world.ask(&lea, &answer.chat(), json!({ "text": "Still there?" })).await.state(), "done");
}

#[tokio::test]
async fn files_that_cannot_be_used_are_refused() {
    let world = World::with(|config| config.on_vercel = true).await;
    let mo = world.customer().await;
    assert_eq!(world.upload(&mo, "a.zip", &b"PK\x03\x04\0\0"[..]).await.refused(415), "unsupported_file");
    assert_eq!(world.upload(&mo, "a.pdf", "%PDF-broken").await.refused(422), "unreadable_file");
    assert_eq!(world.upload(&mo, "a.txt", "x".repeat(500_000)).await.refused(422), "file_too_long");
    assert_eq!(world.upload(&mo, "a.pdf", format!("%PDF-{}", "x".repeat(600_000))).await.refused(422), "file_too_long");
    assert_eq!(world.upload(&mo, "a.txt", "x".repeat(4_100_000)).await.refused(413), "too_large");
    assert_eq!(world.number(&mo, "SELECT count(*) FROM clude.files WHERE account_id = $1").await, 0);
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
        ("POST", chat.clone(), Some(json!({ "text": "Hi" }))),
        ("PATCH", chat.clone(), Some(json!({ "title": "x" }))),
        ("DELETE", chat.clone(), None),
        ("POST", format!("{chat}/retry"), Some(json!({ "question": answer.id("question") }))),
        ("POST", format!("{chat}/undo"), Some(json!({ "answer": answer.id("answer"), "memory": memory }))),
        ("GET", format!("/files/{picture}/preview"), None),
        ("GET", "/chats/nonsense".into(), None),
    ];
    for (method, path, body) in nothing {
        assert_eq!(world.app(&eve, method, &path, body).await.refused(404), "not_found", "{method} {path}");
    }
    let stolen = world.app(&eve, "POST", "/chats", json!({ "text": "Read this", "files": [file] })).await;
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
    assert_eq!(world.app(&quinn, "POST", &chat, json!({ "text": "Hi" })).await.refused(409), "writing");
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
        (json!({}), "Send a text or a file"),
        (json!({ "text": "  " }), "text must be a text of 1 to 32,000"),
        (json!({ "text": "x", "model": "gpt" }), "model is not one of the models"),
        (json!({ "text": "x", "files": ["1"] }), "files must be a list"),
        (json!({ "text": "x", "file": [] }), "Unknown field: file"),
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
    assert!(answer.all("learned").is_empty());
    assert!(world.known(&sam).await.is_empty());
    let due = "UPDATE clude.jobs j SET run_at = now() FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id
                WHERE j.about = m.id::text AND c.account_id = $1";
    world.sql(&sam, due).await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.known(&sam).await, ["Lives in Turin"]);
    let stored = &world.messages(&sam, &answer.chat()).await[1]["learned"];
    assert_eq!(what_was_learned(stored), [("ADD".into(), "Lives in Turin".into())]);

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
