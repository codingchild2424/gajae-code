# oh-my-brain Synthetic KT Dataset & Pretrained AKT — Technical Report

Status: **in progress** (sections marked ⏳ are filled as runs complete)
Date started: 2026-07-13
Hardware: 1× NVIDIA RTX 3090 (24 GB), CUDA 12.8, PyTorch 2.9.1
Inference stack: vLLM 0.11.2 (offline batched engine), local small models only
(environment pins and the three dependency traps we hit are recorded in
`synth/requirements.txt`)

## 1. Goal

The oh-my-brain harness adapts intervention difficulty with an AKT
knowledge-tracing model, but a fresh install has zero learner history — and
we measured (2026-07-13, live harness E2E) that an AKT trained on ~21 real
outcomes is badly miscalibrated (a knowledge component the learner failed
7/7 times read as mastery 0.95). This work removes the cold start:

1. Generate a synthetic interaction dataset at the scale of standard KT
   benchmarks (reference: **ASSIST09** — ~4.2k students, ~110 KCs, ~330k
   interactions, mean sequence length ~78) by letting **small local LLMs
   role-play diverse learner personas against the harness's own 100-KC
   catalog and question format**.
2. Validate dataset quality with explicit gates before any training.
3. Pretrain AKT weights on it (GPU) with benchmark-style held-out-student
   evaluation, and ship the weights with the harness so mastery estimates
   are model-backed from the first session.
4. Measure whether the harness's KC vocabulary **saturates**: when an LLM
   assigns kc_hints freely (reuse-when-close policy), the tag set must not
   grow without bound, and one question may carry multiple KCs.

## 2. Pipeline overview

```
gen_questions.py   Qwen2.5-3B-Instruct  → 100 KCs × 25 MCQs (multi-KC tags, difficulty)
personas.py        deterministic sampler → 4,000 personas (ability, domain offsets,
                                           learning rate, sequence length, model assignment)
curriculum.py      spiral practice plans  (blocks per KC with revisits)
simulate.py        4 small models × 1,000 students → ~300k answered items
gates.py           quality gates: difficulty monotonicity, learner separation,
                                  learning-curve slope
merge_dataset.py   final sequences.csv + dataset stats
kt/train.py        AKT pretraining on CUDA, student-split val/test AUC
saturation.py      KC-vocabulary growth experiment (Heaps'-law fit)
```

All artifacts land in `synth/data/`, all run logs in `synth/logs/` (JSON),
weights in `weights/`.

## 3. Design decisions (and why)

**D1 — Small local models as students, one persona population.**
Student models (vLLM, served one at a time on the 3090):
`Qwen2.5-0.5B-Instruct`, `Qwen2.5-1.5B-Instruct`, `SmolLM2-1.7B-Instruct`,
`Qwen2.5-3B-Instruct` — 1,000 personas each. Model diversity is itself a
population trait: different families make different mistakes.

**D2 — Ability must survive small-model role-play.** Small models cannot
reliably "pretend not to know", so persona ability conditions the pipeline
twice: (a) the system prompt describes level and weak domains and instructs
honest at-level answering; (b) **decoding temperature encodes ability**
(weak persona on a weak domain ⇒ temperature up to 1.6; strong ⇒ 0.2), so
guessing noise scales with (lack of) skill even when the model knows the
answer.

**D3 — Learning is induced, not scripted.** Two mechanisms, mirroring how a
learner actually uses the harness: the prompt carries per-KC practice
history ("you practiced this 3 times, reviewed a study page after
mistakes"), and temperature decays with practice at the persona's learning
rate (studying makes you less guessy). No hand-written correctness curves.

**D4 — Multi-KC questions are first-class.** The generator may tag a
question with up to 3 catalog KCs (primary first); the KT CSV uses the
primary KC (the AKT input format is single-KC), but the full `kc_ids` list
is preserved in `interactions_*.jsonl` for future multi-KC models, and the
multi-KC share is reported below.

**D5 — Gates before training** (inherited from the original harness
coldstart validator, extended):
- difficulty monotonicity: Spearman(item difficulty, item error rate) ≥ 0.4
- learner separation: acc(top ability quartile) − acc(bottom quartile) ≥ 0.2
- learning curves: accuracy slope over per-KC practice index ≥ 0

## 4. Unit-test findings that shaped the design

The pipeline's pure logic (persona sampling, curriculum, parsers, gates,
AUC, student splits, warm start) is covered by
`tests/test_synth.py` + `tests/test_kt_train.py` (18 tests, run green
before any GPU time was spent).

One measurement mattered enough to record: **AKT generalization is driven
by student count, not epochs.** On IRT-style toy data with bimodal per-KC
skill:

| train students | epochs | held-out AUC |
|---|---|---|
| 70  | 120–200 | ~0.55 (memorizes users) |
| 300 | 30      | **0.67** (learns the inference rule) |

This is exactly why benchmark-scale student counts (target 4,000) are
needed before shipping pretrained weights, and why the tiny 21-outcome
live-harness model was miscalibrated.

## 5. Question bank ⏳

_Model: Qwen2.5-3B-Instruct; target 2,500 items (25 per KC), difficulty
targets {0.2, 0.35, 0.5, 0.65, 0.8} per generation round, distractors must
encode real misconceptions. Yield stats and coverage: see
`logs/questions_gen.json`._

## 6. Pilot result: pure LLM role-play FAILS the gates (negative finding)

Pilot: 50 students × 4 models × ~75 items each (15.7k answers). Parse
robustness and throughput were excellent; **validity was not**:

| model | acc | parse-fail | ans/s | difficulty ρ | separation | learn slope |
|---|---|---|---|---|---|---|
| Qwen2.5-0.5B | 0.302 | 0.002 | 430 | 0.06 | 0.08 | −0.012 |
| Qwen2.5-1.5B | 0.662 | 0.002 | 190 | −0.07 | 0.04 | +0.000 |
| SmolLM2-1.7B | 0.470 | 0.015 | 141 | −0.09 | 0.12 | +0.004 |
| Qwen2.5-3B | 0.708 | 0.001 | 101 | 0.12 | 0.01 | −0.003 |

(gates require ρ ≥ 0.4, separation ≥ 0.2, slope ≥ 0; full JSON in
`logs/simulate_*pilot.json`)

Three failure modes, all instructive:
1. **Generator difficulty labels are fiction.** Spearman between authored
   difficulty and measured error rate ≈ 0 on every model.
2. **Model capability swamps persona ability.** Accuracy is set almost
   entirely by which model answers (0.30 → 0.71 across families); the
   persona description + temperature encoding moved separation by at most
   0.12 — small models cannot reliably "answer at a weaker level".
3. **No learning signal** from prompt-side practice context.

### Design pivot: two-stage hybrid (measure with LLMs, sample calibrated)

What LLMs measure reliably at this scale is *item difficulty* (empirical
error rates under repeated sampling) and *capability strata* between model
families. What they cannot express is within-population individual
differences and practice effects. So:

- **Stage 1 (LLM measurement)** — `calibrate_items.py`: every bank item
  answered 12× per calibration model at fixed temperature 0.7; pooled
  error rate → shrunk logit difficulty `b_item`. Pilot accuracies →
  centered logit **model strata**.
- **Stage 2 (calibrated sampling)** — `response_model.py` +
  `generate_dataset.py`: guess-floored 1PL-IRT with learning,
  `p = 0.25 + 0.75·σ(θ_ability+domain + stratum + lr·min(k,8)·scale − b_item)`,
  sampled deterministically for the full 4,000-student population over the
  spiral curricula. Unit tests assert the population recovers separation
  ≥ 0.2 and positive learning curves before any dataset is written.

The gates then act as an end-to-end check of the generated CSV rather than
a hope: difficulty monotonicity is inherited from *measured* difficulty,
not authored labels.

## 7. KC saturation experiment ⏳

_3,000 assignment events (80% bank stems, 20% off-catalog topics),
catalog-seeded vocabulary, reuse-when-close policy. Growth curve, reuse
rate, labels-per-question distribution, Heaps' β: `logs/saturation.json`._

## 8. AKT pretraining & evaluation ⏳

_Student-split 80/10/10, next-step AUC/ACC on held-out students, CUDA.
Metrics: `logs/akt_pretrain.json`; weights: `weights/akt-pretrained.pt`._

## 9. Harness integration ⏳

_The bundled extension uses the pretrained checkpoint whenever a project has
no locally trained model (KC ids beyond the pretrained vocabulary fall back
to recent accuracy — enforced in `kt/train.py:mastery`), and local retrains
warm-start from it (`--init`, KC embedding grown as the vocabulary
expands)._

## 10. Limitations

- Synthetic learners inherit the biases of small instruct models; the
  difficulty scale is anchored to what confuses these models, which only
  correlates with what confuses humans.
- Temperature-mediated ability/learning is a modeling choice; the gates
  quantify (not eliminate) its realism.
- AKT consumes only the primary KC per interaction; multi-KC labels are
  recorded but unused by the current model.
