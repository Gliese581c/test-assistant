#!/usr/bin/env python3
"""Measure headless Chrome pool memory growth for test-assistant (A-07 Spike).

The benchmark starts the real TS Worker, opens independent headless Chrome sessions one by one,
navigates each to a locally served demo page, and samples the Worker process tree plus OS memory
after reaching each target active-session count. It stops adding sessions before the machine runs
out of commit memory. Windows process metrics come from CIM; system memory uses GlobalMemoryStatusEx.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import platform
import shutil
import statistics
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

REPO_ROOT = Path(__file__).resolve().parents[1]
SRC_ROOT = REPO_ROOT / "apps" / "assistant" / "src"
if str(SRC_ROOT) not in sys.path:
    sys.path.insert(0, str(SRC_ROOT))

from test_assistant.worker_client import WorkerCallError, WorkerClient  # noqa: E402

MB = 1024 * 1024
WORKER_ENTRY = REPO_ROOT / "packages" / "execution" / "worker" / "src" / "main.ts"
DEMO_PAGE = SRC_ROOT / "test_assistant" / "web" / "demo-expense.html"
CHROME_NAMES = {"chrome.exe", "msedge.exe", "chrome-headless-shell.exe", "chrome-headless-shell", "chrome", "chromium", "chromium-browser", "google-chrome"}


def memory_status() -> dict[str, Any]:
    if os.name != "nt":
        raise RuntimeError("this first benchmark implementation samples Windows process/memory counters")
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", wintypes.DWORD),
            ("dwMemoryLoad", wintypes.DWORD),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]
    status = MEMORYSTATUSEX()
    status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise OSError("GlobalMemoryStatusEx failed")
    return {
        "total_phys_mb": round(status.ullTotalPhys / MB, 1),
        "avail_phys_mb": round(status.ullAvailPhys / MB, 1),
        "load_percent": int(status.dwMemoryLoad),
        "commit_total_mb": round(status.ullTotalPageFile / MB, 1),
        "commit_avail_mb": round(status.ullAvailPageFile / MB, 1),
        "commit_used_mb": round((status.ullTotalPageFile - status.ullAvailPageFile) / MB, 1),
    }


def query_process_table() -> list[dict[str, Any]]:
    command = (
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
        "$items=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine); "
        "ConvertTo-Json -InputObject $items -Compress -Depth 3"
    )
    completed = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=40,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
    )
    if completed.returncode != 0:
        raise RuntimeError("PowerShell CIM query failed: " + completed.stderr.strip()[:500])
    raw = completed.stdout.strip()
    if raw == "":
        return []
    parsed = json.loads(raw)
    return parsed if isinstance(parsed, list) else [parsed]


def classify_chrome(command_line: str) -> str:
    lowered = command_line.lower()
    if "--type=" in lowered:
        return lowered.split("--type=", 1)[1].split()[0].strip('"')
    return "browser"


def executable_basename(command_line: str) -> str:
    text = command_line.strip()
    if text.startswith('"'):
        end = text.find('"', 1)
        if end > 1:
            text = text[1:end]
        else:
            text = text.lstrip('"')
    else:
        text = text.split(' ', 1)[0]
    return text.replace('\\', '/').split('/')[-1]


def process_tree_sample(root_pid: int) -> dict[str, Any]:
    processes = query_process_table()
    by_parent: dict[int, list[dict[str, Any]]] = {}
    by_pid: dict[int, dict[str, Any]] = {}
    for process in processes:
        try:
            pid = int(process.get("ProcessId"))
            ppid = int(process.get("ParentProcessId"))
        except (TypeError, ValueError):
            continue
        entry = {
            "pid": pid,
            "ppid": ppid,
            "name": str(process.get("Name") or ""),
            "ws": int(process.get("WorkingSetSize") or 0),
            "private": int(process.get("PrivatePageCount") or 0),
            "cmd": str(process.get("CommandLine") or ""),
        }
        by_pid[pid] = entry
        by_parent.setdefault(ppid, []).append(entry)
    selected: list[dict[str, Any]] = []
    queue = [root_pid]
    seen: set[int] = set()
    while queue:
        pid = queue.pop(0)
        if pid in seen or pid not in by_pid:
            continue
        seen.add(pid)
        entry = by_pid[pid]
        selected.append(entry)
        queue.extend(child["pid"] for child in by_parent.get(pid, []))
    chrome = [entry for entry in selected if entry["name"].lower() in CHROME_NAMES]
    worker = next((entry for entry in selected if entry["pid"] == root_pid), None)
    categories: dict[str, dict[str, float]] = {}
    for entry in chrome:
        kind = classify_chrome(entry["cmd"])
        bucket = categories.setdefault(kind, {"count": 0, "rss_mb": 0.0, "private_mb": 0.0})
        bucket["count"] += 1
        bucket["rss_mb"] += entry["ws"] / MB
        bucket["private_mb"] += entry["private"] / MB
    for bucket in categories.values():
        bucket["rss_mb"] = round(bucket["rss_mb"], 1)
        bucket["private_mb"] = round(bucket["private_mb"], 1)
    return {
        "root_pid": root_pid,
        "worker_rss_mb": round((worker["ws"] if worker else 0) / MB, 1),
        "worker_private_mb": round((worker["private"] if worker else 0) / MB, 1),
        "chrome_rss_mb": round(sum(entry["ws"] for entry in chrome) / MB, 1),
        "chrome_private_mb": round(sum(entry["private"] for entry in chrome) / MB, 1),
        "chrome_process_count": len(chrome),
        "tree_rss_mb": round(sum(entry["ws"] for entry in selected) / MB, 1),
        "tree_private_mb": round(sum(entry["private"] for entry in selected) / MB, 1),
        "categories": categories,
        "executable_names": sorted({executable_basename(entry["cmd"]) for entry in chrome if entry["cmd"]}),
    }


class DemoHandler(BaseHTTPRequestHandler):
    body = DEMO_PAGE.read_bytes()

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] != "/demo/expense":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)


class QuietBenchmarkServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * fraction))))
    return round(ordered[index], 1)


def main() -> int:
    parser = argparse.ArgumentParser(description="Headless Chrome pool memory curve benchmark for test-assistant")
    parser.add_argument("--stages", default="1,5,10,15,20,25,30", help="comma-separated cumulative active session counts")
    parser.add_argument("--url", default=None, help="optional http(s) target URL; default serves built-in demo-expense.html locally")
    parser.add_argument("--chrome-path", default=None, help="override browser executable via TEST_ASSISTANT_CHROME_PATH (default: Worker auto prefers chrome-headless-shell)")
    parser.add_argument("--settle-seconds", type=float, default=2.0)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--sample-interval", type=float, default=1.0)
    parser.add_argument("--min-commit-avail-mb", type=float, default=700.0, help="stop adding sessions below this commit headroom")
    parser.add_argument("--min-avail-phys-mb", type=float, default=220.0, help="stop adding sessions below this available physical memory")
    parser.add_argument("--safety-wait-seconds", type=float, default=3.0, help="wait this long for transient memory to settle before applying the safety floor")
    parser.add_argument("--output-dir", type=Path, default=None)
    parser.add_argument("--self-check", action="store_true", help="run pure helper assertions and exit")
    args = parser.parse_args()
    if args.self_check:
        assert classify_chrome("chrome.exe --type=renderer --foo") == "renderer"
        assert classify_chrome("chrome.exe --headless --remote-debugging-port=0") == "browser"
        assert percentile([1.0, 2.0, 3.0], 0.5) == 2.0
        assert percentile([], 0.5) == 0.0
        if os.name == "nt":
            assert memory_status()["total_phys_mb"] > 0
        print("benchmark self-check: ok")
        return 0
    stages = sorted({int(item.strip()) for item in args.stages.split(",") if item.strip()})
    if not stages or stages[0] < 1:
        raise SystemExit("--stages must contain positive integers")
    max_sessions = max(stages) + 5
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    out_dir = (args.output_dir or (REPO_ROOT / ".test-assistant" / "benchmarks" / ("headless-" + stamp))).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    artifact_dir = out_dir / "artifacts"
    artifact_dir.mkdir(parents=True, exist_ok=True)

    server = QuietBenchmarkServer(("127.0.0.1", 0), DemoHandler)
    server_thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    server_thread.start()
    if args.url is not None:
        parsed_target = urlsplit(args.url)
        if parsed_target.scheme not in {"http", "https"} or not parsed_target.hostname:
            raise SystemExit("--url must be an absolute http(s) URL")
        target_url = args.url
        allowed_pattern = parsed_target.scheme + "://" + parsed_target.hostname + ":*"
        target_label = "custom target URL: " + target_url
    else:
        target_url = "http://127.0.0.1:" + str(server.server_address[1]) + "/demo/expense"
        allowed_pattern = "http://127.0.0.1:*"
        target_label = "builtin demo-expense.html (static lower-bound workload; rerun with --url on a real target page for production capacity)"

    worker = WorkerClient(
        WORKER_ENTRY,
        cwd=REPO_ROOT,
        env={
            "TEST_ASSISTANT_MAX_BROWSERS": str(max_sessions),
            "TEST_ASSISTANT_ARTIFACT_DIR": str(artifact_dir),
            **({"TEST_ASSISTANT_CHROME_PATH": str(Path(args.chrome_path).resolve())} if args.chrome_path else {}),
        },
    )
    result: dict[str, Any] = {
        "meta": {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "host": platform.node(),
            "platform": platform.platform(),
            "cpu_count": os.cpu_count(),
            "python": platform.python_version(),
            "target_url": target_url,
            "target_page": target_label,
            "browser_mode": "headless:true, one shared browser process with one isolated BrowserContext/page per session, chromiumSandbox:auto, default launcher flags",
            "browser_executable_override": str(Path(args.chrome_path).resolve()) if args.chrome_path else "auto (prefer installed chrome-headless-shell when headless)",
            "worker_max_sessions": max_sessions,
            "stages": stages,
            "settle_seconds": args.settle_seconds,
            "samples_per_stage": args.samples,
            "safety": {"min_commit_avail_mb": args.min_commit_avail_mb, "min_avail_phys_mb": args.min_avail_phys_mb},
            "total_phys_mb_initial": memory_status()["total_phys_mb"],
        },
        "baseline": {},
        "stages": [],
        "cleanup": {},
    }

    def take_median_sample(root_pid: int) -> dict[str, Any]:
        samples: list[dict[str, Any]] = []
        for index in range(max(1, args.samples)):
            if index > 0:
                time.sleep(args.sample_interval)
            samples.append(process_tree_sample(root_pid))
        final = samples[-1]
        final = dict(final)
        final["worker_rss_mb"] = round(statistics.median(item["worker_rss_mb"] for item in samples), 1)
        final["tree_rss_mb"] = round(statistics.median(item["tree_rss_mb"] for item in samples), 1)
        final["chrome_rss_mb"] = round(statistics.median(item["chrome_rss_mb"] for item in samples), 1)
        final["chrome_private_mb"] = round(statistics.median(item["chrome_private_mb"] for item in samples), 1)
        final["tree_private_mb"] = round(statistics.median(item["tree_private_mb"] for item in samples), 1)
        final["samples"] = len(samples)
        return final

    opened_sessions: list[str] = []
    exit_code = 0
    try:
        worker.start()
        ping = worker.call("ping", {}, timeout=10)
        worker_pid = int(ping["pid"])
        baseline_tree = process_tree_sample(worker_pid)
        baseline_os = memory_status()
        result["baseline"] = {"process_tree": baseline_tree, "os": baseline_os, "worker_ping": ping}
        print("baseline: worker_rss=" + str(baseline_tree["worker_rss_mb"]) + "MB avail_phys=" + str(baseline_os["avail_phys_mb"]) + "MB commit_avail=" + str(baseline_os["commit_avail_mb"]) + "MB", flush=True)

        aborted_reason = ""
        safety_abort = False
        for target in stages:
            if safety_abort:
                break
            stage: dict[str, Any] = {"target_sessions": target, "achieved_sessions": len(opened_sessions), "open_ms": [], "navigate_ms": [], "failures": []}
            print("stage target=" + str(target) + " current=" + str(len(opened_sessions)), flush=True)
            while len(opened_sessions) < target:
                status = memory_status()
                if status["commit_avail_mb"] < args.min_commit_avail_mb or status["avail_phys_mb"] < args.min_avail_phys_mb:
                    deadline = time.monotonic() + max(0.0, args.safety_wait_seconds)
                    while time.monotonic() < deadline:
                        time.sleep(0.5)
                        status = memory_status()
                        if status["commit_avail_mb"] >= args.min_commit_avail_mb and status["avail_phys_mb"] >= args.min_avail_phys_mb:
                            break
                if status["commit_avail_mb"] < args.min_commit_avail_mb or status["avail_phys_mb"] < args.min_avail_phys_mb:
                    aborted_reason = "safety threshold reached before opening next session: avail_phys_mb=" + str(status["avail_phys_mb"]) + ", commit_avail_mb=" + str(status["commit_avail_mb"])
                    safety_abort = True
                    break
                open_started = time.monotonic()
                try:
                    opened = worker.call("session.open", {"policy": {"allowedDomains": [allowed_pattern]}}, timeout=90)
                except WorkerCallError as error:
                    stage["failures"].append({"phase": "session.open", "error": str(error)})
                    aborted_reason = "session.open failed at achieved=" + str(len(opened_sessions)) + ": " + str(error)
                    safety_abort = True
                    break
                open_ms = (time.monotonic() - open_started) * 1000
                session_id = opened["sessionId"]
                opened_sessions.append(session_id)
                navigate_started = time.monotonic()
                try:
                    cell = worker.call(
                        "repl.eval",
                        {"sessionId": session_id, "code": "const benchLoc = await browser.goto('" + target_url + "', 25000); ({ url: benchLoc.url, title: benchLoc.title })"},
                        timeout=60,
                    )
                except WorkerCallError as error:
                    cell = {"ok": False, "error": str(error)}
                navigate_ms = (time.monotonic() - navigate_started) * 1000
                stage["open_ms"].append(round(open_ms, 1))
                stage["navigate_ms"].append(round(navigate_ms, 1))
                if not isinstance(cell, dict) or cell.get("ok") is not True:
                    stage["failures"].append({"phase": "navigate", "sessionId": session_id, "error": str(cell.get("error") if isinstance(cell, dict) else cell)})
                if len(opened_sessions) % 5 == 0 or len(opened_sessions) == target:
                    print("  opened=" + str(len(opened_sessions)) + "/" + str(target) + " last_open_ms=" + str(round(open_ms)) + " last_nav_ms=" + str(round(navigate_ms)), flush=True)
            time.sleep(max(0.0, args.settle_seconds))
            tree = take_median_sample(worker_pid)
            os_status = memory_status()
            stage["achieved_sessions"] = len(opened_sessions)
            stage["process_tree"] = tree
            stage["os"] = os_status
            stage["delta_tree_rss_mb"] = round(tree["tree_rss_mb"] - baseline_tree["tree_rss_mb"], 1)
            stage["delta_chrome_private_mb"] = round(tree["chrome_private_mb"] - baseline_tree["chrome_private_mb"], 1)
            stage["per_session_delta_rss_mb"] = round(stage["delta_tree_rss_mb"] / len(opened_sessions), 1) if opened_sessions else 0.0
            stage["per_session_chrome_private_mb"] = round(stage["delta_chrome_private_mb"] / len(opened_sessions), 1) if opened_sessions else 0.0
            if stage["open_ms"]:
                stage["open_latency_ms"] = {"avg": round(statistics.fmean(stage["open_ms"]), 1), "p50": percentile(stage["open_ms"], 0.5), "max": round(max(stage["open_ms"]), 1)}
            if stage["navigate_ms"]:
                stage["navigate_latency_ms"] = {"avg": round(statistics.fmean(stage["navigate_ms"]), 1), "p50": percentile(stage["navigate_ms"], 0.5), "max": round(max(stage["navigate_ms"]), 1)}
            if safety_abort:
                stage["aborted"] = True
                stage["abort_reason"] = aborted_reason
            result["stages"].append(stage)
            try:
                (out_dir / "progress.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
            except OSError:
                pass
            print(
                "stage active=" + str(len(opened_sessions)) + " chrome_procs=" + str(tree["chrome_process_count"])
                + " chrome_rss=" + str(tree["chrome_rss_mb"]) + "MB tree_rss=" + str(tree["tree_rss_mb"])
                + "MB chrome_private=" + str(tree["chrome_private_mb"]) + "MB delta/session=" + str(stage["per_session_delta_rss_mb"])
                + "MB avail_phys=" + str(os_status["avail_phys_mb"]) + "MB commit_avail=" + str(os_status["commit_avail_mb"]) + "MB",
                flush=True,
            )
            if safety_abort:
                break
        result["completed_targets"] = [item["target_sessions"] for item in result["stages"] if not item.get("aborted")]
        result["aborted"] = aborted_reason != ""
        if aborted_reason:
            result["abort_reason"] = aborted_reason
    except Exception as error:
        exit_code = 1
        result["error"] = repr(error)
        print("benchmark error: " + repr(error), file=sys.stderr, flush=True)
    finally:
        close_results: list[dict[str, Any]] = []
        for session_id in list(opened_sessions):
            started = time.monotonic()
            try:
                worker.call("session.close", {"sessionId": session_id}, timeout=20)
                close_results.append({"sessionId": session_id, "ok": True, "close_ms": round((time.monotonic() - started) * 1000, 1)})
            except WorkerCallError as error:
                close_results.append({"sessionId": session_id, "ok": False, "error": str(error)})
        try:
            ping_pid = result.get("baseline", {}).get("worker_ping", {}).get("pid")
            if isinstance(ping_pid, int):
                time.sleep(2.0)
                after_tree = process_tree_sample(ping_pid)
                after_os = memory_status()
                result["cleanup"] = {
                    "closed_sessions": len([item for item in close_results if item["ok"]]),
                    "failed_closes": [item for item in close_results if not item["ok"]],
                    "close_latency_ms": {"avg": round(statistics.fmean([item["close_ms"] for item in close_results if "close_ms" in item]), 1) if close_results else 0.0},
                    "process_tree_after_close": after_tree,
                    "os_after_close": after_os,
                }
        except Exception as cleanup_error:
            result["cleanup"] = {"error": repr(cleanup_error), "close_results": close_results}
        try:
            worker.stop()
        except Exception as stop_error:
            result.setdefault("cleanup", {})["worker_stop_error"] = repr(stop_error)
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=3)

    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "memory-curve.json"
    md_path = out_dir / "memory-curve.md"
    json_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    lines = [
        "# Headless Chrome pool memory curve",
        "",
        "- UTC: " + str(result["meta"]["timestamp_utc"]),
        "- Host: " + str(result["meta"]["platform"]) + " | CPU logical: " + str(result["meta"]["cpu_count"]) + " | RAM: " + str(result["meta"]["total_phys_mb_initial"]) + " MB",
        "- Workload: " + target_label,
        "- Browser: one shared browser process with isolated BrowserContext/page per session, chromiumSandbox=auto, Worker max=" + str(max_sessions),
        "- Executable: " + (str(Path(args.chrome_path).resolve()) if args.chrome_path else "auto (Worker prefers installed chrome-headless-shell for headless launches)") + "; detected in process tree: " + ", ".join(str(stage.get("process_tree", {}).get("executable_names", [])) for stage in result["stages"][-1:]) if result.get("stages") else "- Executable: unknown",
        "- Sampling: " + str(args.samples) + " samples/stage after " + str(args.settle_seconds) + "s settle; RSS is sum of working sets (shared pages counted per process); private commit is Chrome PrivatePageCount sum.",
        "- Safety floor: commit available >= " + str(args.min_commit_avail_mb) + " MB, available physical >= " + str(args.min_avail_phys_mb) + " MB before opening next session.",
        "",
        "| Active sessions | Chrome processes | Worker RSS MB | Chrome RSS MB | Tree RSS MB | Delta tree MB | Delta/session MB | Chrome private MB | OS avail phys MB | Commit avail MB | Open p50 ms | Navigate p50 ms |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        "| 0 | 0 | " + str(baseline_tree["worker_rss_mb"]) + " | 0 | " + str(baseline_tree["tree_rss_mb"]) + " | 0 | 0 | 0 | " + str(baseline_os["avail_phys_mb"]) + " | " + str(baseline_os["commit_avail_mb"]) + " | - | - |",
    ]
    for item in result["stages"]:
        tree = item["process_tree"]
        lines.append(
            "| " + str(item["achieved_sessions"]) + (" (target " + str(item["target_sessions"]) + ")" if item.get("aborted") else "")
            + " | " + str(tree["chrome_process_count"]) + " | " + str(tree["worker_rss_mb"]) + " | " + str(tree["chrome_rss_mb"])
            + " | " + str(tree["tree_rss_mb"]) + " | " + str(item["delta_tree_rss_mb"]) + " | " + str(item["per_session_delta_rss_mb"])
            + " | " + str(tree["chrome_private_mb"]) + " | " + str(item["os"]["avail_phys_mb"]) + " | " + str(item["os"]["commit_avail_mb"])
            + " | " + str(item.get("open_latency_ms", {}).get("p50", "-")) + " | " + str(item.get("navigate_latency_ms", {}).get("p50", "-")) + " |"
        )
    lines.append("")
    if result.get("aborted"):
        lines.append("**Aborted:** " + str(result.get("abort_reason")))
        lines.append("")
    if result.get("error"):
        lines.append("**Error:** " + str(result.get("error")))
        lines.append("")
    cleanup = result.get("cleanup", {})
    if "process_tree_after_close" in cleanup:
        lines.append("- Cleanup: closed=" + str(cleanup.get("closed_sessions")) + ", remaining Chrome processes=" + str(cleanup["process_tree_after_close"]["chrome_process_count"]) + ", tree RSS after close=" + str(cleanup["process_tree_after_close"]["tree_rss_mb"]) + " MB, OS avail phys=" + str(cleanup["os_after_close"]["avail_phys_mb"]) + " MB, commit avail=" + str(cleanup["os_after_close"]["commit_avail_mb"]) + " MB")
        lines.append("")
    md_path.write_text("\n".join(lines).rstrip("\n") + "\n", encoding="utf-8", newline="\n")
    print("\n".join(lines))
    print("JSON: " + str(json_path), flush=True)
    print("MARKDOWN: " + str(md_path), flush=True)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
