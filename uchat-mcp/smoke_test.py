"""Smoke test for the UChat MCP server.

Modes:
    python smoke_test.py offline
        No network / token needed. Runs the server in-process against a mocked UChat
        API and checks request shapes, auth headers, 429 retries and error formatting.

    python smoke_test.py live
        In-process server against the REAL UChat API using UCHAT_API_TOKEN.
        Read-only calls only: whoami, list_tags, list_user_fields, list_flows,
        search_subscribers(limit=1).

    python smoke_test.py remote --url http://127.0.0.1:8000/mcp [--token MCP_AUTH_TOKEN]
        Connects to a running HTTP server, lists tools and calls whoami.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys

import httpx

PASS = "\033[32mPASS\033[0m"
FAIL = "\033[31mFAIL\033[0m"
_failures = 0


def check(cond: bool, label: str, extra: str = "") -> None:
    global _failures
    print(f"  [{PASS if cond else FAIL}] {label}" + (f"  -> {extra}" if extra and not cond else ""))
    if not cond:
        _failures += 1


def _text(result) -> str:
    return "\n".join(getattr(c, "text", "") for c in result.content)


async def offline() -> None:
    os.environ["UCHAT_API_TOKEN"] = "test-token-123"
    os.environ["UCHAT_BASE_URL"] = "https://uchat.test/api"
    os.environ["UCHAT_MAX_RETRY_WAIT"] = "0.05"
    os.environ.pop("UCHAT_READ_ONLY", None)

    import server  # imported after env is prepared
    from fastmcp import Client

    server.SETTINGS = server.Settings.from_env()
    seen: list[httpx.Request] = []
    state = {"rate_limited_once": False}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path == "/api/me":
            return httpx.Response(200, json={"id": 1, "name": "Tester", "email": "t@x.io"})
        if path == "/api/flow/tags":
            if not state["rate_limited_once"]:
                state["rate_limited_once"] = True
                return httpx.Response(429, headers={"Retry-After": "0"}, json={"message": "Too Many Attempts."})
            return httpx.Response(200, json={"data": [{"name": "vip", "tag_ns": "f1t1"}]})
        if path == "/api/team-flows":
            return httpx.Response(403, json={"message": "Scope not allowed"})
        if path == "/api/subscriber/create":
            return httpx.Response(422, json={"message": "The given data was invalid.",
                                             "errors": {"phone": ["The phone format is invalid."]}})
        if path == "/api/flow/user-fields":
            return httpx.Response(429, headers={"Retry-After": "0", "X-RateLimit-Limit": "60"},
                                  json={"message": "Too Many Attempts."})
        if path == "/api/subscriber/get-info":
            return httpx.Response(200, json={"data": {"user_ns": request.url.params["user_ns"], "name": "Ann"}})
        return httpx.Response(200, json={"status": "ok"})

    server.HTTP_TRANSPORT = httpx.MockTransport(handler)

    async with Client(server.mcp) as c:
        print("Tools")
        names = {t.name for t in await c.list_tools()}
        expected = {
            "whoami", "search_subscribers", "get_subscriber", "create_subscriber",
            "update_subscriber", "send_text_message", "send_content", "send_media",
            "send_flow", "send_main_flow", "list_flows", "list_bots", "list_tags",
            "list_user_fields", "add_tag", "remove_tag", "set_user_field",
            "uchat_raw_request",
        }
        check(expected <= names, f"{len(names)} tools registered", str(expected - names))

        print("Auth + URL")
        r = await c.call_tool("whoami", {})
        req = seen[-1]
        check(str(req.url) == "https://uchat.test/api/me", "base URL joined correctly", str(req.url))
        check(req.headers.get("authorization") == "Bearer test-token-123", "Bearer header sent")
        check(req.headers.get("accept") == "application/json", "Accept header sent")
        check(r.data.get("name") == "Tester" if isinstance(r.data, dict) else "Tester" in _text(r), "whoami result")

        print("429 retry")
        n_before = len(seen)
        r = await c.call_tool("list_tags", {"name": "vip"})
        check(len(seen) - n_before == 2, "retried once after 429")
        check("f1t1" in _text(r), "data returned after retry")
        check(seen[-1].url.params.get("name") == "vip" and seen[-1].url.params.get("limit") == "100",
              "query params passed", str(seen[-1].url))

        r = await c.call_tool("list_user_fields", {}, raise_on_error=False)
        check(r.is_error and "HTTP 429" in _text(r) and "x-ratelimit-limit=60" in _text(r),
              "429 after retries -> readable error", _text(r))

        print("Error formatting")
        r = await c.call_tool("list_bots", {}, raise_on_error=False)
        check(r.is_error and "HTTP 403" in _text(r) and "Manage Team" in _text(r), "403 hint", _text(r))
        r = await c.call_tool("create_subscriber", {"phone": "bad"}, raise_on_error=False)
        check(r.is_error and "HTTP 422" in _text(r) and "phone format" in _text(r), "422 details", _text(r))
        r = await c.call_tool("create_subscriber", {}, raise_on_error=False)
        check(r.is_error and "phone or email" in _text(r), "local validation (phone/email)")

        print("Request bodies")
        await c.call_tool("send_text_message", {"user_ns": "f1u1", "text": "Привет"})
        b = json.loads(seen[-1].content)
        check(seen[-1].method == "POST" and seen[-1].url.path == "/api/subscriber/send-text"
              and b == {"user_ns": "f1u1", "content": "Привет"}, "send_text_message", str(b))

        await c.call_tool("send_media", {"user_ns": "f1u1", "media_type": "image",
                                         "url": "https://x.io/a.jpg", "caption": "Фото"})
        b = json.loads(seen[-1].content)
        check(b["data"]["version"] == "v1" and b["data"]["content"]["messages"][0] ==
              {"type": "image", "url": "https://x.io/a.jpg"}, "send_media -> send-content v1", str(b))

        await c.call_tool("send_content", {"user_ns": "f1u1", "messages": [
            {"type": "text", "text": "Hi", "buttons": [{"type": "url", "caption": "Go", "url": "https://x.io"}]}],
            "actions": [{"action": "add_tag", "tag_name": "vip"}], "send_as_agent": True})
        b = json.loads(seen[-1].content)
        check(b.get("send_as_agent") == 1 and b["data"]["content"]["actions"][0]["tag_name"] == "vip",
              "send_content with actions/agent", str(b))

        r = await c.call_tool("send_content", {"user_ns": "f1u1", "messages": [{"type": "image"}]},
                              raise_on_error=False)
        check(r.is_error, "send_content rejects image without url")

        await c.call_tool("send_flow", {"user_ns": "f1u1", "sub_flow_ns": "f1s9"})
        check(seen[-1].url.path == "/api/subscriber/send-sub-flow"
              and json.loads(seen[-1].content) == {"user_ns": "f1u1", "sub_flow_ns": "f1s9"}, "send_flow by ns")
        await c.call_tool("send_flow", {"user_ns": "f1u1", "flow_name": "Запись"})
        check(seen[-1].url.path == "/api/subscriber/send-sub-flow-by-flow-name", "send_flow by name")
        r = await c.call_tool("send_flow", {"user_ns": "f1u1", "sub_flow_ns": "a", "flow_name": "b"},
                              raise_on_error=False)
        check(r.is_error and "exactly one" in _text(r), "send_flow requires exactly one id")

        await c.call_tool("add_tag", {"user_ns": "f1u1", "tag_name": "vip"})
        check(seen[-1].url.path == "/api/subscriber/add-tag-by-name"
              and json.loads(seen[-1].content) == {"user_ns": "f1u1", "tag_name": "vip"}, "add_tag by name")
        await c.call_tool("remove_tag", {"user_ns": "f1u1", "tag_ns": "f1t1"})
        check(seen[-1].method == "DELETE" and seen[-1].url.path == "/api/subscriber/remove-tag"
              and json.loads(seen[-1].content) == {"user_ns": "f1u1", "tag_ns": "f1t1"},
              "remove_tag = DELETE with JSON body")
        await c.call_tool("set_user_field", {"user_ns": "f1u1", "var_ns": "f1v2", "value": "42"})
        check(seen[-1].method == "PUT" and json.loads(seen[-1].content) ==
              {"user_ns": "f1u1", "var_ns": "f1v2", "value": "42"}, "set_user_field by var_ns")

        r = await c.call_tool("search_subscribers", {"user_ns": "f1u7"})
        check(seen[-1].url.path == "/api/subscriber/get-info" and "Ann" in _text(r),
              "search_subscribers(user_ns) -> get-info")
        await c.call_tool("search_subscribers", {"phone": "+77011234567", "limit": 5})
        check(seen[-1].url.path == "/api/subscribers" and seen[-1].url.params["phone"] == "+77011234567",
              "search_subscribers(phone) -> /subscribers")

        print("Raw request safety")
        await c.call_tool("uchat_raw_request", {"method": "GET", "endpoint": "/api/flow/bot-users-count"})
        check(str(seen[-1].url) == "https://uchat.test/api/flow/bot-users-count", "'/api' prefix normalised")
        for bad in ["https://evil.com/x", "//evil.com/x", "/flow/../../x", "/flow/tags?x=1", "/user/change-password"]:
            n = len(seen)
            r = await c.call_tool("uchat_raw_request", {"method": "POST", "endpoint": bad}, raise_on_error=False)
            check(r.is_error and len(seen) == n, f"rejected endpoint {bad!r}")

        print("Read-only mode")
        server.SETTINGS = server.SETTINGS.model_copy(update={"read_only": True})
        n = len(seen)
        r = await c.call_tool("send_text_message", {"user_ns": "f1u1", "text": "x"}, raise_on_error=False)
        check(r.is_error and "READ_ONLY" in _text(r) and len(seen) == n, "writes blocked")
        await c.call_tool("whoami", {})
        check(len(seen) == n + 1, "reads still allowed")


async def live() -> None:
    if not os.getenv("UCHAT_API_TOKEN"):
        from dotenv import load_dotenv
        load_dotenv()
    if not os.getenv("UCHAT_API_TOKEN"):
        sys.exit("UCHAT_API_TOKEN is not set (env or .env)")
    import server
    from fastmcp import Client

    async with Client(server.mcp) as c:
        for name, args in [("whoami", {}), ("list_tags", {"limit": 5}),
                           ("list_user_fields", {"limit": 5}), ("list_flows", {"limit": 5}),
                           ("search_subscribers", {"limit": 1})]:
            r = await c.call_tool(name, args, raise_on_error=False)
            txt = _text(r)
            check(not r.is_error, name, txt[:400])
            if not r.is_error:
                print("     ", txt[:300].replace("\n", " "))


async def remote(url: str, token: str | None) -> None:
    from fastmcp import Client

    async with Client(url, auth=token) as c:
        tools = await c.list_tools()
        check(len(tools) >= 18, f"remote list_tools ({len(tools)} tools)")
        r = await c.call_tool("whoami", {}, raise_on_error=False)
        print("      whoami:", _text(r)[:300].replace("\n", " "))
        check(True, "remote call_tool round-trip (result may be an API error if no token)")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["offline", "live", "remote"])
    p.add_argument("--url", default="http://127.0.0.1:8000/mcp")
    p.add_argument("--token", default=os.getenv("MCP_AUTH_TOKEN"))
    a = p.parse_args()
    if a.mode == "offline":
        asyncio.run(offline())
    elif a.mode == "live":
        asyncio.run(live())
    else:
        asyncio.run(remote(a.url, a.token))
    print(f"\n{'ALL CHECKS PASSED' if _failures == 0 else f'{_failures} CHECK(S) FAILED'}")
    sys.exit(1 if _failures else 0)


if __name__ == "__main__":
    main()
