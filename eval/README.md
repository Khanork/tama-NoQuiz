# Tama LLM Evaluation Suite (Step A)

Fixed 36-case benchmark for evaluating local Ollama models (and optional cloud reference models) for Tama Desktop:

- **15 conversation cases** (5 N5, 5 N4, 5 N3) — run 3x each (`temperature: 0.7`), auto-checked for clean Japanese / romaji / English / furigana / thinking leaks + exported to an anonymized blind sheet (`blind-eval.md`).
- **8 grammar correction cases** — structured JSON (`temperature: 0`), checked against Tama's `FEEDBACK_SCHEMA` and gold correction patterns.
- **8 structured JSON cases** (4 feedback + 4 Sensei quiz) — `temperature: 0`, strict JSON Schema + quiz semantic validation.
- **5 Vietnamese explanation cases** — auto-checked for Vietnamese diacritics + Japanese examples, also included in the blind sheet appendix.

## Usage

```bash
# Compare local Ollama models on both /v1/chat/completions and native /api/chat
node eval/run-eval.mjs \
  --models llama3.2:latest,qwen3.5:4b,gemma4:e2b,gemma4:e4b,hf.co/mmnga/sarashina2.2-3b-instruct-v0.1-gguf:Q4_K_M \
  --api both \
  --num-ctx 4096 \
  --conv-runs 3

# Add a cloud reference model (API key read from env var only, never saved)
OPENROUTER_API_KEY="sk-or-..." node eval/run-eval.mjs \
  --models qwen3.5:4b \
  --cloud openrouter:anthropic/claude-sonnet-4-6 \
  --api v1

# Or Anthropic directly
ANTHROPIC_API_KEY="sk-ant-..." node eval/run-eval.mjs \
  --models qwen3.5:4b \
  --cloud anthropic:claude-sonnet-4-6 \
  --api v1
```

## Blind Scoring

1. Open the generated `blind-eval.md` inside `eval/results/<run>/` (do **not** open `blind-key.json` first).
2. Fill in `hoi_thoai=X /5 | jlpt=Y /5` (and `vi_chinh_xac=Z /5` in the appendix).
3. Reveal and aggregate averages per real model:

```bash
node eval/score-blind.mjs eval/results/<run>/blind-eval.md eval/results/<run>/blind-key.json
```
