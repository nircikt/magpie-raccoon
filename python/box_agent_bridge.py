#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""常驻 Python sidecar：与官方 box-agent 同栈出网，向 Node 侧提供 NDJSON 协议。

发布路径：插件根目录 ``python/box_agent_bridge.py``（工作区开发路径
``magpie-raccoon/python/box_agent_bridge.py``）。仅依赖标准库 + ``openai==2.8.0``
（其自带 ``httpx``）；无其它第三方依赖。

协议（stdin/stdout 均为 NDJSON，UTF-8，一行一帧，常驻进程串行处理，stdin EOF 干净退出）::

    请求: {"id":"...","url":"...","method":"POST","headers":{...},"body":{...},"timeout_s":1200.0}
    响应: {"id":"...","type":"headers","status":200,"headers":[[name,value],...]}
          {"id":"...","type":"chunk","data":"<utf-8 文本块>"}
          {"id":"...","type":"end"}
          {"id":"...","type":"error","code":"...","message":"..."}

stderr 仅写脱敏诊断日志，绝不写协议帧。

实现说明 / 与官方 seq=310 的差异：
1. 默认走 ``openai.AsyncOpenAI`` 2.8.0 的
   ``chat.completions.with_raw_response.create(**params, extra_headers=...)``
   （对齐 ``box_agent/llm/openai_client.py:747-759,950,1376`` 与官方 PYZ 字节码：
   agent/client 头必须走 ``extra_headers``，绝不可放进 AsyncOpenAI 的
   ``default_headers``，否则 ``X-Stainless-Async`` 会从第 14 位掉到第 22 位）。
   底层为 ``httpx 0.28.1`` / ``httpcore 1.0.9`` / ``anyio 4.11.0`` /
   ``h11 0.16.0``（与官方 PYZ 指纹一致）。``with_raw_response`` 设置
   ``X-Stainless-Raw-Response: true`` 且跳过 SDK 的响应体解析，SSE 原始字节
   由 ``http_response.aiter_bytes()`` 按收包顺序透传。
2. 本地环回实测（openai 2.8.0 + httpx 0.29.0，Python 3.13）：SDK 产出的
   26 项头名大小写与 wire order 与 MITM seq=310 **逐字节一致**。仅
   ``X-Stainless-Runtime-Version`` 取决于运行机 Python 版本；本桥通过
   ``OfficialAsyncOpenAI`` 子类将 SDK 指纹头钉在官方基线
   （2.8.0 / Windows / other:amd64 / CPython / 3.12.13 / AsyncOpenAI/Python 2.8.0 /
   X-Stainless-Async: async:asyncio），因此跨 Python 版本仍保持与 seq=310 一致。
   若需在非 Windows 主机上对齐当地抓包，可用环境变量覆盖基线值。
3. 若运行机未安装 ``openai``，或设置 ``RACCOON_BRIDGE_TRANSPORT=httpx``，
   自动回退到 ``httpx.AsyncClient`` 手工按附录 A 精确顺序构造头；仍保持
   User-Agent / X-Stainless-* / x-client-* 与 SDK 2.8.0 基线同步。两条路径的
   出网头序、大小写、TLS 栈（httpx/httpcore）一致；差异仅在 SDK 内部请求
   组装与重试策略（本桥两条路径均禁用重试）。
4. TLS 对齐：启动前若官方
   ``D:\@raccoonoffice-desktop\resources\box-agent-runtime\bin\_internal``
   存在，先 ``os.add_dll_directory(...)`` + ``sys.path.insert(0, ...)`` 再加载
   ``ssl``/``httpx``，使 OpenSSL 对齐官方 3.5.5（runtime-report.md §5.1）；
   可用 ``RACCOON_BRIDGE_OFFICIAL_INTERNAL`` 覆盖、``RACCOON_BRIDGE_TLS_ALIGN=0``
   关闭。推荐解释器为 ``runtime/python/cpython-3.12.13-windows-x86_64-none/python.exe``
   配 ``PYTHONPATH=runtime/py312/Lib/site-packages``；此时 Python/SDK/httpx 版本
   与官方逐项一致，JA3/JA4 亦同栈。
5. 响应头数组 ``headers`` 保留原始顺序与大小写，值采用 latin-1 解码
   （与 httpx 一致，1:1 保留原始头字节，Node 侧可用 latin-1 还原）。
   ``chunk.data`` 为原始 SSE 字节按增量 UTF-8 解码后的文本块，拼接所有
   chunk 即完整 SSE 原文（含 ``data: [DONE]\\n\\n``）。
6. 错误（429 / 200109 / 200113 / 403 / 470 / 5xx 等）先原样发 ``headers``
   事件，再发 ``error``（code="http_error"，message 为原始响应体文本）；
   **不重试、不换号、不改写**。

环境变量：
    RACCOON_BRIDGE_TRANSPORT    sdk（默认）| httpx
    RACCOON_BRIDGE_REPLAY       <sse 抓包文件>，离线回放，不触网
    RACCOON_BRIDGE_REPLAY_LINE  JSONL 快照行号（默认 3）
    RACCOON_BRIDGE_DEBUG        1 开启详细脱敏诊断
    RACCOON_BRIDGE_PYTHON / RACCOON_BRIDGE_SCRIPT  由 Node 侧使用，本桥不消费
    RACCOON_SDK_VERSION / RACCOON_CPYTHON_VERSION / RACCOON_STAINLESS_OS /
        RACCOON_STAINLESS_ARCH  仅在需要对齐另一平台抓包时覆盖 SDK 指纹基线
"""

from __future__ import annotations

# 官方 OpenSSL 3.5.5 对齐（runtime-report.md §5.1）：必须在 import asyncio /
# ssl / httpx 之前执行 add_dll_directory + sys.path.insert（asyncio 会预加载
# ssl），使 TLS ClientHello 与官方 box-agent 同栈。RACCOON_BRIDGE_TLS_ALIGN=0
# 可关闭；RACCOON_BRIDGE_OFFICIAL_INTERNAL 可覆盖目录。
import os
import sys


def _normalize_no_proxy() -> None:
    """httpx 0.28 的 NO_PROXY 解析遇到 IPv6 方括号条目（如 [::1]）会抛
    InvalidURL: Invalid port: ':1]'；去掉方括号保留语义，其余代理选择不变。"""
    for key in ("NO_PROXY", "no_proxy"):
        raw = os.environ.get(key)
        if not raw:
            continue
        parts = []
        for item in raw.split(","):
            p = item.strip()
            if p.startswith("[") and p.endswith("]"):
                p = p[1:-1]
            if p:
                parts.append(p)
        os.environ[key] = ",".join(parts)


_normalize_no_proxy()

OFFICIAL_INTERNAL_DEFAULT = r"D:\@raccoonoffice-desktop\resources\box-agent-runtime\bin\_internal"


def _align_official_tls() -> str | None:
    if os.environ.get("RACCOON_BRIDGE_TLS_ALIGN", "1") == "0":
        return None
    # 官方 _internal 内是 cp312 C 扩展；非 3.12 解释器加载会触发 python312.dll 冲突。
    if sys.version_info[:2] != (3, 12):
        return None
    internal = os.environ.get("RACCOON_BRIDGE_OFFICIAL_INTERNAL") or OFFICIAL_INTERNAL_DEFAULT
    if not internal or not os.path.isdir(internal):
        return None
    if hasattr(os, "add_dll_directory"):
        try:
            os.add_dll_directory(internal)
        except OSError:
            pass
    if internal not in sys.path:
        sys.path.insert(0, internal)
    return internal


OFFICIAL_TLS_DIR = _align_official_tls()

import asyncio
import codecs
import json
import re
import signal
import time
from collections import OrderedDict
from typing import Any
from urllib.parse import urlsplit

BRIDGE_VERSION = "1.0.0"
SDK_VERSION = os.environ.get("RACCOON_SDK_VERSION", "2.8.0")
CPYTHON_VERSION = os.environ.get("RACCOON_CPYTHON_VERSION", "3.12.13")
STAINLESS_OS = os.environ.get("RACCOON_STAINLESS_OS", "Windows")
STAINLESS_ARCH = os.environ.get("RACCOON_STAINLESS_ARCH", "other:amd64")
DEBUG = os.environ.get("RACCOON_BRIDGE_DEBUG") == "1"
MAX_ERROR_BODY_BYTES = 16 * 1024 * 1024

# MITM seq=310 官方主对话的 26 项头（附录 A），Host / Accept-Encoding /
# Connection 由 httpx/httpcore 生成，Content-Length 由 httpx 追加。
OFFICIAL_HEADER_ORDER = (
    "Host",
    "Accept-Encoding",
    "Connection",
    "Accept",
    "Content-Type",
    "User-Agent",
    "X-Stainless-Lang",
    "X-Stainless-Package-Version",
    "X-Stainless-OS",
    "X-Stainless-Arch",
    "X-Stainless-Runtime",
    "X-Stainless-Runtime-Version",
    "Authorization",
    "X-Stainless-Async",
    "X-RACCOON-Session-ID",
    "X-RACCOON-Turn-ID",
    "X-RACCOON-Title",
    "x-client-name",
    "x-client-platform",
    "x-client-version",
    "x-client-os-version",
    "x-client-channel",
    "X-Stainless-Raw-Response",
    "x-stainless-retry-count",
    "x-stainless-read-timeout",
    "Content-Length",
)

# Node 侧允许透传的官方 chat 头（其余头一律丢弃）。
ALLOWED_NODE_HEADERS = frozenset({
    "X-RACCOON-Session-ID",
    "X-RACCOON-Turn-ID",
    "X-RACCOON-Title",
    "x-client-name",
    "x-client-platform",
    "x-client-version",
    "x-client-os-version",
    "x-client-channel",
    "Cookie",
})

# 四项负向头（官方主对话 seq=310 与全量 329 请求中均不应在 chat 路径出现）：
# ANY 路径、ANY 大小写变体一律禁止出网（fail-closed）。
NEGATIVE_HEADERS = frozenset({
    "X-RACCOON-Call-Kind",
    "x-client-device-id",
    "X-Raccoon-Runtime-Id",
    "X-Raccoon-Language",
})
NEGATIVE_HEADERS_LOWER = frozenset(name.lower() for name in NEGATIVE_HEADERS)

CANONICAL_BODY_KEYS = ("messages", "model", "max_tokens", "raccoon_thinking_level")
# SDK create() 的显式形参仅这三项；raccoon_thinking_level 及额外官方键通过
# extra_body 合并到末尾，仍保持 messages, model, max_tokens, raccoon_thinking_level 顺序。
SDK_DIRECT_BODY_KEYS = ("messages", "model", "max_tokens")
FORBIDDEN_BODY_KEYS = frozenset({"stream", "stream_options", "reasoning_effort"})

CLIENT_DEFAULTS: tuple[tuple[str, str], ...] = (
    ("x-client-name", "@raccoon/office-desktop"),
    ("x-client-platform", "desktop-windows-x64"),
    ("x-client-version", "v1.3.9"),
    ("x-client-os-version", "10.0.22631"),
    ("x-client-channel", "official"),
)

_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"), r"\1[redacted]"),
    (re.compile(r"(?i)\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"), "[redacted-jwt]"),
    (re.compile(r"(?i)(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;\"']+"), r"\1[redacted]"),
    (re.compile(r"(?i)(cookie\s*[:=]\s*)[^\r\n;,]+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b(INGRESSCOOKIE|mSessionId|access_token|refresh_token|auth_token|api_key|token)\s*=\s*[^;\s\r\n\"']+"), r"\1=[redacted]"),
)


class BridgeError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def redact(text: str) -> str:
    """对诊断日志做子串级脱敏：Authorization / Bearer / JWT / Cookie / token。"""
    out = text
    for pattern, replacement in _REDACT_PATTERNS:
        out = pattern.sub(replacement, out)
    return out


def log(event: str, req_id: str = "-", **fields: Any) -> None:
    safe = {"ts": round(time.time(), 3), "id": req_id, "event": event}
    for k, v in fields.items():
        safe[k] = redact(str(v)) if isinstance(v, str) else v
    try:
        sys.stderr.write("[bridge] " + json.dumps(safe, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def emit(frame: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def wire_header_value(value: str) -> str:
    """将 Node 传入的 UTF-8 头值映射为 httpx 可编码的 latin-1 字符串。

    httpx 以 latin-1 编码头值；把 UTF-8 字节逐字节映射到 latin-1 码位，可让
    非 ASCII 标题（如中文会话名）产出与官方 Python ``_agent_headers`` 相同的
    UTF-8 原始头字节。
    """
    if not isinstance(value, str):
        raise BridgeError("protocol", "header value must be a string")
    try:
        value.encode("latin-1")
        return value
    except UnicodeEncodeError:
        return value.encode("utf-8").decode("latin-1")


def header_get_ci(headers: dict[str, Any], name: str) -> Any:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return None


def sdk_default_headers(token: str) -> OrderedDict[str, str]:
    """SDK 2.8.0 默认头段（seq=310 第 4–14 项），顺序与大小写钉死为官方基线。"""
    return OrderedDict((
        ("Accept", "application/json"),
        ("Content-Type", "application/json"),
        ("User-Agent", f"AsyncOpenAI/Python {SDK_VERSION}"),
        ("X-Stainless-Lang", "python"),
        ("X-Stainless-Package-Version", SDK_VERSION),
        ("X-Stainless-OS", STAINLESS_OS),
        ("X-Stainless-Arch", STAINLESS_ARCH),
        ("X-Stainless-Runtime", "CPython"),
        ("X-Stainless-Runtime-Version", CPYTHON_VERSION),
        ("Authorization", f"Bearer {token}"),
        ("X-Stainless-Async", "async:asyncio"),
    ))


def sdk_extra_headers(node_headers: dict[str, Any], timeout_s: float) -> OrderedDict[str, str]:
    """按 seq=310 第 15–25 项顺序构造 SDK extra_headers / 自定义头段。"""
    out: OrderedDict[str, str] = OrderedDict()
    for name in ("X-RACCOON-Session-ID", "X-RACCOON-Turn-ID", "X-RACCOON-Title"):
        if name.lower() in NEGATIVE_HEADERS_LOWER:
            continue
        value = header_get_ci(node_headers, name)
        if value is not None and value != "":
            out[name] = wire_header_value(str(value))
    for name, default in CLIENT_DEFAULTS:
        value = header_get_ci(node_headers, name)
        out[name] = wire_header_value(str(value)) if value not in (None, "") else default
    # 放在 retry-count/read-timeout 之前；with_raw_response 对已存在的
    # X-Stainless-Raw-Response 仅原地赋值，不会把键移到末尾。
    out["X-Stainless-Raw-Response"] = "true"
    out["x-stainless-retry-count"] = "0"
    out["x-stainless-read-timeout"] = str(float(timeout_s))
    cookie = header_get_ci(node_headers, "Cookie")
    if cookie not in (None, ""):
        out["Cookie"] = wire_header_value(str(cookie))
    # fail-closed 终检：四条负向头在任何分支下都不得出现在出网头集合里。
    for key in [key for key in out if key.lower() in NEGATIVE_HEADERS_LOWER]:
        del out[key]
    return out


def ordered_client_headers(token: str, node_headers: dict[str, Any], timeout_s: float) -> OrderedDict[str, str]:
    """httpx 手工路径的完整有序头（不含 httpx 自动生成的 Host / Accept-Encoding /
    Connection / Content-Length；实测 httpx 0.29 合成后与附录 A 逐项一致）。"""
    out = sdk_default_headers(token)
    out.update(sdk_extra_headers(node_headers, timeout_s))
    return out


def canonical_body(body: Any) -> OrderedDict[str, Any]:
    """按官方键序重排并剥离 stream / stream_options / reasoning_effort。"""
    if not isinstance(body, dict):
        raise BridgeError("protocol", "body must be a JSON object")
    out: OrderedDict[str, Any] = OrderedDict()
    for key in CANONICAL_BODY_KEYS:
        if key in body and key not in FORBIDDEN_BODY_KEYS:
            out[key] = body[key]
    for key, value in body.items():
        if key in out or key in FORBIDDEN_BODY_KEYS or str(key).startswith("_"):
            continue
        out[key] = value
    return out


def serialize_body(body: Any) -> bytes:
    try:
        return json.dumps(canonical_body(body), ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except BridgeError:
        raise
    except Exception as exc:
        raise BridgeError("protocol", f"cannot serialize body: {type(exc).__name__}") from exc


def response_headers_event(req_id: str, status: int, raw_headers: Any) -> dict[str, Any]:
    pairs: list[list[str]] = []
    for item in raw_headers:
        if isinstance(item, (tuple, list)) and len(item) == 2:
            k, v = item
        elif isinstance(item, str) and ": " in item:
            k, v = item.split(": ", 1)
        elif isinstance(item, bytes) and b": " in item:
            k, v = item.split(b": ", 1)
        else:
            continue
        if isinstance(k, bytes):
            k = k.decode("latin-1")
        if isinstance(v, bytes):
            v = v.decode("latin-1")
        pairs.append([k, v])
    return {"id": req_id, "type": "headers", "status": int(status), "headers": pairs}


def _decode_chunked_frames(frames: list[str]) -> list[bytes]:
    """把 MITM 抓包中的 HTTP chunked 帧还原为 SSE 原始字节块列表。"""
    raw = "".join(frames).encode("utf-8")
    first_eol = raw.find(b"\r\n")
    if first_eol < 0:
        return [raw] if raw else []
    first_line = raw[:first_eol]
    if not re.fullmatch(rb"[0-9a-fA-F]+", first_line):
        return [raw]
    out: list[bytes] = []
    pos = 0
    guard = 0
    while pos < len(raw):
        guard += 1
        if guard > 100000:
            raise BridgeError("replay_error", "chunked frame limit exceeded")
        eol = raw.find(b"\r\n", pos)
        if eol < 0:
            raise BridgeError("replay_error", "truncated chunk size line")
        try:
            size = int(raw[pos:eol], 16)
        except ValueError as exc:
            raise BridgeError("replay_error", "invalid chunk size") from exc
        pos = eol + 2
        if size == 0:
            break
        if pos + size > len(raw):
            raise BridgeError("replay_error", "truncated chunk payload")
        out.append(raw[pos:pos + size])
        pos += size + 2
    return out


class ReplaySource:
    """离线回放：读取抓包 SSE 快照（JSONL 或原始 SSE 文本），不触网。"""

    def __init__(self, path: str) -> None:
        self.path = path
        self.line_no = int(os.environ.get("RACCOON_BRIDGE_REPLAY_LINE", "3"))
        self.status = 200
        self.headers: list[list[str]] = [["Content-Type", "text/event-stream; charset=utf-8"]]
        self.chunks: list[bytes] = []
        self._load()

    def _load(self) -> None:
        with open(self.path, "rb") as fh:
            raw = fh.read()
        text = raw.decode("utf-8", errors="replace")
        stripped = text.lstrip()
        if stripped.startswith("{"):
            lines = [line for line in text.splitlines() if line.strip()]
            if not lines:
                raise BridgeError("replay_error", "empty capture snapshot")
            record = None
            try:
                obj = json.loads("\n".join(lines)) if len(lines) == 1 else None
            except json.JSONDecodeError:
                obj = None
            if obj is not None:
                record = obj
            else:
                idx = self.line_no - 1
                if idx < 0 or idx >= len(lines):
                    raise BridgeError("replay_error", f"replay line {self.line_no} out of range (1..{len(lines)})")
                record = json.loads(lines[idx])
            status_line = record.get("status_line", "HTTP/1.1 200 OK")
            match = re.search(r"\b(\d{3})\b", str(status_line))
            self.status = int(match.group(1)) if match else 200
            self.headers = response_headers_event("-", self.status, record.get("headers", []))["headers"]
            frames = record.get("frames")
            if not isinstance(frames, list):
                raise BridgeError("replay_error", "capture record has no frames array")
            self.chunks = _decode_chunked_frames([str(f) for f in frames])
        else:
            self.chunks = [raw] if raw else []

    async def run(self, req_id: str) -> None:
        emit(response_headers_event(req_id, self.status, self.headers))
        for chunk in self.chunks:
            emit({"id": req_id, "type": "chunk", "data": chunk.decode("utf-8", errors="replace")})
        emit({"id": req_id, "type": "end"})


class OfficialAsyncOpenAI:
    """延迟构造 SDK 客户端；失败时给出清晰原因供 httpx 回退。"""

    def __init__(self, timeout_s: float) -> None:
        import openai
        from openai import AsyncOpenAI, DefaultAsyncHttpxClient
        from openai._constants import DEFAULT_CONNECTION_LIMITS

        base = AsyncOpenAI
        os_ver = STAINLESS_OS
        arch = STAINLESS_ARCH
        cpython = CPYTHON_VERSION
        sdk_ver = SDK_VERSION
        from openai._client import get_async_library

        class _PinnedAsyncOpenAI(base):  # type: ignore[valid-type,misc]
            @property
            def user_agent(self) -> str:
                return f"AsyncOpenAI/Python {sdk_ver}"

            def platform_headers(self) -> dict[str, str]:
                return {
                    "X-Stainless-Lang": "python",
                    "X-Stainless-Package-Version": sdk_ver,
                    "X-Stainless-OS": os_ver,
                    "X-Stainless-Arch": arch,
                    "X-Stainless-Runtime": "CPython",
                    "X-Stainless-Runtime-Version": cpython,
                }

            @property
            def default_headers(self) -> dict[str, str]:
                return {
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "User-Agent": f"AsyncOpenAI/Python {sdk_ver}",
                    "X-Stainless-Lang": "python",
                    "X-Stainless-Package-Version": sdk_ver,
                    "X-Stainless-OS": os_ver,
                    "X-Stainless-Arch": arch,
                    "X-Stainless-Runtime": "CPython",
                    "X-Stainless-Runtime-Version": cpython,
                    "Authorization": f"Bearer {self.api_key}",
                    "X-Stainless-Async": f"async:{get_async_library()}",
                    **self._custom_headers,
                }

        self._sdk = openai
        self.client = _PinnedAsyncOpenAI(
            api_key="bridge-placeholder",
            base_url="http://127.0.0.1:1/",  # 每请求按 req.url 覆盖
            timeout=timeout_s,
            max_retries=0,
            http_client=DefaultAsyncHttpxClient(
                follow_redirects=True,
                limits=DEFAULT_CONNECTION_LIMITS,
                trust_env=True,
                verify=os.environ.get("SSL_CERT_FILE") or True,
            ),
        )

    async def request(self, req: dict[str, Any], token: str, body: OrderedDict[str, Any], timeout_s: float) -> None:
        req_id = str(req["id"])
        url = str(req["url"])
        base = url[:-len("/chat/completions")] if url.endswith("/chat/completions") else url
        self.client.api_key = token
        self.client.base_url = base.rstrip("/") + "/"
        params: dict[str, Any] = {k: body[k] for k in SDK_DIRECT_BODY_KEYS if k in body}
        extra = {k: v for k, v in body.items() if k not in SDK_DIRECT_BODY_KEYS}
        if extra:
            params["extra_body"] = extra
        params["extra_headers"] = dict(sdk_extra_headers(req["headers"], timeout_s))
        params["timeout"] = timeout_s
        # 用 with_raw_response：不经 SDK JSON 解析，直接读 httpx.Response 原始字节。
        resp = await self.client.chat.completions.with_raw_response.create(**params)
        http_resp = resp.http_response
        emit(response_headers_event(req_id, http_resp.status_code, http_resp.headers.raw))
        if not (200 <= http_resp.status_code < 300):
            raw = await http_resp.aread()
            emit({"id": req_id, "type": "error", "code": "http_error",
                  "message": raw[:MAX_ERROR_BODY_BYTES].decode("utf-8", errors="replace")})
            return
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        async for raw_chunk in http_resp.aiter_bytes():
            text = decoder.decode(raw_chunk)
            if text:
                emit({"id": req_id, "type": "chunk", "data": text})
        tail = decoder.decode(b"", final=True)
        if tail:
            emit({"id": req_id, "type": "chunk", "data": tail})
        emit({"id": req_id, "type": "end"})

    async def close(self) -> None:
        await self.client.close()


class HttpxTransport:
    """手工按附录 A 精确顺序构造头的 httpx 回退路径。"""

    def __init__(self, timeout_s: float) -> None:
        import httpx
        self._httpx = httpx
        self.client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s),
            follow_redirects=True,
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            trust_env=True,
            verify=os.environ.get("SSL_CERT_FILE") or True,
        )

    async def request(self, req: dict[str, Any], token: str, body: OrderedDict[str, Any], timeout_s: float) -> None:
        req_id = str(req["id"])
        raw_body = serialize_body(body)
        headers = ordered_client_headers(token, req["headers"], timeout_s)
        url = str(req["url"])
        method = str(req.get("method", "POST")).upper()
        request = self.client.build_request(method, url, content=raw_body, headers=headers)
        resp = await self.client.send(request)
        emit(response_headers_event(req_id, resp.status_code, resp.headers.raw))
        if not (200 <= resp.status_code < 300):
            raw = await resp.aread()
            emit({"id": req_id, "type": "error", "code": "http_error",
                  "message": raw[:MAX_ERROR_BODY_BYTES].decode("utf-8", errors="replace")})
            return
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        async for raw_chunk in resp.aiter_bytes():
            text = decoder.decode(raw_chunk)
            if text:
                emit({"id": req_id, "type": "chunk", "data": text})
        tail = decoder.decode(b"", final=True)
        if tail:
            emit({"id": req_id, "type": "chunk", "data": tail})
        emit({"id": req_id, "type": "end"})

    async def close(self) -> None:
        await self.client.close()


def select_transport(timeout_s: float) -> Any:
    mode = os.environ.get("RACCOON_BRIDGE_TRANSPORT", "sdk").lower()
    if mode == "httpx":
        return HttpxTransport(timeout_s)
    if mode != "sdk":
        raise BridgeError("protocol", f"unknown RACCOON_BRIDGE_TRANSPORT={mode}")
    try:
        return OfficialAsyncOpenAI(timeout_s)
    except ImportError as exc:
        log("sdk_unavailable_fallback_httpx", reason=type(exc).__name__)
        return HttpxTransport(timeout_s)


def validate_request(req: Any) -> tuple[dict[str, Any], str, OrderedDict[str, Any], float]:
    if not isinstance(req, dict):
        raise BridgeError("protocol", "request must be a JSON object")
    req_id = req.get("id")
    if not isinstance(req_id, str) or not req_id:
        raise BridgeError("protocol", "missing string id")
    url = req.get("url")
    if not isinstance(url, str) or not url:
        raise BridgeError("protocol", "missing string url")
    if os.environ.get("RACCOON_BRIDGE_REPLAY") is None:
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise BridgeError("protocol", "url must be http(s)")
    method = req.get("method", "POST")
    if not isinstance(method, str) or method.upper() != "POST":
        raise BridgeError("protocol", "only POST is supported")
    headers = req.get("headers")
    if not isinstance(headers, dict):
        raise BridgeError("protocol", "headers must be an object")
    body = canonical_body(req.get("body"))
    timeout_s = req.get("timeout_s", 1200.0)
    try:
        timeout_s = float(timeout_s)
    except (TypeError, ValueError) as exc:
        raise BridgeError("protocol", "timeout_s must be a number") from exc
    if timeout_s <= 0:
        raise BridgeError("protocol", "timeout_s must be positive")
    auth = header_get_ci(headers, "Authorization")
    token = ""
    if isinstance(auth, str) and auth.lower().startswith("bearer "):
        token = auth[7:].strip()
    if not token:
        raise BridgeError("protocol", "missing Bearer Authorization header")
    dropped = [k for k in headers if k.lower() not in {n.lower() for n in ALLOWED_NODE_HEADERS}
               and k.lower() != "authorization"]
    if dropped and DEBUG:
        negative_dropped = [k for k in dropped if k.lower() in NEGATIVE_HEADERS_LOWER]
        log("dropped_node_headers", req_id, names=",".join(dropped),
            negative=",".join(negative_dropped) if negative_dropped else "")
    return {"id": req_id, "url": url, "method": method.upper(), "headers": headers}, token, body, timeout_s


async def handle_request(req: Any, transport_holder: dict[str, Any]) -> None:
    req_id = req.get("id") if isinstance(req, dict) else "-"
    try:
        clean_req, token, body, timeout_s = validate_request(req)
        req_id = clean_req["id"]
    except BridgeError as exc:
        log("protocol_error", str(req_id), code=exc.code, message=redact(exc.message))
        emit({"id": str(req_id), "type": "error", "code": exc.code, "message": exc.message})
        return

    replay = os.environ.get("RACCOON_BRIDGE_REPLAY")
    if replay:
        try:
            source = ReplaySource(replay)
            log("replay", req_id, path=replay, chunks=len(source.chunks))
            await source.run(req_id)
        except BridgeError as exc:
            log("replay_error", req_id, code=exc.code, message=redact(exc.message))
            emit({"id": req_id, "type": "error", "code": exc.code, "message": exc.message})
        except Exception as exc:
            log("replay_exception", req_id, reason=type(exc).__name__)
            emit({"id": req_id, "type": "error", "code": "replay_error", "message": redact(str(exc))})
        return

    try:
        mode = os.environ.get("RACCOON_BRIDGE_TRANSPORT", "sdk").lower()
        transport = transport_holder.get("transport")
        if transport is None or transport_holder.get("mode") != mode:
            transport = select_transport(timeout_s)
            transport_holder["transport"] = transport
            transport_holder["mode"] = mode
        t0 = time.monotonic()
        await transport.request(clean_req, token, body, timeout_s)
        log("request_done", req_id, transport=type(transport).__name__, ms=round((time.monotonic() - t0) * 1000, 1))
    except BridgeError as exc:
        emit({"id": req_id, "type": "error", "code": exc.code, "message": exc.message})
    except asyncio.TimeoutError:
        log("timeout", req_id)
        emit({"id": req_id, "type": "error", "code": "timeout", "message": "request timed out"})
    except Exception as exc:
        name = type(exc).__name__
        code = "http_error" if name == "APIStatusError" else ("timeout" if "Timeout" in name else "transport")
        status = None
        response = getattr(exc, "response", None)
        if response is not None and hasattr(response, "status_code") and hasattr(response, "headers"):
            status = response.status_code
            emit(response_headers_event(req_id, status, response.headers.raw))
            raw_bytes = getattr(response, "content", b"")
            if isinstance(raw_bytes, bytes):
                message = raw_bytes[:MAX_ERROR_BODY_BYTES].decode("utf-8", errors="replace")
            else:
                message = redact(str(raw_bytes))
            emit({"id": req_id, "type": "error", "code": "http_error", "message": message})
            log("http_status_error", req_id, status=status)
            return
        log("request_error", req_id, reason=name, message=redact(str(exc)))
        emit({"id": req_id, "type": "error", "code": code, "message": redact(str(exc))})


async def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="strict", newline="\n")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", newline="\n")

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass

    holder: dict[str, Any] = {}
    try:
        import ssl
        openssl_version = ssl.OPENSSL_VERSION
    except Exception:
        openssl_version = "unknown"
    log("started", version=BRIDGE_VERSION,
        transport=os.environ.get("RACCOON_BRIDGE_TRANSPORT", "sdk"),
        replay="on" if os.environ.get("RACCOON_BRIDGE_REPLAY") else "off",
        tls_aligned=bool(OFFICIAL_TLS_DIR), openssl=openssl_version)
    try:
        while not stop.is_set():
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError as exc:
                log("invalid_json", message=redact(str(exc)))
                emit({"id": "", "type": "error", "code": "protocol", "message": "invalid NDJSON line"})
                continue
            await handle_request(req, holder)
    finally:
        transport = holder.get("transport")
        if transport is not None:
            try:
                await transport.close()
            except Exception:
                pass
        log("stopped")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(asyncio.run(main()))
    except KeyboardInterrupt:
        raise SystemExit(0)
