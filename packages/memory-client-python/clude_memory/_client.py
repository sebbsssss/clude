import asyncio
import json
import os
import random
import time
from datetime import date
from types import TracebackType
from typing import Any, Awaitable, Dict, Generic, List, Mapping, NamedTuple, Optional, Sequence, Type, TypeVar, Union
from urllib.parse import quote

import httpx

from ._error import CludeError

__version__ = "0.1.0"

Json = Dict[str, Any]
Id = Union[str, int]
Answer = TypeVar("Answer")

BASE_URL = "https://clude.io/api/v1"
OWNER = ("user_id", "agent_id", "app_id", "run_id")
LONGEST_WAIT = 60.0


class _NotGiven:
    """Tells "not named" from None. A None is almost always a mistake, and leaving the id out
    instead would mean the memories of somebody else."""

    def __repr__(self) -> str:
        return "NOT_GIVEN"


NOT_GIVEN: Any = _NotGiven()


class _Request(NamedTuple):
    method: str
    path: str
    query: Json = {}
    body: Optional[Json] = None


class _Calls(Generic[Answer]):
    """Every call, described once. ``MemoryClient`` answers with the result, ``AsyncMemoryClient``
    with something to ``await``. Results are the dictionaries that the API sends."""

    def _send(self, request: _Request) -> Answer:
        raise NotImplementedError

    def add(
        self,
        messages: Union[str, Sequence[Mapping[str, Any]]],
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
        metadata: Optional[Json] = None,
        infer: Optional[bool] = None,
        instructions: Optional[str] = None,
        timestamp: Union[str, float, date, None] = None,
    ) -> Answer:
        """Reads a conversation and remembers what will matter later. A new fact replaces the one it
        makes outdated.

        messages: a text or the messages of your chat. Instructions and tool results are skipped.
        infer: False stores every message as it is, without a model that looks for facts.
        instructions: what to pay attention to or to leave out, in your own words.
        timestamp: when the conversation took place, so that "yesterday" gets the right date.
        """
        when = timestamp.isoformat() if isinstance(timestamp, date) else timestamp
        body = {
            "messages": messages if isinstance(messages, str) else [dict(m) for m in messages],
            **_owner(user_id=user_id, agent_id=agent_id, app_id=app_id, run_id=run_id),
            **_given(metadata=metadata, infer=infer, instructions=instructions, timestamp=when),
        }
        return self._send(_Request("POST", "/memories", body=body))

    def search(
        self,
        query: str,
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
        metadata: Optional[Json] = None,
        limit: Optional[int] = None,
        min_score: Optional[float] = None,
        filters: Optional[Json] = None,
        top_k: Optional[int] = None,
    ) -> Answer:
        """What Clude knows that helps with this question, best first.

        limit: 1 to 100, 10 if you say nothing. min_score: 0 to 1, leaves out weaker results.
        filters and top_k: another way to name the owner, the metadata and the limit, as in mem0.
        """
        owner = _owner(user_id=user_id, agent_id=agent_id, app_id=app_id, run_id=run_id)
        options = _given(metadata=metadata, limit=top_k if limit is None else limit, min_score=min_score)
        return self._send(
            _Request("POST", "/memories/search", body={"query": query, **_filters(filters), **owner, **options})
        )

    def list(
        self,
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
        metadata: Optional[Json] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        filters: Optional[Json] = None,
    ) -> Answer:
        """One page of memories, newest first. ``next_cursor`` of the answer is the ``cursor`` of the
        next page, None on the last one."""
        owner = _owner(user_id=user_id, agent_id=agent_id, app_id=app_id, run_id=run_id)
        options = _given(metadata=metadata, limit=limit, cursor=cursor)
        return self._send(_Request("GET", "/memories", query={**_filters(filters), **owner, **options}))

    def get(self, memory_id: str) -> Answer:
        """One memory."""
        return self._send(_Request("GET", _path(memory_id)))

    def update(self, memory_id: str, *, memory: Optional[str] = None, metadata: Optional[Json] = None) -> Answer:
        """Changes the text or the metadata of a memory."""
        return self._send(_Request("PATCH", _path(memory_id), body=_given(memory=memory, metadata=metadata)))

    def delete(self, memory_id: str) -> Answer:
        """Deletes a memory and its history for good."""
        return self._send(_Request("DELETE", _path(memory_id)))

    def delete_all(
        self,
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
    ) -> Answer:
        """Deletes everything about a person, for good. Also takes an agent, app or run without a person."""
        owner = _owner(user_id=user_id, agent_id=agent_id, app_id=app_id, run_id=run_id)
        return self._send(_Request("DELETE", "/memories", query=owner))

    def history(self, memory_id: str) -> Answer:
        """What a memory said before, oldest first."""
        return self._send(_Request("GET", f"{_path(memory_id)}/history"))

    def users(self, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> Answer:
        """One page of the people you have memories of."""
        return self._send(_Request("GET", "/users", query=_given(limit=limit, cursor=cursor)))

    def usage(self) -> Answer:
        """What is used of this month and of your storage."""
        return self._send(_Request("GET", "/usage"))


class MemoryClient(_Calls[Json]):
    """The Clude Memory API.

    api_key: from https://clude.io/dashboard/api. Default: the environment variable CLUDE_API_KEY.
    timeout: seconds to wait for one answer.
    max_retries: how often a call is tried again when Clude is busy or cannot be reached.
    http_client: your own httpx client, for example with a proxy.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: str = BASE_URL,
        timeout: float = 60.0,
        max_retries: int = 2,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self._headers = _headers(api_key)
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout
        self._max_retries = max_retries
        self._http = http_client or httpx.Client()

    def _send(self, request: _Request) -> Json:
        retry = 0
        while True:
            try:
                outcome = _read(self._http.request(**self._arguments(request)), retry)
            except httpx.TransportError as err:
                outcome = _no_answer(err, retry)
            if not isinstance(outcome, _Failure):
                return outcome
            if outcome.wait is None or retry >= self._max_retries:
                raise outcome.error from outcome.cause
            time.sleep(outcome.wait)
            retry += 1

    def _arguments(self, request: _Request) -> Json:
        return _arguments(request, self._base_url, self._headers, self._timeout)

    def get_all(
        self,
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
        metadata: Optional[Json] = None,
        filters: Optional[Json] = None,
    ) -> List[Json]:
        """All memories, newest first, however many pages that takes."""
        owner = {"user_id": user_id, "agent_id": agent_id, "app_id": app_id, "run_id": run_id}
        memories: List[Json] = []
        cursor = None
        while True:
            page = self.list(**owner, metadata=metadata, filters=filters, limit=100, cursor=cursor)
            memories += page["results"]
            cursor = page["next_cursor"]
            if cursor is None:
                return memories

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "MemoryClient":
        return self

    def __exit__(
        self, kind: Optional[Type[BaseException]], err: Optional[BaseException], trace: Optional[TracebackType]
    ) -> None:
        self.close()


class AsyncMemoryClient(_Calls[Awaitable[Json]]):
    """Like ``MemoryClient``, for asyncio: ``await memory.search(...)``."""

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: str = BASE_URL,
        timeout: float = 60.0,
        max_retries: int = 2,
        http_client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self._headers = _headers(api_key)
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout
        self._max_retries = max_retries
        self._http = http_client or httpx.AsyncClient()

    async def _send(self, request: _Request) -> Json:
        retry = 0
        while True:
            try:
                outcome = _read(await self._http.request(**self._arguments(request)), retry)
            except httpx.TransportError as err:
                outcome = _no_answer(err, retry)
            if not isinstance(outcome, _Failure):
                return outcome
            if outcome.wait is None or retry >= self._max_retries:
                raise outcome.error from outcome.cause
            await asyncio.sleep(outcome.wait)
            retry += 1

    def _arguments(self, request: _Request) -> Json:
        return _arguments(request, self._base_url, self._headers, self._timeout)

    async def get_all(
        self,
        *,
        user_id: Id = NOT_GIVEN,
        agent_id: Id = NOT_GIVEN,
        app_id: Id = NOT_GIVEN,
        run_id: Id = NOT_GIVEN,
        metadata: Optional[Json] = None,
        filters: Optional[Json] = None,
    ) -> List[Json]:
        """All memories, newest first, however many pages that takes."""
        owner = {"user_id": user_id, "agent_id": agent_id, "app_id": app_id, "run_id": run_id}
        memories: List[Json] = []
        cursor = None
        while True:
            page = await self.list(**owner, metadata=metadata, filters=filters, limit=100, cursor=cursor)
            memories += page["results"]
            cursor = page["next_cursor"]
            if cursor is None:
                return memories

    async def close(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> "AsyncMemoryClient":
        return self

    async def __aexit__(
        self, kind: Optional[Type[BaseException]], err: Optional[BaseException], trace: Optional[TracebackType]
    ) -> None:
        await self.close()


def _headers(api_key: Optional[str]) -> Dict[str, str]:
    key = api_key or os.environ.get("CLUDE_API_KEY")
    if not key:
        raise ValueError("No API key. Set CLUDE_API_KEY or pass api_key. You get one at https://clude.io/dashboard/api")
    return {"Authorization": f"Bearer {key}", "User-Agent": f"clude-memory-python/{__version__}"}


def _arguments(request: _Request, base_url: str, headers: Dict[str, str], timeout: float) -> Json:
    query = {name: json.dumps(value) if isinstance(value, dict) else value for name, value in request.query.items()}
    arguments: Json = {
        "method": request.method,
        "url": base_url + request.path,
        "headers": headers,
        "timeout": timeout,
        "params": query,
    }
    if request.body is not None:
        arguments["json"] = request.body
    return arguments


class _Failure(NamedTuple):
    error: CludeError
    wait: Optional[float]
    """Seconds after which another attempt makes sense. None = never."""
    cause: Optional[Exception] = None


def _read(response: httpx.Response, retry: int) -> Union[Json, _Failure]:
    try:
        answer = response.json()
    except ValueError:
        answer = None  # an error page of something in between
    if response.is_success and isinstance(answer, dict):
        return answer
    said: Json = answer if isinstance(answer, dict) else {}
    error = CludeError(
        str(said.get("error") or f"Clude answered with status {response.status_code}"),
        str(said.get("code") or "unavailable"),
        response.status_code,
        response.headers.get("clude-request-id"),
    )
    passing = response.status_code == 429 or response.status_code >= 500 or response.is_success
    asked = response.headers.get("retry-after", "")
    wait = float(asked) if asked.isdigit() and asked != "0" else _backoff(retry)
    return _Failure(error, wait if passing and wait <= LONGEST_WAIT else None)


def _no_answer(err: httpx.TransportError, retry: int) -> _Failure:
    if isinstance(err, httpx.TimeoutException):
        return _Failure(CludeError("No answer from Clude in time", "timeout"), _backoff(retry), err)
    return _Failure(CludeError(f"Clude cannot be reached: {err}", "connection"), _backoff(retry), err)


def _backoff(retry: int) -> float:
    return float(0.5 * 2**retry * (1 + random.random() / 4))


def _path(memory_id: str) -> str:
    if not memory_id:
        raise ValueError("The id of the memory is missing")
    return f"/memories/{quote(str(memory_id), safe='')}"


def _given(**options: Any) -> Json:
    return {name: value for name, value in options.items() if value is not None}


def _owner(**ids: Any) -> Json:
    for name, value in ids.items():
        if value is None:
            raise ValueError(f"{name} is None. Leave it out if you do not mean one")
    return {name: value for name, value in ids.items() if value is not NOT_GIVEN}


def _filters(filters: Optional[Json]) -> Json:
    if filters is None:
        return {}
    unknown = [name for name in filters if name not in (*OWNER, "metadata")]
    if unknown:
        raise ValueError(f"filters can hold {', '.join(OWNER)} and metadata, not {', '.join(unknown)}")
    return {
        **_owner(**{name: value for name, value in filters.items() if name in OWNER}),
        **_given(metadata=filters.get("metadata")),
    }
