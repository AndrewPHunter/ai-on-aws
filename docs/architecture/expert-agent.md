# Label expert, on Strands

The label expert answers questions about a medicine from its approved label, supplied by the [retrieval service](knowledge.md#search-and-retrieval). The model selects passages and writes the answer in its own words. The prompt asks it to end each sentence it takes from the label with the handle of the passage it comes from; code does not check that it does. When a message also asks for something that is not about what a label says, the prompt tells the model to leave that part undone, answer only the label question, and say in one sentence that it answers only questions about drug labels; code does not check that it does. Code rewrites the handles it writes into citation numbers and attaches the passages they name. Code does not check what the answer says against those passages.

The agent makes no case changes and has two retrieval tools: `find_labels` and `search_label`. For startup instructions, see [agents/README.md](../../agents/README.md).

It shares the intake agents' contract and startup (`run/serve.ts`). The [AgentCore SDK server and local edge](agent-runtime.md) serve requests, and Strands runs the model loop with the same integration pattern as the [Strands intake agent](intake-agent-strands.md).

## Terms

| Term | Meaning |
|---|---|
| Label | One approved drug label, one version of it, identified by its set id |
| Passage | One chunk of a label's text, as `search_label` returns it: its text, section, part (body or Highlights), type and the label's version, date and page |
| Handle | A stable passage identifier within the run: `P1`, `P2`, … in first-seen order. Retrieval steps record every handle; the model receives handles only for passages it has been shown |
| Shown | A passage whose whole text the model was given. Only a shown passage can be cited |
| Reading allowance | The characters of passage text the model may be shown in one run |
| Answer | The model's text in a turn that ends normally with no tool call |
| Marker | A group of handles in square brackets in the answer, such as `[P2]` or `[P1, P3]`, read by the grammar in [Markers and citations](#markers-and-citations) |
| Final tool | `cannot_answer`. Once one is accepted the run ends |
| Label answer | `label_answer` in the response: `answered`, `no_label`, `label_does_not_answer` or `not_a_label_question`. Set on every completed run, absent otherwise |

## Modules and what each owns

| Module | Owns | Knows nothing about |
|---|---|---|
| `expert/main.ts` | Starts the AgentCore SDK server through `run/serve.ts` with implementation `Strands`; sets the output allowance | Run rules |
| `expert/serve.ts` | Reading `KNOWLEDGE_MCP_URL`, beside what `run/serve.ts` reads | Everything else |
| `expert/settings.ts` | Run limits, output allowance, search count and reading allowance | Enforcement |
| `expert/prompt.ts` | What the model is told, and the message laid out for it (its text only, inside `<message>`) | Everything else |
| `expert/strands.ts` | The run: the three tools, the hooks, which calls are made, what the model is shown, which turn is the answer, how the run ends | HTTP, the token check, the search engine |
| `expert/checks.ts` | The reply and citations made from the answer's markers, whether `cannot_answer` is accepted and the reply it gives, the number rule, and moving a reply's citation numbers. Pure functions | Strands, the retrieval service, the clock |
| `expert/retrieval.ts` | Retrieval response parsing, failure messages and section names | Model, loop |
| `tools/tool-token.ts` (shared with the intake agents) | Token exchange, retrieval audience and scope, and exchange failure reasons | Model, loop, MCP |
| `tools/mcp-answers.ts` (shared with the intake agents) | MCP connection errors and tool payload parsing, using the supplied service name | Service-specific rules, model, loop |
| `run/*`, `contract/sdk-app.ts`, `contract/edge.ts`, `contract/runtime.ts`, `contract/runtime-contract.ts`, `model/served.ts` (shared) | The state every run keeps, the record, the shared endings, startup, the HTTP contract on the SDK server, the wording of a model failure | This agent |

`expert/strands.ts` adds `label_answer` to completed responses. It passes the reasons for its three agent-specific stopped outcomes to the shared `stopped(run, reason)` function, and adds the reply and citations to the one stopped by a second cut-off. A turn with no text ends with the shared `stoppedWithoutReply`.

## One message

A six-sided box is decided by inference. A diamond is decided by code. A slanted box is a message sent to another actor. A rounded box is an ending.

```mermaid
flowchart TD
    Arrive(["A question arrives,<br/>with an accepted token"]) --> Exchange[/"Exchange the caller's token, as the agent,<br/>for one meant for the retrieval service"/]
    Exchange --> Granted{"Granted?"}
    Granted -- no --> FailedExchange(["failed: the exchange's<br/>reason is named"])
    Granted -- yes --> Connect[/"Connect to the retrieval service<br/>with that token; list its tools"/]
    Connect --> Reached{"Reached, token accepted,<br/>both tools offered?"}
    Reached -- no --> FailedStart(["failed: the reason is named"])
    Reached -- yes --> Limits{"Any turns and<br/>time left?"}
    Limits -- no --> StoppedLimit(["stopped: the limit is named"])
    Limits -- yes --> Ask[/"Ask the model:<br/>the conversation and three tools"/]
    Ask --> Answered{"Did it answer?"}
    Answered -- no --> FailedModel(["failed: the model<br/>could not be asked"])
    Answered -- "cut off at the<br/>output allowance" --> CutOff{"Thinking<br/>still on?"}
    CutOff -- yes --> ThinkingOff["Thinking off for the rest<br/>of the run; ask again"] --> Ask
    CutOff -- no --> StoppedCut(["stopped: the cut-off text,<br/>markers rewritten, is the reply"])
    Answered -- yes --> Infer{{"INFERENCE<br/>Write the answer,<br/>or call a tool, with what?"}}

    Infer -- "text,<br/>no tool call" --> Finished{"Ended normally,<br/>with text?"}
    Finished -- "no text" --> StoppedEmpty(["stopped: no reply"])
    Finished -- "text, another<br/>finish reason" --> StoppedText(["stopped: the text stays<br/>in the model step"])
    Finished -- yes --> Markers["Each marker: a shown passage's handle<br/>becomes its citation number;<br/>any other handle is removed; then trim"]
    Markers --> Left{"Anything left?"}
    Left -- no --> StoppedUnshown(["stopped: only handles of<br/>passages not shown; no reply"])
    Left -- yes --> Completed(["completed: the model's text,<br/>its citations, answered"])
    Infer -- "find_labels or<br/>search_label" --> Allowed{"Arguments of the right type?<br/>A label found in this run?<br/>Searches left?"}
    Allowed -- no --> Tell["The model is told why.<br/>Nothing is called"] --> Limits
    Allowed -- yes --> Call[/"Call the retrieval service"/]
    Call --> Read{"What came back?"}
    Read -- "label_not_found,<br/>invalid_input" --> TellError["The model is told the error.<br/>A search made still counts"] --> Limits
    Read -- "any other error,<br/>or no answer" --> FailedSearch(["failed: the kind is named.<br/>The model is not told"])
    Read -- "passages or labels" --> Show["Give each passage its handle.<br/>Show whole passages, best first,<br/>while they fit the allowance"] --> Limits

    Infer -- "cannot_answer" --> Stands{"Does the<br/>reason stand?"}
    Stands -- yes --> Declined(["completed: code's sentence,<br/>the reason"])
    Stands -- no --> NotAccepted["The model is told why"] --> Limits

    classDef inference stroke-width:3px,stroke-dasharray:6 3
    class Infer inference
```

Tool calls run sequentially in the order requested. A search can therefore use a label returned by `find_labels` earlier in the same turn. Text the model writes in a turn that calls a tool stays in that turn's model step and is never part of the reply. Accepting `cannot_answer` or encountering a fatal search failure cancels the loop: later tools in that turn do not run, and the model receives no further turn. If the deadline has already passed when a tool is requested, no call is made and the run stops at its time limit. A refused `cannot_answer` is told to the model, which may answer or call it again; the turn limit bounds how often.

Before connecting, the agent exchanges the caller's token through `tools/tool-token.ts` for audience `knowledge` and scope `labels:search`. The exchange is attempted once, within the tool limit or the run's remaining time. Failure ends the run before retrieval or inference: a refusal includes the provider's reason; an unavailable exchange uses a fixed sentence with no address.

Connection and tool discovery share a separate tool limit, bounded by the time left after the exchange. Every retrieval request carries the exchanged token in `Authorization: Bearer`, with no message context headers. The retrieval service checks that token using `knowledge/compose.yaml`; it never receives the caller's token.

Code reports each refused call to the model and records a tool step with `is_error` and the refusal as its result:

| Refusal | When |
|---|---|
| `invalid_input` | `drug` empty or not a string; `set_id` not a string, `query` empty or not a string, or `part` other than `body` or `highlights` |
| `label_not_returned` | The set id is not one `find_labels` returned in this run |
| `search_limit_reached` | The run has sent its 4 searches. The model can still answer from the passages shown |
| `answer_not_accepted` | A `cannot_answer` whose reason does not stand. The step's result lists the problem; the model is told it, and to write the answer or call `cannot_answer` with another reason |
| `unknown_tool` | A tool the model named that does not exist. Strands answers it in its own words; the step records them |

Successful searches present passages in ranked order. A new passage is shown whole with its handle if it fits the remaining reading allowance. A passage shown earlier is referenced by handle at no further cost. A passage that does not fit is described by section, part, type and size, without a handle. The result also gives the remaining search count.

The `retrieval` step records the query, reported search strategy and each hit's label names, section, score, first 300 characters, passage id, handle and shown status. Every passage gets a recorded handle, including those withheld from the model. `find_labels` calls and unsuccessful searches are `tool` steps containing the service's response.

## Who decides what

| Decision | Decided by | Held in check by |
|---|---|---|
| Whether the message asks what a label says, or reports something | Inference | The prompt. No code checks it |
| Which drug name to look up | Inference | The retrieval service: exact names first, then every word |
| Which of several matching labels to search | Inference | Nothing. Visible in the citations, which name the label |
| Whether a search is made | Code | `SearchLabelTool` in `expert/strands.ts`: the set id must be one `find_labels` returned in this run; at most 4 searches |
| What the model is shown of a passage | Code | The reading allowance; whole passages only |
| Whether a search that could not be made ends the run | Code | `readAnswer` in `expert/retrieval.ts`: only `label_not_found` and `invalid_input` are told to the model; every other answer fails the run |
| What the answer says | Inference | The prompt. No code checks it against the passages |
| Which passages the answer cites | Inference | `citedReply` in `expert/checks.ts`: only a passage shown in this run becomes a citation; any other handle is removed |
| Whether a reason for not answering stands | Inference proposes it | `checkCannotAnswer`: `no_label` only after every `find_labels` answered with no label; `label_does_not_answer` only after a search was answered |
| What the reply says | Inference for an answer, code for a declining | The answer as written, changed only by its markers; for an accepted `cannot_answer`, code's sentence |
| How the run ends | Code | The endings in `run/endings.ts` and `expert/strands.ts` |

## Markers and citations

The prompt asks the model to end each sentence it takes from the label with the handle of its passage in square brackets; code does not check that it does. `citedReply` in `expert/checks.ts` reads the answer by a closed grammar, rewrites its markers, then trims the result:

| Written | Read as |
|---|---|
| `[`, then one or more handles separated by a comma and any spaces or tabs, then `]`. A handle is `P` and a positive whole number with no leading zero | A marker group. `[P1][P3]` is two groups, written directly one after the other: a run of groups |
| `[p1]`, `[P01]`, `[ P1 ]`, `[P1-P3]`, `[P1; P3]`, a bare `P1`, anything else | Text, left as written |

| A handle in a group | Becomes |
|---|---|
| A passage shown in this run | That passage's citation number. Numbers run from 1 in the order passages are first named in the reply; a passage named again keeps its number |
| Any other handle: never given, or given to a passage that was not shown because it did not fit the reading allowance | Nothing |

A group becomes one `[n]` for each distinct shown passage it names, in the order written: `[P1, P3]` becomes `[1][2]`, and `[P1, P1]` becomes `[1]`. A run of groups that keeps no handle is removed together with the spaces or tabs directly before it: `dose [P9].` becomes `dose.`. A run that keeps a handle keeps those spaces: `dose [P9][P1].` and `dose [P1][P9].` both become `dose [1].`. The result is then trimmed, so a run removed at either end leaves no space or line break behind. The model step keeps the text as written.

There is one citation for each distinct shown passage the reply names, in citation-number order:

| Field | Value |
|---|---|
| `drug` | The label's names, joined with ", " |
| `section` | The passage's section |
| `quote` | The passage's whole text, as the retrieval service returned it |
| `set_id`, `version`, `effective_date`, `source` | As the retrieval service returned them |
| `passage` | The passage id |

Boundary cases:

| Case | Behaviour |
|---|---|
| After a passage that does not fit, is a smaller one after it shown? | Yes. Each passage is judged on its own, best first |
| A passage shown in an earlier search comes back: is it `shown`? | Yes, and it is named as above, at no cost |
| Does a search the service refused count towards the 4? | Yes. Every call sent to the service counts; one refused before it is sent does not |
| An answer whose text is only groups that name no shown passage | Stopped with no reply, no citations and no `label_answer`; the text stays in the model step |
| An answer with no marker, or one that declines in prose | Completes as `answered`, as written, with no citations |

## Always true

1. The agent does not write business records. Its external calls are limited to the model, identity exchange, and retrieval through `find_labels` and `search_label`.
2. The reply of an answer is the model's final text changed only by its markers, then trimmed: a marker naming a passage shown in this run becomes that passage's citation number, and a marker naming any other handle is removed, with the spaces or tabs before a run of markers that keeps no handle. Nothing else the model wrote is added, removed or withheld, and code writes no sentence into it.
3. Citations are the shown passages the reply's markers name, each once, numbered in the order first named, each with the passage's whole text and its label names, section, version, date, page and passage id as the retrieval service returned them.
4. A fatal retrieval failure ends the run without a retry or a tool result sent to the model. Unknown error codes and unreadable errors count as fatal failures.
5. Every retrieval request uses the exchanged token, never the caller's token or message context headers. The model receives only the message text, without the sender or receipt time.
6. No passage is cut. A passage is shown whole or named as not shown.
7. Runs share no state. A new Agent and a new MCP client are made for every message.
8. Every run returns an outcome within the contract. A run completes as `answered` only when the model ends a turn normally with text and no tool call and that text leaves a reply once its markers are rewritten, and with a reason only through an accepted `cannot_answer`. A run cut off at the output allowance twice is stopped with the cut-off text as its reply, treated as in 2; every other stopped or failed run has no reply, no citations and no `label_answer`.

## How it ends

| Ending | When | Stop reason |
|---|---|---|
| `completed` | The model ended a turn `endTurn` with text and no tool call | none. The reply is its text with markers rewritten; the passages it names are the citations; `label_answer` is `answered` |
| `completed` | `cannot_answer` accepted | none. The reply is code's sentence; no citations; `label_answer` is the reason |
| `stopped` | The model ended a turn with no tool call and no text, or only white space | "The model ended its turn (" the finish reason ") without writing a reply." No reply |
| `stopped` | The model ended a turn `endTurn` with text and no tool call, and the text held only markers naming no shown passage | "The model's reply held only handles of passages it was not shown, so nothing was returned." No reply; the text stays in the model step |
| `stopped` | The model ended a turn with text and no tool call, with any finish reason other than `endTurn` | Names the finish reason and says what it wrote was not returned. No reply; the text stays in the model step |
| `stopped` | A turn cut off at the output allowance after the one retry with thinking off | Says the model reached its output allowance again after being asked once more with thinking off, and that the reply is cut off where it stopped. The reply is that turn's text with markers rewritten, then trimmed, and its citations; empty with no citations if nothing is left; no `label_answer` |
| `stopped` | The turn limit, or the time limit found reached before a turn or before a tool call | The same sentences as the intake agents |
| `failed` | The model could not be asked, or the run's time ran out while a request to it was in flight | The same sentences as the intake agents |
| `failed` | The model wrote tool arguments that are not JSON | "The model wrote tool arguments that are not JSON, and Strands stops the run when that happens." |
| `failed` | The identity provider refused to exchange the caller's token for one meant for the retrieval service | "The agent could not get a token for the retrieval service: " and the provider's refusal |
| `failed` | The exchange could not be made: no answer in time, the provider not reached, or an answer it cannot read | "The agent could not get a token for the retrieval service: the identity provider could not be reached or did not answer in time." |
| `failed` | Retrieval service unreachable, token refused or unverifiable, or either required tool missing | Identifies the connection failure or missing tools |
| `failed` | `find_labels` or `search_label` returns `index_not_built`, `search_timed_out`, `search_unreachable`, `search_error` or `search_unexpected_answer` | Identifies the reported search failure |
| `failed` | Either tool answered any other error code, the retrieval service's vector, embedding and reranker codes among them | "The label search answered with an error this agent does not know: " and the code |
| `failed` | Either tool returns an error outside `{ error, detail }`, or an unexpected success shape | Identifies the unreadable error or unexpected response |
| `failed` | No answer within the tool limit, or the run's time ran out while a tool call was in flight | Names the limit |
| `failed` | A search answered with a passage from another label than the one searched | "The retrieval service returned a passage from another label than the one searched." |
| `failed` | Strands stopped the run with an error no row above names | "Strands stopped the run with" the error's type |

Every `stopped` or `failed` run other than a second cut-off has no reply, no citations and no `label_answer`.

## The numbers, and where each is set

| Number | Value | Set in |
|---|---|---|
| Model turns in a run | 8. A turn asked again with thinking off is not counted, as in the intake agent on Strands | `EXPERT_LIMITS`, `expert/settings.ts` |
| Time for a run | 150 s | `EXPERT_LIMITS` |
| Time for one model request | 90 s | `EXPERT_LIMITS` |
| Time for one tool call, for the token exchange, and for connecting and listing the tools | 10 s each, or what the run has left when each starts | `EXPERT_LIMITS` |
| Output allowance | 4,096 tokens | `OUTPUT_ALLOWANCE`, `expert/settings.ts`; applied in `expert/main.ts` |
| Temperature and seed | shared | `run/sampling.ts` |
| Searches in a run | 4 | `EXPERT_SETTINGS.search`, `expert/settings.ts` |
| Passages asked for in each search | 5 | `EXPERT_SETTINGS.search` |
| Characters of each passage kept as the excerpt in a retrieval step | 300 | `EXCERPT_CHARACTERS`, `expert/settings.ts` |
| Reading allowance | 30,000 characters | `EXPERT_SETTINGS.search` |

## How it is tested

`agents/test/expert.test.ts` maps tests `expert 1` through `expert 8` to the corresponding invariants. `expert 2` calls `citedReply` with plain values. `expert 8` covers a refused token exchange, a failed model server, a turn with no text, a final text of only a handle not shown, text beside a tool call followed by an answer, and a turn cut off twice, checking the outcome, reply, citations and label answer of each.

The tests other than `expert 2` call the handler through the real Strands loop and MCP client, with a caller value, scripted token exchange, and scripted model and retrieval servers on loopback. They sign no tokens and validate every response against the contract schema. They do not establish agreement with the real retrieval service. `agents/test/runtime.test.ts` tests the SDK server and edge with a separate test handler.

Model and tool clients enforce real-time limits. These tests use generous limits to avoid timing-dependent failures; they do not verify timeout behaviour.

## Not present

- Whether a sentence says what its passage says is not checked by code. A sentence can cite a passage that does not support it.
- A sentence with no marker is returned as written, with no citation.
- A number in the prose is not compared with the passage it cites.
- The model step keeps a handle that was removed from the reply.
- A `[n]` the model writes itself stays in the reply as written, and the orchestrator reads it as a citation number.
- Which of several matching labels is used is the model's choice. It is visible only in the citation.
- Whether a message is a report or a question is the model's judgement. A bare report of a side effect is declined as `not_a_label_question` by instruction, not by a check.
- The reading allowance counts characters rather than tokens. It assumes at most 0.75 tokens per character (`expert/settings.ts`); denser text can overflow the context and fail the run with the model server's status.
- The agent cannot choose passage ranking. The retrieval service uses `SEARCH_STRATEGY`: `keyword`, `vector`, `fused` or `fused_reranked` (`fused_reranked` in the lab compose file). Retrieval steps record the reported strategy and returned scores.
- One implementation, on Strands. There is no hand-written loop for this agent.
- No hand-off to the intake agent when a message reports an adverse event: it is declined, and the caller must send it to intake.
