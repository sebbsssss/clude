import asyncio
import inspect
import json
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List

import httpx
import pytest

import clude_memory
from clude_memory import AsyncMemoryClient, CludeError, MemoryClient

MEMORY = {"id": "m1", "memory": "Likes tea", "user_id": "mia", "metadata": {"label": 1}}


class Clude:
    """Stands in for the API: answers in the given order and remembers what it was asked."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers)
        self.asked: List[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.asked.append(request)
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer if isinstance(answer, httpx.Response) else httpx.Response(200, json=answer)

    def body(self, call: int = -1) -> Dict[str, Any]:
        body: Dict[str, Any] = json.loads(self.asked[call].content)
        return body

    def client(self, **options: Any) -> MemoryClient:
        return MemoryClient("clude_sk_test", http_client=httpx.Client(transport=httpx.MockTransport(self)), **options)


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> List[float]:
    waited: List[float] = []
    monkeypatch.setattr("clude_memory._client.time.sleep", waited.append)
    return waited


def failure(status: int, code: str, **headers: str) -> httpx.Response:
    return httpx.Response(status, json={"error": f"about {code}", "code": code}, headers=headers)


def test_add_sends_the_conversation_and_the_key() -> None:
    clude = Clude({"results": []})
    messages = [{"role": "user", "content": "I moved to Lisbon"}]
    when = datetime(2026, 5, 8, 23, 30, tzinfo=timezone.utc)
    clude.client().add(messages, user_id="mia", run_id=7, infer=False, metadata={"label": 1}, timestamp=when)
    assert clude.asked[0].method == "POST"
    assert str(clude.asked[0].url) == "https://clude.io/api/v1/memories"
    assert clude.asked[0].headers["authorization"] == "Bearer clude_sk_test"
    assert clude.body() == {
        "messages": messages,
        "user_id": "mia",
        "run_id": 7,
        "infer": False,
        "metadata": {"label": 1},
        "timestamp": "2026-05-08T23:30:00+00:00",
    }


def test_every_call_has_the_right_address() -> None:
    clude = Clude({"results": [], "deleted": 1})
    memory = clude.client(base_url="http://localhost/api/v1/")
    memory.search("drinks?", user_id="mia", limit=3, min_score=0)
    assert clude.body() == {"query": "drinks?", "user_id": "mia", "limit": 3, "min_score": 0}
    memory.update("m1", memory="Likes tea")
    assert clude.body() == {"memory": "Likes tea"}
    memory.list(user_id="mia", metadata={"topic": "tea & jam"}, limit=1, cursor="c")
    memory.get("a/b")
    memory.history("m1")
    memory.delete("m1")
    memory.delete_all(user_id="mia", agent_id="bot")
    memory.users(limit=5)
    memory.usage()
    assert [f"{r.method} {str(r.url).replace('http://localhost/api/v1', '')}" for r in clude.asked[2:]] == [
        "GET /memories?user_id=mia&metadata=%7B%22topic%22%3A+%22tea+%26+jam%22%7D&limit=1&cursor=c",
        "GET /memories/a%2Fb",
        "GET /memories/m1/history",
        "DELETE /memories/m1",
        "DELETE /memories?user_id=mia&agent_id=bot",
        "GET /users?limit=5",
        "GET /usage",
    ]


def test_code_written_for_mem0_keeps_working() -> None:
    clude = Clude({"results": [], "next_cursor": None})
    memory = clude.client()
    memory.search("drinks?", filters={"user_id": "mia", "metadata": {"topic": "food"}}, top_k=5)
    assert clude.body() == {"query": "drinks?", "user_id": "mia", "metadata": {"topic": "food"}, "limit": 5}
    memory.get_all(filters={"user_id": "mia"})
    assert clude.asked[-1].url.params["user_id"] == "mia"
    with pytest.raises(ValueError, match="filters can hold .* not AND"):
        memory.search("drinks?", filters={"AND": [{"user_id": "mia"}]})


@pytest.mark.parametrize(
    "call",
    [
        lambda m: m.delete_all(user_id=None, agent_id="bot"),
        lambda m: m.add("x", user_id=None),
        lambda m: m.search("x", filters={"user_id": None, "agent_id": "bot"}),
        lambda m: m.get_all(user_id=None, agent_id="bot"),
    ],
)
def test_an_id_that_is_none_is_a_mistake(call: Callable[[MemoryClient], Any]) -> None:
    clude = Clude({"deleted": 0})
    with pytest.raises(ValueError, match="user_id is None"):
        call(clude.client())
    with pytest.raises(ValueError, match="id of the memory is missing"):
        clude.client().delete("")
    assert clude.asked == []


def test_get_all_collects_every_page() -> None:
    clude = Clude(
        {"results": [MEMORY], "next_cursor": "c1"},
        {"results": [MEMORY], "next_cursor": "c2"},
        {"results": [], "next_cursor": None},
    )
    assert clude.client().get_all(user_id="mia") == [MEMORY, MEMORY]
    assert [r.url.params.get("cursor") for r in clude.asked] == [None, "c1", "c2"]


def test_the_key_comes_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CLUDE_API_KEY", "clude_sk_env")
    clude = Clude({"deleted": 1})
    with MemoryClient(http_client=httpx.Client(transport=httpx.MockTransport(clude))) as memory:
        memory.delete("m1")
    assert clude.asked[0].headers["authorization"] == "Bearer clude_sk_env"
    assert "clude_sk" not in repr(memory)
    monkeypatch.delenv("CLUDE_API_KEY")
    with pytest.raises(ValueError, match="No API key"):
        MemoryClient()


def test_says_why_it_failed(waits: List[float]) -> None:
    clude = Clude(failure(402, "monthly_limit_reached", **{"clude-request-id": "r1"}))
    with pytest.raises(CludeError, match="about monthly_limit_reached") as caught:
        clude.client().add("x", user_id="mia")
    assert (caught.value.code, caught.value.status, caught.value.request_id) == ("monthly_limit_reached", 402, "r1")
    assert waits == []


def test_tries_again_when_clude_is_busy(waits: List[float]) -> None:
    clude = Clude(failure(429, "busy", **{"retry-after": "5"}), failure(503, "unavailable"), {"results": []})
    assert clude.client().add("x", user_id="mia") == {"results": []}
    assert waits[0] == 5
    assert 1 <= waits[1] <= 1.25


def test_gives_up_after_a_while(waits: List[float]) -> None:
    clude = Clude(httpx.Response(502, text="<h1>Bad gateway</h1>"))
    with pytest.raises(CludeError, match="Clude answered with status 502"):
        clude.client().usage()
    assert len(waits) == 2
    clude = Clude(failure(429, "too_many_requests", **{"retry-after": "3600"}))
    with pytest.raises(CludeError):
        clude.client().usage()
    assert len(waits) == 2


def test_tells_a_lost_connection_from_a_slow_answer(waits: List[float]) -> None:
    with pytest.raises(CludeError, match="cannot be reached") as caught:
        Clude(httpx.ConnectError("refused")).client(max_retries=0).usage()
    assert (caught.value.code, caught.value.status) == ("connection", None)
    with pytest.raises(CludeError) as caught:
        Clude(httpx.ReadTimeout("late")).client(max_retries=1).usage()
    assert caught.value.code == "timeout"
    assert len(waits) == 1


def test_async_client_does_the_same(monkeypatch: pytest.MonkeyPatch) -> None:
    waited: List[float] = []

    async def sleep(seconds: float) -> None:
        waited.append(seconds)

    monkeypatch.setattr("clude_memory._client.asyncio.sleep", sleep)
    clude = Clude(failure(429, "busy", **{"retry-after": "2"}), {"results": [MEMORY], "next_cursor": None})

    async def work() -> Any:
        http = httpx.AsyncClient(transport=httpx.MockTransport(clude))
        async with AsyncMemoryClient("clude_sk_test", http_client=http) as memory:
            found = await memory.search("drinks?", user_id="mia")
            everything = await memory.get_all(user_id="mia")
            clude.answers = [failure(404, "not_found")]
            with pytest.raises(CludeError, match="about not_found"):
                await memory.get("m1")
            return found["results"], everything

    assert asyncio.run(work()) == ([MEMORY], [MEMORY])
    assert waited == [2]


def test_both_clients_offer_the_same() -> None:
    def calls(kind: type) -> Dict[str, List[str]]:
        methods = inspect.getmembers(kind, inspect.isfunction)
        return {name: list(inspect.signature(f).parameters) for name, f in methods if not name.startswith("_")}

    assert calls(MemoryClient) == calls(AsyncMemoryClient)
    assert clude_memory.__version__
