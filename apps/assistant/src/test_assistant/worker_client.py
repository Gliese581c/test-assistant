"""Thread-safe client for the long-lived TypeScript Worker process (JSON lines over stdio)."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import threading
from collections import deque
from concurrent.futures import Future
from typing import Callable
from pathlib import Path
from typing import Any, Mapping

LOGGER = logging.getLogger("test_assistant.worker")


class WorkerCallError(RuntimeError):
    """Structured error returned by the Worker or by the local transport."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


class WorkerClient:
    def __init__(self, entry: Path, *, cwd: Path, env: Mapping[str, str] | None = None, node: str | None = None) -> None:
        self.entry = Path(entry)
        self.cwd = Path(cwd)
        self.env_overrides = dict(env or {})
        self.node = node or shutil.which("node")
        self._proc: subprocess.Popen[str] | None = None
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: dict[int, Future[Any]] = {}
        self._next_id = 1
        self._stderr_tail: deque[str] = deque(maxlen=30)
        self._stopping = False
        self._threads: list[threading.Thread] = []
        self._notification_handler: Callable[[str, Any], None] | None = None

    def set_notification_handler(self, handler: Callable[[str, Any], None] | None) -> None:
        self._notification_handler = handler

    def start(self) -> None:
        if self.is_alive():
            return
        LOGGER.info("starting Worker: node=%s entry=%s cwd=%s", self.node or "(not found)", self.entry, self.cwd)
        if self.node is None:
            LOGGER.error("Node.js executable was not found on PATH and no bundled node runtime is available")
            raise WorkerCallError("NODE_NOT_FOUND", "Node.js executable was not found on PATH")
        if not self.entry.is_file():
            LOGGER.error("Worker entry not found: %s", self.entry)
            raise WorkerCallError("WORKER_ENTRY_MISSING", f"Worker entry not found: {self.entry}")
        env = os.environ.copy()
        env.update(self.env_overrides)
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        try:
            self._proc = subprocess.Popen(
                [self.node, "--disable-warning=ExperimentalWarning", str(self.entry)],
                cwd=str(self.cwd),
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=creationflags,
            )
        except OSError as error:
            LOGGER.error("Worker process failed to start: %s", error)
            raise
        self._stopping = False
        LOGGER.info("Worker started pid=%s", self._proc.pid)
        self._threads = [
            threading.Thread(target=self._read_stdout, name="worker-stdout", daemon=True),
            threading.Thread(target=self._read_stderr, name="worker-stderr", daemon=True),
        ]
        for thread in self._threads:
            thread.start()

    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _read_stdout(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        for line in proc.stdout:
            if not line.strip():
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                LOGGER.warning("worker wrote non-JSON stdout: %r", line[:200])
                continue
            if not isinstance(message, dict):
                continue
            if "id" not in message and isinstance(message.get("method"), str):
                handler = self._notification_handler
                if handler is not None:
                    try:
                        handler(message["method"], message.get("params"))
                    except Exception:
                        LOGGER.exception("worker notification handler failed")
                continue
            request_id = message.get("id")
            if not isinstance(request_id, int):
                LOGGER.warning("worker wrote an unrecognized message: %r", message)
                continue
            with self._pending_lock:
                future = self._pending.pop(request_id, None)
            if future is None or future.done():
                continue
            if message.get("ok") is True:
                future.set_result(message.get("result"))
            else:
                error = message.get("error") if isinstance(message.get("error"), dict) else {}
                future.set_exception(WorkerCallError(str(error.get("code", "WORKER_ERROR")), str(error.get("message", "worker call failed"))))
        tail = "; ".join(self._stderr_tail)
        if not self._stopping:
            LOGGER.warning("Worker stdout closed%s", ("; stderr: " + tail[:2000]) if tail else " without stderr output")
        self._fail_pending("WORKER_EXITED", "Worker stdout closed")

    def _read_stderr(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        for line in proc.stderr:
            text = line.rstrip()
            if text:
                self._stderr_tail.append(text)
                emit = LOGGER.warning if re.search(r"error|failed|not found|no chrome|exception|timeout|enoent|eacces", text, re.IGNORECASE) else LOGGER.info
                emit("worker stderr: %s", text[:1200])

    def _fail_pending(self, code: str, message: str) -> None:
        with self._pending_lock:
            futures = list(self._pending.values())
            self._pending.clear()
        tail = "; ".join(self._stderr_tail)
        detail = f"{message}: {tail}" if tail else message
        for future in futures:
            if not future.done():
                future.set_exception(WorkerCallError(code, detail))

    def call(self, method: str, params: dict[str, Any] | None = None, *, timeout: float | None = None) -> Any:
        proc = self._proc
        if proc is None or proc.poll() is not None or proc.stdin is None:
            raise WorkerCallError("WORKER_NOT_RUNNING", "Worker process is not running")
        with self._pending_lock:
            request_id = self._next_id
            self._next_id += 1
            future: Future[Any] = Future()
            self._pending[request_id] = future
        payload = json.dumps({"id": request_id, "method": method, "params": params or {}}, ensure_ascii=False)
        try:
            with self._write_lock:
                proc.stdin.write(payload + "\n")
                proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError) as error:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise WorkerCallError("WORKER_WRITE_FAILED", str(error)) from error
        try:
            return future.result(timeout=timeout)
        except TimeoutError as error:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            LOGGER.warning("Worker RPC %s timed out after %ss", method, timeout)
            raise WorkerCallError("WORKER_TIMEOUT", f"{method} timed out after {timeout}s") from error
        except WorkerCallError as error:
            LOGGER.warning("Worker RPC %s failed [%s]: %s", method, error.code, error.message[:600])
            raise

    def stop(self, timeout: float = 8.0) -> None:
        proc = self._proc
        if proc is None:
            return
        self._stopping = True
        LOGGER.info("stopping Worker pid=%s", proc.pid)
        if proc.poll() is None:
            try:
                self.call("shutdown", {}, timeout=timeout)
            except WorkerCallError:
                pass
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        self._proc = None
        self._fail_pending("WORKER_STOPPED", "Worker was stopped")
        LOGGER.info("Worker stopped")

    def restart(self) -> None:
        """Force-restart an unresponsive Worker (and its browser child tree).

        Used only after a call timeout; active sessions in the old process are lost.
        """
        proc = self._proc
        self._stopping = True
        LOGGER.warning("restarting Worker after timeout")
        if proc is not None and proc.poll() is None:
            if os.name == "nt":
                try:
                    subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=6, check=False)
                except (OSError, subprocess.TimeoutExpired):
                    proc.kill()
            else:
                proc.kill()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
        for stream in (proc.stdin, proc.stdout, proc.stderr) if proc is not None else ():
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        self._proc = None
        self._fail_pending("WORKER_RESTARTED", "Worker was restarted after a timeout")
        self.start()
