//! Other AI apps: how they get in (OAuth), and what they can do with the memory (MCP).

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::world::{Answer, Customer, World};

const BACK: &str = "https://assistant.example/callback?from=clude";
const VERIFIER: &str = "a-secret-only-the-app-knows-0123456789-abcdefgh";

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier))
}

fn form(pairs: &[(&str, &str)]) -> String {
    let mut url = Url::parse("http://x").unwrap();
    url.query_pairs_mut().extend_pairs(pairs);
    url.query().unwrap().to_owned()
}

fn value(address: &str, name: &str) -> Option<String> {
    Url::parse(address).unwrap().query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

struct App {
    id: String,
}

async fn register(world: &World) -> App {
    let body = json!({ "client_name": "Assistant", "redirect_uris": [BACK], "token_endpoint_auth_method": "none", "client_uri": "x" });
    let answer = world.call("POST", "/oauth/register", &[], Some(&body)).await;
    assert_eq!(answer.status, 201, "{}", answer.text);
    App { id: answer.json()["client_id"].as_str().unwrap().to_owned() }
}

impl App {
    fn asks(&self, world: &World, scope: &str) -> String {
        let resource = format!("{}/mcp", world.site);
        let challenge = challenge(VERIFIER);
        form(&[
            ("response_type", "code"),
            ("client_id", &self.id),
            ("redirect_uri", BACK),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", "s 1&2"),
            ("scope", scope),
            ("resource", &resource),
        ])
    }

    /// The person says yes. Returns the code.
    async fn allowed_by(&self, world: &World, who: &Customer, scope: &str) -> String {
        let answer = world.app(who, "POST", &format!("/consent?{}", self.asks(world, scope)), json!({ "allow": true })).await.ok();
        let address = answer["redirect_to"].as_str().unwrap();
        assert!(address.starts_with(&format!("{BACK}&code=")), "{address}");
        assert_eq!(value(address, "state").as_deref(), Some("s 1&2"));
        assert_eq!(value(address, "iss").as_deref(), Some(world.site.as_str()));
        value(address, "code").unwrap()
    }

    async fn redeem(&self, world: &World, code: &str, verifier: &str) -> Answer {
        let fields = [
            ("grant_type", "authorization_code"),
            ("client_id", &self.id),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", BACK),
        ];
        world.form("/oauth/token", &fields).await
    }

    async fn renew(&self, world: &World, token: &str) -> Answer {
        world.form("/oauth/token", &[("grant_type", "refresh_token"), ("client_id", &self.id), ("refresh_token", token)]).await
    }

    async fn connect(&self, world: &World, who: &Customer, scope: &str) -> Value {
        let code = self.allowed_by(world, who, scope).await;
        self.redeem(world, &code, VERIFIER).await.ok()
    }
}

fn text<'a>(tokens: &'a Value, name: &str) -> &'a str {
    tokens[name].as_str().unwrap()
}

/// A request as the apps of today send it.
async fn ask(world: &World, token: &str, method: &str, params: Value) -> Answer {
    let body = json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": params });
    let bearer = format!("Bearer {token}");
    let headers = [("authorization", &*bearer), ("content-type", "application/json"), ("mcp-protocol-version", "2025-11-25")];
    world.call("POST", "/mcp", &headers, Some(&body)).await
}

/// A tool's answer, and whether it went well.
async fn tool(world: &World, token: &str, name: &str, arguments: Value) -> (Value, bool) {
    let answer = ask(world, token, "tools/call", json!({ "name": name, "arguments": arguments })).await.ok();
    let text = answer["result"]["content"][0]["text"].as_str().unwrap_or_else(|| panic!("{answer}"));
    let failed = answer["result"]["isError"] == true;
    (if failed { json!(text) } else { serde_json::from_str(text).unwrap() }, !failed)
}

// ── Getting in ───────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_app_is_led_to_the_person_and_gets_tokens() {
    let world = World::new().await;
    let ana = world.customer().await;

    // It finds its way alone, from the first refusal on.
    let refused = world.call("GET", "/mcp", &[], None).await;
    assert_eq!(refused.status, 401);
    let hint = refused.header("www-authenticate");
    let place = hint.split("resource_metadata=\"").nth(1).unwrap().trim_end_matches('"').strip_prefix(&world.site).unwrap().to_owned();
    let about = world.call("GET", &place, &[], None).await.ok();
    assert_eq!(about["resource"], format!("{}/mcp", world.site));
    assert_eq!(about["authorization_servers"], json!([world.site]));
    let server = world.call("GET", "/.well-known/oauth-authorization-server", &[], None).await;
    assert_eq!(server.header("access-control-allow-origin"), "*");
    assert_eq!(server.ok()["issuer"], world.site);

    let app = register(&world).await;
    let asks = app.asks(&world, "memory:read memory:write");
    let to_the_person = world.call("GET", &format!("/oauth/authorize?{asks}"), &[], None).await;
    assert_eq!(to_the_person.status, 302);
    assert_eq!(to_the_person.header("location"), format!("{}/app/allow?{asks}", world.site));
    let question = world.app(&ana, "GET", &format!("/consent?{asks}"), None).await.ok();
    let expected = json!({ "name": "Assistant", "leads_to": "assistant.example", "on_this_device": false, "may_write": true });
    assert_eq!(question, expected);

    let tokens = app.connect(&world, &ana, "memory:read memory:write").await;
    assert_eq!((&tokens["token_type"], &tokens["expires_in"]), (&json!("Bearer"), &json!(3600)));
    assert_eq!(tokens["scope"], "memory:read memory:write");
    ask(&world, text(&tokens, "access_token"), "ping", json!({})).await.ok();

    let list = world.app(&ana, "GET", "/connections", None).await.ok();
    assert_eq!(list["results"][0]["name"], "Assistant");
    // Cut off by the person, and nobody else.
    let id = list["results"][0]["id"].as_str().unwrap();
    let ben = world.customer().await;
    assert_eq!(world.app(&ben, "DELETE", &format!("/connections/{id}"), None).await.refused(404), "not_found");
    assert_eq!(world.app(&ana, "DELETE", &format!("/connections/{id}"), None).await.status, 204);
    assert_eq!(ask(&world, text(&tokens, "access_token"), "ping", json!({})).await.status, 401);
    assert_eq!(app.renew(&world, text(&tokens, "refresh_token")).await.json()["error"], "invalid_grant");
}

#[tokio::test]
async fn a_person_can_say_no() {
    let world = World::new().await;
    let ana = world.customer().await;
    let app = register(&world).await;
    let asks = app.asks(&world, "");
    let answer = world.app(&ana, "POST", &format!("/consent?{asks}"), json!({ "allow": false })).await.ok();
    let address = answer["redirect_to"].as_str().unwrap();
    assert_eq!(value(address, "error").as_deref(), Some("access_denied"));
    assert_eq!(value(address, "code"), None);
    // Another site cannot say yes in their name, and without signing in nobody can.
    let path = format!("/api/app/consent?{asks}");
    let cookie = world.cookie(&ana);
    let evil = world.call("POST", &path, &[("cookie", &cookie), ("origin", "https://evil.example")], Some(&json!({ "allow": true }))).await;
    assert_eq!(evil.refused(403), "wrong_origin");
    let nobody = world.call("POST", &path, &[("origin", &world.site)], Some(&json!({ "allow": true }))).await;
    assert_eq!(nobody.refused(401), "not_signed_in");
    assert_eq!(world.app(&ana, "GET", "/connections", None).await.ok()["results"], json!([]));
}

#[tokio::test]
async fn nobody_is_sent_to_an_address_that_is_not_the_apps() {
    let world = World::new().await;
    let ana = world.customer().await;
    let app = register(&world).await;
    let asks = app.asks(&world, "");
    let evil = asks.replace("assistant.example", "evil.example");
    for asks in [&evil, &asks.replace(&app.id, "app_unknown"), ""] {
        let answer = world.call("GET", &format!("/oauth/authorize?{asks}"), &[], None).await;
        assert_eq!((answer.status, answer.header("location")), (400, ""));
        assert_eq!(world.app(&ana, "POST", &format!("/consent?{asks}"), json!({ "allow": true })).await.refused(400), "invalid_request");
    }
    // Other mistakes are told to the app. But everybody can make an app known, so nobody is sent there before
    // they have seen where that is.
    let resource = asks.replace("%2Fmcp", "%2Felsewhere");
    for (asks, error) in [
        (asks.replace("S256", "plain"), "invalid_request"),
        (asks.replace("code_challenge=", "code_challenge=x"), "invalid_request"),
        (asks.replace("response_type=code", "response_type=token"), "unsupported_response_type"),
        (resource, "invalid_target"),
    ] {
        let answer = world.call("GET", &format!("/oauth/authorize?{asks}"), &[], None).await;
        assert_eq!(answer.header("location"), format!("{}/app/allow?{asks}", world.site), "{}", answer.text);
        for (method, body) in [("GET", None), ("POST", Some(json!({ "allow": true })))] {
            let told = world.app(&ana, method, &format!("/consent?{asks}"), body).await.ok();
            assert!(!told["problem"].as_str().unwrap().is_empty());
            assert_eq!(told["leads_to"], "assistant.example");
            let address = told["redirect_to"].as_str().unwrap();
            assert!(address.starts_with(BACK), "{address}");
            assert_eq!((value(address, "error").as_deref(), value(address, "code")), (Some(error), None));
        }
    }
    for uris in [json!(["http://assistant.example/cb"]), json!(["javascript:alert(1)"]), json!([]), json!(null)] {
        let answer = world.call("POST", "/oauth/register", &[], Some(&json!({ "redirect_uris": uris }))).await;
        assert_eq!(answer.status, 400, "{uris}");
    }
}

#[tokio::test]
async fn a_code_works_once_and_only_for_the_app_that_asked() {
    let world = World::new().await;
    let ana = world.customer().await;
    let app = register(&world).await;
    let code = app.allowed_by(&world, &ana, "").await;
    let refused = |answer: Answer| (answer.status, answer.json()["error"].as_str().unwrap_or_default().to_owned());

    assert_eq!(refused(app.redeem(&world, &code, "a guess").await), (400, "invalid_grant".into()));
    let other = register(&world).await;
    assert_eq!(refused(other.redeem(&world, &code, VERIFIER).await), (400, "invalid_grant".into()));
    let unwritable = App { id: "mcp_\u{0}".into() };
    assert_eq!(unwritable.redeem(&world, &code, VERIFIER).await.status, 400);
    let stranger = App { id: "mcp_from_before".into() };
    assert_eq!(refused(stranger.redeem(&world, &code, VERIFIER).await), (401, "invalid_client".into()));

    let tokens = app.redeem(&world, &code, VERIFIER).await.ok();
    ask(&world, text(&tokens, "access_token"), "ping", json!({})).await.ok();
    // Shown a second time: somebody has a copy. What the first use gave stops working, too.
    assert_eq!(refused(app.redeem(&world, &code, VERIFIER).await), (400, "invalid_grant".into()));
    assert_eq!(ask(&world, text(&tokens, "access_token"), "ping", json!({})).await.status, 401);
}

#[tokio::test]
async fn refresh_tokens_are_replaced_and_a_stolen_one_closes_the_connection() {
    let world = World::new().await;
    let ana = world.customer().await;
    let app = register(&world).await;
    let first = app.connect(&world, &ana, "").await;
    let second = app.renew(&world, text(&first, "refresh_token")).await.ok();
    assert_ne!(first["access_token"], second["access_token"]);
    // The answer got lost, so the app asks again, and gets the same once more.
    let third = app.renew(&world, text(&first, "refresh_token")).await.ok();
    assert_eq!(second, third);
    let tokens = "SELECT count(*) FROM clude.oauth_tokens t JOIN clude.connections c ON c.id = t.connection_id WHERE account_id = $1";
    let there: i64 = world.app.db.one(tokens, clude::params![ana.account]).await.unwrap().get(0);
    assert_eq!(there, 4, "two at first, and two that followed");
    for tokens in [&first, &second] {
        ask(&world, text(tokens, "access_token"), "ping", json!({})).await.ok();
    }
    // An access token is no refresh token, and the other way round.
    assert_eq!(app.renew(&world, text(&second, "access_token")).await.status, 400);
    assert_eq!(ask(&world, text(&second, "refresh_token"), "ping", json!({})).await.status, 401);

    let later = async |change: &str| {
        let theirs = "connection_id IN (SELECT id FROM clude.connections WHERE account_id = $1)";
        world.sql(&ana, &format!("UPDATE clude.oauth_tokens SET {change} WHERE {theirs}")).await;
    };
    later("used_at = used_at - interval '3 minutes'").await;
    assert_eq!(app.renew(&world, text(&first, "refresh_token")).await.status, 400);
    assert_eq!(ask(&world, text(&third, "access_token"), "ping", json!({})).await.status, 401);

    // An hour later the access token is over, the refresh token is not.
    let fresh = app.connect(&world, &ana, "").await;
    later("expires_at = expires_at - interval '61 minutes'").await;
    assert_eq!(ask(&world, text(&fresh, "access_token"), "ping", json!({})).await.status, 401);
    let next = app.renew(&world, text(&fresh, "refresh_token")).await.ok();
    assert_eq!(world.form("/oauth/revoke", &[("token", text(&next, "refresh_token"))]).await.status, 200);
    assert_eq!(ask(&world, text(&next, "access_token"), "ping", json!({})).await.status, 401);
    assert_eq!(world.form("/oauth/revoke", &[("token", "unknown")]).await.status, 200);
}

#[tokio::test]
async fn an_app_can_describe_itself_at_its_own_address() {
    let world = World::new().await;
    let ana = world.customer().await;
    let id = format!("{}/apps/helper.json", world.outside.url);
    let description = json!({ "client_id": id, "client_name": "Helper", "redirect_uris": ["http://localhost/cb"] });
    world.outside.publish("helper.json", description.clone());
    let challenge = challenge(VERIFIER);
    let asks = |id: &str| {
        form(&[
            ("response_type", "code"),
            ("client_id", id),
            // Programs choose their port each time they start.
            ("redirect_uri", "http://localhost:53999/cb"),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ])
    };
    let question = world.app(&ana, "GET", &format!("/consent?{}", asks(&id)), None).await.ok();
    assert_eq!((&question["name"], &question["on_this_device"]), (&json!("Helper"), &json!(true)));
    let answer = world.app(&ana, "POST", &format!("/consent?{}", asks(&id)), json!({ "allow": true })).await.ok();
    assert!(answer["redirect_to"].as_str().unwrap().starts_with("http://localhost:53999/cb?code="));
    assert_eq!(world.outside.seen("apps").len(), 1, "read once, then remembered");

    // Somebody else's description, or none at all.
    world.outside.publish("copy.json", description);
    for wrong in ["copy.json", "nothing.json"] {
        let id = format!("{}/apps/{wrong}", world.outside.url);
        assert_eq!(world.app(&ana, "GET", &format!("/consent?{}", asks(&id)), None).await.refused(400), "invalid_request");
    }
}

// ── Using the memory ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_app_stores_recalls_corrects_and_forgets() {
    let world = World::new().await;
    let ana = world.customer().await;
    let app = register(&world).await;
    let tokens = app.connect(&world, &ana, "").await;
    let token = text(&tokens, "access_token");

    let (stored, _) = tool(&world, token, "store_memory", json!({ "memory": "I live in Berlin." })).await;
    let id = stored["changes"][0]["id"].as_str().unwrap().to_owned();
    assert!(stored["changes"][0]["stored"].as_str().unwrap().contains("Berlin"), "{stored}");
    let (moved, _) = tool(&world, token, "store_memory", json!({ "memory": "I moved to Lisbon." })).await;
    assert!(moved["changes"][0]["instead_of"].as_str().unwrap().contains("Berlin"), "{moved}");

    let (found, _) = tool(&world, token, "recall_memories", json!({ "query": "Where do they live?" })).await;
    assert!(found["memories"][0]["memory"].as_str().unwrap().contains("Lisbon"), "{found}");
    // The person sees it in Clude, and which app it came from.
    let list = world.app(&ana, "GET", "/memories", None).await.ok();
    assert_eq!((&list["results"][0]["id"], &list["results"][0]["source"]), (&json!(id), &json!("Assistant")));

    let (changed, _) = tool(&world, token, "update_memory", json!({ "id": id, "memory": "Lives in Porto" })).await;
    assert_eq!(changed["memory"], "Lives in Porto");
    let (all, _) = tool(&world, token, "recall_memories", json!({})).await;
    assert_eq!(all["memories"][0]["memory"], "Lives in Porto");
    let (gone, _) = tool(&world, token, "forget_memory", json!({ "ids": [id, "x"] })).await;
    assert_eq!(gone, json!({ "forgotten": 1, "not_found": ["x"] }));
    let (stats, _) = tool(&world, token, "get_memory_stats", json!({})).await;
    assert_eq!((&stats["memories_stored"], &stats["left_this_month"]), (&json!(0), &json!({ "storing": 1997, "searching": 9999 })));

    for (name, arguments) in [
        ("update_memory", json!({ "id": id, "memory": "x" })),
        ("store_memory", json!({})),
        ("store_memory", json!({ "memory": "x", "user_id": "ben" })),
        ("forget_memory", json!({ "ids": [] })),
    ] {
        let (message, fine) = tool(&world, token, name, arguments).await;
        assert!(!fine && !message.as_str().unwrap().is_empty());
    }
}

#[tokio::test]
async fn an_app_with_a_key_reaches_the_owners_memory_and_not_that_of_their_users() {
    let world = World::new().await;
    let dev = world.customer().await;
    world.api(&dev, "POST", "/memories", json!({ "user_id": "mia", "messages": "I live in Oslo" })).await.ok();
    world.app(&dev, "POST", "/memories", json!({ "memory": "Builds bridges" })).await.ok();
    let (found, _) = tool(&world, &dev.key, "recall_memories", json!({ "query": "Oslo" })).await;
    assert!(!found.to_string().contains("Oslo"), "{found}");
    let mias = world.api(&dev, "GET", "/memories?user_id=mia", None).await.ok();
    let id = mias["results"][0]["id"].clone();
    let (gone, _) = tool(&world, &dev.key, "forget_memory", json!({ "ids": [id] })).await;
    assert_eq!(gone["forgotten"], 0);
}

#[tokio::test]
async fn an_app_that_may_only_read_cannot_write() {
    let world = World::new().await;
    let ana = world.customer().await;
    let tokens = register(&world).await.connect(&world, &ana, "memory:read").await;
    assert_eq!(tokens["scope"], "memory:read");
    let token = text(&tokens, "access_token");
    assert!(tool(&world, token, "recall_memories", json!({})).await.1);
    for name in ["store_memory", "update_memory", "forget_memory"] {
        let refused = ask(&world, token, "tools/call", json!({ "name": name, "arguments": { "memory": "x" } })).await;
        assert_eq!(refused.status, 403);
        assert!(refused.header("www-authenticate").contains("insufficient_scope"));
    }
}

#[tokio::test]
async fn both_generations_of_the_protocol_are_answered() {
    let world = World::new().await;
    let ana = world.customer().await;
    let bearer = format!("Bearer {}", ana.key);
    let call = async |path: &str, headers: &[(&str, &str)], body: Value| {
        let mut all = vec![("authorization", &*bearer), ("content-type", "application/json")];
        all.extend_from_slice(headers);
        world.call("POST", path, &all, Some(&body)).await
    };

    let hello =
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {} } });
    let answer = call("/api/mcp", &[], hello.clone()).await.ok();
    assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(answer["result"]["serverInfo"]["name"], "clude");
    let mut unknown = hello.clone();
    unknown["params"]["protocolVersion"] = "2030-01-01".into();
    assert_eq!(call("/mcp", &[], unknown).await.ok()["result"]["protocolVersion"], "2025-11-25");
    let ready = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    assert_eq!((call("/mcp", &[], ready.clone()).await).status, 202);
    let lost = call("/mcp", &[], json!({ "jsonrpc": "2.0", "id": "a", "method": "prompts/list" })).await;
    assert_eq!((lost.status, &lost.json()["error"]["code"], &lost.json()["id"]), (200, &json!(-32601), &json!("a")));
    let two = call("/mcp", &[], json!([hello, ready, { "jsonrpc": "2.0", "id": 2, "method": "ping" }])).await.ok();
    assert_eq!((two.as_array().unwrap().len(), &two[1]), (2, &json!({ "jsonrpc": "2.0", "id": 2, "result": {} })));

    let meta = json!({ "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} });
    let new = async |method: &str, name: &str| {
        let body = json!({ "jsonrpc": "2.0", "id": 9, "method": method, "params": { "_meta": meta, "name": name } });
        call("/mcp", &[("mcp-protocol-version", "2026-07-28"), ("mcp-method", method), ("mcp-name", name)], body).await
    };
    let about = new("server/discover", "").await.ok();
    assert_eq!(about["result"]["supportedVersions"], json!(["2026-07-28"]));
    assert_eq!(about["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["title"], "Clude");
    let list = new("tools/list", "").await.ok();
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 5);
    assert_eq!((&list["result"]["resultType"], &list["result"]["cacheScope"]), (&json!("complete"), &json!("public")));
    assert_eq!(new("tools/call", "recall_memories").await.ok()["result"]["resultType"], "complete");
    for gone in ["ping", "initialize", "prompts/list"] {
        let answer = new(gone, "").await;
        assert_eq!((answer.status, &answer.json()["error"]["code"]), (404, &json!(-32601)), "{gone}");
    }
}

#[tokio::test]
async fn broken_requests_are_refused_clearly() {
    let world = World::new().await;
    let ana = world.customer().await;
    let bearer = format!("Bearer {}", ana.key);
    let headers = [("authorization", &*bearer), ("content-type", "application/json")];
    for body in
        [json!([]), json!({}), json!("x"), json!({ "jsonrpc": "2.0", "id": null, "method": "ping" }), json!({ "id": 1, "method": "ping" })]
    {
        let answer = world.call("POST", "/mcp", &headers, Some(&body)).await;
        assert_eq!((answer.status, &answer.json()["error"]["code"]), (400, &json!(-32600)), "{body}");
    }
    assert_eq!(world.call("POST", "/mcp", &headers, None).await.json()["error"]["code"], -32700);
    assert_eq!(world.call("POST", "/mcp", &headers[..1], Some(&json!({}))).await.status, 415);
    let get = world.call("GET", "/mcp", &headers, None).await;
    assert_eq!((get.status, get.header("allow")), (405, "POST"));
    let evil = [headers[0], headers[1], ("origin", "https://evil.example")];
    assert_eq!(world.call("POST", "/mcp", &evil, Some(&json!({}))).await.status, 403);
    let wrong = [("authorization", "Bearer clude_sk_wrong"), headers[1]];
    assert_eq!(world.call("POST", "/mcp", &wrong, Some(&json!({}))).await.status, 401);
}
