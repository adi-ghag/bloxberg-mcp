"""bloxberg agent: Claude answers questions about the bloxberg blockchain through bloxberg-mcp.

Claude picks the tools; code fences it in:
  * 10 read-only tools, on an explicit allowlist (default deny)
  * certificate files are read by code from ./certs only: Claude names a file, never moves bytes
  * a 30 s timeout per tool call, and a plain-English message if the MCP server dies
  * exact fields computed by code (timestamp_utc, wei_formatted, verification scope): Claude copies, not converts
  * one JSON log line per tool call (metadata only) in logs/agent.jsonl
  * prompt caching, with the cost of every question printed

Usage:
  python agent.py                       # 3 demo questions, one conversation
  python agent.py "q1" "q2"             # your own questions, same conversation
  python agent.py -i                    # interactive, 'exit' to quit
Needs ANTHROPIC_API_KEY in the environment and the server built (npm run build in the repo root).
"""
import asyncio
import json
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from anthropic import AsyncAnthropic
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

HERE = Path(__file__).resolve().parent
SERVER_JS = HERE.parents[1] / "dist" / "index.js"          # this repo's built MCP server
SERVER = StdioServerParameters(command="node", args=[str(SERVER_JS)])
CERT_DIR = HERE / "certs"
LOG_FILE = HERE / "logs" / "agent.jsonl"

MODEL = "claude-haiku-4-5-20251001"
MAX_ROUNDS = 6              # model turns per question; the loop always ends
TOOL_TIMEOUT_S = 30         # ~30x the slowest normal call (verify, ~1 s)
SYSTEM = (
    "You answer questions about the bloxberg blockchain and its Research Object Certificates "
    "using the tools provided. Only state facts that came from a tool result. If a tool fails, "
    "say so plainly. When you explain a verification verdict, say what it proves and what it "
    "does not prove."
)

# Claude Haiku 4.5 list prices, $ per million tokens.
PRICE = {"input": 1.00, "cache_write": 1.25, "cache_read": 0.10, "output": 5.00}

DEMO = [
    "Who issued bloxbergJSONCertificate.json?",
    "Is it genuine? If so, how much BERG does the issuing address hold?",
    "What's the latest block there?",
]

# --- Tools --------------------------------------------------------------------------------------
# Default deny: only these exist for Claude. A tool the server adds later is not offered
# and not runnable until someone writes its name here on purpose.
ALLOWED = {
    "get_network_info", "get_block", "get_transaction", "get_balance", "read_contract",
    "get_address_transactions", "get_token_info", "get_contract_source",
    "verify_certificate_file", "inspect_certificate_file",
}
# Tools that change state need a human "yes". None today: bloxberg-mcp has no key and no signer.
# issue_certificate / revoke_certificate / send_transaction would go here if they ever existed.
CONFIRM_REQUIRED: set[str] = set()

# The server's certificate tools take the full JSON. Claude gets file versions instead:
# it names a file, and code passes the exact bytes (an LLM retyping a hash breaks it).
FILE_TOOLS = {"verify_certificate_file": "verify_certificate",
              "inspect_certificate_file": "inspect_certificate"}
FILE_PARAM = {
    "type": "object",
    "properties": {"filename": {
        "type": "string",
        "description": "Name of a certificate JSON file in the local certificate folder, e.g. 'cert.json'.",
    }},
    "required": ["filename"],
}

# Tool descriptions are prompts. Each override fixed a measured tool-selection miss.
DESCRIPTION_OVERRIDES = {
    "read_contract": (
        "Get a live value from a contract right now by calling one of its read-only (view/pure) "
        "functions, e.g. owner(), totalSupply(), balanceOf(address), ownerOf(uint256). If you can "
        "guess the function, call it directly; you do not need the source code first. Pass the "
        "function as a human-readable ABI signature, e.g. \"function owner() view returns (address)\". "
        "Arguments are passed as strings and coerced by type. To read the contract's code instead, "
        "use get_contract_source."
    ),
    "get_contract_source": (
        "Verified source code, compiler settings, and ABI of a contract from the Blockscout explorer "
        "(empty result if the contract is not verified). Use this to read or audit the code. It does "
        "not return current on-chain values; for those, call the function with read_contract."
    ),
    "verify_certificate_file": (
        "Check whether a bloxberg Research Object Certificate stored as a local file is genuine: "
        "use this whenever the user asks to check, verify, validate or trust a certificate. "
        "Recomputes its hash, replays the Merkle proof and compares it with the root anchored "
        "on-chain. Returns the verdict, every verification step, and the anchoring chain and "
        "transaction."
    ),
    "inspect_certificate_file": (
        "Read what a local certificate file claims WITHOUT checking it: issuer, subject, dates, "
        "proof type. No network calls. It cannot tell you whether the certificate is genuine; "
        "to check, verify or trust a certificate, use verify_certificate_file."
    ),
}
# Parameter descriptions are prompts too. With no network named, Claude omitted it 20/25 times
# (silent default to l1, where L2 hashes look "not found"); this text cut that a lot.
NETWORK_OVERRIDE = (
    'Which bloxberg network to query: "l1" = bloxberg mainnet (chainId 8995), "l2-testnet" = '
    "bloxberg 2.0 testnet (chainId 77888). Defaults to \"l1\". A hash or address exists on only "
    "one network, and a lookup on the wrong one looks like \"not found\". If the user has not said "
    "which network, do not rely on the default: call the tool once for each network."
)


def build_tools(listed) -> list[dict]:
    """Server tools -> what Claude sees: overridden descriptions, file versions, allowlist."""
    tools = []
    for t in listed:
        if t.name in FILE_TOOLS.values():
            continue
        schema = dict(t.input_schema)
        props = dict(schema.get("properties", {}))
        if "network" in props:
            props["network"] = {**props["network"], "description": NETWORK_OVERRIDE}
            schema["properties"] = props
        tools.append({"name": t.name, "input_schema": schema,
                      "description": DESCRIPTION_OVERRIDES.get(t.name, t.description)})
    for name in FILE_TOOLS:
        tools.append({"name": name, "input_schema": FILE_PARAM,
                      "description": DESCRIPTION_OVERRIDES[name]})
    return [t for t in tools if t["name"] in ALLOWED]


def read_cert(filename: str) -> str:
    """Read a certificate, but only a .json file directly inside CERT_DIR (no ../ escapes)."""
    path = (CERT_DIR / filename).resolve()
    if path.parent != CERT_DIR.resolve() or path.suffix != ".json":
        raise ValueError(f"'{filename}' is not a .json file in the certificate folder")
    if not path.is_file():
        available = ", ".join(p.name for p in CERT_DIR.glob("*.json")) or "none"
        raise FileNotFoundError(f"'{filename}' not found. Available: {available}")
    return path.read_text()


# --- Failures and exact fields ------------------------------------------------------------------
DOWN_SESSIONS: set[int] = set()       # sessions whose MCP server process has died
SERVER_DOWN_MSG = (
    "Tool call failed: the bloxberg MCP tool server process has stopped (connection closed). "
    "This is NOT a blockchain or network problem: NO tools will work for the rest of this "
    "conversation, on any network, until the agent is restarted."
)
VERIFY_SCOPE = {
    "proves": "the file is byte-identical to what was anchored on-chain, and that it existed "
              "at the anchoring time (integrity + existence-in-time)",
    "does_not_prove": "who wrote the research, that its content is true, or the real-world "
                      "identity of the issuer beyond control of the issuing key and issuer profile",
}


def enrich(name: str, text: str) -> str:
    """Add exact, code-computed fields so Claude copies instead of converting or forgetting."""
    try:
        data = json.loads(text)
    except ValueError:
        return text

    def add_exact(o):
        if isinstance(o, dict):
            ts = o.get("timestamp")
            if isinstance(ts, (int, str)) and str(ts).isdigit():
                o["timestamp_utc"] = datetime.fromtimestamp(int(ts), timezone.utc).isoformat()
            wei = o.get("wei")                     # long digit strings get miscounted: group them
            if isinstance(wei, (int, str)) and str(wei).isdigit():
                o["wei_formatted"] = f"{int(wei):,} wei"
            for v in o.values():
                add_exact(v)
        elif isinstance(o, list):
            for v in o:
                add_exact(v)

    add_exact(data)
    if name == "verify_certificate_file" and isinstance(data, dict) and "verdict" in data:
        data["scope"] = VERIFY_SCOPE
    return json.dumps(data, indent=2)


def is_transport_error(e: BaseException) -> bool:
    return (type(e).__name__ in {"ClosedResourceError", "BrokenResourceError", "EndOfStream"}
            or "connection closed" in str(e).lower())


# --- Logging and the human gate -----------------------------------------------------------------
def log_event(**fields) -> None:
    """Append one JSON line. Callers pass metadata only: never results, keys or cert contents."""
    LOG_FILE.parent.mkdir(exist_ok=True)
    fields = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"), **fields}
    with LOG_FILE.open("a") as f:
        f.write(json.dumps(fields, sort_keys=True) + "\n")


def safe_args(name: str, args: dict) -> dict:
    """What we log about the arguments. File tools: the filename only. Long strings cut."""
    if name in FILE_TOOLS:
        return {"filename": str(args.get("filename", ""))[:100]}
    return {k: (v[:120] + "…" if isinstance(v, str) and len(v) > 120 else v) for k, v in args.items()}


def human_approves(name: str, args: dict) -> bool:
    """Pause and ask a human. No terminal attached = no human = no."""
    if not sys.stdin.isatty():
        return False
    print(f"\n  !! Claude wants to run {name}({args}). This changes state.")
    return input("  Approve? type 'yes': ").strip().lower() == "yes"


# --- The loop -----------------------------------------------------------------------------------
async def run_tool(session: ClientSession, ctx: dict, block) -> dict:
    """One tool_use -> one tool_result. Never raises: every failure becomes an error result."""
    name, args = block.name, dict(block.input)
    start = time.monotonic()
    outcome, text, is_error = "ok", "", False
    try:
        if name not in ALLOWED:
            outcome = "denied"
            raise PermissionError(f"Tool {name} is not allowed.")
        if id(session) in DOWN_SESSIONS:
            outcome = "server_down"
            raise ConnectionError(SERVER_DOWN_MSG)
        if name in CONFIRM_REQUIRED and not human_approves(name, args):
            outcome = "denied_by_human"
            raise PermissionError(f"A human did not approve {name}.")
        if name in FILE_TOOLS:
            call = session.call_tool(FILE_TOOLS[name], {"certificate": read_cert(args.get("filename", ""))})
        else:
            call = session.call_tool(name, args)
        result = await asyncio.wait_for(call, timeout=TOOL_TIMEOUT_S)
        text = "\n".join(c.text for c in result.content if c.type == "text")
        if result.is_error:
            outcome, is_error = "error", True
        else:
            text = enrich(name, text)
    except asyncio.TimeoutError:
        outcome, is_error = "timeout", True
        text = f"Tool call failed: {name} did not answer within {TOOL_TIMEOUT_S}s."
    except Exception as e:
        if outcome == "server_down":
            is_error, text = True, SERVER_DOWN_MSG
        elif is_transport_error(e):
            DOWN_SESSIONS.add(id(session))
            outcome, is_error, text = "server_down", True, SERVER_DOWN_MSG
        else:
            if outcome == "ok":
                outcome = "error"
            is_error, text = True, f"Tool call failed: {e}"
    ms = round((time.monotonic() - start) * 1000)
    log_event(conv=ctx["conv"], q=ctx["q"], round=ctx["round"], tool=name,
              args=safe_args(name, args), ms=ms, outcome=outcome, result_chars=len(text),
              error=text[:200] if is_error else None)
    print(f"  -> {name}  {outcome}  {ms} ms  {len(text):,} chars")
    return {"type": "tool_result", "tool_use_id": block.id, "content": text, "is_error": is_error}


def call_cost(u) -> float:
    """Dollar cost of one API call from its usage block."""
    write = u.cache_creation_input_tokens or 0
    read = u.cache_read_input_tokens or 0
    return (u.input_tokens * PRICE["input"] + write * PRICE["cache_write"]
            + read * PRICE["cache_read"] + u.output_tokens * PRICE["output"]) / 1_000_000


async def ask(client, session, tools, messages, question, ctx) -> float:
    """One question inside an ongoing conversation. `messages` is the memory: created once,
    resent on every call. Returns the question's cost in $."""
    messages.append({"role": "user", "content": question})
    # Cache marker on the system block (covers tools + system) plus top-level automatic
    # caching (moves forward with the conversation). Nothing variable goes in the prefix.
    system = [{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}]
    total = 0.0
    for round_no in range(1, MAX_ROUNDS + 1):
        ctx["round"] = round_no
        response = await client.messages.create(
            model=MODEL, max_tokens=1500, system=system, tools=tools, messages=messages,
            cache_control={"type": "ephemeral"},
        )
        total += call_cost(response.usage)
        messages.append({"role": "assistant", "content": response.content})
        if response.stop_reason != "tool_use":
            text = "".join(b.text for b in response.content if b.type == "text")
            print(f"\nClaude: {text}")
            break
        uses = [b for b in response.content if b.type == "tool_use"]
        messages.append({"role": "user", "content": [await run_tool(session, ctx, b) for b in uses]})
    else:
        print(f"\nStopped: hit the {MAX_ROUNDS}-round cap.")
        log_event(conv=ctx["conv"], q=ctx["q"], event="round_cap", rounds=MAX_ROUNDS)
    print(f"  [${total:.5f}]")
    return total


async def main() -> None:
    if not SERVER_JS.exists():
        sys.exit(f"MCP server not built: {SERVER_JS} is missing. Run `npm install && npm run build` "
                 "in the repository root first.")
    interactive = "-i" in sys.argv
    questions = [a for a in sys.argv[1:] if a != "-i"] or ([] if interactive else DEMO)
    conv = uuid.uuid4().hex[:8]          # in the log only, never in the prompt (it would break caching)
    client = AsyncAnthropic()            # reads ANTHROPIC_API_KEY from the environment
    LOG_FILE.parent.mkdir(exist_ok=True)
    server_log = open(LOG_FILE.parent / "server.log", "a")   # server chatter goes here, not on screen
    async with stdio_client(SERVER, errlog=server_log) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = build_tools((await session.list_tools()).tools)
            print(f"conv {conv} · {MODEL} · {len(tools)} read-only tools")
            messages: list = []
            total, q_no = 0.0, 0
            for q in questions:
                q_no += 1
                print(f"\n{'=' * 70}\nYou: {q}")
                total += await ask(client, session, tools, messages, q, {"conv": conv, "q": q_no, "round": 0})
            while interactive and (q := input("\nYou: ").strip()).lower() != "exit":
                if q:
                    q_no += 1
                    total += await ask(client, session, tools, messages, q, {"conv": conv, "q": q_no, "round": 0})
    server_log.close()
    print(f"\nTotal ${total:.5f} · log: jq -c 'select(.conv==\"{conv}\")' {LOG_FILE.relative_to(HERE)}")


if __name__ == "__main__":
    asyncio.run(main())
