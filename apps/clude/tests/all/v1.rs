//! The memory as developers use it.

use std::{collections::BTreeMap, time::Duration};

use jiff::Timestamp;
use serde_json::{Value, json};

use crate::{
    stand_ins::Planned,
    world::{Answer, Customer, MODEL, World},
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

/// What the adds of this account have cost so far, in millionths of a dollar.
async fn add_cost(world: &World, dev: &Customer) -> i64 {
    let sql = "SELECT add_cost FROM clude.usage WHERE account_id = $1";
    world.app.db.one(sql, clude::params![dev.account]).await.unwrap().get(0)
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
    assert_eq!(nothing, json!({ "results": [], "passages": 1 }));

    let find = async |query: &str, who: &str| {
        world.api(&dev, "POST", "/memories/search", json!({ "user_id": who, "query": query, "limit": 3 })).await.ok()
    };
    let city = find("Where does this person live?", "mia").await;
    assert_eq!(city["results"][0]["memory"], "Lives in Lisbon");
    assert_eq!(city["results"][0]["user_id"], "mia");
    assert_eq!(city["results"][0]["agent_id"], Value::Null);
    assert!(city["results"][0]["score"].as_f64().unwrap() > 0.5);
    assert_eq!(texts(&find("What should I not cook?", "mia").await)[0], "Is allergic to peanuts");
    assert_eq!(find("Where does this person live?", "ben").await, json!({ "results": [], "passages": [] }));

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
    world.set(&dev, "adds_per_month = 6, searches_per_month = 0, max_memories = 1").await;
    let left = |answer: &Answer| answer.header("clude-monthly-remaining").to_owned();

    world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.ok();
    // Here everybody knows beforehand that there is no room.
    let kept = json!({ "user_id": "mia", "infer": false, "messages": "Likes tea" });
    let full = world.api(&dev, "POST", "/memories", kept).await;
    assert_eq!((full.refused(402), left(&full)), ("storage_full".into(), "5".into()), "a refused call is given back");

    // What is there can still be corrected and forgotten, and what has no room is counted.
    let moved = world.api(&dev, "POST", "/memories", say("I moved to Porto and I like tea and I love jam")).await;
    assert_eq!((events(&moved), &moved.ok()["left_out"]), (vec!["UPDATE".into()], &json!(2)));
    let nothing = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!((nothing.refused(402), left(&nothing)), ("storage_full".into(), "3".into()), "it was read, so it counts");
    let forgotten = world.api(&dev, "POST", "/memories", say("Please forget where I live")).await;
    assert_eq!((events(&forgotten), forgotten.ok().get("left_out")), (vec!["DELETE".into()], None));
    assert_eq!(events(&world.api(&dev, "POST", "/memories", say("I like tea")).await), ["ADD"]);
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), ["Likes tea"]);

    assert_eq!(left(&world.api(&dev, "POST", "/memories", say("Thanks!")).await), "0");
    let over = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!((over.refused(402), left(&over)), ("monthly_limit_reached".into(), "0".into()));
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
async fn what_fails_on_our_side_is_our_loss() {
    let world = World::alone().await;
    let dev = world.customer().await;
    // The first answer cannot be used, and then the service is gone.
    world.outside.plan(Planned::text("Sure! Here are the facts:"));
    for _ in 0..3 {
        world.outside.plan(Planned::failed(500));
    }
    assert_eq!(world.api(&dev, "POST", "/memories", say("I live in Berlin")).await.refused(503), "unavailable");
    let used = "SELECT adds, add_cost, lost_cost FROM clude.usage WHERE account_id = $1";
    let row = world.app.db.one(used, clude::params![dev.account]).await.unwrap();
    // 20 for the answer, and 1 for the vectors of what was said.
    assert_eq!((row.get::<_, i32>(0), row.get::<_, i64>(1), row.get::<_, i64>(2)), (0, 0, 21));
    let day: i64 = world.app.db.one("SELECT sum(cost)::bigint FROM clude.free_days", &[]).await.unwrap().get(0);
    assert_eq!(day, 21);
}

#[tokio::test]
async fn what_fails_again_and_again_counts_in_the_end() {
    let world = World::new().await;
    let dev = world.customer().await;
    // One add in twenty may be lost: with four adds of 600 millionths of a dollar that are 120.
    world.set(&dev, "adds_per_month = 4").await;
    let mut costly = Planned::text("Sure! Here are the facts:");
    costly.answer["usage"]["input_tokens"] = json!(400);
    let mut left = Vec::new();
    for _ in 0..4 {
        world.outside.plan(costly.clone());
        for _ in 0..3 {
            world.outside.plan(Planned::failed(500));
        }
        let failed = world.api(&dev, "POST", "/memories", say("I live in Berlin")).await;
        assert_eq!(failed.refused(503), "unavailable");
        left.push(failed.header("clude-monthly-remaining").to_owned());
    }
    // Each of them has cost 51.
    assert_eq!(left, ["4", "4", "3", "2"]);
    // An outage costs nothing and is given back however long it takes.
    for _ in 0..3 {
        world.outside.plan(Planned::failed(500));
    }
    let nothing = world.api(&dev, "POST", "/memories", json!({ "user_id": "mia", "messages": "I live in Berlin", "passages": false }));
    assert_eq!(nothing.await.header("clude-monthly-remaining"), "2");
}

#[tokio::test]
async fn very_long_conversations_take_more_than_one() {
    let world = World::new().await;
    let dev = world.customer().await;
    let left = |answer: &Answer| answer.header("clude-monthly-remaining").to_owned();
    assert_eq!(left(&world.api(&dev, "POST", "/memories", say("I live in Berlin")).await), "1999");
    // An add pays for 600 millionths of a dollar on average. This one costs 3,000, and a few were used before.
    let mut long = Planned::changes(json!([]));
    long.answer["usage"]["input_tokens"] = json!(29_900);
    world.outside.plan(long);
    assert_eq!(left(&world.api(&dev, "POST", "/memories", say("Once upon a time")).await), "1995");
    // Short ones after it are free until that is made up for.
    assert_eq!(left(&world.api(&dev, "POST", "/memories", say("I like tea")).await), "1994");
    let usage = world.api(&dev, "GET", "/usage", None).await.ok();
    assert_eq!(usage["adds"]["used"], 6);

    // It never becomes more than all of them.
    world.set(&dev, "adds_per_month = 8").await;
    let mut long = Planned::changes(json!([]));
    long.answer["usage"]["input_tokens"] = json!(90_000);
    world.outside.plan(long);
    assert_eq!(left(&world.api(&dev, "POST", "/memories", say("Once upon a time")).await), "0");
    assert_eq!(world.api(&dev, "GET", "/usage", None).await.ok()["adds"], json!({ "used": 8, "limit": 8 }));
    assert_eq!(world.api(&dev, "POST", "/memories", say("I like tea")).await.refused(402), "monthly_limit_reached");
}

#[tokio::test]
async fn long_texts_without_a_model_count_for_more_too() {
    let world = World::new().await;
    let dev = world.customer().await;
    let cost = async || add_cost(&world, &dev).await;
    // Four texts as long as they may be are 8,000 tokens, at 0.12 dollars for a million.
    let long = |of: &str| {
        let messages: Vec<_> = (0..4).map(|n| json!({ "role": "user", "content": format!("{n}{}", of.repeat(7_999)) })).collect();
        json!({ "user_id": "mia", "messages": messages, "infer": false })
    };
    let first = world.api(&dev, "POST", "/memories", long("a")).await;
    assert_eq!((first.header("clude-monthly-remaining"), cost().await), ("1999", 960));
    let second = world.api(&dev, "POST", "/memories", long("b")).await;
    assert_eq!((second.header("clude-monthly-remaining"), cost().await), ("1997", 1_920));
    // A new text for one of them.
    let id = second.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    let changed = world.api(&dev, "PATCH", &format!("/memories/{id}"), json!({ "memory": "c".repeat(8_000) })).await;
    assert_eq!((changed.header("clude-monthly-remaining"), cost().await), ("1996", 2_160));
}

#[tokio::test]
async fn long_questions_count_as_several_searches() {
    let world = World::alone().await;
    let dev = world.customer().await;
    let ask = async |letters: usize| {
        let answer = world.api(&dev, "POST", "/memories/search", json!({ "user_id": "mia", "query": "a".repeat(letters) })).await;
        answer.ok();
        answer.header("clude-monthly-remaining").to_owned()
    };
    assert_eq!(ask(20).await, "9999");
    // 66 tokens cost just under 8 millionths of a dollar, which is what a search pays for.
    assert_eq!(ask(264).await, "9998");
    assert_eq!(ask(280).await, "9996");
    assert_eq!(ask(2_000).await, "9988");
    let day: i64 = world.app.db.one("SELECT sum(cost)::bigint FROM clude.free_days", &[]).await.unwrap().get(0);
    assert_eq!(day, 9 + 60);
    // It never becomes more than all of them.
    world.set(&dev, "searches_per_month = 15").await;
    assert_eq!(ask(2_000).await, "0");
    let refused = world.api(&dev, "POST", "/memories/search", json!({ "user_id": "mia", "query": "tea" })).await;
    assert_eq!(refused.refused(402), "monthly_limit_reached");
}

#[tokio::test]
async fn a_conversation_counts_the_same_at_any_time_of_day() {
    let world = World::new().await;
    let dev = world.customer().await;
    let cost = async || add_cost(&world, &dev).await;
    // After a quiet moment, somebody is the first for whom our rules are put into the cache.
    let mut first = Planned::changes(json!([]));
    first.answer["usage"]["cache_creation_input_tokens"] = json!(2_000);
    let mut next = Planned::changes(json!([]));
    next.answer["usage"]["cache_read_input_tokens"] = json!(2_000);
    let mut seen = vec![0];
    for (planned, instructions) in [(first.clone(), None), (next, None), (first, Some("Only what has to do with food"))] {
        world.outside.plan(planned);
        let mut add = json!({ "user_id": "mia", "messages": "I live in Berlin", "passages": false });
        if let Some(own) = instructions {
            add["instructions"] = own.into();
        }
        world.api(&dev, "POST", "/memories", add).await.ok();
        seen.push(cost().await - seen.iter().sum::<i64>());
    }
    // Their own rules are only for them, so they pay for that.
    assert_eq!(seen, [0, 40, 40, 270]);
}

#[tokio::test]
async fn free_accounts_share_what_a_day_may_cost() {
    let world = World::alone().await;
    let (free, pays) = (world.customer().await, world.customer().await);
    world.set(&pays, "plan = 'starter'").await;
    let cost = async || {
        let sql = "SELECT coalesce(sum(cost), 0)::bigint, count(*) FROM clude.free_days";
        let row = world.app.db.one(sql, &[]).await.unwrap();
        (row.get::<_, i64>(0), row.get::<_, i64>(1))
    };
    world.api(&pays, "POST", "/memories", say("I live in Berlin")).await.ok();
    world.app(&pays, "POST", "/chats", json!({ "text": "Hello", "model": MODEL })).await;
    assert_eq!(cost().await, (0, 0), "whoever pays is not counted here");
    world.api(&free, "POST", "/memories", say("I live in Berlin")).await.ok();
    assert_eq!(cost().await, (22, 1), "one more each for the vectors of the fact and of what was said");
    world.app(&free, "POST", "/chats", json!({ "text": "Hello", "model": MODEL })).await;
    let sql = "SELECT (add_cost + chat_cost)::bigint FROM clude.usage WHERE account_id = $1";
    let theirs: i64 = world.app.db.one(sql, clude::params![free.account]).await.unwrap().get(0);
    assert!(theirs > 20);
    assert_eq!(cost().await, (theirs, 1), "the chat and what is learned from it");
}

#[tokio::test]
async fn free_accounts_wait_when_the_day_is_used_up() {
    let world = World::with(|config| config.free_usd_per_day = 0.0).await;
    let (free, pays) = (world.customer().await, world.customer().await);
    world.set(&pays, "plan = 'starter'").await;
    let refused = world.api(&free, "POST", "/memories", say("I live in Berlin")).await;
    assert_eq!(refused.refused(429), "free_used_up");
    let wait: i64 = refused.header("retry-after").parse().unwrap();
    assert!((1..=86_400).contains(&wait), "{wait}");
    assert_eq!(world.app(&free, "POST", "/memories/learn", json!({ "text": "I live in Berlin" })).await.refused(429), "free_used_up");
    let chat = world.app(&free, "POST", "/chats", json!({ "text": "Hello", "model": MODEL })).await;
    assert_eq!(chat.refused(429), "free_used_up");
    assert_eq!(world.app(&free, "GET", "/chats", None).await.ok()["results"], json!([]));
    assert!(world.outside.seen("claude").is_empty() && world.outside.seen("chat").is_empty());
    assert_eq!(world.api(&free, "GET", "/usage", None).await.ok()["adds"]["used"], 0, "given back");

    // What costs next to nothing goes on, and so does everything for those who pay.
    let kept = json!({ "user_id": "mia", "messages": "Lives in Berlin", "infer": false });
    assert_eq!(events(&world.api(&free, "POST", "/memories", kept).await), ["ADD"]);
    let found = world.api(&free, "POST", "/memories/search", json!({ "user_id": "mia", "query": "Berlin" })).await;
    assert_eq!(texts(&found.ok()), ["Lives in Berlin"]);
    assert_eq!(events(&world.api(&pays, "POST", "/memories", say("I live in Berlin")).await), ["ADD"]);
    assert_eq!(world.app(&pays, "POST", "/chats", json!({ "text": "Hello", "model": MODEL })).await.status, 200);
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
    // "a", then a character no text in the database can have, then "b".
    assert_eq!(world.api(&dev, "GET", "/users?cursor=ImFcdTAwMDBiIg", None).await.refused(400), "invalid_request");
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
async fn a_single_memory_deleted_meanwhile_does_not_come_back_either() {
    let world = World::new().await;
    let dev = world.customer().await;
    let kept = json!({ "user_id": "mia", "infer": false, "messages": "Lives in Lisbon" });
    let id = world.api(&dev, "POST", "/memories", kept.clone()).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    let found = json!([
        { "action": "add", "number": null, "memory": "Lives in Lisbon", "date": null },
        { "action": "add", "number": null, "memory": "Has a dog", "date": null },
    ]);
    world.outside.plan(Planned::changes(found).after(Duration::from_millis(500)));
    let reading = world.api(&dev, "POST", "/memories", say("I live in Lisbon and I have a dog"));
    let deleting = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        world.api(&dev, "DELETE", &format!("/memories/{id}"), None).await.ok()
    };
    let (reading, _) = tokio::join!(reading, deleting);
    assert_eq!(events(&reading), ["ADD"]);
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), ["Has a dog"]);
    // Said again, it is stored again.
    assert_eq!(events(&world.api(&dev, "POST", "/memories", kept).await), ["ADD"]);
}

#[tokio::test]
async fn what_was_deleted_meanwhile_does_not_come_back_inside_another_sentence() {
    let world = World::new().await;
    let dev = world.customer().await;
    let kept = json!({ "user_id": "mia", "infer": false, "messages": "Has a dog called Rex" });
    let id = world.api(&dev, "POST", "/memories", kept).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    let found = json!([{ "action": "replace", "number": 1, "memory": "Has a dog called Rex and a cat", "date": null }]);
    world.outside.plan(Planned::changes(found).after(Duration::from_millis(500)));
    let reading = world.api(&dev, "POST", "/memories", say("I have a cat"));
    let deleting = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        world.api(&dev, "DELETE", &format!("/memories/{id}"), None).await.ok()
    };
    let (reading, _) = tokio::join!(reading, deleting);
    assert_eq!(events(&reading), [""; 0]);
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()), [""; 0]);
}

#[tokio::test]
async fn what_is_deleted_for_one_agent_is_still_learned_by_another() {
    let world = World::new().await;
    let dev = world.customer().await;
    let kept = json!({ "user_id": "mia", "agent_id": "shop", "infer": false, "messages": "Lives in Lisbon" });
    let id = world.api(&dev, "POST", "/memories", kept).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    let found = json!([{ "action": "add", "number": null, "memory": "Lives in Lisbon", "date": null }]);
    world.outside.plan(Planned::changes(found).after(Duration::from_millis(500)));
    let reading = world.api(&dev, "POST", "/memories", json!({ "user_id": "mia", "agent_id": "bank", "messages": "I live in Lisbon" }));
    let deleting = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        world.api(&dev, "DELETE", &format!("/memories/{id}"), None).await.ok()
    };
    let (reading, _) = tokio::join!(reading, deleting);
    assert_eq!(events(&reading), ["ADD"]);
}

#[tokio::test]
async fn what_was_said_later_stays_whatever_is_sent_afterwards() {
    let world = World::new().await;
    let dev = world.customer().await;
    let said = async |text: &str, at: &str| {
        let body = json!({ "user_id": "mia", "messages": text, "timestamp": at });
        events(&world.api(&dev, "POST", "/memories", body).await)
    };
    let known = async || {
        let list = world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok();
        let mut list: Vec<String> = texts(&list).into_iter().map(str::to_owned).collect();
        list.sort();
        list
    };
    assert_eq!(said("I live in Porto", "2026-03-01T10:00:00Z").await, ["ADD"]);
    // An old conversation is sent after the newer one. What it says besides is news all the same.
    assert_eq!(said("I live in Berlin and I have a dog", "2025-01-01T10:00:00Z").await, ["ADD"]);
    assert_eq!(known().await, ["Has a dog", "Lives in Porto"]);
    assert_eq!(said("Please forget where I live", "2026-02-20").await, [""; 0]);
    // Two on the same day come in the order in which they are sent.
    assert_eq!(said("I moved to Rome", "2026-03-02").await, ["UPDATE"]);
    assert_eq!(said("I moved to Bern", "2026-03-02").await, ["UPDATE"]);
    assert_eq!(said("I moved to Rome", "2026-03-01").await, [""; 0]);
    assert_eq!(known().await, ["Has a dog", "Lives in Bern"]);
    // Nobody can speak from the future, and then nobody could ever correct it.
    assert_eq!(said("I moved to Oslo", "2126-01-01").await, ["UPDATE"]);
    assert_eq!(events(&world.api(&dev, "POST", "/memories", say("I moved to Kyiv")).await), ["UPDATE"]);
    assert_eq!(known().await, ["Has a dog", "Lives in Kyiv"]);
}

#[tokio::test]
async fn every_memory_says_when_it_was_said() {
    let world = World::new().await;
    let dev = world.customer().await;
    let said = async |text: &str, at: &str, infer: bool| {
        let body = json!({ "user_id": "mia", "messages": text, "timestamp": at, "infer": infer });
        world.api(&dev, "POST", "/memories", body).await.ok()
    };
    let dates = async || {
        let list = world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok();
        let list = list["results"].as_array().unwrap().clone();
        list.iter()
            .map(|m| (m["memory"].as_str().unwrap().to_owned(), m["said_at"].as_str().unwrap().to_owned()))
            .collect::<BTreeMap<_, _>>()
    };
    said("I live in Porto", "2025-03-01T10:00:00Z", true).await;
    said("Ran a marathon", "2025-04-02T08:30:00+02:00", false).await;
    let known = dates().await;
    assert_eq!(known["Lives in Porto"], "2025-03-01T10:00:00Z");
    assert_eq!(known["Ran a marathon"], "2025-04-02T06:30:00Z");
    // What is replaced takes over the date of what replaces it.
    said("I moved to Rome", "2025-05-03T10:00:00Z", true).await;
    assert_eq!(dates().await["Lives in Rome"], "2025-05-03T10:00:00Z");
    // A search says it as well.
    let found = world.api(&dev, "POST", "/memories/search", json!({ "user_id": "mia", "query": "Where does Mia live?" })).await.ok();
    assert_eq!(found["results"][0]["said_at"], "2025-05-03T10:00:00Z", "{found}");
    // Without a date it is now.
    let before = Timestamp::now();
    world.api(&dev, "POST", "/memories", say("I have a cat")).await.ok();
    let now: Timestamp = dates().await["Has a cat"].parse().unwrap();
    assert!(before.duration_until(now).as_secs().abs() < 60, "{now}");
}

#[tokio::test]
async fn the_same_sentence_again_adds_its_labels() {
    let world = World::new().await;
    let dev = world.customer().await;
    let keep = async |metadata: Value| {
        let body = json!({ "user_id": "mia", "infer": false, "messages": "Ran a marathon", "metadata": metadata });
        world.api(&dev, "POST", "/memories", body).await.ok()["results"][0].clone()
    };
    let first = keep(json!({ "tags": ["run", "city"], "shop": 1 })).await;
    let again = keep(json!({ "tags": ["city", "2026"], "shop": 2, "from": "mail" })).await;
    assert_eq!((&again["event"], &again["id"]), (&json!("NONE"), &first["id"]));
    let memory = world.api(&dev, "GET", &format!("/memories/{}", first["id"].as_str().unwrap()), None).await.ok();
    assert_eq!(memory["metadata"], json!({ "tags": ["run", "city", "2026"], "shop": 2, "from": "mail" }));
}

#[tokio::test]
async fn says_what_is_done_when_the_rest_fails() {
    let world = World::new().await;
    let dev = world.customer().await;
    let notes: Vec<_> = (0..50).map(|i| json!({ "role": "user", "content": format!("Has a dog number {i}") })).collect();
    world.api(&dev, "POST", "/memories", json!({ "user_id": "mia", "infer": false, "messages": notes })).await.ok();
    // More is known than fits into one question, so the model is asked again whether there is more to forget.
    world.outside.plan(Planned::changes(json!([{ "action": "forget", "number": 1, "memory": "", "date": null }])));
    world.outside.plan(Planned::failed(400));
    let answer = world.api(&dev, "POST", "/memories", say("Forget it")).await;
    assert_eq!((answer.refused(422), answer.header("clude-monthly-remaining")), ("unreadable".into(), "1998"));
    let done = answer.json()["results"].clone();
    assert_eq!((done.as_array().unwrap().len(), &done[0]["event"], done[0].get("was")), (1, &json!("DELETE"), None));
    assert_eq!(world.api(&dev, "GET", "/usage", None).await.ok()["memories"]["stored"], 49);

    // When nothing was done, only the text is at fault, and nobody pays.
    world.outside.plan(Planned::failed(400));
    let answer = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!((answer.refused(422), answer.header("clude-monthly-remaining")), ("unreadable".into(), "1998"));
    assert_eq!(answer.json().get("results"), None);
}

#[tokio::test]
async fn the_line_goes_on_when_a_server_has_died_in_it() {
    let world = World::new().await;
    let dev = world.customer().await;
    let who = clude::secrets::fingerprint(&json!(["mia"]).to_string());
    let stand = async |many: i32, seconds: f64| {
        let sql = "INSERT INTO clude.queue (account_id, who, alive_until)
                   SELECT $1, $2, now() + make_interval(secs => $3) FROM generate_series(1, $4)";
        world.app.db.rows(sql, clude::params![dev.account, who, seconds, many]).await.unwrap();
    };
    stand(1, 1.0).await;
    let begun = std::time::Instant::now();
    assert_eq!(events(&world.api(&dev, "POST", "/memories", say("I live in Berlin")).await), ["ADD"]);
    assert!(begun.elapsed() > Duration::from_millis(900), "{:?}", begun.elapsed());

    stand(5, 30.0).await;
    let busy = world.api(&dev, "POST", "/memories", say("I like tea")).await;
    assert_eq!((busy.refused(429), busy.header("clude-monthly-remaining")), ("busy".into(), "1999"));
    // Others do not stand in this line.
    world.api(&dev, "POST", "/memories", json!({ "user_id": "ben", "messages": "I like tea" })).await.ok();
    let left = "SELECT count(*) FROM clude.queue WHERE account_id = $1";
    assert_eq!(world.app.db.one(left, clude::params![dev.account]).await.unwrap().get::<_, i64>(0), 5);
}

#[tokio::test]
async fn whoever_was_asleep_during_their_turn_writes_nothing() {
    let world = World::new().await;
    let dev = world.customer().await;
    let berlin = json!({ "action": "add", "number": null, "memory": "Lives in Berlin", "date": null });
    world.outside.plan(Planned::changes(json!([berlin])).after(Duration::from_millis(800)));
    let asleep = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        world.sql(&dev, "UPDATE clude.queue SET alive_until = now() - interval '1 second' WHERE account_id = $1").await;
        let place = "SELECT clude.still_in_line(number) FROM clude.queue WHERE account_id = $1";
        assert_eq!(world.app.db.one(place, clude::params![dev.account]).await.unwrap().get::<_, Option<bool>>(0), None);
        // It is somebody else's turn.
        events(&world.api(&dev, "POST", "/memories", say("I live in Porto")).await)
    };
    let (late, next) = tokio::join!(world.api(&dev, "POST", "/memories", say("I live in Berlin")), asleep);
    assert_eq!((late.refused(429), next), ("busy".into(), vec!["ADD".to_owned()]));
    let usage = world.api(&dev, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["memories"]["stored"], &usage["adds"]["used"]), (&json!(1), &json!(1)));
}

#[tokio::test]
async fn ids_may_be_long_in_any_alphabet() {
    let world = World::new().await;
    let dev = world.customer().await;
    let four = |id: String| json!({ "user_id": id, "agent_id": id, "app_id": id, "run_id": id, "infer": false, "messages": "Hi" });
    world.api(&dev, "POST", "/memories", four("記".repeat(200))).await.ok();
    let refused = world.api(&dev, "POST", "/memories", four("😀".repeat(200))).await;
    assert_eq!(refused.refused(400), "invalid_request");
    assert!(refused.text.contains("600 bytes"), "{}", refused.text);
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
