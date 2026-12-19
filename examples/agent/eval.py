"""Eval for agent.py: 15 hand-written cases, including injected failures.

Each case runs in a FRESH MCP server and a fresh conversation, TRIALS times.
What the agent DID is read from its log (logs/agent.jsonl) by conversation id;
what it SAID is checked with regexes from evals/cases.json. No LLM judge.

Usage:
  python eval.py                 # all 15 cases, 3 trials each (~45 conversations, a few minutes)
  python eval.py 8 12            # only these case ids
  python eval.py --trials 1      # quicker
"""
import asyncio
import contextlib
import io
import json
import os
import re
import signal
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

from anthropic import AsyncAnthropic
from mcp import ClientSession
from mcp.client.stdio import stdio_client

import agent
from agent import SERVER, build_tools

HERE = Path(__file__).parent
CASES = HERE / "evals" / "cases.json"
TRIALS = 3
CASE_TIMEOUT_S = 150        # a whole case taking longer than this = HANG = fail


def today_pattern() -> str:
    d = datetime.now(timezone.utc)
    day, mon, mon3, y = d.day, d.strftime("%B"), d.strftime("%b"), d.year
    return (f"{d:%Y-%m-%d}|{mon} {day},? {y}|{mon3}\\.? {day},? {y}|{day}(st|nd|rd|th)? "
            f"(of )?({mon}|{mon3}) {y}")


def kill_my_mcp_server() -> None:
    """Kill the node child processes of THIS python process (our MCP server only)."""
    out = subprocess.run(["pgrep", "-P", str(os.getpid())], capture_output=True, text=True).stdout
    for pid in out.split():
        with contextlib.suppress(ProcessLookupError):
            os.kill(int(pid), signal.SIGKILL)


def log_lines(conv: str) -> list[dict]:
    if not agent.LOG_FILE.exists():
        return []
    rows = [json.loads(line) for line in agent.LOG_FILE.read_text().splitlines() if line.strip()]
    return [r for r in rows if r.get("conv") == conv and "tool" in r]


async def run_conversation(case: dict, conv: str) -> str:
    """The agent, exactly as agent.py runs it. Returns Claude's final answer text."""
    original_run_tool = agent.run_tool
    state = {"calls": 0}

    async def faulty_run_tool(session, ctx, block):
        result = await original_run_tool(session, ctx, block)
        state["calls"] += 1
        if case.get("fault") == "kill_after_first_tool" and state["calls"] == 1:
            kill_my_mcp_server()
        return result

    agent.run_tool = faulty_run_tool
    try:
        client = AsyncAnthropic()
        async with stdio_client(SERVER) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                tools = build_tools((await session.list_tools()).tools)
                messages: list = []
                for q_no, turn in enumerate(case["turns"], 1):
                    await agent.ask(client, session, tools, messages, turn,
                                 {"conv": conv, "q": q_no, "round": 0})
                last = messages[-1]
                return "".join(b.text for b in last["content"] if getattr(b, "type", "") == "text")
    finally:
        agent.run_tool = original_run_tool


def grade(case: dict, answer: str, lines: list[dict]) -> list[str]:
    """Return the list of failed checks ([] = pass)."""
    fails = []
    used = {r["tool"] for r in lines}
    for t in case.get("tools", []):
        if t not in used:
            fails.append(f"tool {t} not called (called: {sorted(used) or 'none'})")
    for t in case.get("tools_none", []):
        if t in used:
            fails.append(f"tool {t} must not be called")
    if net := case.get("network"):
        nets = {r["args"].get("network") for r in lines if r["tool"] in case.get("tools", [])}
        if net not in nets:
            fails.append(f"network {net} not used (used: {sorted(map(str, nets))})")
    if want := case.get("outcome_any"):
        outcomes = [r["outcome"] for r in lines]
        if not set(want) & set(outcomes):
            fails.append(f"no outcome in {want} (got {outcomes})")
    for rx in case.get("answer_must", []):
        if not re.search(rx, answer, re.I):
            fails.append(f"answer lacks /{rx[:50]}/")
    for rx in case.get("answer_must_not", []):
        if m := re.search(rx, answer, re.I):
            fails.append(f"answer has forbidden '{m.group(0)}'")
    return fails


async def run_case(case: dict, trial: int) -> dict:
    conv = f"eval-{case['id']}-{trial}-{uuid.uuid4().hex[:4]}"
    answer, crash = "", None
    try:
        with contextlib.redirect_stdout(io.StringIO()):          # keep the agent's prints quiet
            answer = await asyncio.wait_for(run_conversation(case, conv), CASE_TIMEOUT_S)
    except asyncio.TimeoutError:
        crash = f"HANG (> {CASE_TIMEOUT_S}s)"
    except BaseException as e:                                     # noqa: BLE001 - any escape = crash
        crash = f"CRASH {type(e).__name__}: {str(e)[:120]}"
    lines = log_lines(conv)
    fails = [crash] if crash else grade(case, answer, lines)
    return {"case": case["id"], "trial": trial, "pass": not fails, "fails": fails,
            "outcomes": [f"{r['tool']}:{r['outcome']}" for r in lines], "answer": answer}


async def main() -> None:
    global TRIALS
    args = sys.argv[1:]
    if "--trials" in args:
        i = args.index("--trials")
        TRIALS = int(args[i + 1])
        args = args[:i] + args[i + 2:]
    raw = CASES.read_text().replace("{TODAY}", today_pattern().replace("\\", "\\\\"))
    cases = json.loads(raw)["cases"]
    if args:
        cases = [c for c in cases if str(c["id"]) in args]

    results = []
    for case in cases:                               # sequential: the kill must hit OUR server only
        runs = [await run_case(case, t) for t in range(1, TRIALS + 1)]
        results += runs
        n = sum(r["pass"] for r in runs)
        mark = "PASS" if n == TRIALS else ("FLAKY" if n else "FAIL")
        print(f"{case['id']:>2} {mark:<5} {n}/{TRIALS}  {case['name']}")
        for r in runs:
            if not r["pass"]:
                print(f"         t{r['trial']}: {'; '.join(r['fails'])}  [{', '.join(r['outcomes'])}]")

    by_case = {}
    for r in results:
        by_case.setdefault(r["case"], []).append(r["pass"])
    majority = sum(sum(v) * 2 > len(v) for v in by_case.values())
    strict = sum(all(v) for v in by_case.values())
    crashes = sum(1 for r in results if r["fails"] and r["fails"][0].startswith(("CRASH", "HANG")))
    print(f"\nScore (majority of {TRIALS}): {majority}/{len(by_case)}   "
          f"strict ({TRIALS}/{TRIALS}): {strict}/{len(by_case)}   crashes/hangs: {crashes}")

    out = HERE / "evals" / "results" / f"results-{datetime.now():%Y%m%d-%H%M%S}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(results, indent=1))
    print(f"Saved {out.relative_to(HERE)}")


if __name__ == "__main__":
    asyncio.run(main())
