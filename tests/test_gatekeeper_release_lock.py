"""The own-organization lock is released only by the sign-in that holds it.

``_release_lock`` used to call ``pipe.watch()`` on a ``ResilientPipeline``,
which has no ``watch``: the first ``/callback`` of a new person raised
``AttributeError`` after the organization was created, and the lock stayed
until its TTL. The release is now one atomic compare-and-delete
(``delete_if_equals``): a Lua script on live Redis, the in-memory
equivalent on fallback.

Loads the shipped gatekeeper template modules in isolation with heavy deps
stubbed, like tests/test_gatekeeper_internal_token_cache.py.
"""

from __future__ import annotations

import ast
import asyncio
import importlib.util
import sys
import types
from pathlib import Path
from typing import Any

import pytest

_GK = (
    Path(__file__).resolve().parent.parent
    / "forge"
    / "features"
    / "auth"
    / "templates"
    / "platform_auth_gatekeeper"
    / "all"
    / "files"
    / "deploy"
    / "infra"
    / "gatekeeper"
    / "src"
    / "app"
    / "gatekeeper"
)


class _RedisError(Exception):
    pass


def _load_redis_module() -> types.ModuleType:
    stubs = {
        "redis": types.ModuleType("redis"),
        "redis.asyncio": types.ModuleType("redis.asyncio"),
        "app": types.ModuleType("app"),
        "app.gatekeeper": types.ModuleType("app.gatekeeper"),
        "app.middleware": types.ModuleType("app.middleware"),
        "app.gatekeeper.config": types.ModuleType("app.gatekeeper.config"),
        "app.middleware.log_redaction": types.ModuleType("app.middleware.log_redaction"),
    }
    aio = stubs["redis.asyncio"]
    aio.Redis = object  # type: ignore[attr-defined]
    aio.ConnectionError = _RedisError  # type: ignore[attr-defined]
    aio.TimeoutError = _RedisError  # type: ignore[attr-defined]
    stubs["redis"].asyncio = aio  # type: ignore[attr-defined]
    stubs["app.gatekeeper.config"].get_settings = lambda: types.SimpleNamespace()  # type: ignore[attr-defined]
    stubs["app.middleware.log_redaction"].redact_url = lambda url: url  # type: ignore[attr-defined]
    saved = {name: sys.modules.get(name) for name in stubs}
    sys.modules.update(stubs)
    try:
        spec = importlib.util.spec_from_file_location("gk_redis_under_test", _GK / "redis.py")
        assert spec and spec.loader
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous
    return module


def _shipped_release_lock() -> Any:
    """The ``_release_lock`` of routes.py, taken from the shipped source."""
    tree = ast.parse((_GK / "routes.py").read_text(encoding="utf-8"))
    node = next(
        n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "_release_lock"
    )
    namespace: dict[str, Any] = {"Any": Any}
    exec(compile(ast.Module([node], []), "routes.py", "exec"), namespace)  # noqa: S102
    return namespace["_release_lock"]


@pytest.fixture(scope="module")
def gk_redis() -> types.ModuleType:
    return _load_redis_module()


def _resilient(gk_redis: types.ModuleType) -> Any:
    client = gk_redis.ResilientRedis("redis://unused")
    assert client.backend_name == "memory"
    return client


def test_in_memory_delete_if_equals_deletes_only_a_matching_value(gk_redis: Any) -> None:
    async def run() -> None:
        store = gk_redis.InMemoryStore()
        await store.set("lock", "mine", ex=60)
        assert await store.delete_if_equals("lock", "other") == 0
        assert await store.get("lock") == "mine"
        assert await store.delete_if_equals("lock", "mine") == 1
        assert await store.get("lock") is None
        assert await store.delete_if_equals("lock", "mine") == 0

    asyncio.run(run())


def test_in_memory_delete_if_equals_ignores_an_expired_key(gk_redis: Any) -> None:
    async def run() -> None:
        store = gk_redis.InMemoryStore()
        await store.set("lock", "mine", ex=60)
        store._expiry["lock"] = 0.0
        assert await store.delete_if_equals("lock", "mine") == 0

    asyncio.run(run())


def test_release_lock_frees_the_lock_of_its_own_sign_in(gk_redis: Any) -> None:
    """Regression: the release raised AttributeError and left the lock held."""

    async def run() -> None:
        redis = _resilient(gk_redis)
        assert await redis.set("lock", "token-a", nx=True, ex=60)
        await _shipped_release_lock()(redis, "lock", "token-a")
        assert await redis.get("lock") is None

    asyncio.run(run())


def test_release_lock_leaves_the_lock_of_a_later_sign_in(gk_redis: Any) -> None:
    """A holder that outlived the TTL must not remove the next sign-in's lock."""

    async def run() -> None:
        redis = _resilient(gk_redis)
        assert await redis.set("lock", "token-b", nx=True, ex=60)
        await _shipped_release_lock()(redis, "lock", "token-a")
        assert await redis.get("lock") == "token-b"

    asyncio.run(run())


class _LiveClient:
    """A Redis client double that records ``eval`` and can fail on demand."""

    def __init__(self, result: int = 1, error: Exception | None = None) -> None:
        self.calls: list[tuple[Any, ...]] = []
        self._result = result
        self._error = error

    async def eval(self, *args: Any) -> int:
        self.calls.append(args)
        if self._error is not None:
            raise self._error
        return self._result


def _live(gk_redis: Any, client: _LiveClient) -> Any:
    redis = _resilient(gk_redis)
    redis._using_redis = True
    redis._redis_client = client
    redis._schedule_reconnect = lambda: None
    return redis


def test_delete_if_equals_runs_one_compare_and_delete_script_on_live_redis(gk_redis: Any) -> None:
    async def run() -> None:
        client = _LiveClient(result=1)
        redis = _live(gk_redis, client)
        assert await redis.delete_if_equals("lock", "mine") == 1
        assert client.calls == [(gk_redis._DELETE_IF_EQUALS, 1, "lock", "mine")]
        client._result = 0
        assert await redis.delete_if_equals("lock", "other") == 0

    asyncio.run(run())


def test_delete_if_equals_falls_back_to_memory_when_redis_fails(gk_redis: Any) -> None:
    async def run() -> None:
        client = _LiveClient(error=_RedisError("down"))
        redis = _live(gk_redis, client)
        await redis._memory.set("lock", "mine", ex=60)
        assert await redis.delete_if_equals("lock", "mine") == 1
        assert await redis._memory.get("lock") is None
        assert redis._using_redis is False

    asyncio.run(run())


def test_the_gatekeeper_no_longer_watches_through_a_resilient_pipeline() -> None:
    routes = (_GK / "routes.py").read_text(encoding="utf-8")
    assert ".watch(" not in routes
    assert "WatchError" not in routes
