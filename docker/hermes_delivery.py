"""Local stdio MCP for handing an already downloaded Telegram file to Hermes."""

from asyncio import to_thread
from contextlib import suppress
from http.client import HTTPSConnection, HTTPException
from pathlib import Path
from urllib.parse import unquote, urlsplit
import os
import re
import ssl
import time
import unicodedata
import uuid


MAX_BYTES = 4 * 1024 ** 3
CHUNK_BYTES = 1024 ** 2
TIMEOUT = 20
MAX_SECONDS = 180
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
SAFE_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


class DeliveryError(Exception):
    """An error safe to include in tool output."""


def _valid_segment(value: str) -> bool:
    return (
        bool(value)
        and not value.startswith(".")
        and not value.endswith(".")
        and all(c in "._-" or unicodedata.category(c)[0] in "LMN" for c in value)
    )


def _configuration():
    try:
        url = urlsplit(os.environ["TG_MCP_URL"])
        token = os.environ["TG_CHANNELS_TOKEN"]
        ca = Path(os.environ["TG_MCP_CA"])
        home = Path(os.environ["HERMES_HOME"])
        port = url.port if url.port is not None else 443
        if (
            url.scheme != "https" or not url.hostname or url.username is not None
            or url.password is not None or url.path != "/mcp" or url.query or url.fragment
            or not 1 <= port <= 65535
            or not re.fullmatch(r"[!-~]{1,256}", token)
            or not ca.is_absolute() or not home.is_absolute() or home.anchor != "/"
            or len(home.parts) < 2 or not all(
                p not in (".", "..") and all(c in "._-" or unicodedata.category(c)[0] in "LMN" for c in p)
                for p in home.parts[1:]
            )
        ):
            raise ValueError
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cafile=str(ca))
    except (KeyError, ValueError, OSError):
        raise DeliveryError("Hermes 取件工具配置无效，请检查连接和私有缓存设置。") from None
    return url.hostname, port, token, context, home


def _directory(path: Path, create_after: int = 0) -> int:
    """Open a directory chain without following links, optionally creating cache subdirectories."""
    fd = os.open("/", DIR_FLAGS)
    try:
        for i, part in enumerate(path.parts[1:], 1):
            if create_after and i >= create_after:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            new_fd = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = new_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def _headers(response):
    types = response.headers.get_all("Content-Type", [])
    sizes = response.headers.get_all("Content-Length", [])
    names = response.headers.get_all("X-File-Name", [])
    if (
        types != ["application/octet-stream"]
        or response.headers.get("Transfer-Encoding") is not None
        or response.headers.get("Content-Encoding") is not None
        or len(sizes) != 1 or not re.fullmatch(r"[0-9]{1,10}", sizes[0])
        or len(names) != 1 or not 1 <= len(names[0]) <= 2048
    ):
        raise DeliveryError("取件接口未返回有效文件。")
    size = int(sizes[0])
    if not 0 < size <= MAX_BYTES:
        raise DeliveryError("文件超出取件大小限制。")
    try:
        name = unquote(names[0], encoding="utf-8", errors="strict")
    except UnicodeError:
        raise DeliveryError("文件名无效。") from None
    if not _valid_segment(name) or len(name.encode("utf-8")) > 220:
        raise DeliveryError("文件名无效。")
    return name, size


def _cache(response, home: Path, name: str, size: int, deadline: float) -> Path:
    root = home / "cache" / "documents"
    # Stay in the known documents cache. Each completed reply has its own copy.
    root_fd = _directory(root, create_after=len(home.parts))
    job = "telegram-" + uuid.uuid4().hex
    job_fd = None
    created = published = complete = False
    try:
        os.mkdir(job, mode=0o700, dir_fd=root_fd)
        created = True
        job_fd = os.open(job, DIR_FLAGS, dir_fd=root_fd)
        tmp_fd = os.open(".part", FILE_FLAGS, 0o600, dir_fd=job_fd)
        with os.fdopen(tmp_fd, "wb") as f:
            remaining = size
            while remaining:
                if time.monotonic() > deadline:
                    raise DeliveryError("取件超时，文件仍保存在 NAS。")
                data = response.read1(min(remaining, CHUNK_BYTES))
                if not data or len(data) > remaining:
                    raise DeliveryError("未收到完整文件，请重试。")
                f.write(data)
                remaining -= len(data)
            if time.monotonic() > deadline:
                raise DeliveryError("取件超时，文件仍保存在 NAS。")
            f.flush()
            # A NAS may grant owner execute on creation despite the requested mode.
            os.fchmod(f.fileno(), 0o600)
            if os.fstat(f.fileno()).st_mode & 0o777 != 0o600:
                raise DeliveryError("无法设置附件缓存的私有权限。")
            os.fsync(f.fileno())
        # Check the visible chain before publishing under the final name.
        current_fd = _directory(root / job)
        try:
            if not os.path.samestat(os.fstat(current_fd), os.fstat(job_fd)):
                raise DeliveryError("Hermes 取件目录发生变化，请重试。")
        finally:
            os.close(current_fd)
        os.link(".part", name, src_dir_fd=job_fd, dst_dir_fd=job_fd, follow_symlinks=False)
        published = True
        os.unlink(".part", dir_fd=job_fd)
        complete = True
        return root / job / name
    finally:
        if job_fd is not None:
            if not complete:
                with suppress(OSError):
                    os.unlink(".part", dir_fd=job_fd)
                if published:
                    with suppress(OSError):
                        os.unlink(name, dir_fd=job_fd)
            os.close(job_fd)
        if created and not complete:
            with suppress(OSError):
                os.rmdir(job, dir_fd=root_fd)
        os.close(root_fd)


def _fetch(download_id: str) -> Path:
    if not SAFE_UUID.fullmatch(download_id):
        raise DeliveryError("取件编号无效，请重新查询下载状态。")
    host, port, token, context, home = _configuration()
    # Direct HTTPS connection with explicit CA. No proxy environment or redirects.
    connection = HTTPSConnection(host, port, context=context, timeout=TIMEOUT)
    try:
        deadline = time.monotonic() + MAX_SECONDS
        connection.request("GET", "/mcp/files/" + download_id.lower(), headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/octet-stream",
            "Accept-Encoding": "identity",
        })
        with connection.getresponse() as response:
            if response.status != 200:
                if response.status in (404, 409, 410):
                    raise DeliveryError("文件尚未就绪或取件编号已失效，请查询下载状态。")
                raise DeliveryError("取件未获授权或服务暂不可用，请检查 Hermes 接入配置。")
            name, size = _headers(response)
            return _cache(response, home, name, size, deadline)
    except (OSError, HTTPException, ValueError):
        raise DeliveryError("取件失败，请核对服务连接和 Hermes 缓存空间。") from None
    finally:
        connection.close()


def main():
    try:
        from mcp.server.mcpserver import MCPServer
        from mcp.server.mcpserver.exceptions import ToolError
    except ModuleNotFoundError as e:
        if e.name != "mcp.server.mcpserver":
            raise
        from mcp.server.fastmcp import FastMCP as MCPServer
        from mcp.server.fastmcp.exceptions import ToolError
    from mcp.types import ToolAnnotations

    server = MCPServer("hermes-tg-delivery")

    @server.tool(annotations=ToolAnnotations(
        readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=True,
    ), structured_output=False)
    async def prepare_attachment(download_id: str) -> str:
        """用户明确要求把文件发到当前对话时，使用已完成的 download_id 取件。仅保存到 NAS 时无需调用。"""
        try:
            path = await to_thread(_fetch, download_id)
        except DeliveryError as e:
            raise ToolError(str(e)) from None
        return (
            "附件已准备。将下面一行原样写入当前对话的最终回复，由消息平台发送文件。"
            "请勿改发给其他人、执行附件或声称已送达。\n"
            f"MEDIA:{path}"
        )

    server.run(transport="stdio")


if __name__ == "__main__":
    main()
