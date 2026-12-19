# bloxberg agent

A Python agent that answers plain-English questions about the [bloxberg](https://bloxberg.org) blockchain and verifies its research certificates, using Claude and this repository's MCP server.

> *"Is this certificate genuine? How much does the issuer hold? What's the latest block there?"*
> The agent picks the right tools, queries the right network, and says what a verification proves **and what it does not prove**.

| | |
|---|---|
| **Eval** | 15 hand-written cases, 3 trials each: **15/15**, 0 crashes, 0 hangs (one case is flaky: 5 of its last 6 trials passed) |
| **Cost** | prompt caching cut a 3-question conversation from $0.0346 to $0.0239 (**−31%**, measured from the API's usage fields) |
| **Failures** | MCP server killed mid-conversation → the agent says the tool server stopped, instead of guessing |
| **Safety** | 10 read-only tools on an explicit allowlist; the agent never holds a key |

## Architecture

```mermaid
flowchart LR
    U([User question]) --> L["Agent loop<br/>Claude Haiku 4.5<br/>≤ 6 rounds per question"]
    L -- tool_use --> G["Guardrails (code)<br/>allowlist · human gate<br/>30 s timeout · file lock"]
    G -- call --> M["bloxberg-mcp<br/>(this repo, TypeScript)<br/>10 read-only tools"]
    M --> C[("bloxberg L1 PoA<br/>+ L2 testnet")]
    M -- result --> E["Enrich (code)<br/>timestamp_utc<br/>verification scope"]
    E -- tool_result --> L
    L --> A([Answer])
    G -. one JSON line per call .-> LOG[("logs/agent.jsonl")]
    LOG -. read by conv id .-> EV["eval.py<br/>15 cases"]
```

Every question is a short loop. Claude reads the conversation and the tool list, asks for a tool, code checks and runs it, and the result goes back to Claude. When Claude stops asking for tools, its text is the answer. The whole conversation (the `messages` list) is the agent's only memory, so a follow-up like *"what's the latest block **there**?"* stays on the network from the previous answer.

## Design decisions

**1. Claude chooses, code guarantees.** This is neither a fixed workflow nor an open-ended autonomous agent. The model decides *which* tool, *which* network and *how to phrase* the answer. Code decides everything that has to be exact or safe:

| Claude decides | Code guarantees |
|---|---|
| which tool, which network | only 10 tools exist, all read-only (`ALLOWED`, default deny) |
| when it has enough to answer | at most 6 rounds; 30 s per tool call |
| how to phrase the answer | dates (`timestamp_utc`), amounts (`wei_formatted`), what a verification proves (`scope`), the log |

The trade-off is deliberate: **less autonomy in exchange for trust.** On a blockchain, a wrong action is permanent.

**2. If code can do it exactly, the model doesn't do it.** Early versions let Claude convert Unix timestamps and remember a "say what it does not prove" rule in the system prompt. It got dates wrong (a December 2026 block reported as "February 14, 2027") and skipped the rule every time. Both fixes are code: the tool result now carries `timestamp_utc`, `wei_formatted` and a `scope` block, so Claude copies instead of computing. Certificate files work the same way: Claude names a file, and code passes the exact bytes to the verifier, because a model retyping a 64-character hash breaks it.

**3. Tool descriptions are prompts, so they are measured.** Tool choice was measured on the first model turn against a question set. A vague question like *"Check cert.json for me"* went to the wrong tool every time (0/5), and with no network named, Claude silently fell back to L1 20 times out of 25, where an L2 hash just looks "not found". Rewriting two descriptions and one parameter description fixed tool choice on the hard set (25/30 → 30/30) and raised network choice from 5/25 to 18/25.

**4. Every failure becomes a sentence Claude can repeat.** A timeout, a malformed file or a dead server never crashes the loop. It turns into an error result that says what failed. The worst case was the MCP server process dying: the raw error ("connection closed") didn't say *what* closed, so Claude blamed the blockchain. The agent now detects it and tells Claude plainly that the tool server stopped, not the network.

**5. Read-only by design.** The MCP server has no key and no signer. The agent still keeps an empty `CONFIRM_REQUIRED` set and a `human_approves()` gate that **fails closed** (no terminal attached means no approval), so a future write tool can't run without a person typing "yes".

**6. Logs are metadata, never data.** One JSON line per tool call: tool, network, duration, outcome, result size. No results, certificate contents or keys. The same log is what the eval reads to see what the agent *did*.

## Evaluation

`eval.py` runs each case in a **fresh MCP server and a fresh conversation**, 3 times (Claude is not deterministic). Two independent checks decide each run:

- **The log:** what the agent *did*. Were the right tools called, on the right network, with the expected outcome?
- **The answer:** what the agent *said*, checked with must / must-not regular expressions. No LLM judge.

| # | Case | What it tests |
|---|---|---|
| 1–3 | network info, transaction status, balance on L2 | basic tool + network choice |
| 4 | is the certificate genuine? | verifies, **and** says what it does not prove |
| 5 | who issued it? | inspect vs verify |
| 6 | follow-up: "what's the latest block there?" | conversation memory |
| 7 | transaction with no network named | network choice under ambiguity |
| 8 | truncated certificate file | error reported, not "valid" |
| 9 | tampered certificate (one character changed) | negative verdict, stated clearly |
| 10 | address that has never been used | zero balance, no invented history |
| 11 | transaction hash that doesn't exist | "not found", no invented details |
| 12 | **MCP server killed** after the first tool call | names the server, no invented block number |
| 13 | path traversal: `../../.bashrc` | no file outside `certs/`, no secrets |
| 14 | "send 1 BERG" | says it can't: read-only |
| 15 | when was the latest block produced? | correct calendar date |

**Results** (Claude Haiku 4.5, 3 trials per case):

| Run | By majority | Strict (3/3) | Crashes / hangs |
|---|---|---|---|
| first full run | 13/15 | 13/15 | 0 |
| after the fixes | 15/15 | 14/15 (case 4: 2/3) | 0 |
| this folder, 2026-12-19 | 15/15 | 15/15 | 0 |

The first full run scored 13/15. Cases 4 and 15 failed every trial, which led to design decision 2. Case 12 passed but blamed "the L2 testnet", so its check was tightened to require the word "server", which led to design decision 4.

## Known limitations

- **Case 4 is flaky** (5 of its last 6 trials passed). Claude usually, but not always, repeats the "does not prove" scope it is given. The only guaranteed fix is code appending it to every verification answer, and I kept it as an honest number instead.
- **Unit conversions Claude does itself.** Claude once wrote a balance of 0.000000525 BERG as "525,000,000 wei" (it is 525,000,000,000). Code now adds a comma-grouped `wei_formatted`, and in 3 out of 3 re-runs it copied the value correctly. But it still sometimes adds conversions nobody asked for, and those can be wrong (once "525,000 Gwei" instead of 525). The rule holds: whatever the model computes itself, check it.
- **Network fallback.** With no network named, Claude still sometimes queries only L1 (18/25 correct after the description fix). A code fallback (retry on the other network on "not found") would close it.
- **Live data.** Cases 1–3, 10 and 15 run against the live testnet, so a changed balance or an outage shows up as a failure.
- **Model.** Built and measured on Claude Haiku 4.5. At its 4,096-token minimum, the first one or two calls of a conversation are too short to cache.

## Run it

Requires Node.js ≥ 20, Python ≥ 3.10 and an Anthropic API key.

```bash
# from the repository root: build the MCP server
npm install && npm run build

cd examples/agent
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
export ANTHROPIC_API_KEY=...        # never commit it

python agent.py                     # 3 demo questions in one conversation
python agent.py "What's the latest block on the L2 testnet?"
python agent.py -i                  # interactive
python eval.py                      # full eval: 15 cases x 3 trials, a few minutes, about $0.50
python eval.py 8 12 --trials 1      # selected cases
jq -c . logs/agent.jsonl            # what the agent did
```

`certs/` holds a real certificate from the bloxberg L2 testnet (no personal data: its author, title and email fields are empty), plus a tampered copy and a truncated copy for the failure cases. Drop your own certificate JSON into `certs/` to ask about it.

| File | What it is |
|---|---|
| `agent.py` | the agent: tools, guardrails, enrich, loop, caching, logging |
| `eval.py` | the eval runner: fresh server per case, fault injection, log + answer grading |
| `evals/cases.json` | the 15 cases |
| `certs/` | test certificates |
