# Did the Agent Do the Right Thing?

*Observability, evaluation, and understanding changes in agent behavior*

An agent returns an answer on time. Every service is healthy, every tool call succeeded, and the answer is wrong. Perhaps it misunderstood the request. Perhaps it found the right source and dropped the condition that made the answer true. Either way, someone operating that system now has to work out what happened, whether it is happening elsewhere, and what to change.

[Following the Work](following-the-work.md) covered the telemetry needed to begin that investigation: records of execution, their relationships, and enough context to follow work across services and retries. Telemetry is the data a system emits. Observability is our ability to understand its behavior from that evidence, including questions we did not anticipate when we instrumented it. Having the records gives us somewhere to start. We still need to be able to ask questions of them and follow the answers.

Ordinary distributed software already requires this. A service can return success after writing the wrong amount or applying an outdated policy. Inference adds variation inside an otherwise unchanged application: language can be interpreted differently, another tool selected, a different search path followed. Availability and latency tell us something about that service, but very little about whether it understood what the user needed.

That is where evaluation enters the investigation. Comparing an execution or outcome with an expectation gives us a judgment we can retain alongside the work, whether it came from code, a model, or a person. We can then find the operations with that judgment, examine what they have in common, and test whether an intervention helps. A score becomes useful when we can follow it back to something we can explain.

## What counts as successful work?

What would establish that the agent did the right thing? Its final response is one piece of evidence, but allowing that response to establish success delegates both the work and the claim that it was done to the same interpreter. If an agent says it recorded a report, for example, the case service's record and audit establish whether the write occurred. The reply tells us what the caller was told. Comparing them can expose a false acknowledgment or confirm that a retry recovered correctly. That expectation survives a change of model or tool transport because it describes the outcome the caller needed.

The same reasoning applies to answers. An answer needs to address the question and be supported by the permitted sources. A request that cannot be completed needs to leave the work in a state someone can act on. The people responsible for that work need to define these expectations with engineering, because they determine what evidence to collect and which component can establish each fact.

Success will rarely fit into a single field. An accurate answer can arrive too late; one part of a request can succeed while another fails. A correct refusal can still leave the user with no idea what to do next. Combining all of those into an average throws away distinctions we will need when something changes, and some should never be traded against each other in the first place. A permission violation cannot be offset by a more fluent answer.

For each obligation, we therefore need evidence, a way to assess it, and a deadline where time matters. Missing that deadline is an unmet obligation. Being unable to obtain the evidence is an incomplete assessment.

## Observe the control around inference

The agent harness decides which tools are available, validates proposed calls, supplies context, and controls retries and budgets. Those decisions determine what inference is allowed to affect. Evaluating the final text alone leaves most of that control unexamined: an appropriate tool call that failed at the service, an inappropriate call correctly refused by the harness, and a call outside the caller's authority could all appear as a tool error in a summary.

To exercise those boundaries deliberately, an evaluation harness establishes starting conditions, invokes the application, gathers the response and resulting state, and checks them. Scripted model outputs let us force a forbidden call or a repeated write so we can test a control reproducibly. Real model runs then show the choices inference makes within those controls. We need both, and we need legitimate work beside the prohibited operations. An application that refuses everything would do very well on a suite consisting entirely of attack cases.

We also need to leave room for the model to take a different valid route. Finding an answer with one search should not fail because a saved example used two. A retry that safely recovers a lost response should not fail merely because one span contains an error. Require ordering where it belongs to the contract, such as authorization before a write; otherwise assess the outcome and the constraints on reaching it. Fixing every internal step in the expected result gives us tests that need rewriting whenever the implementation changes, precisely when we wanted them to tell us whether behavior survived.

```mermaid
flowchart TB
    X["Execution<br/>model choices and harness controls"] --> T["Telemetry<br/>calls, context, retries and outcomes"]
    X --> B[("Business state<br/>authoritative effects")]
    T --> E["Evaluation<br/>compare evidence with expectations"]
    B --> E
    R["Contracts and reviewed examples"] --> E
    E --> J["Versioned judgments<br/>linked to the execution"]
    T --> Q["Investigation<br/>compare groups and follow individual paths"]
    J --> Q
    Q --> D["Explain behavior<br/>and test a proposed change"]
```

The resulting judgment joins the other observations about the execution. “The recorded change disagreed with the response” gives an investigation somewhere to go, provided the record and response remain available.

## Separate finding information from using it

Retrieval exposes this problem across several boundaries. Missing source material, a destructive transformation, poor search, ranking, context assembly, and the model's use of evidence can all end in the same unsupported answer. We need to be able to follow the information through those boundaries to find where it stopped being useful.

Start with the source. Does the relevant version contain enough information to answer the question, and did preparation preserve it? In the label example from the retrieval essays, keeping a table's numbers while discarding the heading identifying its adult population changes what those numbers establish. No improvement to search can recover a relationship the preparation pipeline removed.

When the information is present and searchable, the question becomes whether we find enough of it within the budget the application actually uses. **Recall** measures the share of known relevant material found; **precision** measures the share of returned material that was relevant. Asking for more results may recover a missing qualification, but it also brings in material that consumes reading space without helping. A useful passage at position fifty does little if the application reads five results. Even a highly ranked passage can be excluded if the passages before it use up the available context, so we need to distinguish what search returned from what inference was shown.

There is judgment in the reference set too. Naming one preferred chunk as the correct result can reject another passage that supports the same answer. Define the evidence required, allow valid alternatives, and keep enough provenance to examine disputed matches. Otherwise the evaluation measures agreement with our choice of chunk rather than the retrieval behavior we wanted.

```mermaid
flowchart LR
    S["Source coverage<br/>Does the information exist?"] --> P["Preparation<br/>Was its meaning preserved?"]
    P --> R["Search and ranking<br/>Was useful evidence found within budget?"]
    R --> C["Context assembly<br/>What reached inference?"]
    C --> A["Answer<br/>Is it supported and does it answer the question?"]
```

Once we reach the answer, being supported and being useful are still separate questions. Quoting a source accurately does not necessarily answer the user. A correct fact recalled from the model's prior knowledge can also be attached to a citation that never supported it. Checking that the citation exists gets us only part of the way.

Rewording the question helps us investigate where the behavior changes. Keep its meaning and expected evidence fixed, then follow the chain again: did useful evidence stop reaching inference, or did the answer change despite receiving the same evidence? The former takes us toward query formation and retrieval; the latter toward the model's interpretation and use of context. That is the purpose of the original and reworded question sets in the accompanying retrieval example. If the rewrite changes the meaning, we have changed the test rather than tested another way of asking it.

## When the evaluator needs judgment

Checking that a record exists is straightforward. Deciding whether an answer preserved a qualification requires interpretation, and the person or model making that judgment needs to know what qualifies. “Helpful” gives them little to work with. “Answers the requested question, preserves the source's conditions, and introduces no unsupported claims” gives us criteria we can apply to examples and disagree about productively. An answer might satisfy two and fail the third; retaining those findings gives us more to investigate than a combined rating. The evidence has to match the judgment too. A reference answer supports a correctness comparison, supplied passages let us assess whether the answer follows from its context, and tool selection requires knowing the request and which tools were available. A reassuring final sentence cannot establish the database outcome.

For a model judge, we also need to know how well it applies the rubric. [Calibration against human judgments](https://www.anthropic.com/research/building-strong-safety-evaluations) starts with reviewers assessing representative examples before seeing the model's verdicts, then examining the disagreements. Include plausible mistakes and appropriate refusals alongside easy successes. A high agreement rate dominated by obvious cases tells us little about difficult ones. When the reviewers themselves disagree, work through why: the rubric may be ambiguous, or the example may lack context nobody could reasonably infer. Changing the judge's prompt will not supply missing evidence.

Once calibrated, that judge becomes part of the measurement history. Attach each result to the operation or span, its evidence, and the evaluator and rubric versions; preserve the old result when re-scoring. Otherwise replacing a permissive judge with a stricter one makes unchanged outputs look like an application regression. There is also an input boundary to protect: the judge reads untrusted material, including answers that may contain instructions to approve them. Test that boundary just as we do in the application.

And keep failed assessments visible. A timeout or unusable verdict is not a judgment of the agent's work.

## Move from a score to an explanation

Now we can ask which requests produced unsupported answers and what distinguishes them from the rest. This is the investigative use of connected telemetry that [Honeycomb describes as observability engineering](https://www.honeycomb.io/resources/getting-started/what-is-observability-engineering): select a group with an unfavorable outcome, compare it with a relevant baseline, and follow individual executions to understand the differences. Evaluation supplies a useful way to select that group. The execution record supplies its context.

Suppose unsupported answers become more common after a release. Comparing the affected operations reveals that more of them exhausted their reading budget. In those traces, retrieval returned longer passages, and context assembly dropped a qualification the answer needed. We now have an explanation to test against the affected questions: change passage selection or increase the context budget and see whether the missing qualification reaches inference and the answers improve. Merely finding that failures used the new release would have left us with a correlation and a very large search area.

Following that investigation takes us between populations and individual executions. One conversation can support a convincing story that explains very little of the wider behavior; an aggregate can hide a narrow but serious regression. Even the population we count changes what we can conclude. Completion is a property of business operations, retry behavior concerns attempts, and usage concerns model invocations. Keep those denominators distinct, and show how many operations could actually be assessed. A quality score over completed answers can improve while more requests fail before producing one. Excluding the missing work would make the service look healthier as it gets worse.

That last example is a change in measurement coverage. Other movements can come from the work itself: a different mix of requests lowers the overall score even though each established category performs as before. New documents introduce structures retrieval handles poorly. A prompt edit changes tool selection. A provider update changes inference behavior. Calling all of this “model drift” leaves us with a name that does little to guide the investigation.

We need a stable reference alongside our view of live work. Run current and candidate configurations against the same regression cases, holding the starting conditions, corpus, expected results, and evaluator fixed when isolating an application change. Repeat inference-dependent cases enough to see whether an apparent improvement persists, with counts and sample sizes beside the rates. A fixed seed can help organize that comparison; it does not establish reliability across the requests the service will receive.

Production evaluation tells us whether those cases still represent the work. In the reading-budget example, we would want to know whether the release changed how passages were selected or whether the service had started receiving more questions requiring long passages. Grouping comparable requests across configuration versions helps separate those possibilities. If each group performs as before but more work now falls into a difficult category, the workload has shifted. If the same kinds of requests deteriorate, follow their execution and evidence. These observations narrow the investigation; neither establishes the cause alone.

Sampling determines what we can conclude from those comparisons. Keep a representative sample to estimate the service people experience, and use targeted samples of difficult cases to look for defects. Include accepted work with no ending, missing traces, and evaluator failures in the operational picture. They may be the reason the remaining results look good.

Source updates make the stable reference more complicated. We need a frozen corpus to reproduce historical comparisons and a current corpus to establish what the live service can answer now. When authoritative information changes, reviewed expectations must change with it. Keeping an obsolete answer as permanent truth penalizes correct use of new information; silently replacing it loses the explanation for the score change. Version both. Similarly, assess a new judge against saved outputs before treating its scores as evidence that the application changed.

```mermaid
flowchart TB
    P["Production outcomes change"] --> Q["Compare like work<br/>with versioned evidence and judgments"]
    Q --> I["Incoming requests<br/>Did the workload change?"]
    Q --> S["Sources and execution<br/>Did available evidence or behavior change?"]
    Q --> E["Evaluation and collection<br/>Did the measurement change?"]
    I --> H["Form and investigate an explanation"]
    S --> H
    E --> H
    H --> T["Test a specific change<br/>against reviewed cases"]
    T --> O["Observe its effect<br/>on subsequent work"]
    O --> Q
```

As production exposes failures the regression suite missed, add reviewed examples to it. Keep held-out cases to check that a fix works beyond the examples used to develop it.

## Running the investigation on AWS

These investigations need several ways to assess work: examining a particular execution, comparing recorded populations, and judging a sample of live requests. They also need a route from each judgment back to the execution. A separate report full of scores is of limited use if the operator has to reconstruct those connections manually.

On AWS, that selection of work maps to [AgentCore Evaluations](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations-types.html). On-demand evaluation scores supplied spans for a selected session; [batch evaluation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/batch-evaluations.html) can collect historical sessions and score them as a population. Online evaluation samples live sessions and publishes results to CloudWatch. These give us places to run assessments, but we still decide what evidence settles the question. For a recorded change, a [custom code-based evaluator](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/code-based-evaluators.html) can run checks in Lambda and call an external service for authoritative state. For an answer requiring interpretation, a [custom model judge](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/create-evaluator.html) can apply our rubric to the recorded context.

That puts a requirement back on instrumentation. The [telemetry content contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/supported-frameworks-telemetry.html) must provide prompts, responses, and relevant tool inputs and outputs in supported forms for managed content evaluation. Timing and identifiers cannot tell a judge whether an answer follows from a passage. If we retain that content separately under our own access controls, the evaluation path needs a way to obtain it; passing a private artifact reference does not give the service access to its contents.

There is another difference between a reviewed test case and live work: we often know the expected answer to the former. AgentCore can insert expected answers or behavior into a custom judge prompt through ground-truth placeholders, but that mechanism is not supported in online evaluation. Use on-demand or batch evaluation for those reference comparisons. Online rubrics can assess the recorded context, with human review where the available evidence cannot settle the judgment. A shared rubric does not mean both paths have the same information.

If the investigation points specifically to retrieval, [Amazon Bedrock RAG evaluations](https://docs.aws.amazon.com/bedrock/latest/userguide/evaluation-kb.html) can assess returned material alone or retrieval together with generation. They accept a Knowledge Base or supplied results from another RAG system, so an established search pipeline can be evaluated without replacing it. We still need the intermediate evidence showing where information was supplied or discarded to explain a lower score.

An existing evaluation harness can therefore retain its reviewed cases and checks while delegating suitable scoring to AWS. A team starting with AgentCore can build those expectations around its managed facilities. Either way, scoring recorded runs does not execute a candidate release: we must first run that candidate under the conditions we intend to compare.

## What the business has to be able to decide

The expectations we started with determine whether a change can be released and what happens when behavior deteriorates. Some failures should stop a rollout regardless of the average score. Others need to be weighed against coverage, latency, cost, and the effort of review. Saving time on producing an answer is of little benefit if people spend more time correcting it, so the evidence has to cover the whole service, including work handed off or left unresolved.

Those are operating decisions with owners. Someone needs to investigate deterioration, maintain the reviewed examples as the work changes, and have the authority to restrict or roll back a capability. The investigation should give that person enough evidence to explain who is affected and assess whether an intervention helped. If the capability has to be taken offline, the requests already accepted remain the organization's responsibility. Being able to complete that work while correcting the system belongs in the adoption decision just as much as the quality of its best answer.
