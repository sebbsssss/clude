//! What is kept of conversations word for word, next to the memories.

use std::time::Duration;

use serde_json::{Value, json};

use crate::{
    stand_ins::Planned,
    world::{Customer, World},
};

/// A question and the answer to it.
fn talk(question: &str, answer: &str) -> Value {
    json!([{ "role": "user", "content": question }, { "role": "assistant", "content": answer }])
}

async fn add(world: &World, dev: &Customer, messages: Value) -> Value {
    world.api(dev, "POST", "/memories", json!({ "user_id": "mia", "messages": messages })).await.ok()
}

fn texts(answer: &Value, list: &str) -> Vec<String> {
    answer[list].as_array().unwrap().iter().map(|p| p["text"].as_str().or(p["memory"].as_str()).unwrap().to_owned()).collect()
}

/// All that is kept of Mia, what was said last first.
async fn kept(world: &World, dev: &Customer) -> Vec<String> {
    texts(&world.api(dev, "GET", "/passages?user_id=mia", None).await.ok(), "results")
}

async fn stored(world: &World, dev: &Customer) -> Value {
    world.api(dev, "GET", "/usage", None).await.ok()["passages"]["stored"].clone()
}

#[tokio::test]
async fn finds_what_was_said_next_to_what_was_learned() {
    let world = World::new().await;
    let dev = world.customer().await;
    let first = json!({ "user_id": "mia", "agent_id": "guide", "timestamp": "2026-05-08T10:00:00Z", "metadata": { "trip": 7 },
        "messages": talk("Which dish should I order? I live in Lisbon.", "Try the bacalhau at Tasca Verde.") });
    let added = world.api(&dev, "POST", "/memories", first).await.ok();
    assert_eq!((texts(&added, "results"), &added["passages"]), (vec!["Lives in Lisbon".to_owned()], &json!(1)));
    add(&world, &dev, talk("How do I whistle?", "Purse your lips and blow.")).await;

    let search = async |body: Value| world.api(&dev, "POST", "/memories/search", body).await.ok();
    let found = search(json!({ "user_id": "mia", "query": "Where was the dish I should order?" })).await;
    let best = &found["passages"][0];
    assert_eq!(best["text"], "user: Which dish should I order? I live in Lisbon.\nassistant: Try the bacalhau at Tasca Verde.");
    assert_eq!((&best["said_at"], &best["user_id"], &best["agent_id"]), (&json!("2026-05-08T10:00:00Z"), &json!("mia"), &json!("guide")));
    assert_eq!((&best["app_id"], &best["metadata"]), (&Value::Null, &json!({ "trip": 7 })));
    assert!(best["score"].as_f64().unwrap() > 0.4, "{best}");
    assert_eq!(best.get("message"), None);
    assert_eq!(found["results"][0]["memory"], "Lives in Lisbon");

    // As many as somebody wants, and only what somebody wants.
    let one = search(json!({ "user_id": "mia", "query": "whistle dish", "passages": 1 })).await;
    assert_eq!(one["passages"].as_array().unwrap().len(), 1);
    assert_eq!(search(json!({ "user_id": "mia", "query": "whistle", "passages": 0 })).await["passages"], json!([]));
    assert_eq!(search(json!({ "user_id": "mia", "query": "whistle", "agent_id": "guide", "min_score": 0.3 })).await["passages"], json!([]));
    assert_eq!(search(json!({ "user_id": "mia", "query": "dish", "metadata": { "trip": 8 } })).await["passages"], json!([]));
    assert_eq!(search(json!({ "user_id": "ben", "query": "dish" })).await["passages"], json!([]));
    let wrong = json!({ "user_id": "mia", "query": "dish", "passages": 21 });
    let wrong = world.api(&dev, "POST", "/memories/search", wrong).await.json();
    assert_eq!(wrong["error"], "passages must be a whole number from 0 to 20");

    // The long texts are read by the cheap model, the short ones by the good one.
    let models = |starts_with: &str| -> Vec<String> {
        let calls = world.outside.seen("vectors");
        let some = calls.iter().filter(|c| c["input"][0].as_str().unwrap().starts_with(starts_with));
        some.map(|c| format!("{} {}", c["model"].as_str().unwrap(), c["input_type"].as_str().unwrap())).collect()
    };
    assert_eq!(models("user: Which"), ["voyage-4-lite document"]);
    assert_eq!(models("Lives in Lisbon"), ["voyage-4-large document"]);
    assert_eq!(models("Where was the dish"), ["voyage-4-large query"]);
}

#[tokio::test]
async fn a_conversation_that_grows_is_kept_once() {
    let world = World::new().await;
    let dev = world.customer().await;
    let mut messages = talk("I love chess", "Me too!");
    add(&world, &dev, json!([messages[0]])).await;
    assert_eq!(kept(&world, &dev).await, ["user: I love chess"]);
    for _ in 0..2 {
        assert_eq!(add(&world, &dev, messages.clone()).await["passages"], 1);
        assert_eq!(kept(&world, &dev).await, ["user: I love chess\nassistant: Me too!"]);
    }
    messages.as_array_mut().unwrap().push(json!({ "role": "user", "content": "Shall we play?" }));
    add(&world, &dev, messages).await;
    assert_eq!(kept(&world, &dev).await, ["user: Shall we play?", "user: I love chess\nassistant: Me too!"]);
    assert_eq!(stored(&world, &dev).await, 2);

    // Said again a year later, it is still from the first time.
    let when = async || world.api(&dev, "GET", "/passages?user_id=mia&limit=100", None).await.ok()["results"][1]["said_at"].clone();
    let before = when().await;
    let again = json!({ "user_id": "mia", "timestamp": "2027-05-08T10:00:00Z", "messages": talk("I love chess", "Me too!") });
    world.api(&dev, "POST", "/memories", again).await;
    assert_eq!(when().await, before);
}

#[tokio::test]
async fn is_kept_only_where_it_is_wanted() {
    let world = World::new().await;
    let dev = world.customer().await;
    let without = json!({ "user_id": "mia", "messages": "I live in Lisbon", "passages": false });
    let added = world.api(&dev, "POST", "/memories", without).await.ok();
    assert_eq!((texts(&added, "results"), added.get("passages")), (vec!["Lives in Lisbon".to_owned()], None));
    let word_for_word = json!({ "user_id": "mia", "messages": "Shoe size 38", "infer": false });
    assert_eq!(world.api(&dev, "POST", "/memories", word_for_word).await.ok().get("passages"), None);
    let both = json!({ "user_id": "mia", "messages": "Shoe size 38", "infer": false, "passages": true });
    assert_eq!(world.api(&dev, "POST", "/memories", both).await.refused(400), "invalid_request");
    assert_eq!(kept(&world, &dev).await, [""; 0]);
    assert!(world.outside.seen("vectors").iter().all(|c| c["model"] == "voyage-4-large"), "nothing was made for nothing");

    // Not of what the account holder pastes into the app either.
    let pasted = json!({ "text": "I am allergic to peanuts." });
    assert_eq!(texts(&world.app(&dev, "POST", "/memories/learn", pasted).await.ok(), "results"), ["Is allergic to peanuts"]);
    assert_eq!(stored(&world, &dev).await, 0);
}

#[tokio::test]
async fn passwords_are_not_kept() {
    let world = World::new().await;
    let dev = world.customer().await;
    let messages = json!([
        { "role": "user", "content": "I love chess" }, { "role": "assistant", "content": "Me too!" },
        { "role": "user", "content": "By the way, my password is hunter2" }, { "role": "assistant", "content": "I will not keep that." }]);
    assert_eq!(add(&world, &dev, messages).await["passages"], 2);
    assert_eq!(kept(&world, &dev).await.concat().matches("hunter2").count(), 0);
    let all = kept(&world, &dev).await;
    assert!(
        all.contains(&"user: I love chess\nassistant: Me too!".to_owned()) && all.contains(&"assistant: I will not keep that.".to_owned())
    );
}

#[tokio::test]
async fn a_wish_to_forget_reaches_what_was_said() {
    let world = World::new().await;
    let dev = world.customer().await;
    add(&world, &dev, talk("I live in Lisbon", "A lovely city!")).await;
    add(&world, &dev, talk("What is a good dinner?", "Soup.")).await;
    add(&world, &dev, talk("Tell me about Porto", "It lies on the Douro.")).await;
    assert_eq!(stored(&world, &dev).await, 3);

    // The memory, the conversation it is from, and another one about the same. Not the wish itself.
    let forgot = add(&world, &dev, talk("Please forget where I live", "Done.")).await;
    assert_eq!((&forgot["results"][0]["event"], &forgot["passages"]), (&json!("DELETE"), &json!(0)));
    assert_eq!(kept(&world, &dev).await, ["user: What is a good dinner?\nassistant: Soup."]);

    // Also where no memory says anything about it.
    let forgot = add(&world, &dev, talk("Forget dinner", "Done.")).await;
    assert_eq!((&forgot["results"], &forgot["passages"]), (&json!([]), &json!(0)));
    assert_eq!(kept(&world, &dev).await, [""; 0]);

    for n in 0..3 {
        add(&world, &dev, talk(&format!("I have {n} birds"), "Nice.")).await;
    }
    add(&world, &dev, json!("Forget everything")).await;
    assert_eq!((kept(&world, &dev).await.len(), stored(&world, &dev).await), (0, json!(0)));
    assert_eq!(world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok()["results"], json!([]));

    // Somebody else with the same words is not concerned.
    let ben = json!({ "user_id": "ben", "messages": talk("I live in Lisbon", "A lovely city!") });
    world.api(&dev, "POST", "/memories", ben).await.ok();
    add(&world, &dev, json!("Forget where I live")).await;
    assert_eq!(stored(&world, &dev).await, 1);
}

#[tokio::test]
async fn what_is_deleted_goes_with_what_was_said_about_it() {
    let world = World::new().await;
    let dev = world.customer().await;
    let added = add(&world, &dev, talk("I am allergic to peanuts and I like tea", "Noted.")).await;
    add(&world, &dev, talk("How do I whistle?", "Purse your lips and blow.")).await;
    add(&world, &dev, talk("Is peanut butter dangerous for me?", "Yes, with your allergy it is.")).await;
    let path = format!("/memories/{}", added["results"][0]["id"].as_str().unwrap());
    assert_eq!(world.api(&dev, "DELETE", &path, None).await.status, 200);
    assert_eq!(kept(&world, &dev).await, ["user: How do I whistle?\nassistant: Purse your lips and blow."]);
    let left = world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok();
    assert_eq!(texts(&left, "results"), ["Likes tea"], "learned from the same conversation, but another thing");

    // One by one, and all of a person.
    let one = world.api(&dev, "GET", "/passages?user_id=mia", None).await.ok()["results"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(world.api(&dev, "DELETE", &format!("/passages/{one}"), None).await.ok(), json!({ "deleted": 1 }));
    assert_eq!(world.api(&dev, "DELETE", &format!("/passages/{one}"), None).await.refused(404), "not_found");
    assert_eq!(world.api(&dev, "DELETE", "/passages/x", None).await.refused(404), "not_found");
    for n in 0..3 {
        add(&world, &dev, talk(&format!("What is {n} plus one?"), "Easy.")).await;
    }
    assert_eq!(world.api(&dev, "DELETE", "/passages?agent_id=x", None).await.ok(), json!({ "deleted": 0 }));
    assert_eq!(world.api(&dev, "DELETE", "/passages", None).await.refused(400), "invalid_request");
    assert_eq!(world.api(&dev, "DELETE", "/passages?user_id=mia", None).await.ok(), json!({ "deleted": 3 }));
    assert_eq!(texts(&world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok(), "results"), ["Likes tea"]);

    add(&world, &dev, talk("What is one plus one?", "Two.")).await;
    assert_eq!(world.api(&dev, "DELETE", "/memories?user_id=mia", None).await.ok(), json!({ "deleted": 1 }));
    assert_eq!((kept(&world, &dev).await.len(), stored(&world, &dev).await), (0, json!(0)));
}

#[tokio::test]
async fn what_is_deleted_meanwhile_is_not_kept_afterwards() {
    let world = World::new().await;
    let dev = world.customer().await;
    for path in ["/memories?user_id=mia", "/passages?user_id=mia"] {
        world.outside.plan(Planned::changes(json!([])).after(Duration::from_millis(700)));
        let slow = json!({ "user_id": "mia", "messages": "What is one plus one?" });
        let (added, _) = tokio::join!(world.api(&dev, "POST", "/memories", slow), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            world.api(&dev, "DELETE", path, None).await.ok()
        });
        assert_eq!(added.ok()["passages"], 0, "{path}");
        assert_eq!(kept(&world, &dev).await, [""; 0]);
    }
}

#[tokio::test]
async fn passages_come_in_pages_and_belong_to_one_customer() {
    let world = World::new().await;
    let (ana, ben) = (world.customer().await, world.customer().await);
    for hour in 0..5 {
        let add = json!({ "user_id": "mia", "run_id": hour % 2, "timestamp": format!("2026-05-08T0{hour}:00:00Z"), "messages": format!("Hour {hour}") });
        world.api(&ana, "POST", "/memories", add).await.ok();
    }
    let mut seen = Vec::new();
    let mut next = String::new();
    loop {
        let page = world.api(&ana, "GET", &format!("/passages?user_id=mia&limit=2{next}"), None).await.ok();
        seen.extend(texts(&page, "results"));
        let Some(cursor) = page["next_cursor"].as_str() else { break };
        next = format!("&cursor={cursor}");
    }
    assert_eq!(seen, ["user: Hour 4", "user: Hour 3", "user: Hour 2", "user: Hour 1", "user: Hour 0"]);
    let odd = world.api(&ana, "GET", "/passages?user_id=mia&run_id=1", None).await.ok();
    assert_eq!(texts(&odd, "results"), ["user: Hour 3", "user: Hour 1"]);

    let people = world.api(&ana, "GET", "/users", None).await.ok();
    assert_eq!(
        (&people["results"][0]["user_id"], &people["results"][0]["memories"], &people["results"][0]["passages"]),
        (&json!("mia"), &json!(0), &json!(5))
    );
    let id = odd["results"][0]["id"].as_str().unwrap();
    assert_eq!(world.api(&ben, "DELETE", &format!("/passages/{id}"), None).await.refused(404), "not_found");
    assert_eq!(world.api(&ben, "DELETE", "/passages?user_id=mia", None).await.ok(), json!({ "deleted": 0 }));
    assert_eq!(world.api(&ben, "GET", "/passages?user_id=mia", None).await.ok()["results"], json!([]));
    assert_eq!(world.api(&ben, "GET", "/users", None).await.ok()["results"], json!([]));
    assert_eq!(stored(&world, &ana).await, 5);
}

#[tokio::test]
async fn the_oldest_make_room() {
    let world = World::new().await;
    let dev = world.customer().await;
    world.set(&dev, "max_memories = 3").await;
    for hour in [3, 1, 4, 2, 5] {
        let add = json!({ "user_id": "mia", "timestamp": format!("2026-05-08T0{hour}:00:00Z"), "messages": format!("Hour {hour}") });
        assert_eq!(world.api(&dev, "POST", "/memories", add).await.status, 200);
    }
    assert_eq!(kept(&world, &dev).await, ["user: Hour 5", "user: Hour 4", "user: Hour 3"]);
    assert_eq!(world.api(&dev, "GET", "/usage", None).await.ok()["passages"], json!({ "stored": 3, "limit": 3 }));
}
