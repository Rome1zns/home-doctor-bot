"""UChat MCP server.

A Model Context Protocol server that exposes the UChat REST API
(https://www.uchat.com.au/api, OpenAPI spec: /default-api-docs/api-docs.json)
as strictly typed MCP tools.

Transports:
    python server.py                                   # stdio (Claude Code / Cursor)
    python server.py --transport http --port 8000      # streamable HTTP at /mcp
    python server.py --transport sse --port 8000       # legacy SSE at /sse

Environment:
    UCHAT_API_TOKEN   (required for API calls) bearer token from UChat -> API Keys
    UCHAT_BASE_URL    default https://www.uchat.com.au/api (partners: https://<domain>/api)
    See .env.example for the full list.
"""

from __future__ import annotations

import argparse
import asyncio
import email.utils
import hmac
import json
import logging
import os
import random
import re
import sys
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

import httpx
from dotenv import load_dotenv
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken, TokenVerifier
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.requests import Request
from starlette.responses import JSONResponse

# Load only the .env next to this file (never a parent project's .env).
# Real environment variables take precedence over .env values.
load_dotenv(Path(__file__).resolve().with_name(".env"), override=False)

__version__ = "1.0.0"

# Logs MUST go to stderr: stdout is the JSON-RPC channel in stdio mode.
logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    stream=sys.stderr,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("uchat-mcp")


# --------------------------------------------------------------------------- #
# Settings
# --------------------------------------------------------------------------- #
def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, default))
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


class Settings(BaseModel):
    """Runtime configuration, read from environment variables (and .env)."""

    api_token: str | None = None
    base_url: str = "https://www.uchat.com.au/api"
    timeout: float = 30.0
    max_retries: int = 3
    max_retry_wait: float = 30.0
    max_concurrency: int = 5
    read_only: bool = False
    max_response_chars: int = 200_000

    @classmethod
    def from_env(cls) -> Settings:
        token = (os.getenv("UCHAT_API_TOKEN") or "").strip() or None
        base = (os.getenv("UCHAT_BASE_URL") or "https://www.uchat.com.au/api").strip()
        return cls(
            api_token=token,
            base_url=base.rstrip("/"),
            timeout=_env_float("UCHAT_TIMEOUT", 30.0),
            max_retries=max(0, _env_int("UCHAT_MAX_RETRIES", 3)),
            max_retry_wait=_env_float("UCHAT_MAX_RETRY_WAIT", 30.0),
            max_concurrency=max(1, _env_int("UCHAT_MAX_CONCURRENCY", 5)),
            read_only=_env_bool("UCHAT_READ_ONLY", False),
            max_response_chars=max(1000, _env_int("UCHAT_MAX_RESPONSE_CHARS", 200_000)),
        )


# --------------------------------------------------------------------------- #
# HTTP client
# --------------------------------------------------------------------------- #
_STATUS_HINTS: dict[int, str] = {
    400: "The request was rejected by UChat. Check required fields and identifier "
    "formats (user_ns, tag_ns, var_ns, sub_flow_ns).",
    401: "Authentication failed. UCHAT_API_TOKEN is missing, invalid or revoked. "
    "Create a new token in UChat: profile menu -> API Keys.",
    403: "The token lacks the required scope. Subscriber/tag/field/sending endpoints "
    "need 'Manage Flow' (token bound to a bot); workspace endpoints like /team-flows "
    "need 'Manage Team'.",
    404: "Not found: the entity (subscriber, tag, field, flow) does not exist in the "
    "bot this token belongs to, or the endpoint path is wrong.",
    405: "HTTP method not allowed for this endpoint. Check the method in the UChat "
    "OpenAPI spec.",
    422: "Validation failed. See 'errors' for the offending fields.",
    429: "Rate limit exceeded and retries were exhausted. Wait before retrying and "
    "reduce request frequency.",
    500: "UChat internal server error. Retry later; if it persists, the payload may "
    "be triggering a server-side bug.",
    502: "UChat gateway error. Retry later.",
    503: "UChat is temporarily unavailable. Retry later.",
    504: "UChat gateway timeout. Retry later.",
}

_RATE_LIMIT_HEADERS = (
    "retry-after",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
)


class UChatAPIError(Exception):
    """Raised for any non-2xx response or transport failure."""

    def __init__(
        self,
        status: int | None,
        method: str,
        path: str,
        message: str,
        details: Any = None,
        headers: dict[str, str] | None = None,
        kind: str = "network error",
    ) -> None:
        self.kind = kind
        self.status = status
        self.method = method
        self.path = path
        self.message = message
        self.details = details
        self.headers = headers or {}
        super().__init__(self.to_llm_text())

    def to_llm_text(self) -> str:
        status = f"HTTP {self.status}" if self.status else self.kind
        lines = [f"UChat API error ({status}) on {self.method} {self.path}: {self.message}"]
        if self.details not in (None, "", {}, []):
            details = self.details
            if not isinstance(details, str):
                details = json.dumps(details, ensure_ascii=False)
            lines.append(f"Details: {details[:2000]}")
        if self.headers:
            lines.append(
                "Rate-limit headers: "
                + ", ".join(f"{k}={v}" for k, v in self.headers.items())
            )
        if self.status in _STATUS_HINTS:
            lines.append(f"Hint: {_STATUS_HINTS[self.status]}")
        return "\n".join(lines)


def _parse_retry_after(value: str | None) -> float | None:
    """Parse a Retry-After header (delta-seconds or HTTP-date)."""
    if not value:
        return None
    value = value.strip()
    try:
        return max(0.0, float(value))
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(value)
        return max(0.0, dt.timestamp() - time.time())
    except (TypeError, ValueError):
        return None


class UChatClient:
    """Single shared async client for the UChat REST API.

    * Bearer auth + JSON headers on every request.
    * Timeouts, bounded concurrency.
    * 429 handling: honours Retry-After, exponential backoff with jitter.
    * Transient 502/503/504 and network errors are retried for GET only
      (non-idempotent POST/PUT/DELETE are never replayed unless UChat
      explicitly said 429, i.e. the request was not processed).
    """

    def __init__(
        self,
        settings: Settings,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings
        headers = {
            "Accept": "application/json",
            "User-Agent": f"uchat-mcp/{__version__}",
        }
        if settings.api_token:
            headers["Authorization"] = f"Bearer {settings.api_token}"
        self._http = httpx.AsyncClient(
            base_url=settings.base_url + "/",
            headers=headers,
            timeout=httpx.Timeout(settings.timeout, connect=min(10.0, settings.timeout)),
            transport=transport,
            follow_redirects=False,
        )
        self._sem = asyncio.Semaphore(settings.max_concurrency)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: Any = None,
    ) -> Any:
        method = method.upper()
        if not self.settings.api_token:
            raise UChatAPIError(
                None,
                method,
                path,
                "UCHAT_API_TOKEN is not configured on the MCP server.",
                details="Set UCHAT_API_TOKEN in the environment or .env and restart "
                "the server.",
                kind="configuration error",
            )
        clean_params = (
            {k: v for k, v in params.items() if v is not None} if params else None
        )
        rel = path.lstrip("/")
        attempt = 0
        while True:
            attempt += 1
            try:
                async with self._sem:
                    resp = await self._http.request(
                        method,
                        rel,
                        params=clean_params,
                        json=json_body if json_body is not None else None,
                    )
            except httpx.TimeoutException as exc:
                if method == "GET" and attempt <= self.settings.max_retries:
                    await asyncio.sleep(self._backoff(attempt))
                    continue
                raise UChatAPIError(
                    None,
                    method,
                    path,
                    f"Request timed out after {self.settings.timeout}s "
                    f"({type(exc).__name__}).",
                    details="For write requests the action MAY have been applied; "
                    "verify state before retrying.",
                ) from exc
            except httpx.HTTPError as exc:
                if method == "GET" and attempt <= self.settings.max_retries:
                    await asyncio.sleep(self._backoff(attempt))
                    continue
                raise UChatAPIError(
                    None, method, path, f"{type(exc).__name__}: {exc}"
                ) from exc

            status = resp.status_code
            if status == 429 and attempt <= self.settings.max_retries:
                wait = _parse_retry_after(resp.headers.get("retry-after"))
                wait = self._backoff(attempt) if wait is None else wait
                wait = min(wait, self.settings.max_retry_wait)
                log.warning(
                    "UChat 429 on %s %s, retry %d/%d in %.1fs",
                    method, path, attempt, self.settings.max_retries, wait,
                )
                await asyncio.sleep(wait)
                continue
            if (
                status in (502, 503, 504)
                and method == "GET"
                and attempt <= self.settings.max_retries
            ):
                await asyncio.sleep(self._backoff(attempt))
                continue
            return self._handle_response(resp, method, path)

    def _backoff(self, attempt: int) -> float:
        base = min(self.settings.max_retry_wait, 0.5 * (2 ** (attempt - 1)))
        return base + random.uniform(0, base / 2)

    def _handle_response(self, resp: httpx.Response, method: str, path: str) -> Any:
        try:
            payload: Any = resp.json() if resp.content else None
        except ValueError:
            payload = None

        if resp.is_success:
            if payload is None:
                text = resp.text
                if not text:
                    return {"status": "ok", "http_status": resp.status_code}
                return {
                    "http_status": resp.status_code,
                    "raw": text[: self.settings.max_response_chars],
                }
            return self._truncate(payload)

        message = f"{resp.status_code} {resp.reason_phrase}"
        details: Any = None
        if isinstance(payload, dict):
            message = str(
                payload.get("message") or payload.get("error") or payload.get("msg")
                or message
            )
            rest = {k: v for k, v in payload.items() if k not in ("message",)}
            details = rest or None
        elif payload is not None:
            details = payload
        else:
            text = resp.text.strip()
            if text:
                # Strip HTML (e.g. framework error pages) to keep it readable.
                text = re.sub(r"<[^>]+>", " ", text)
                details = re.sub(r"\s+", " ", text)[:500]
        rl_headers = {
            h: resp.headers[h] for h in _RATE_LIMIT_HEADERS if h in resp.headers
        }
        raise UChatAPIError(resp.status_code, method, path, message, details, rl_headers)

    def _truncate(self, payload: Any) -> Any:
        dumped = json.dumps(payload, ensure_ascii=False)
        limit = self.settings.max_response_chars
        if len(dumped) <= limit:
            return payload
        return {
            "truncated": True,
            "note": f"Response was {len(dumped)} chars; truncated to {limit}. "
            "Use smaller 'limit' / filters to get complete data.",
            "partial_json": dumped[:limit],
        }


# --------------------------------------------------------------------------- #
# Server wiring
# --------------------------------------------------------------------------- #
SETTINGS = Settings.from_env()
_client: UChatClient | None = None
# Test hook: an httpx transport (e.g. httpx.MockTransport) to use instead of the network.
HTTP_TRANSPORT: httpx.AsyncBaseTransport | None = None


@asynccontextmanager
async def lifespan(_server: FastMCP) -> AsyncIterator[dict[str, Any]]:
    global _client
    _client = UChatClient(SETTINGS, transport=HTTP_TRANSPORT)
    if not SETTINGS.api_token:
        log.warning("UCHAT_API_TOKEN is not set: tools will return a configuration error.")
    log.info(
        "UChat client ready (base_url=%s, read_only=%s)",
        SETTINGS.base_url, SETTINGS.read_only,
    )
    try:
        yield {}
    finally:
        await _client.aclose()
        _client = None


class StaticBearerVerifier(TokenVerifier):
    """Protects the HTTP transport with a single shared bearer token (MCP_AUTH_TOKEN)."""

    def __init__(self, token: str) -> None:
        super().__init__()
        self._token = token

    async def verify_token(self, token: str) -> AccessToken | None:
        if token and hmac.compare_digest(token.encode(), self._token.encode()):
            return AccessToken(token=token, client_id="mcp-client", scopes=[])
        return None


_MCP_AUTH_TOKEN = (os.getenv("MCP_AUTH_TOKEN") or "").strip() or None

mcp = FastMCP(
    name="uchat",
    version=__version__,
    instructions=(
        "Tools for the UChat chatbot platform REST API. Key identifiers: "
        "user_ns = subscriber id inside UChat (get it via search_subscribers); "
        "user_id = the subscriber's id in the channel (WhatsApp phone id, Instagram id...); "
        "tag_ns / var_ns / sub_flow_ns = ids of tags, custom user fields and sub flows "
        "(get them via list_tags, list_user_fields, list_flows). Most tools also accept "
        "human-readable names instead of *_ns ids. flow_ns identifies a whole bot "
        "(list_bots). The API token is bound to ONE bot, so subscriber/tag/field tools "
        "operate inside that bot. Prefer dedicated tools; use uchat_raw_request only for "
        "endpoints not covered."
    ),
    lifespan=lifespan,
    auth=StaticBearerVerifier(_MCP_AUTH_TOKEN) if _MCP_AUTH_TOKEN else None,
    mask_error_details=True,
)


@mcp.custom_route("/health", methods=["GET"])
async def health(_request: Request) -> JSONResponse:
    return JSONResponse(
        {"status": "ok", "service": "uchat-mcp", "version": __version__,
         "token_configured": bool(SETTINGS.api_token)}
    )


async def _call(
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
) -> Any:
    """Call UChat and convert every failure into a readable ToolError."""
    if _client is None:
        raise ToolError("UChat client is not initialised (server lifespan not running).")
    if SETTINGS.read_only and method.upper() != "GET":
        raise ToolError(
            f"Blocked: server runs with UCHAT_READ_ONLY=true, refusing {method} {path}."
        )
    try:
        return await _client.request(method, path, params=params, json_body=json_body)
    except UChatAPIError as exc:
        log.info("UChat error: %s %s -> %s", method, path, exc.status)
        raise ToolError(exc.to_llm_text()) from exc
    except Exception as exc:  # never crash the server
        log.exception("Unexpected error calling UChat")
        raise ToolError(f"Unexpected error calling UChat {method} {path}: {exc!r}") from exc


def _exactly_one(**kwargs: Any) -> tuple[str, Any]:
    given = {k: v for k, v in kwargs.items() if v not in (None, "")}
    if len(given) != 1:
        names = " / ".join(kwargs)
        raise ToolError(f"Provide exactly one of: {names} (got {len(given)}).")
    return next(iter(given.items()))


def _drop_none(d: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


# Reusable annotated types --------------------------------------------------- #
UserNs = Annotated[
    str,
    Field(min_length=1, description="Subscriber user_ns (UChat id, e.g. 'f123u456'). "
          "Get it from search_subscribers."),
]
Limit = Annotated[int, Field(ge=1, le=100, description="Items per page (1-100).")]
Page = Annotated[int, Field(ge=1, le=100, description="Page number, starting at 1.")]

READ = {"readOnlyHint": True, "openWorldHint": True}
WRITE = {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": True}
WRITE_IDEMPOTENT = {**WRITE, "idempotentHint": True}
DESTRUCTIVE = {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True}


# --------------------------------------------------------------------------- #
# Account
# --------------------------------------------------------------------------- #
@mcp.tool(annotations=READ)
async def whoami() -> dict[str, Any]:
    """Check that the UChat API token works and return the owning user (GET /me).

    Use this first when other tools fail with 401/403, or to confirm configuration.
    """
    return await _call("GET", "/me")


# --------------------------------------------------------------------------- #
# Subscribers
# --------------------------------------------------------------------------- #
Channel = Literal[
    "facebook", "instagram", "whatsapp_cloud", "whatsapp", "google", "telegram",
    "tiktok", "line", "viber", "vk", "wechat", "web", "apichat",
]
YesNo = Literal["yes", "no"]


@mcp.tool(annotations=READ)
async def search_subscribers(
    user_ns: Annotated[str | None, Field(description="Exact UChat user_ns. If set, "
                       "returns that single subscriber (other filters ignored).")] = None,
    user_id: Annotated[str | None, Field(description="Exact channel user id (e.g. "
                       "WhatsApp/Instagram/Facebook user id). If set, returns that "
                       "single subscriber.")] = None,
    name: Annotated[str | None, Field(description="Search by subscriber name "
                    "(partial match).")] = None,
    phone: Annotated[str | None, Field(description="Search by phone, e.g. "
                     "'+77011234567'.")] = None,
    email: Annotated[str | None, Field(description="Search by email.")] = None,
    tag_ns: Annotated[str | None, Field(description="Only subscribers having this "
                      "tag_ns (see list_tags).")] = None,
    user_field_ns: Annotated[str | None, Field(description="Custom field var_ns to "
                             "match; requires user_field_value.")] = None,
    user_field_value: Annotated[str | None, Field(description="Value that "
                                "user_field_ns must equal.")] = None,
    is_channel: Annotated[Channel | None, Field(description="Only subscribers from "
                          "this channel.")] = None,
    segment_ns: Annotated[str | None, Field(description="Only subscribers matching "
                          "this segment_ns.")] = None,
    is_interacted_in_last_24h: Annotated[YesNo | None, Field(description="Filter by "
                                         "user interaction within the last 24h "
                                         "(useful for the messaging window).")] = None,
    limit: Limit = 20,
    page: Annotated[int, Field(ge=1, le=1000, description="Page number (1-1000).")] = 1,
) -> dict[str, Any]:
    """Find subscribers (contacts) of the bot.

    Search modes:
    * user_ns  -> GET /subscriber/get-info (exact, single result)
    * user_id  -> GET /subscriber/get-info-by-user-id (exact, single result)
    * otherwise -> GET /subscribers with any combination of name / phone / email /
      tag_ns / custom field / channel / segment filters, paginated.

    Always returns {"data": [subscriber, ...]}. Each subscriber includes user_ns,
    user_id, name, phone, email, tags, user_fields, last_interaction, etc.
    """
    if user_ns:
        sub = await _call("GET", "/subscriber/get-info", params={"user_ns": user_ns})
        return {"data": [sub.get("data", sub) if isinstance(sub, dict) else sub]}
    if user_id:
        sub = await _call("GET", "/subscriber/get-info-by-user-id", params={"user_id": user_id})
        return {"data": [sub.get("data", sub) if isinstance(sub, dict) else sub]}
    if user_field_ns and user_field_value is None:
        raise ToolError("user_field_value is required when user_field_ns is set.")
    params = {
        "name": name, "phone": phone, "email": email, "tag_ns": tag_ns,
        "user_field_ns": user_field_ns, "user_field_value": user_field_value,
        "is_channel": is_channel, "segment_ns": segment_ns,
        "is_interacted_in_last_24h": is_interacted_in_last_24h,
        "limit": limit, "page": page,
    }
    return await _call("GET", "/subscribers", params=params)


@mcp.tool(annotations=READ)
async def get_subscriber(
    user_ns: Annotated[str | None, Field(description="UChat user_ns. Provide this OR "
                       "user_id.")] = None,
    user_id: Annotated[str | None, Field(description="Channel user id (WhatsApp / "
                       "Instagram / Facebook id). Provide this OR user_ns.")] = None,
) -> dict[str, Any]:
    """Get the full card of one subscriber: profile, channel, subscription/opt-in state,
    last interaction, tags and all custom user field values.

    Provide exactly one of user_ns or user_id.
    """
    key, value = _exactly_one(user_ns=user_ns, user_id=user_id)
    if key == "user_ns":
        return await _call("GET", "/subscriber/get-info", params={"user_ns": value})
    return await _call("GET", "/subscriber/get-info-by-user-id", params={"user_id": value})


@mcp.tool(annotations=WRITE)
async def create_subscriber(
    phone: Annotated[str | None, Field(description="Phone in international format, "
                     "e.g. '+77011234567'. phone or email is required.")] = None,
    email: Annotated[str | None, Field(description="Email address. phone or email is "
                     "required.")] = None,
    first_name: str | None = None,
    last_name: str | None = None,
    name: Annotated[str | None, Field(description="Full display name.")] = None,
    gender: Literal["male", "female"] | None = None,
    image: Annotated[str | None, Field(description="Profile image URL.")] = None,
) -> dict[str, Any]:
    """Create a new subscriber in the bot (POST /subscriber/create).

    At least one of phone or email is required. Returns the created subscriber,
    including its new user_ns. Check with search_subscribers first to avoid duplicates.
    """
    if not phone and not email:
        raise ToolError("Provide at least one of phone or email.")
    body = _drop_none({
        "phone": phone, "email": email, "first_name": first_name,
        "last_name": last_name, "name": name, "gender": gender, "image": image,
    })
    return await _call("POST", "/subscriber/create", json_body=body)


@mcp.tool(annotations=WRITE_IDEMPOTENT)
async def update_subscriber(
    user_ns: UserNs,
    first_name: str | None = None,
    last_name: str | None = None,
    name: str | None = None,
    phone: Annotated[str | None, Field(description="International format, e.g. "
                     "'+77011234567'.")] = None,
    email: str | None = None,
    gender: Literal["male", "female"] | None = None,
    image: Annotated[str | None, Field(description="Profile image URL.")] = None,
) -> dict[str, Any]:
    """Update standard profile fields of an existing subscriber (PUT /subscriber/update).

    Only the fields you pass are changed. For custom fields use set_user_field;
    for tags use add_tag / remove_tag.
    """
    body = _drop_none({
        "first_name": first_name, "last_name": last_name, "name": name,
        "phone": phone, "email": email, "gender": gender, "image": image,
    })
    if not body:
        raise ToolError("Nothing to update: pass at least one field besides user_ns.")
    return await _call("PUT", "/subscriber/update", json_body={"user_ns": user_ns, **body})


@mcp.tool(annotations=READ)
async def get_chat_messages(
    user_ns: Annotated[str | None, Field(description="Subscriber user_ns (or pass "
                       "user_id).")] = None,
    user_id: Annotated[str | None, Field(description="Channel user id (or pass "
                       "user_ns).")] = None,
    include_bot: Annotated[bool, Field(description="Include messages sent by the "
                           "bot.")] = True,
    include_note: Annotated[bool, Field(description="Include private agent "
                            "notes.")] = False,
    include_system: Annotated[bool, Field(description="Include system "
                              "messages.")] = False,
    msg_type: Annotated[Literal["image", "audio", "video", "file"] | None,
                        Field(description="Only media messages of this type.")] = None,
    start_time: Annotated[int | None, Field(description="Unix timestamp (seconds), "
                          "not older than ~1 month.")] = None,
    end_time: Annotated[int | None, Field(description="Unix timestamp (seconds).")] = None,
    limit: Limit = 50,
) -> dict[str, Any]:
    """Read a subscriber's conversation history (GET /subscriber/chat-messages).

    Message 'type': in = from user, out = from bot, agent = from human agent,
    note = private note, system = system message. Use it to get context before replying.
    """
    key, value = _exactly_one(user_ns=user_ns, user_id=user_id)
    params = {
        key: value,
        "include_bot": int(include_bot),
        "include_note": int(include_note),
        "include_system": int(include_system),
        "msg_type": msg_type,
        "start_time": start_time,
        "end_time": end_time,
        "limit": limit,
    }
    return await _call("GET", "/subscriber/chat-messages", params=params)


@mcp.tool(annotations=WRITE_IDEMPOTENT)
async def pause_bot(
    user_ns: UserNs,
    minutes: Annotated[int, Field(ge=1, le=525_600, description="How long to pause "
                       "bot automation for this subscriber, in minutes.")],
) -> dict[str, Any]:
    """Pause bot automation for one subscriber (POST /subscriber/pause-bot), e.g. when a
    human agent takes over the conversation."""
    return await _call(
        "POST", "/subscriber/pause-bot", json_body={"user_ns": user_ns, "minutes": minutes}
    )


@mcp.tool(annotations=WRITE_IDEMPOTENT)
async def resume_bot(user_ns: UserNs) -> dict[str, Any]:
    """Resume bot automation for a subscriber previously paused (POST /subscriber/resume-bot)."""
    return await _call("POST", "/subscriber/resume-bot", json_body={"user_ns": user_ns})


# --------------------------------------------------------------------------- #
# Messaging & flows
# --------------------------------------------------------------------------- #
class Button(BaseModel):
    """Button attached to a text/image message."""

    model_config = ConfigDict(extra="allow")
    type: Literal["url", "call", "node", "flow", "buy"] = Field(
        description="url -> open link (needs url); call -> phone call (needs phone, "
        "E.164); node -> go to a node by name (needs target)."
    )
    caption: str = Field(min_length=1, description="Button label.")
    url: str | None = None
    phone: str | None = None
    target: str | None = Field(default=None, description="Node name / node_ns for type=node.")


class ContentMessage(BaseModel):
    """One message of UChat dynamic content (version v1)."""

    model_config = ConfigDict(extra="allow")
    type: Literal["text", "image", "audio", "video", "file", "files", "cards", "delay"]
    text: str | None = Field(default=None, description="Required for type=text.")
    url: str | None = Field(default=None, description="Public media URL; required for "
                            "image/audio/video/file.")
    buttons: list[Button] | None = Field(default=None, max_length=3)
    reply_to_mid: str | None = Field(default=None, description="Reply to a previous "
                                     "message id (Facebook, WhatsApp, TikTok).")
    seconds: int | None = Field(default=None, ge=0, le=10, description="Delay length for "
                                "type=delay.")
    typing: Literal[0, 1] | None = Field(default=None, description="Show typing "
                                         "indicator during delay (1).")
    items: list[dict[str, Any]] | None = Field(default=None, description="For type=files "
                                               "(Facebook only) or cards.")

    @model_validator(mode="after")
    def _check(self) -> ContentMessage:
        if self.type == "text" and not self.text:
            raise ValueError("type=text requires 'text'")
        if self.type in ("image", "audio", "video", "file") and not self.url:
            raise ValueError(f"type={self.type} requires 'url'")
        if self.type == "delay" and self.seconds is None:
            raise ValueError("type=delay requires 'seconds'")
        return self


class ContentAction(BaseModel):
    """Side action executed together with the content."""

    model_config = ConfigDict(extra="allow")
    action: Literal[
        "add_tag", "remove_tag", "set_field_value", "unset_field_value", "add_note", "email"
    ]
    tag_name: str | None = Field(default=None, description="For add_tag/remove_tag; tag "
                                 "must already exist in the bot.")
    field_name: str | None = Field(default=None, description="For set/unset_field_value.")
    value: str | None = Field(default=None, description="For set_field_value.")
    text: str | None = Field(default=None, description="For add_note.")


class QuickReply(BaseModel):
    model_config = ConfigDict(extra="allow")
    type: Literal["node", "url", "dynamic_block_callback"] = "node"
    caption: str = Field(min_length=1)
    target: str | None = Field(default=None, description="Node name / node_ns for type=node.")
    url: str | None = None


@mcp.tool(annotations=WRITE)
async def send_text_message(
    user_ns: UserNs,
    text: Annotated[str, Field(min_length=1, max_length=4096, description="Plain text "
                    "to send.")],
) -> dict[str, Any]:
    """Send a plain text message to a subscriber via their channel
    (POST /subscriber/send-text). Returns {"status": "ok"} on success.

    For media, buttons, quick replies or multiple messages use send_content / send_media.

    Note: on WhatsApp/Instagram/Messenger free-form messages are only delivered within
    the 24h customer-service window; outside it use an approved template
    (uchat_raw_request POST /subscriber/send-whatsapp-template).
    """
    return await _call("POST", "/subscriber/send-text",
                       json_body={"user_ns": user_ns, "content": text})



@mcp.tool(annotations=WRITE)
async def send_content(
    user_ns: UserNs,
    messages: Annotated[list[ContentMessage], Field(min_length=1, max_length=10,
                        description="1-10 messages sent in order.")],
    actions: Annotated[list[ContentAction] | None, Field(max_length=5,
                       description="Up to 5 actions (add_tag, set_field_value, "
                       "add_note...).")] = None,
    quick_replies: Annotated[list[QuickReply] | None, Field(max_length=11,
                             description="Up to 11 quick reply buttons.")] = None,
    send_as_agent: Annotated[bool, Field(description="Send as a human agent instead of "
                             "the bot.")] = False,
) -> dict[str, Any]:
    """Send rich dynamic content (POST /subscriber/send-content, format version v1):
    text with buttons, images, audio, video, files, delays, plus optional actions and
    quick replies.

    Example messages:
      [{"type": "text", "text": "Hi!", "buttons": [{"type": "url", "caption": "Site",
        "url": "https://example.com"}]},
       {"type": "image", "url": "https://example.com/p.jpg"}]

    Note: on WhatsApp/Instagram/Messenger free-form messages are only delivered within
    the 24h customer-service window; outside it use an approved template
    (uchat_raw_request POST /subscriber/send-whatsapp-template).
    """
    content: dict[str, Any] = {
        "messages": [m.model_dump(exclude_none=True) for m in messages],
    }
    if actions:
        content["actions"] = [a.model_dump(exclude_none=True) for a in actions]
    if quick_replies:
        content["quick_replies"] = [q.model_dump(exclude_none=True) for q in quick_replies]
    body: dict[str, Any] = {"user_ns": user_ns, "data": {"version": "v1", "content": content}}
    if send_as_agent:
        body["send_as_agent"] = 1
    return await _call("POST", "/subscriber/send-content", json_body=body)



@mcp.tool(annotations=WRITE)
async def send_media(
    user_ns: UserNs,
    media_type: Literal["image", "audio", "video", "file"],
    url: Annotated[str, Field(pattern=r"^https?://", description="Publicly reachable "
                   "media URL (http/https).")],
    caption: Annotated[str | None, Field(description="Optional text sent right after "
                       "the media.")] = None,
) -> dict[str, Any]:
    """Send one media file (image / audio / video / document) to a subscriber, optionally
    followed by a text caption. Shortcut over send_content."""
    msgs: list[dict[str, Any]] = [{"type": media_type, "url": url}]
    if caption:
        msgs.append({"type": "text", "text": caption})
    body = {"user_ns": user_ns, "data": {"version": "v1", "content": {"messages": msgs}}}
    return await _call("POST", "/subscriber/send-content", json_body=body)


@mcp.tool(annotations=WRITE)
async def send_flow(
    user_ns: UserNs,
    sub_flow_ns: Annotated[str | None, Field(description="Sub flow id (from "
                           "list_flows). Provide this OR flow_name.")] = None,
    flow_name: Annotated[str | None, Field(description="Exact sub flow name. Provide "
                         "this OR sub_flow_ns.")] = None,
) -> dict[str, Any]:
    """Start a sub flow (scenario) for a subscriber.

    * sub_flow_ns -> POST /subscriber/send-sub-flow
    * flow_name   -> POST /subscriber/send-sub-flow-by-flow-name

    In UChat 'flow_ns' identifies the whole bot; individual scenarios are 'sub flows'.
    To restart the bot's main/default flow use send_main_flow.
    """
    key, value = _exactly_one(sub_flow_ns=sub_flow_ns, flow_name=flow_name)
    if key == "sub_flow_ns":
        return await _call("POST", "/subscriber/send-sub-flow",
                           json_body={"user_ns": user_ns, "sub_flow_ns": value})
    return await _call("POST", "/subscriber/send-sub-flow-by-flow-name",
                       json_body={"user_ns": user_ns, "flow_name": value})


@mcp.tool(annotations=WRITE)
async def send_main_flow(user_ns: UserNs) -> dict[str, Any]:
    """Send the bot's main (default) flow to a subscriber (POST /subscriber/send-main-flow)."""
    return await _call("POST", "/subscriber/send-main-flow", json_body={"user_ns": user_ns})


@mcp.tool(annotations=READ)
async def list_flows(
    name: Annotated[str | None, Field(description="Filter by sub flow name.")] = None,
    limit: Limit = 100,
    page: Page = 1,
) -> dict[str, Any]:
    """List sub flows (scenarios) of the token's bot (GET /flow/subflows).

    Returns {"data": [{"name", "sub_flow_ns"}, ...]}. Use sub_flow_ns with send_flow.
    """
    return await _call("GET", "/flow/subflows",
                       params={"name": name, "limit": limit, "page": page})


@mcp.tool(annotations=READ)
async def list_bots(
    name: Annotated[str | None, Field(description="Filter by bot name.")] = None,
    type: Annotated[str | None, Field(description="Channel type filter: web, facebook, "
                    "instagram, whatsapp, whatsapp_cloud, telegram, ...")] = None,
    limit: Limit = 100,
    page: Page = 1,
) -> dict[str, Any]:
    """List all bots (flows) of the workspace (GET /team-flows).

    Requires a token with the 'Manage Team' scope. Returns
    {"data": [{"name", "flow_ns", "type", "linked_label"}, ...]}.
    """
    return await _call("GET", "/team-flows",
                       params={"name": name, "type": type, "limit": limit, "page": page})


# --------------------------------------------------------------------------- #
# Tags & custom fields
# --------------------------------------------------------------------------- #
@mcp.tool(annotations=READ)
async def list_tags(
    name: Annotated[str | None, Field(description="Filter by tag name.")] = None,
    limit: Limit = 100,
    page: Page = 1,
) -> dict[str, Any]:
    """List tags defined in the bot (GET /flow/tags). Returns {"data": [{"name", "tag_ns"}]}."""
    return await _call("GET", "/flow/tags", params={"name": name, "limit": limit, "page": page})


@mcp.tool(annotations=READ)
async def list_user_fields(
    name: Annotated[str | None, Field(description="Filter by field name.")] = None,
    limit: Limit = 100,
    page: Page = 1,
) -> dict[str, Any]:
    """List custom user fields defined in the bot (GET /flow/user-fields).

    Returns {"data": [{"name", "var_ns", "var_type", "description"}]}. Use var_ns or
    name with set_user_field; respect var_type when writing values.
    """
    return await _call("GET", "/flow/user-fields",
                       params={"name": name, "limit": limit, "page": page})


@mcp.tool(annotations=WRITE_IDEMPOTENT)
async def add_tag(
    user_ns: UserNs,
    tag_ns: Annotated[str | None, Field(description="Tag id from list_tags. Provide "
                      "this OR tag_name.")] = None,
    tag_name: Annotated[str | None, Field(description="Existing tag name. Provide this "
                        "OR tag_ns.")] = None,
) -> dict[str, Any]:
    """Add a tag to a subscriber (POST /subscriber/add-tag or /subscriber/add-tag-by-name).

    The tag must already exist in the bot (see list_tags)."""
    key, value = _exactly_one(tag_ns=tag_ns, tag_name=tag_name)
    path = "/subscriber/add-tag" if key == "tag_ns" else "/subscriber/add-tag-by-name"
    return await _call("POST", path, json_body={"user_ns": user_ns, key: value})


@mcp.tool(annotations={**DESTRUCTIVE, "idempotentHint": True})
async def remove_tag(
    user_ns: UserNs,
    tag_ns: Annotated[str | None, Field(description="Tag id. Provide this OR "
                      "tag_name.")] = None,
    tag_name: Annotated[str | None, Field(description="Tag name. Provide this OR "
                        "tag_ns.")] = None,
) -> dict[str, Any]:
    """Remove a tag from a subscriber (DELETE /subscriber/remove-tag or
    /subscriber/remove-tag-by-name)."""
    key, value = _exactly_one(tag_ns=tag_ns, tag_name=tag_name)
    path = "/subscriber/remove-tag" if key == "tag_ns" else "/subscriber/remove-tag-by-name"
    return await _call("DELETE", path, json_body={"user_ns": user_ns, key: value})


@mcp.tool(annotations=WRITE_IDEMPOTENT)
async def set_user_field(
    user_ns: UserNs,
    value: Annotated[str, Field(description="New value as a string. Match the field's "
                     "var_type: numbers as '42', booleans as 'true'/'false', dates as "
                     "'YYYY-MM-DD', datetimes as 'YYYY-MM-DD HH:MM:SS'.")],
    var_ns: Annotated[str | None, Field(description="Field id from list_user_fields. "
                      "Provide this OR field_name.")] = None,
    field_name: Annotated[str | None, Field(description="Exact field name. Provide this "
                          "OR var_ns.")] = None,
) -> dict[str, Any]:
    """Set or update a custom user field value for a subscriber
    (PUT /subscriber/set-user-field or /subscriber/set-user-field-by-name)."""
    key, ident = _exactly_one(var_ns=var_ns, field_name=field_name)
    path = ("/subscriber/set-user-field" if key == "var_ns"
            else "/subscriber/set-user-field-by-name")
    return await _call("PUT", path, json_body={"user_ns": user_ns, key: ident, "value": value})


@mcp.tool(annotations={**DESTRUCTIVE, "idempotentHint": True})
async def clear_user_field(
    user_ns: UserNs,
    var_ns: Annotated[str | None, Field(description="Field id. Provide this OR "
                      "field_name.")] = None,
    field_name: Annotated[str | None, Field(description="Field name. Provide this OR "
                          "var_ns.")] = None,
) -> dict[str, Any]:
    """Clear (unset) a custom user field of a subscriber
    (DELETE /subscriber/clear-user-field or /subscriber/clear-user-field-by-name)."""
    key, ident = _exactly_one(var_ns=var_ns, field_name=field_name)
    path = ("/subscriber/clear-user-field" if key == "var_ns"
            else "/subscriber/clear-user-field-by-name")
    return await _call("DELETE", path, json_body={"user_ns": user_ns, key: ident})


# --------------------------------------------------------------------------- #
# Raw fallback
# --------------------------------------------------------------------------- #
_RAW_DENYLIST = (
    re.compile(r"^/user/change-password$"),
)
_ENDPOINT_RE = re.compile(r"^/[A-Za-z0-9._~\-/{}:@]*$")


def _normalise_endpoint(endpoint: str) -> str:
    ep = endpoint.strip()
    if "://" in ep or ep.startswith("//") or "\\" in ep:
        raise ToolError("endpoint must be a relative API path like '/flow/tags', "
                        "not an absolute URL.")
    if "?" in ep or "#" in ep:
        raise ToolError("Do not put a query string in endpoint; use 'params' instead.")
    if not ep.startswith("/"):
        ep = "/" + ep
    # Users often copy paths including the '/api' prefix that is already in the base URL.
    if ep.startswith("/api/") and SETTINGS.base_url.rstrip("/").endswith("/api"):
        ep = ep[4:]
    if any(seg in (".", "..") for seg in ep.split("/")):
        raise ToolError("Path traversal segments ('.', '..') are not allowed.")
    if not _ENDPOINT_RE.match(ep):
        raise ToolError(f"endpoint contains illegal characters: {endpoint!r}")
    if "{" in ep or "}" in ep:
        raise ToolError("Replace path placeholders like {id} with real values.")
    for pattern in _RAW_DENYLIST:
        if pattern.match(ep):
            raise ToolError(f"Endpoint {ep} is blocked by the MCP server policy.")
    return ep


@mcp.tool(annotations=DESTRUCTIVE)
async def uchat_raw_request(
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"],
    endpoint: Annotated[str, Field(min_length=2, description="Relative path from the "
                        "UChat OpenAPI spec, e.g. '/flow/bot-fields', "
                        "'/subscriber/send-whatsapp-template', '/team/labels'. No host, "
                        "no query string.")],
    params: Annotated[dict[str, str | int | float | bool] | None, Field(
        description="Query string parameters.")] = None,
    json_body: Annotated[dict[str, Any] | list[Any] | None, Field(
        description="JSON request body (also used by UChat DELETE endpoints).")] = None,
) -> Any:
    """Call any UChat REST endpoint not covered by the dedicated tools.

    The request always goes to UCHAT_BASE_URL with the configured token (absolute URLs
    are rejected, so the token cannot leak to other hosts). Spec:
    https://www.uchat.com.au/api (Swagger UI). Examples:
      GET  /flow/bot-users-count
      POST /whatsapp-template/list            json_body={}
      POST /subscriber/send-whatsapp-template json_body={"user_ns": "...", "content":
           {"namespace": "...", "name": "...", "lang": "ru", "params": {"BODY_{{1}}": "x"}}}
      POST /subscriber/add-tags-by-name       json_body={"user_ns": "...",
           "data": [{"tag_name": "a"}, {"tag_name": "b"}]}
    Prefer dedicated tools when available. Write methods are blocked when the server
    runs with UCHAT_READ_ONLY=true.
    """
    ep = _normalise_endpoint(endpoint)
    return await _call(method, ep, params=params, json_body=json_body)


# --------------------------------------------------------------------------- #
# Entrypoint
# --------------------------------------------------------------------------- #
def _is_loopback(host: str) -> bool:
    return host in {"127.0.0.1", "localhost", "::1"}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="UChat MCP server")
    parser.add_argument(
        "--transport",
        choices=["stdio", "http", "streamable-http", "sse"],
        default=os.getenv("MCP_TRANSPORT", "stdio"),
        help="stdio (default) for local clients; http/streamable-http or sse for remote.",
    )
    parser.add_argument("--host", default=os.getenv("MCP_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.getenv("MCP_PORT", "8000")))
    parser.add_argument("--path", default=os.getenv("MCP_PATH"),
                        help="URL path (default /mcp for http, /sse for sse).")
    parser.add_argument(
        "--allow-unauthenticated", action="store_true",
        default=_env_bool("MCP_ALLOW_UNAUTHENTICATED", False),
        help="Allow HTTP transport on a non-loopback host without MCP_AUTH_TOKEN.",
    )
    args = parser.parse_args(argv)

    if args.transport == "stdio":
        mcp.run(transport="stdio", show_banner=False)
        return

    transport = "http" if args.transport == "streamable-http" else args.transport
    if not _MCP_AUTH_TOKEN and not _is_loopback(args.host):
        if not args.allow_unauthenticated:
            log.error(
                "Refusing to expose the UChat token over %s on %s without MCP_AUTH_TOKEN. "
                "Set MCP_AUTH_TOKEN (recommended) or pass --allow-unauthenticated.",
                transport, args.host,
            )
            sys.exit(2)
        log.warning("HTTP transport is UNAUTHENTICATED on %s:%s", args.host, args.port)

    kwargs: dict[str, Any] = {"host": args.host, "port": args.port}
    if args.path:
        kwargs["path"] = args.path
    allowed_hosts = [h.strip() for h in os.getenv("MCP_ALLOWED_HOSTS", "").split(",") if h.strip()]
    if allowed_hosts:
        kwargs["allowed_hosts"] = allowed_hosts
    mcp.run(transport=transport, **kwargs)


if __name__ == "__main__":
    main()
