//! The memory as developers use it.

use std::time::Duration;

use serde_json::{Value, json};

use crate::{
    stand_ins::Planned,
    world::{Answer, World},
};

fn texts(answer: &Value) -> Vec<&str> {
    answer["results"].as_array().unwrap().iter().filter_map(|m| m["memory"].as_str()).collect()
}

fn events(answer: &Answer) -> Vec<String> {
    answer.ok()["results"].as_array().unwrap().iter().map(|m| m["event"].as_str().unwrap().to_owned()).collect()
}

fn say(text: &str) -> Value {
    json!({ "user_id": "mia", "messages": text })
}

#[tokio::test]
async fn learns_replaces_finds_and_forgets() {
    let world = World::new().await;
    let dev = world.customer().await;

    let first = world.api(&dev, "POST", "/memories", say("Hi! I live in Berlin and I am allergic to peanuts.")).await;
    assert_eq!(texts(&first.ok()), ["Lives in Berlin", "Is allergic to peanuts"]);
    assert_eq!(first.header("clude-monthly-limit"), "2000");
    assert_eq!(first.header("clude-monthly-remaining"), "1999");
    assert!(!first.header("clude-request-id").is_empty());

    let moved = world.api(&dev, "POST", "/memories", say("We moved to Lisbon last month.")).await.ok();
    let change = &moved["results"][0];
    assert_eq!((change["event"].as_str(), change["previous_memory"].as_str()), (Some("UPDATE"), Some("Lives in Berlin")));
    let id = change["id"].as_str().unwrap();

    let nothing = world.api(&dev, "POST", "/memories", say("Thanks, that was helpful!")).await.ok();
    assert_eq!(nothing, json!({ "results": [] }));

    let find = async |query: &str, who: &str| {
        world.api(&dev, "POST", "/memories/search", json!({ "user_id": who, "query": query, "limit": 3 })).await.ok()
    };
    let city = find("Where does this person live?", "mia").await;
    assert_eq!(city["results"][0]["memory"], "Lives in Lisbon");
    assert_eq!(city["results"][0]["user_id"], "mia");
    assert_eq!(city["results"][0]["agent_id"], Value::Null);
    assert!(city["results"][0]["score"].as_f64().unwrap() > 0.5);
    assert_eq!(texts(&find("What should I not cook?", "mia").await)[0], "Is allergic to peanuts");
    assert_eq!(find("Where does this person live?", "ben").await, json!({ "results": [] }));

    let history = world.api(&dev, "GET", &format!("/memories/{id}/history"), None).await.ok();
    let versions: Vec<_> =
        history["results"].as_array().unwrap().iter().map(|v| (&v["event"], &v["memory"], &v["previous_memory"])).collect();
    assert_eq!(
        versions,
        [
            (&json!("ADD"), &json!("Lives in Berlin"), &Value::Null),
            (&json!("UPDATE"), &json!("Lives in Lisbon"), &json!("Lives in Berlin")),
        ]
    );

    assert_eq!(events(&world.api(&dev, "POST", "/memories", say("Please forget where I live.")).await), ["DELETE"]);
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), ["Is allergic to peanuts"]);
    assert_eq!(world.api(&dev, "DELETE", "/memories?user_id=mia", None).await.ok(), json!({ "deleted": 1 }));
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), [""; 0]);

    let usage = world.api(&dev, "GET", "/usage", None).await.ok();
    assert_eq!(usage["plan"], "free");
    assert_eq!(usage["adds"], json!({ "used": 4, "limit": 2000 }));
    assert_eq!(usage["searches"], json!({ "used": 3, "limit": 10000 }));
    assert_eq!(usage["memories"], json!({ "stored": 0, "limit": 10000 }));
}

#[tokio::test]
async fn opens_only_with_a_key_that_works() {
    let world = World::new().await;
    let dev = world.customer().await;
    let with = async |header: &str| world.call("GET", "/api/v1/usage", &[("authorization", header)], None).await;
    assert_eq!(with(&format!("Bearer {}", dev.key)).await.status, 200);
    assert_eq!(with(&format!("token {}", dev.key)).await.status, 200);
    for wrong in ["", "Bearer", "Bearer x", &dev.key, &format!("Bearer {}x", dev.key), &format!("Bearer clude_sk_{}", "a".repeat(40))] {
        assert_eq!(with(wrong).await.refused(401), "invalid_key", "{wrong}");
    }
    let key = world.accounts().keys(dev.account).await.unwrap().remove(0);
    assert!(world.accounts().revoke_key(dev.account, key.id).await.unwrap());
    assert_eq!(with(&format!("Bearer {}", dev.key)).await.refused(401), "invalid_key");
}

#[tokio::test]
async fn customers_never_see_each_other() {
    let world = World::new().await;
    let (ana, ben) = (world.customer().await, world.customer().await);
    let added = world.api(&ana, "POST", "/memories", say("I live in Berlin")).await.ok();
    let id = added["results"][0]["id"].as_str().unwrap();
    let path = format!("/memories/{id}");
    for (method, path, body) in [
        ("GET", path.clone(), None),
        ("GET", format!("{path}/history"), None),
        ("PATCH", path.clone(), Some(json!({ "metadata": {} }))),
        ("PATCH", path.clone(), Some(json!({ "memory": "Mine" }))),
        ("DELETE", path.clone(), None),
    ] {
        assert_eq!(world.api(&ben, method, &path, body).await.refused(404), "not_found");
    }
    assert_eq!(world.api(&ben, "DELETE", "/memories?user_id=mia", None).await.ok()["deleted"], 0);
    assert_eq!(world.api(&ben, "GET", "/memories?user_id=mia", None).await.ok()["results"], json!([]));
    assert_eq!(world.api(&ben, "POST", "/memories/search", json!({ "user_id": "mia", "query": "home" })).await.ok()["results"], json!([]));
    assert_eq!(world.api(&ben, "GET", "/users", None).await.ok()["results"], json!([]));
    assert_eq!(world.api(&ana, "GET", &path, None).await.ok()["memory"], "Lives in Berlin");
    // Looking for something that is not there costs nothing.
    assert_eq!(world.api(&ben, "GET", "/usage", None).await.ok()["adds"]["used"], 0);
}

#[tokio::test]
async fn a_developers_calls_never_reach_the_developers_own_memory() {
    let world = World::new().await;
    let dev = world.customer().await;
    let own = "INSERT INTO clude.memories (account_id, user_id, memory) VALUES ($1, ' me', 'Likes tea') RETURNING id";
    let id: uuid::Uuid = world.app.db.one(own, clude::params![dev.account]).await.unwrap().get(0);
    for (method, body) in [("GET", None), ("DELETE", None), ("PATCH", Some(json!({ "memory": "Likes coffee" })))] {
        assert_eq!(world.api(&dev, method, &format!("/memories/{id}"), body).await.refused(404), "not_found");
    }
    assert_eq!(world.api(&dev, "GET", "/memories?user_id=%20me", None).await.refused(400), "invalid_request");
    assert_eq!(world.api(&dev, "GET", "/users", None).await.ok()["results"], json!([]));
}

#[tokio::test]
async fn changes_and_deletes_single_memories() {
    let world = World::new().await;
    let dev = world.customer().await;
    let two = json!({ "user_id": "mia", "infer": false, "metadata": { "shop": 1 }, "messages": [
        { "role": "user", "content": "Shoe size 38" }, { "role": "assistant", "content": "Noted" }] });
    let added = world.api(&dev, "POST", "/memories", two.clone()).await.ok();
    assert_eq!(texts(&added), ["Shoe size 38", "Noted"]);
    assert_eq!(events(&world.api(&dev, "POST", "/memories", two).await), ["NONE", "NONE"], "stored once");
    assert!(world.outside.seen("claude").is_empty(), "word for word needs no model");

    let path = format!("/memories/{}", added["results"][0]["id"].as_str().unwrap());
    let changed = world.api(&dev, "PATCH", &path, json!({ "memory": "Shoe size 39" })).await;
    assert_eq!(changed.header("clude-monthly-remaining"), "1997", "a new text counts as an add");
    let changed = changed.ok();
    assert_eq!((&changed["memory"], &changed["metadata"]), (&json!("Shoe size 39"), &json!({ "shop": 1 })));
    let tagged = world.api(&dev, "PATCH", &path, json!({ "metadata": { "a": [1] } })).await;
    assert_eq!(tagged.header("clude-monthly-remaining"), "");
    assert_eq!(tagged.ok()["metadata"], json!({ "a": [1] }));
    assert_eq!(world.api(&dev, "PATCH", &path, json!({ "memory": "Noted" })).await.refused(409), "duplicate");
    assert_eq!(world.api(&dev, "PATCH", &path, json!({})).await.refused(400), "invalid_request");

    let filtered = world.api(&dev, "GET", "/memories?user_id=mia&metadata=%7B%22a%22%3A%5B1%5D%7D", None).await.ok();
    assert_eq!(texts(&filtered), ["Shoe size 39"]);
    assert_eq!(world.api(&dev, "DELETE", &path, None).await.ok(), json!({ "deleted": 1 }));
    assert_eq!(world.api(&dev, "DELETE", &path, None).await.refused(404), "not_found");
    assert_eq!(world.api(&dev, "GET", "/memories/x", None).await.refused(404), "not_found");
}

#[tokio::test]
async fn pages_through_memories_and_people() {
    let world = World::new().await;
    let dev = world.customer().await;
    for person in ["a", "b", "c"] {
        let notes: Vec<_> = (0..5).map(|i| json!({ "role": "user", "content": format!("Note {i}") })).collect();
        world.api(&dev, "POST", "/memories", json!({ "user_id": person, "infer": false, "messages": notes })).await.ok();
    }
    let all = async |path: &str, field: &str| {
        let (mut found, mut next) = (Vec::new(), String::new());
        loop {
            let page = world.api(&dev, "GET", &format!("{path}{next}"), None).await.ok();
            found.extend(page["results"].as_array().unwrap().iter().map(|r| r[field].as_str().unwrap().to_owned()));
            match page["next_cursor"].as_str() {
                Some(cursor) => next = format!("&cursor={cursor}"),
                None => return found,
            }
        }
    };
    let mut notes = all("/memories?user_id=b&limit=2", "memory").await;
    notes.sort();
    assert_eq!(notes, ["Note 0", "Note 1", "Note 2", "Note 3", "Note 4"]);
    assert_eq!(all("/users?limit=1", "user_id").await, ["a", "b", "c"]);
    assert_eq!(world.api(&dev, "GET", "/users?cursor=x", None).await.refused(400), "invalid_request");
}

#[tokio::test]
async fn stops_when_the_month_or_the_storage_is_used_up() {
    let world = World::new().await;
    let dev = world.customer().await;
    world.set(&dev, "adds_per_month = 2, searches_per_month = 0, max_memories = 1").await;

    world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.ok();
    let full = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!(full.refused(402), "storage_full");
    assert_eq!(full.header("clude-monthly-remaining"), "1", "a refused call is given back");
    // Not known beforehand: one more fact than there is room for.
    world.set(&dev, "max_memories = 2").await;
    assert_eq!(world.api(&dev, "POST", "/memories", say("I like tea and I love jam")).await.refused(402), "storage_full");
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), ["Lives in Berlin"], "all or nothing");

    let over = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!(over.refused(402), "monthly_limit_reached");
    assert_eq!(over.header("clude-monthly-remaining"), "0");
    let search = world.api(&dev, "POST", "/memories/search", json!({ "user_id": "mia", "query": "tea" })).await;
    assert_eq!(search.refused(402), "monthly_limit_reached");
    assert!(search.json()["error"].as_str().unwrap().starts_with("All 0 searches of this month are used. They start again on 20"));
}

#[tokio::test]
async fn only_calls_that_worked_count() {
    let world = World::new().await;
    let dev = world.customer().await;
    let used = async || world.api(&dev, "GET", "/usage", None).await.ok()["adds"]["used"].as_i64().unwrap();

    for _ in 0..3 {
        world.outside.plan(Planned::failed(500));
    }
    let failed = world.api(&dev, "POST", "/memories", say("I live in Berlin")).await;
    assert_eq!(failed.refused(503), "unavailable");
    assert_eq!(failed.header("retry-after"), "5");
    assert_eq!(used().await, 0);

    // The model has done its work here, so we have paid for it.
    world.outside.plan(Planned::stopped("refusal"));
    assert_eq!(world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.refused(422), "declined");
    world.outside.plan(Planned::stopped("max_tokens"));
    assert_eq!(world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.refused(422), "too_long");
    assert_eq!(used().await, 2);

    // An answer in the wrong form is asked for once more.
    world.outside.plan(Planned::text("Sure! Here are the facts:"));
    assert_eq!(events(&world.api(&dev, "POST", "/memories", say("I live in Berlin")).await), ["ADD"]);
    let counted = "SELECT input_tokens, output_tokens FROM clude.usage WHERE account_id = $1";
    let row = world.app.db.one(counted, clude::params![dev.account]).await.unwrap();
    assert_eq!((row.get::<_, i64>(0), row.get::<_, i64>(1)), (400, 80), "two refusals and two answers");
}

#[tokio::test]
async fn refuses_what_it_does_not_understand() {
    let world = World::new().await;
    let dev = world.customer().await;
    let answer = world.api(&dev, "POST", "/memories/search", json!({ "userid": "mia", "query": "tea" })).await;
    assert_eq!(answer.refused(400), "invalid_request");
    assert_eq!(answer.json()["error"], "Unknown field: userid");
    let key = format!("Bearer {}", dev.key);
    let send = async |body: String| {
        world.http.post(format!("{}/api/v1/memories", world.site)).header("authorization", &key).body(body).send().await.unwrap()
    };
    assert_eq!(send("{".into()).await.text().await.unwrap(), r#"{"error":"The body is not valid JSON","code":"invalid_request"}"#);
    let large = send(format!("{{\"messages\":\"{}\"}}", "x".repeat(1_100_000))).await;
    assert_eq!(large.status(), 413);
    for (method, path) in [("GET", "/nothing"), ("PUT", "/memories"), ("GET", "/memories/search")] {
        assert_eq!(world.api(&dev, method, path, None).await.refused(404), "not_found", "{method} {path}");
    }
}

#[tokio::test]
async fn one_persons_conversations_are_read_in_order_even_by_two_servers() {
    let (one, two) = (World::new().await, World::new().await);
    let dev = one.customer().await;
    // The first answer takes long. The second must wait for it and see what it stored.
    one.outside.plan(
        Planned::changes(json!([{ "action": "add", "number": null, "memory": "Lives in Lisbon", "date": null }]))
            .after(Duration::from_millis(700)),
    );
    let first = one.api(&dev, "POST", "/memories", say("I moved to Lisbon"));
    let second = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        two.api(&dev, "POST", "/memories", say("Sorry, I moved to Porto")).await
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!(events(&first), ["ADD"]);
    assert_eq!(events(&second), ["UPDATE"]);
    assert_eq!(texts(&one.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), ["Lives in Porto"]);
}

#[tokio::test]
async fn what_was_deleted_meanwhile_does_not_come_back() {
    let world = World::new().await;
    let dev = world.customer().await;
    world.outside.plan(
        Planned::changes(json!([{ "action": "add", "number": null, "memory": "Lives in Lisbon", "date": null }]))
            .after(Duration::from_millis(500)),
    );
    let reading = world.api(&dev, "POST", "/memories", say("I live in Lisbon"));
    let wiping = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        world.api(&dev, "DELETE", "/memories?user_id=mia", None).await
    };
    let (reading, wiping) = tokio::join!(reading, wiping);
    assert_eq!(events(&reading), [""; 0]);
    assert_eq!(wiping.ok()["deleted"], 0);
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), [""; 0]);
}

#[tokio::test]
async fn forgets_a_whole_topic_among_many_facts() {
    let world = World::new().await;
    let dev = world.customer().await;
    let store = async |texts: Vec<String>| {
        let messages: Vec<_> = texts.iter().map(|t| json!({ "role": "user", "content": t })).collect();
        world.api(&dev, "POST", "/memories", json!({ "user_id": "mia", "infer": false, "messages": messages })).await.ok()
    };
    store((0..90).map(|i| format!("Has a dog number {i}")).collect()).await;
    store((0..60).map(|i| format!("Knows the word thing{i}")).collect()).await;
    let forgotten = world.api(&dev, "POST", "/memories", say("Please forget my dogs")).await;
    assert_eq!(events(&forgotten).len(), 90);
    let left = world.api(&dev, "GET", "/usage", None).await.ok();
    assert_eq!(left["memories"]["stored"], 60);
    assert!(world.outside.seen("claude").len() >= 3, "only 40 facts are shown at a time");
}

#[tokio::test]
async fn works_with_words_only_when_there_are_no_vectors() {
    let world = World::with(|c| c.embedding = None).await;
    let dev = world.customer().await;
    let notes = ["Order A-1042 was late", "Likes tea", "Order B-77 was fine"].map(|t| json!({ "role": "user", "content": t }));
    world.api(&dev, "POST", "/memories", json!({ "agent_id": "shop", "infer": false, "messages": notes })).await.ok();
    let found = world.api(&dev, "POST", "/memories/search", json!({ "agent_id": "shop", "query": "What about order A-1042?" })).await.ok();
    assert_eq!(texts(&found), ["Order A-1042 was late", "Order B-77 was fine"]);
}

#[tokio::test]
async fn says_so_when_learning_is_not_set_up() {
    let world = World::with(|c| c.anthropic_key = None).await;
    let dev = world.customer().await;
    assert_eq!(world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.refused(503), "unavailable");
    assert_eq!(world.api(&dev, "GET", "/usage", None).await.ok()["adds"]["used"], 0);
}
