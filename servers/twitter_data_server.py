"""
Twitter Content Collector - Local Data Server
==============================================
Provides local file I/O and LLM classification proxy for a userscript.

Usage:
  python twitter_data_server.py              # Default port 8765
  python twitter_data_server.py --port 9000  # Custom port
  python twitter_data_server.py --data-dir D:/twitter_data  # Custom data directory

Dependencies: pip install flask flask-cors
LLM classification dependencies (optional): pip install openai
"""

import json
import os
import re
import sys
import time
import argparse
import subprocess
import threading
from pathlib import Path
from datetime import datetime

from flask import Flask, request, jsonify
from flask_cors import CORS

# ==================== Configuration ====================

app = Flask(__name__)
CORS(app)

# Data storage root directory, defaults to data/twitter_collector under the script directory
DEFAULT_DATA_DIR = Path(__file__).parent / "data" / "twitter_collector"

data_dir = None  # Set at runtime

# ==================== Utility Functions ====================

def get_data_dir():
    """Get data directory and ensure it exists"""
    d = data_dir or DEFAULT_DATA_DIR
    d.mkdir(parents=True, exist_ok=True)
    return d


def _safe_filename(name):
    """Convert timestamp string to safe filename"""
    return name.replace(":", "-").replace(" ", "_").replace("/", "-").replace("\\", "-")


def _load_json(filepath):
    """Load JSON file, return None if not found"""
    if filepath.exists():
        with open(filepath, "r", encoding="utf-8") as f:
            return json.load(f)
    return None


def _save_json(filepath, data):
    """Save JSON file"""
    with open(filepath, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


def get_batches():
    """Get list of all batch files (sorted by time)"""
    d = get_data_dir()
    files = sorted(d.glob("batch_*.json"), key=lambda x: x.stat().st_mtime)
    return files


def get_last_batch():
    """Get the most recent batch contents"""
    files = get_batches()
    if files:
        return _load_json(files[-1])
    return None


# ==================== API Routes ====================

@app.route("/api/status", methods=["GET"])
def api_status():
    """Health check"""
    d = get_data_dir()
    files = get_batches()
    total_tweets = 0
    for f in files:
        data = _load_json(f)
        if data and "tweets" in data:
            total_tweets += len(data["tweets"])

    classification_file = d / "classification.json"
    classified = _load_json(classification_file)

    # Media file stats
    image_dir = d / "images"
    video_dir = d / "videos"
    image_count = len(list(image_dir.glob("*"))) if image_dir.exists() else 0
    video_count = len(list(video_dir.glob("*"))) if video_dir.exists() else 0

    return jsonify({
        "ok": True,
        "data_dir": str(d),
        "batches": len(files),
        "total_tweets": total_tweets,
        "classified": classified is not None,
        "classification_result": classified,
        "media": {
            "downloaded_images": image_count,
            "downloaded_videos": video_count,
        },
    })


@app.route("/api/data/save", methods=["POST"])
def api_data_save():
    """Save a batch of tweet data

    Body: {
        "tweets": [...],        // tweet list
        "batch_index": 1,       // batch index
        "summary": "..."        // optional, LLM-generated summary
    }
    """
    body = request.get_json(force=True)
    if not body or "tweets" not in body:
        return jsonify({"ok": False, "error": "Missing 'tweets' field"}), 400

    tweets = body["tweets"]
    batch_index = body.get("batch_index", 0)

    batch_data = {
        "batch_index": batch_index,
        "timestamp": datetime.now().isoformat(),
        "tweet_count": len(tweets),
        "summary": body.get("summary", ""),
        "tweets": tweets,
    }

    filename = f"batch_{batch_index:04d}_{_safe_filename(datetime.now().isoformat())}.json"
    filepath = get_data_dir() / filename
    _save_json(filepath, batch_data)

    return jsonify({
        "ok": True,
        "file": filename,
        "tweet_count": len(tweets),
    })


@app.route("/api/data/load", methods=["GET"])
def api_data_load():
    """Load all collected data

    Query:
        last_n: return only last N batches (optional)
    """
    files = get_batches()
    last_n = request.args.get("last_n", type=int)

    if last_n:
        files = files[-last_n:]

    all_data = []
    for f in files:
        data = _load_json(f)
        if data:
            all_data.append(data)

    return jsonify({
        "ok": True,
        "batches": len(all_data),
        "data": all_data,
    })


@app.route("/api/data/last-batch", methods=["GET"])
def api_data_last_batch():
    """Get the most recent batch, for dedup purposes"""
    last = get_last_batch()
    if last:
        return jsonify({
            "ok": True,
            "found": True,
            "batch_index": last.get("batch_index"),
            "tweet_count": last.get("tweet_count"),
            "tweets": last.get("tweets", []),
        })
    return jsonify({"ok": True, "found": False})


@app.route("/api/data/clear", methods=["POST", "DELETE"])
def api_data_clear():
    """Clear all collected data"""
    d = get_data_dir()
    files = list(d.glob("batch_*.json"))
    for f in files:
        f.unlink()
    cf = d / "classification.json"
    if cf.exists():
        cf.unlink()
    return jsonify({"ok": True, "deleted": len(files)})


# ==================== LLM Classification ====================

# Classification prompt template
CLASSIFICATION_PROMPT = """You are a content classification assistant. Please classify the following tweet content.

Classification rules:
- Assign each tweet to one of the following categories:
  lolita服装写真, lolita服装贩售, 梗图, R-18, 游戏制作, 生活, 其他
- If a tweet cannot be determined or does not belong to any of the above, assign it to "其他"
- Make judgments based on tweet text, hashtags, link descriptions, and other contextual information
- [IMPORTANT] If more than 20% of tweets fall into "其他", append suggested new categories at the end of the summary starting with "建议新分类：", proposing 1-3 new categories for more granular classification

Below is the list of tweets to classify (each contains id and text):

{tweets_json}

Return a JSON in the following format:
{{
  "results": [
    {{"id": "tweet_id", "category": "category_name"}},
    ...
  ],
  "summary": "Overall classification summary: counts per category and representative tweet descriptions. If '其他' exceeds 20%, append at the end: 建议新分类：category1、category2..."
}}

Return only JSON, without any other text."""


def _get_classified_ids():
    """Load classified tweet ID mapping: {tweet_id: category}"""
    filepath = get_data_dir() / "classified_ids.json"
    return _load_json(filepath) or {}


def _save_classified_ids(id_map):
    """Save classified tweet ID mapping"""
    filepath = get_data_dir() / "classified_ids.json"
    _save_json(filepath, id_map)


def _load_all_tweets():
    """Load all collected tweets (deduplicated)"""
    files = get_batches()
    seen = set()
    all_tweets = []
    for f in files:
        data = _load_json(f)
        if data and "tweets" in data:
            for t in data["tweets"]:
                tid = t.get("id") or t.get("href")
                if tid not in seen:
                    seen.add(tid)
                    all_tweets.append(t)
    return all_tweets


# ==================== LLM Classification - Token Estimation & Chunking Strategy ====================

# Actual context window parameters for each model
# input_context: max input the model can accept (including system prompt + user message)
# max_output:    max output tokens per request
# Note: The proxy (aigc2d.com) may have stricter limits, so conservative values are used here
MODEL_SPECS = {
    "gpt-5-mini": {
        "input_context": 200_000,   # Official 272K, conservative 200K
        "max_output": 64_000,        # Official 128K, conservative 64K
    },
    "deepseek-v4-pro": {
        "input_context": 500_000,    # Official 1M, conservative 500K
        "max_output": 128_000,       # Official 384K, conservative 128K
    },
    "gpt-4o-mini": {
        "input_context": 100_000,    # Official 128K
        "max_output": 16_000,        # Official 16K
    },
    # Default: fall back to most conservative values
    "_default": {
        "input_context": 64_000,
        "max_output": 8_000,
    },
}

# Fixed character count of the classification prompt template (excluding tweet list)
# Measured at approximately 440 chars (minified), CJK text ~0.5 token/char
PROMPT_OVERHEAD_CHARS = 440

# JSON wrapper overhead per tweet (id + quotes + indentation, etc.), not including text
TWEET_JSON_OVERHEAD_CHARS = 25  # {"id": "xxx", "text": ""},

# Hard cap on tweets per chunk (ensures summary quality + doesn't exceed token limit)
MAX_TWEETS_PER_CHUNK = 100


def _estimate_tokens(text, model_name):
    """Estimate the token count of text.

    Strategy: For mixed CJK/English tweet text, conservatively estimate 1 char ≈ 0.5 token
    (Pure English ≈ 0.25, pure CJK ≈ 1.5, mixed takes a conservative middle)
    """
    # Simple character-level estimation
    chars = len(text)
    # Count CJK character ratio
    cjk_count = sum(1 for c in text if '\u4e00' <= c <= '\u9fff' or
                    '\u3040' <= c <= '\u30ff' or  # Japanese
                    '\uac00' <= c <= '\ud7af')     # Korean
    if chars == 0:
        return 0
    cjk_ratio = cjk_count / chars

    # English-heavy text: 1 char ≈ 0.3 token
    # Mixed CJK/English: 1 char ≈ 0.5 token
    # CJK-heavy text: 1 char ≈ 0.8 token
    ratio = 0.3 + cjk_ratio * 0.5
    return int(chars * ratio)


def _estimate_output_tokens(tweet_count, char_count=0):
    """Estimate the output token count for classification.

    Measured data: 263 tweets output ≈ 15,737 tokens, i.e. ~60 tokens/tweet
    (Each JSON item is {"id": "xxx", "category": "category_name"}, plus overall structure + summary)
    For safety, use 70 tokens/tweet + 500 summary overhead
    """
    per_tweet_output = 70  # tokens per result (measured ~60, using 70 for safety margin)
    summary_tokens = 500   # summary overhead
    return tweet_count * per_tweet_output + summary_tokens


def _estimate_chunks(truncated_tweets, model_name):
    """Compute the optimal batch splitting plan based on token estimation.

    Returns a list of tweet counts per batch.
    - If no splitting needed, returns [len(tweets)]
    - If splitting needed, returns [N1, N2, N3, ...]

    Algorithm:
    1. Estimate total prompt token count
    2. Estimate total output token count
    3. Compare against model limits, compute safe max tweets per batch
    4. Split evenly
    """
    total = len(truncated_tweets)
    if total == 0:
        return [0]

    # Get model limits
    spec = MODEL_SPECS.get(model_name, MODEL_SPECS["_default"])
    max_input = spec["input_context"]
    max_output_spec = spec["max_output"]

    # Estimate required tokens
    # Use worst-case tweet token estimate (conservative)
    prompt_overhead_tokens = _estimate_tokens(
        CLASSIFICATION_PROMPT.replace("{tweets_json}", ""), model_name
    )

    # Average prompt token consumption per tweet
    sample_json = json.dumps([
        {"id": t["id"], "text": t["text"]}
        for t in truncated_tweets[:min(10, total)]
    ], ensure_ascii=False, indent=2)
    sample_tweets_json = json.dumps(truncated_tweets[:min(10, total)], ensure_ascii=False, indent=2)
    per_tweet_prompt_tokens = _estimate_tokens(sample_tweets_json, model_name) / min(10, total)

    # Output token estimate
    per_tweet_output_tokens = 30  # per result in JSON

    # Calculate safe max tweets per batch
    # Constraint 1: prompt must not exceed input_context
    max_by_input = int((max_input - prompt_overhead_tokens) / per_tweet_prompt_tokens) if per_tweet_prompt_tokens > 0 else total
    # Constraint 2: output must not exceed max_output, with 20% margin
    max_by_output = int(max_output_spec * 0.8 / per_tweet_output_tokens)
    # Constraint 3: hard cap, max 100 tweets per batch for summary quality and stability
    max_per_chunk = max(20, min(max_by_input, max_by_output, MAX_TWEETS_PER_CHUNK))

    print(f"  [token_est] model={model_name}, "
          f"prompt_limit={max_input}tok, output_limit={max_output_spec}tok, "
          f"per_tweet≈{per_tweet_prompt_tokens:.0f}(in)+{per_tweet_output_tokens}(out)tok")
    print(f"  [token_est] input_constraint={max_by_input}, output_constraint={max_by_output}, "
          f"per_batch_limit={max_per_chunk}")

    if total <= max_per_chunk:
        return [total]

    # Evenly split
    num_chunks = (total + max_per_chunk - 1) // max_per_chunk
    base = total // num_chunks
    remainder = total % num_chunks
    chunk_sizes = []
    for i in range(num_chunks):
        chunk_sizes.append(base + (1 if i < remainder else 0))
    return chunk_sizes


def _classify_with_llm(tweets, api_config, fallback_config=None):
    """Call LLM API for classification, with automatic fallback to secondary model on rejection"""
    try:
        from openai import OpenAI
    except ImportError:
        return {"ok": False, "error": "Please install openai: pip install openai"}

    # Truncate each tweet text to avoid exceeding token limit
    MAX_TEXT_LEN = 300
    truncated = []
    for t in tweets:
        truncated.append({
            "id": t.get("id", t.get("href", "")),
            "text": (t.get("text", "") or "")[:MAX_TEXT_LEN],
        })

    # === Smart chunking based on token estimation ===
    model_name = api_config.get("model", "gpt-4o-mini")
    chunk_sizes = _estimate_chunks(truncated, model_name)
    print(f"  [classify] model={model_name}, tweets={len(tweets)}, "
          f"split into {len(chunk_sizes)} batches ({chunk_sizes[0] if chunk_sizes else 0} each)")

    all_results = []
    all_summaries = []
    offset = 0
    for batch_idx, chunk_size in enumerate(chunk_sizes):
        chunk = tweets[offset:offset + chunk_size]
        offset += chunk_size
        print(f"  [classify] processing batch {batch_idx + 1}/{len(chunk_sizes)} ({len(chunk)} tweets)...")
        chunk_json = json.dumps([
            {"id": t.get("id", t.get("href", "")), "text": (t.get("text", "") or "")[:MAX_TEXT_LEN]}
            for t in chunk
        ], ensure_ascii=False, indent=2)
        chunk_prompt = CLASSIFICATION_PROMPT.format(tweets_json=chunk_json)
        label = "primary" if len(chunk_sizes) == 1 else f"batch{batch_idx + 1}_primary"
        chunk_result = _classify_single_call(chunk_prompt, api_config, fallback_config, label)
        if chunk_result.get("ok"):
            all_results.extend(chunk_result["result"].get("results", []))
            summary = chunk_result["result"].get("summary", "")
            if summary:
                all_summaries.append(summary)
        else:
            print(f"  [classify] batch {batch_idx + 1} failed: {chunk_result.get('error')}")
            # On single-batch failure, degrade to smaller split retry
            if len(chunk_sizes) == 1 and len(chunk) > 20:
                print(f"  [classify] single batch failed, attempting binary split...")
                mid = len(chunk) // 2
                for sub_idx, sub_chunk in enumerate([chunk[:mid], chunk[mid:]]):
                    sub_json = json.dumps([
                        {"id": t.get("id", t.get("href", "")), "text": (t.get("text", "") or "")[:MAX_TEXT_LEN]}
                        for t in sub_chunk
                    ], ensure_ascii=False, indent=2)
                    sub_prompt = CLASSIFICATION_PROMPT.format(tweets_json=sub_json)
                    sub_result = _classify_single_call(sub_prompt, api_config, fallback_config, f"{label}_sub{sub_idx + 1}")
                    if sub_result.get("ok"):
                        all_results.extend(sub_result["result"].get("results", []))
                        s = sub_result["result"].get("summary", "")
                        if s:
                            all_summaries.append(s)
                    else:
                        print(f"  [classify] sub-batch {sub_idx + 1} also failed")

    if all_results:
        # Aggregate summaries: when multiple batches, call LLM to merge into one refined main summary
        aggregated_summary = ""
        if len(all_summaries) > 1:
            aggregated_summary = _aggregate_summaries(all_summaries, api_config)
        elif len(all_summaries) == 1:
            aggregated_summary = all_summaries[0]

        return {
            "ok": True,
            "result": {
                "results": all_results,
                "summary": aggregated_summary or "; ".join(all_summaries),
                "batch_count": len(chunk_sizes),
            },
        }
    return {"ok": False, "error": "All batches failed"}


# Summary aggregation prompt
AGGREGATE_SUMMARY_PROMPT = """Below are summaries from multiple batches of tweet classification. Please merge them into one concise main summary (200-500 characters), highlighting key information:

- New developments or important events regarding companies/products/individuals mentioned
- Main trends for each content category
- Content that deserves special attention

{batch_summaries}

Return only the main summary text, no JSON or other formats."""


def _aggregate_summaries(batch_summaries, api_config):
    """Call LLM to merge multiple batch summaries into one refined main summary"""
    try:
        from openai import OpenAI
    except ImportError:
        return None

    print(f"  [aggregate] merging {len(batch_summaries)} batch summaries...")

    summaries_text = "\n\n---\n\n".join(
        f"Batch {i + 1} summary:\n{s}" for i, s in enumerate(batch_summaries)
    )
    prompt = AGGREGATE_SUMMARY_PROMPT.format(batch_summaries=summaries_text)

    api_key = api_config.get("api_key", "")
    base_url = api_config.get("base_url", "https://api.openai.com/v1")
    model = api_config.get("model", "gpt-5-mini")

    if not api_key:
        return None

    try:
        client = OpenAI(api_key=api_key, base_url=base_url)
        response = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.5,
            max_tokens=2048,
        )
        aggregated = (response.choices[0].message.content or "").strip()
        print(f"  [aggregate] done, {len(aggregated)} chars")
        return aggregated
    except Exception as e:
        print(f"  [aggregate] failed: {e}")
        return None


# "Other" category auto-refinement prompt
REFINE_OTHER_PROMPT = """Below are tweets temporarily classified as "其他". Please analyze them, propose 1-3 new category names, and assign each tweet to a new category where possible.

Classification rules:
- Propose at least 1 new category (2-6 characters), up to 3 total
- Not all tweets need to be reassigned; only assign those that clearly match
- Keep "其他" for tweets that don't fit any new category
- New categories should be mutually exclusive and cover the main content types

Tweet list (each contains id and text):

{other_tweets_json}

Return JSON:
{{
  "new_categories": ["category1", "category2"],
  "results": [
    {{"id": "tweet_id", "category": "new_category_or_其他"}}
  ]
}}

Return only JSON, without any other text."""


def _auto_refine_other(classified_map, all_tweets, api_config):
    """When '其他' proportion exceeds threshold, automatically ask LLM to propose new categories and reclassify.

    Returns refinement info dict (new_categories + count reclassified), or None on failure.
    """
    try:
        from openai import OpenAI
    except ImportError:
        return None

    # Statistics
    other_ids = [tid for tid, cat in classified_map.items() if cat == "其他"]
    total = len(classified_map)
    if total == 0:
        return None
    other_ratio = len(other_ids) / total

    REFINE_THRESHOLD = 0.20  # 20%
    if other_ratio < REFINE_THRESHOLD:
        return None

    print(f"  [refine] '其他' proportion {other_ratio:.0%} ({len(other_ids)}/{total}), triggering auto-refinement...")

    # Collect '其他' tweet texts
    tweet_map = {}
    for t in all_tweets:
        tid = t.get("id") or t.get("href")
        if tid in classified_map:
            tweet_map[tid] = t

    other_tweets = [tweet_map[tid] for tid in other_ids if tid in tweet_map]
    other_json = json.dumps([
        {"id": t.get("id", t.get("href", "")), "text": (t.get("text", "") or "")[:300]}
        for t in other_tweets
    ], ensure_ascii=False, indent=2)

    prompt = REFINE_OTHER_PROMPT.format(other_tweets_json=other_json)

    api_key = api_config.get("api_key", "")
    base_url = api_config.get("base_url", "https://api.openai.com/v1")
    model = api_config.get("model", "gpt-5-mini")
    if not api_key:
        return None

    try:
        client = OpenAI(api_key=api_key, base_url=base_url)
        # Output estimate: each other tweet ~60 tokens + new category names
        est_output = len(other_tweets) * 60 + 200
        max_tokens = min(16384, max(4096, int(est_output * 1.3)))
        print(f"  [refine] calling LLM to refine {len(other_tweets)} '其他' tweets, max_tokens={max_tokens}...")
        response = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.3,
            max_tokens=max_tokens,
        )
        content = (response.choices[0].message.content or "").strip()

        if content.startswith("```"):
            lines = content.split("\n")
            content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])

        try:
            parsed = json.loads(content)
        except json.JSONDecodeError:
            print(f"  [refine] JSON parse failed: {content[:300]}")
            return None

        new_categories = parsed.get("new_categories", [])
        results = parsed.get("results", [])
        reclassified = 0

        for item in results:
            tid = item.get("id", "")
            cat = item.get("category", "其他")
            if tid in classified_map and cat != "其他":
                classified_map[tid] = cat
                reclassified += 1

        print(f"  [refine] new categories: {new_categories}, reclassified {reclassified}/{len(results)} tweets")
        return {
            "new_categories": new_categories,
            "reclassified": reclassified,
            "still_other": len(other_ids) - reclassified,
            "pre_refine_other": len(other_ids),
        }

    except Exception as e:
        print(f"  [refine] call failed: {e}")
        return None


def _classify_single_call(prompt, api_config, fallback_config, label):
    """Single LLM classification call (processes one batch of tweets)"""
    try:
        from openai import OpenAI
    except ImportError:
        return {"ok": False, "error": "Please install openai: pip install openai"}

    def _call_api(config, lbl):
        """Single API call (with finish_reason=length continuation), with detailed logging"""
        api_key = config.get("api_key", "")
        base_url = config.get("base_url", "https://api.openai.com/v1")
        model = config.get("model", "gpt-4o-mini")

        if not api_key:
            print(f"  [classify] {lbl}: no API key configured")
            return {"refused": True, "reason": "no_api_key"}

        # Use model parameter table to compute safe max_tokens
        spec = MODEL_SPECS.get(model, MODEL_SPECS["_default"])
        model_max_output = spec["max_output"]
        tweet_count = prompt.count('"id":')
        est_output = _estimate_output_tokens(tweet_count) if tweet_count > 0 else 4096
        max_tokens = min(model_max_output, max(4096, int(est_output * 1.3)))

        print(f"  [classify] {lbl}: model={model}, base_url={base_url}, max_tokens={max_tokens}")

        MAX_CONTINUATIONS = 5  # Max 5 continuation rounds to prevent infinite loop
        client = OpenAI(api_key=api_key, base_url=base_url)
        messages = [{"role": "user", "content": prompt}]
        full_content = ""
        total_prompt_tokens = 0
        total_completion_tokens = 0
        continuation_count = 0
        last_finish_reason = None
        t0 = time.time()

        try:
            for attempt in range(1 + MAX_CONTINUATIONS):  # 1 initial + N continuations
                response = client.chat.completions.create(
                    model=model,
                    messages=messages,
                    temperature=0.3,
                    max_tokens=max_tokens,
                )
                finish_reason = response.choices[0].finish_reason
                last_finish_reason = finish_reason
                content = (response.choices[0].message.content or "").strip()
                usage = response.usage
                if usage:
                    total_prompt_tokens += usage.prompt_tokens or 0
                    total_completion_tokens += usage.completion_tokens or 0

                if attempt == 0:
                    elapsed = time.time() - t0
                    print(f"  [classify] {lbl} response: finish_reason={finish_reason}, "
                          f"tokens_prompt={usage.prompt_tokens if usage else 'N/A'}, "
                          f"tokens_completion={usage.completion_tokens if usage else 'N/A'}, "
                          f"elapsed={elapsed:.1f}s, content_len={len(content)}")

                # content_filter: abort immediately
                if finish_reason == "content_filter":
                    print(f"  [classify] {lbl}: content_filter blocked")
                    return {"refused": True, "reason": "content_filter"}

                # length: model hasn't finished, append output and continue
                if finish_reason == "length":
                    full_content += content
                    continuation_count += 1
                    if continuation_count > MAX_CONTINUATIONS:
                        print(f"  [classify] {lbl}: continuation limit {MAX_CONTINUATIONS} reached, stopping")
                        break
                    print(f"  [classify] {lbl}: continuation round {continuation_count} "
                          f"(accumulated {len(full_content)} chars, last_chunk={len(content)} chars)...")
                    # Feed truncated content back as assistant message
                    messages.append({"role": "assistant", "content": content})
                    # Prompt model to continue from truncation point (JSON context, emphasize no repetition)
                    messages.append({"role": "user", "content": "Continue the JSON output exactly where you left off without repeating any content."})
                    continue

                # stop / tool_calls: normal completion
                full_content += content
                break

            elapsed = time.time() - t0
            if continuation_count > 0:
                print(f"  [classify] {lbl}: continuation done ({continuation_count} rounds), "
                      f"final finish_reason={last_finish_reason}, "
                      f"total_content={len(full_content)} chars, "
                      f"total tokens_prompt={total_prompt_tokens}, "
                      f"total tokens_completion={total_completion_tokens}, "
                      f"total elapsed={elapsed:.1f}s")

            # Check for empty content
            if not full_content:
                print(f"  [classify] {lbl}: returned empty content (finish_reason={last_finish_reason}, "
                      f"continuations={continuation_count}, total_completion_tokens={total_completion_tokens})")
                if last_finish_reason == "length":
                    return {"refused": True, "reason": "empty_content_length_truncation",
                            "retry_hint": "increase_max_tokens"}
                return {"refused": True, "reason": f"empty_response (finish_reason={last_finish_reason})"}

            # Check for common refusal phrases (first round only, unlikely in continuation scenarios)
            refusal_keywords = [
                "I'm sorry", "I cannot", "I can't", "unable to",
                "content policy", "against our policy",
                "抱歉", "无法", "不能", "违规", "内容政策",
                "不符合", "拒绝",
            ]
            for kw in refusal_keywords:
                if kw.lower() in full_content.lower()[:500]:
                    print(f"  [classify] {lbl}: detected refusal keyword '{kw}', first 200 chars: {full_content[:200]}")
                    return {"refused": True, "reason": f"refusal_keyword: {kw}",
                            "content_preview": full_content[:200]}

            print(f"  [classify] {lbl}: normal response, first 200 chars: {full_content[:200]}")
            result = {"refused": False, "content": full_content}
            if continuation_count > 0:
                result["continuations"] = continuation_count
            return result

        except Exception as e:
            elapsed = time.time() - t0
            print(f"  [classify] {lbl}: API call exception (elapsed {elapsed:.1f}s): {e}")
            return {"refused": True, "reason": f"api_exception: {e}"}

    # === Primary model call ===
    main_result = _call_api(api_config, f"{label} primary")
    labels_info = [f"{label} primary", f"{label} fallback"]
    results = [main_result]

    # === Primary model rejected due to insufficient max_tokens, auto-retry with larger limit ===
    if main_result.get("refused") and main_result.get("reason") == "empty_content_length_truncation":
        model = api_config.get("model", "gpt-4o-mini")
        spec = MODEL_SPECS.get(model, MODEL_SPECS["_default"])
        retry_max_tokens = spec["max_output"]
        print(f"  [classify] {label}: detected insufficient max_tokens, auto-retrying (max_tokens={retry_max_tokens})...")
        retry_client = OpenAI(api_key=api_config.get("api_key", ""),
                              base_url=api_config.get("base_url", "https://api.openai.com/v1"))
        t0 = time.time()
        try:
            retry_response = retry_client.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": prompt}],
                temperature=0.3,
                max_tokens=retry_max_tokens,
            )
            elapsed = time.time() - t0
            retry_content = (retry_response.choices[0].message.content or "").strip()
            retry_finish = retry_response.choices[0].finish_reason
            print(f"  [classify] {label}: retry result finish_reason={retry_finish}, content_len={len(retry_content)}, elapsed={elapsed:.1f}s")
            if retry_content:
                main_result = {"refused": False, "content": retry_content}
            else:
                print(f"  [classify] {label}: retry still empty, finish_reason={retry_finish}")
        except Exception as e:
            print(f"  [classify] {label}: retry exception: {e}")

    # === Fall back to secondary model on primary rejection ===
    if main_result.get("refused") and fallback_config:
        print(f"  [classify] {label}: primary rejected ({main_result.get('reason')}), switching to fallback...")
        fb_result = _call_api(fallback_config, f"{label} fallback")
        results.append(fb_result)
        labels_info = [f"{label} primary", f"{label} fallback"]

    # === Parse results ===
    for i, r in enumerate(results):
        if r.get("refused"):
            print(f"  [classify] {labels_info[i]}: skipped (reason={r.get('reason')})")
            continue

        content = r.get("content", "")
        if not content:
            print(f"  [classify] {labels_info[i]}: empty content at parse stage")
            continue

        # Try to extract JSON
        raw = content
        if content.startswith("```"):
            lines = content.split("\n")
            content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])

        try:
            parsed = json.loads(content)
            result_count = len(parsed.get("results", []))
            cont_note = f" (continuations={r.get('continuations', 0)})" if r.get("continuations") else ""
            print(f"  [classify] {labels_info[i]}: JSON parsed OK, {result_count} results{cont_note}")
            return {"ok": True, "result": parsed}
        except json.JSONDecodeError:
            print(f"  [classify] {labels_info[i]}: JSON parse failed, raw first 500: {raw[:500]}")
            if i + 1 < len(results):
                continue

    # Summarize failure reasons
    reasons = [f"{labels_info[i]}: {r.get('reason', 'unknown')}" for i, r in enumerate(results) if r.get("refused")]
    print(f"  [classify] all models failed: {'; '.join(reasons)}")
    return {"ok": False, "error": f"All models rejected or failed: {'; '.join(reasons)}"}


def _parse_suggested_categories():
    """Parse '建议新分类：xxx、xxx' from the latest classification result summary"""
    classification = _load_json(get_data_dir() / "classification.json")
    if not classification:
        return []
    summary = classification.get("result", {}).get("summary", "")
    if "建议新分类" not in summary:
        return []
    # Extract content after the colon
    idx = summary.index("建议新分类")
    after = summary[idx:]
    # Remove '建议新分类：' or '建议新分类:'
    colon_idx = after.find("：")
    if colon_idx == -1:
        colon_idx = after.find(":")
    if colon_idx == -1:
        return []
    cats_str = after[colon_idx + 1:].strip()
    # Split by Chinese/English separators
    import re
    cats = re.split(r"[、，,;；/]", cats_str)
    return [c.strip() for c in cats if c.strip() and len(c.strip()) <= 20]


def _build_classified_output():
    """Generate a classified, browsable output file from classified_ids.json and raw data"""
    d = get_data_dir()
    id_map = _get_classified_ids()
    all_tweets = _load_all_tweets()

    # Build id -> tweet index (match by both id and href)
    tweet_by_id = {}
    for t in all_tweets:
        tid = t.get("id", "")
        href = t.get("href", "")
        if tid:
            tweet_by_id[tid] = t
        if href and href not in tweet_by_id:
            tweet_by_id[href] = t

    # Group by category
    by_category = {}
    for tid, category in id_map.items():
        tweet = tweet_by_id.get(tid)
        if tweet:
            tweet["_category"] = category
            by_category.setdefault(category, []).append(tweet)

    # Sort each category by date descending
    for cat in by_category:
        by_category[cat].sort(key=lambda t: t.get("timestamp", ""), reverse=True)

    # Count unclassified (not in id_map)
    classified_ids = set(id_map.keys())
    unclassified = [t for t in all_tweets if (t.get("id") or t.get("href")) not in classified_ids and (t.get("id") or t.get("href")) not in classified_ids]

    # Save classified results
    output = {
        "timestamp": datetime.now().isoformat(),
        "total_classified": len(id_map),
        "total_unclassified": len(unclassified),
        "categories": {cat: len(tweets) for cat, tweets in by_category.items()},
        "by_category": by_category,
        "unclassified": unclassified,
    }

    # Parse LLM-suggested new categories
    output["suggested_categories"] = _parse_suggested_categories()
    _save_json(d / "classified_output.json", output)

    # Generate index.html browse page
    _generate_index_html(output, d)

    return output


def _generate_index_html(output, data_dir):
    """Generate a browsable index.html page"""
    by_category = output.get("by_category", {})

    # Build category card HTML
    category_cards = ""
    for cat, tweets in sorted(by_category.items(), key=lambda x: -len(x[1])):
        tweet_cards = ""
        for t in tweets[:20]:  # Show max 20 per category
            text = (t.get("text") or "(no text)")[:150]
            ts = t.get("timestamp", "")
            date_str = ts[:10] if ts else ""
            images_html = ""
            for img in t.get("images", [])[:3]:
                images_html += f'<img src="{img}" loading="lazy" style="max-width:150px;max-height:150px;margin:4px;border-radius:4px;object-fit:cover;">'
            tweet_link = t.get("href", "#")
            tweet_cards += f"""
            <div class="tweet-card">
              <div class="tweet-header">
                <strong>{t.get("displayName", "")}</strong>
                <span class="handle">{t.get("handle", "")}</span>
                <span class="date">{date_str}</span>
              </div>
              <div class="tweet-text">{text}</div>
              <div class="tweet-images">{images_html}</div>
              <a href="{tweet_link}" target="_blank" class="tweet-link">View Tweet →</a>
            </div>"""

        category_cards += f"""
        <div class="category-section" id="cat-{cat}">
          <h2 class="category-title">{cat} <span class="count">({len(tweets)} tweets)</span></h2>
          <div class="tweet-grid">{tweet_cards}</div>
        </div>"""

    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Twitter Collection Classification Results</title>
<style>
  * {{ margin: 0; padding: 0; box-sizing: border-box; }}
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #c9d1d9; }}
  .container {{ max-width: 1200px; margin: 0 auto; padding: 20px; }}
  h1 {{ color: #58a6ff; margin-bottom: 8px; }}
  .meta {{ color: #8b949e; font-size: 14px; margin-bottom: 20px; }}
  .summary {{ display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 24px; }}
  .summary-item {{ background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px 16px; }}
  .summary-item .label {{ color: #8b949e; font-size: 12px; }}
  .summary-item .value {{ font-size: 20px; font-weight: bold; color: #58a6ff; }}
  .tabs {{ display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 20px; }}
  .tab {{ padding: 6px 14px; border-radius: 20px; cursor: pointer; background: #21262d; border: 1px solid #30363d; color: #c9d1d9; font-size: 13px; }}
  .tab:hover {{ background: #30363d; }}
  .tab.active {{ background: #1f6feb; border-color: #1f6feb; }}
  .category-section {{ margin-bottom: 32px; display: none; }}
  .category-section.active {{ display: block; }}
  .category-title {{ color: #f0883e; margin-bottom: 12px; font-size: 18px; }}
  .category-title .count {{ color: #8b949e; font-size: 14px; }}
  .tweet-grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }}
  .tweet-card {{ background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px; }}
  .tweet-header {{ margin-bottom: 6px; }}
  .tweet-header strong {{ color: #e6edf3; }}
  .tweet-header .handle {{ color: #8b949e; font-size: 12px; margin-left: 8px; }}
   .tweet-header .date {{ color: #484f58; font-size: 11px; margin-left: 8px; float: right; }}
  .tweet-text {{ font-size: 13px; line-height: 1.5; margin-bottom: 8px; }}
  .tweet-images {{ display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }}
  .tweet-link {{ color: #58a6ff; font-size: 12px; text-decoration: none; }}
  .tweet-link:hover {{ text-decoration: underline; }}
  .refresh-btn {{ background: #238636; color: #fff; border: none; padding: 8px 16px; border-radius: 6px; cursor: pointer; font-size: 13px; margin-left: 12px; }}
  .refresh-btn:hover {{ background: #2ea043; }}
   .suggested-box {{ background: #1a2332; border: 1px solid #f0883e; border-radius: 8px; padding: 12px 16px; margin-bottom: 16px; }}
   .suggested-title {{ color: #f0883e; font-size: 13px; margin-bottom: 8px; }}
   .suggested-list {{ display: flex; gap: 8px; flex-wrap: wrap; }}
   .suggested-pill {{ background: #f0883e; color: #fff; padding: 5px 14px; border-radius: 16px; font-size: 13px; cursor: pointer; transition: background 0.2s; }}
   .suggested-pill:hover {{ background: #e07b2e; }}
   .suggested-hint {{ color: #484f58; font-size: 11px; margin-top: 8px; }}
</style>
</head>
<body>
<div class="container">
  <h1>Twitter Collection Classification Results</h1>
  <div class="meta">
    Updated: {output.get("timestamp", "")} | {output.get("total_classified", 0)} classified{', ' + str(output.get("total_unclassified", 0)) + ' unclassified' if output.get("total_unclassified") else ''}
    <button class="refresh-btn" onclick="location.reload()">Refresh</button>
    <button class="refresh-btn" style="background:#30363d;" onclick="triggerClassify()">Classify</button>
  </div>
  <div class="summary">
    <div class="summary-item"><div class="label">Total Classified</div><div class="value">{output.get("total_classified", 0)}</div></div>
"""

    for cat, tweets in sorted(by_category.items(), key=lambda x: -len(x[1])):
        html += f'<div class="summary-item"><div class="label">{cat}</div><div class="value">{len(tweets)}</div></div>\n'

    html += f"""  </div>
"""

    # Suggested new categories
    suggested = output.get("suggested_categories", [])
    if suggested:
        html += """  <div class="suggested-box">
    <div class="suggested-title">LLM Suggested New Categories ('其他' proportion too high):</div>
    <div class="suggested-list">"""
        for cat in suggested:
            html += f'<span class="suggested-pill" onclick="adoptCategory(\'{cat}\')">{cat} +</span>'
        html += """</div>
    <div class="suggested-hint">Click + to adopt as a new category and reclassify '其他' tweets</div>
  </div>"""

    html += f"""
  <div class="tabs">
    <span class="tab active" onclick="switchTab('all')">All</span>
"""

    for cat in sorted(by_category.keys()):
        html += f'    <span class="tab" onclick="switchTab(\'{cat}\')">{cat}</span>\n'

    html += """  </div>
  <div id="tab-all">"""

    # All tweets
    for cat in sorted(by_category.keys()):
        html += f'<div class="category-section active" id="section-{cat}">'
        tweets = by_category[cat]
        for t in tweets:
            text = (t.get("text") or "(no text)")[:150]
            ts = t.get("timestamp", "")
            date_str = ts[:10] if ts else ""
            images_html = ""
            for img in t.get("images", [])[:3]:
                images_html += f'<img src="{img}" loading="lazy" style="max-width:150px;max-height:150px;margin:4px;border-radius:4px;object-fit:cover;">'
            html += f'''<div class="tweet-card" style="display:inline-block;width:320px;margin:6px;vertical-align:top;">
              <div class="tweet-header"><strong>{t.get("displayName", "")}</strong><span class="handle">{t.get("handle", "")}</span><span class="date">{date_str}</span></div>
              <div class="tweet-text">{text}</div>
              <div class="tweet-images">{images_html}</div>
              <a href="{t.get("href", "#")}" target="_blank" class="tweet-link">View Tweet →</a>
            </div>'''
        html += '</div>'

    html += """</div>
</div>
<script>
function triggerClassify() {{
  const btn = event.target;
  btn.textContent = 'Classifying...';
  btn.disabled = true;
  fetch('/api/classify', {{
    method: 'POST',
    headers: {{'Content-Type': 'application/json'}},
    body: JSON.stringify({{ source: 'unclassified' }})
  }}).then(r => r.json()).then(data => {{
    if (data.ok || data.error) {{
      alert(data.ok ? 'Classification done! ' + data.total_tweets + ' tweets total, ' + data.new_classified + ' newly classified.' : 'Classification failed: ' + data.error);
      location.reload();
    }}
  }}).catch(e => {{
    alert('Request failed: ' + e.message);
    btn.textContent = 'Classify';
    btn.disabled = false;
  }});
}}
function switchTab(cat) {{
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  event.target.classList.add('active');
  document.querySelectorAll('.category-section').forEach(s => s.classList.remove('active'));
  if (cat === 'all') {{
    document.querySelectorAll('.category-section').forEach(s => s.classList.add('active'));
  }} else {{
    const el = document.getElementById('section-' + cat);
    if (el) el.classList.add('active');
  }}
}}
async function adoptCategory(cat) {{
  if (!confirm('Are you sure you want to adopt "' + cat + '" as a new category?\\\\nTweets in "其他" will be reclassified.')) return;
  try {{
    const resp = await fetch('/api/category/adopt', {{
      method: 'POST',
      headers: {{'Content-Type': 'application/json'}},
      body: JSON.stringify({{ category: cat }})
    }});
    const data = await resp.json();
    if (data.ok) {{
      alert('Adopted "' + cat + '"!\\\\n' + data.moved + ' tweets moved from "其他".\\\\nPage will refresh.');
      location.reload();
    }} else {{
      alert('Adoption failed: ' + (data.error || 'Unknown error'));
    }}
  }} catch(e) {{
    alert('Request failed: ' + e.message);
  }}
}}
</script>
</body>
</html>"""

    index_path = data_dir / "index.html"
    with open(index_path, "w", encoding="utf-8") as f:
        f.write(html)

    print(f"  [OK] browse page generated: {index_path}")


@app.route("/api/classify", methods=["POST"])
def api_classify():
    """Use LLM to classify collected tweets

    Body: {
        "api_config": { "api_key": "sk-...", "base_url": "...", "model": "..." },  // optional, falls back to server_config.json
        "source": "all" | "unclassified"   // default "all"
    }
    """
    body = request.get_json(force=True) or {}

    api_config = body.get("api_config", {})
    if not api_config.get("api_key"):
        saved = _load_json(get_data_dir() / "server_config.json")
        if saved:
            api_config = {
                "api_key": saved.get("api_key", ""),
                "base_url": saved.get("base_url", ""),
                "model": saved.get("model", "gpt-5-mini"),
            }

    # Load fallback model config
    fallback_config = body.get("fallback_config", None)
    if not fallback_config:
        saved = _load_json(get_data_dir() / "server_config.json")
        if saved and saved.get("fallback"):
            fb = saved["fallback"]
            fallback_config = {
                "api_key": fb.get("api_key", ""),
                "base_url": fb.get("base_url", ""),
                "model": fb.get("model", "deepseek-v4-pro"),
            }

    source = body.get("source", "all")

    all_tweets = _load_all_tweets()
    if not all_tweets:
        return jsonify({"ok": False, "error": "No data available for classification"}), 400

    # Determine which tweets need classification
    classified_map = _get_classified_ids()
    if source == "unclassified":
        tweets_to_classify = [t for t in all_tweets if (t.get("id") or t.get("href")) not in classified_map]
        if not tweets_to_classify:
            return jsonify({"ok": True, "result": {"results": [], "summary": "All tweets already classified"}, "skipped": True})
    else:
        tweets_to_classify = all_tweets

    # Merge existing classification results (for passing to LLM as incremental context)
    result = _classify_with_llm(tweets_to_classify, api_config, fallback_config)

    if result.get("ok"):
        # Update classified_ids (incremental merge)
        for item in result["result"].get("results", []):
            classified_map[item["id"]] = item["category"]
        _save_classified_ids(classified_map)

        # Auto-refine '其他' category: when '其他' exceeds 20%, ask LLM to propose new categories and reclassify
        refined_info = _auto_refine_other(classified_map, tweets_to_classify, api_config)
        if refined_info:
            _save_classified_ids(classified_map)  # Save updated mapping
            result["result"]["refined"] = refined_info

        # Generate organized output file
        output = _build_classified_output()

        # Save classification record
        classification = {
            "timestamp": datetime.now().isoformat(),
            "total_tweets": len(tweets_to_classify),
            "total_classified": len(classified_map),
            "result": result["result"],
        }
        _save_json(get_data_dir() / "classification.json", classification)

        return jsonify({
            "ok": True,
            "result": result["result"],
            "saved": True,
            "total_classified": len(classified_map),
            "view_url": "/view",
        })

    return jsonify(result), 500


ADOPT_CATEGORY_PROMPT = """You are a content classification assistant. Determine whether the following tweets belong to the new category "{new_category}".

For each tweet (id and text), decide:
- If it belongs to "{new_category}", set category to "{new_category}"
- If it does not, keep the original "其他"

Return only JSON:
{{
  "results": [
    {{"id": "tweet_id", "category": "{new_category}" or "其他"}}
  ]
}}"""


@app.route("/api/category/adopt", methods=["POST"])
def api_category_adopt():
    """Adopt a new category suggested by LLM, reclassifying '其他' tweets accordingly"""
    body = request.get_json(force=True) or {}
    new_category = body.get("category", "").strip()
    if not new_category:
        return jsonify({"ok": False, "error": "Missing 'category' parameter"}), 400

    # Log file
    log_path = get_data_dir() / "adopt_log.txt"

    def _log(msg):
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        line = f"[{ts}] {msg}"
        print(line)
        with open(log_path, "a", encoding="utf-8") as lf:
            lf.write(line + "\n")

    _log(f"{'='*60}")
    _log(f"Starting adoption of new category: {new_category}")

    # Get all '其他' tweets
    id_map = _get_classified_ids()
    other_ids = [tid for tid, cat in id_map.items() if cat == "其他"]
    _log(f"'其他' category has {len(other_ids)} tweets")

    if not other_ids:
        _log("'其他' category is empty, aborting")
        return jsonify({"ok": False, "error": "No tweets in '其他' category"}), 400

    all_tweets = _load_all_tweets()
    tweet_by_id = {}
    for t in all_tweets:
        tid = t.get("id", "")
        if tid:
            tweet_by_id[tid] = t
    _log(f"Loaded {len(all_tweets)} total tweets, {len(tweet_by_id)} indexed")

    other_tweets = [tweet_by_id[tid] for tid in other_ids if tid in tweet_by_id]
    missing_ids = [tid for tid in other_ids if tid not in tweet_by_id]
    if missing_ids:
        _log(f"WARNING: {len(missing_ids)} IDs not found in raw data: {missing_ids[:5]}...")

    if not other_tweets:
        _log("All tweets in '其他' are missing from raw data, aborting")
        return jsonify({"ok": False, "error": "Cannot find tweet data for '其他' category"}), 400

    _log(f"Tweets to evaluate: {len(other_tweets)}")

    # Get LLM config
    saved = _load_json(get_data_dir() / "server_config.json") or {}
    api_config = {
        "api_key": saved.get("api_key", ""),
        "base_url": saved.get("base_url", ""),
        "model": saved.get("model", "gpt-5-mini"),
    }
    fallback_config = None
    if saved.get("fallback"):
        fb = saved["fallback"]
        fallback_config = {
            "api_key": fb.get("api_key", ""),
            "base_url": fb.get("base_url", ""),
            "model": fb.get("model", "deepseek-v4-pro"),
        }

    _log(f"Primary model: {api_config['model']} @ {api_config['base_url']}")
    if fallback_config:
        _log(f"Fallback model: {fallback_config['model']} @ {fallback_config['base_url']}")

    # Build prompt
    truncated = []
    for t in other_tweets:
        tid = t.get("id", t.get("href", ""))
        text = (t.get("text", "") or "")[:300]
        truncated.append({"id": tid, "text": text})

    tweets_json = json.dumps(truncated, ensure_ascii=False, indent=2)
    prompt = ADOPT_CATEGORY_PROMPT.format(
        new_category=new_category,
        tweets_json=tweets_json,
    )
    _log(f"Prompt length: {len(prompt)} chars, {len(truncated)} tweets")

    try:
        from openai import OpenAI
    except ImportError:
        _log("ERROR: openai library not installed")
        return jsonify({"ok": False, "error": "Please install openai: pip install openai"}), 500

    def _call_adopt(config, label):
        _log(f"Calling {label}: model={config['model']}, base_url={config['base_url']}")
        t0 = time.time()
        try:
            client = OpenAI(api_key=config["api_key"], base_url=config["base_url"])
            resp = client.chat.completions.create(
                model=config["model"],
                messages=[{"role": "user", "content": prompt}],
                temperature=0.3,
                max_tokens=4096,
            )
            elapsed = time.time() - t0
            finish_reason = resp.choices[0].finish_reason
            content = (resp.choices[0].message.content or "").strip()
            usage = resp.usage
            _log(f"{label} response: finish_reason={finish_reason}, tokens_prompt={usage.prompt_tokens if usage else 'N/A'}, tokens_completion={usage.completion_tokens if usage else 'N/A'}, elapsed={elapsed:.1f}s")

            if finish_reason == "content_filter":
                _log(f"WARNING: {label} triggered content_filter")
                return {"refused": True, "reason": "content_filter"}

            if not content:
                _log(f"WARNING: {label} returned empty content")
                return {"refused": True, "reason": "empty_response"}

            _log(f"{label} content length: {len(content)} chars")
            _log(f"{label} first 200 chars: {content[:200]}")
            return {"refused": False, "content": content}

        except Exception as e:
            elapsed = time.time() - t0
            _log(f"ERROR: {label} API call exception (elapsed {elapsed:.1f}s): {e}")
            return {"refused": True, "reason": f"exception: {e}"}

    result = _call_adopt(api_config, "primary")
    used_fallback = False
    if result.get("refused") and fallback_config:
        _log(f"Primary rejected ({result.get('reason')}), switching to fallback...")
        result = _call_adopt(fallback_config, "fallback")
        used_fallback = True

    if result.get("refused") or not result.get("content"):
        _log(f"ERROR: All models rejected or failed (used_fallback={used_fallback})")
        return jsonify({"ok": False, "error": "LLM rejected or returned empty content"}), 500

    # Parse
    content = result["content"]
    raw_content = content
    if content.startswith("```"):
        lines = content.split("\n")
        content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])
        _log("Removed markdown code block wrapper")

    try:
        parsed = json.loads(content)
    except json.JSONDecodeError as e:
        _log(f"ERROR: JSON parse failed: {e}")
        _log(f"Raw response (first 500 chars): {raw_content[:500]}")
        return jsonify({"ok": False, "error": f"LLM response could not be parsed: {e}", "raw_preview": raw_content[:500]}), 500

    llm_results = parsed.get("results", [])
    _log(f"LLM returned {len(llm_results)} results")

    # Count LLM classification distribution
    llm_cat_count = {}
    for item in llm_results:
        cat = item.get("category", "UNKNOWN")
        llm_cat_count[cat] = llm_cat_count.get(cat, 0) + 1
    _log(f"LLM classification distribution: {llm_cat_count}")

    # Update classification
    moved = 0
    not_moved_reasons = {"not_other": 0, "not_new_cat": 0, "id_not_found": 0}

    for item in llm_results:
        tid = item.get("id", "")
        cat = item.get("category", "")

        current_cat = id_map.get(tid)
        if current_cat != "其他":
            not_moved_reasons["not_other"] += 1
            _log(f"  Skipping {tid}: currently '{current_cat}' not '其他'")
            continue

        if cat == new_category:
            id_map[tid] = new_category
            moved += 1
            _log(f"  Moved: {tid} -> {new_category}")
        else:
            not_moved_reasons["not_new_cat"] += 1

    # Check for IDs in LLM response not found in id_map
    llm_ids = {item.get("id") for item in llm_results}
    id_map_ids = set(id_map.keys())
    unknown_ids = llm_ids - id_map_ids
    if unknown_ids:
        _log(f"WARNING: LLM returned {len(unknown_ids)} unknown IDs (not in classified_ids): {list(unknown_ids)[:10]}")

    _log(f"Classification update done: moved {moved} to '{new_category}', kept {not_moved_reasons['not_new_cat']} in '其他', skipped {not_moved_reasons['not_other']} non-other, {not_moved_reasons['id_not_found']} ID not found")
    _log(f"Adoption complete: {new_category}")

    _save_classified_ids(id_map)
    _build_classified_output()

    return jsonify({
        "ok": True,
        "moved": moved,
        "category": new_category,
        "used_fallback": used_fallback,
        "log_file": str(log_path),
    })


# ==================== Media Upload (frontend JS downloads then uploads) ====================

@app.route("/api/media/upload", methods=["POST"])
def api_media_upload():
    """Receive media files downloaded by the frontend browser

    Frontend uploads via FormData, fields:
        file: file binary
        tweet_id: tweet ID
        media_type: "image" or "video"
        filename: original filename
    """
    if "file" not in request.files:
        return jsonify({"ok": False, "error": "Missing 'file' field"}), 400

    file = request.files["file"]
    tweet_id = request.form.get("tweet_id", "unknown")
    media_type = request.form.get("media_type", "image")
    filename = request.form.get("filename", file.filename or "unknown")

    data_root = get_data_dir()
    if media_type == "video":
        save_dir = data_root / "videos"
    else:
        save_dir = data_root / "images"

    save_dir.mkdir(parents=True, exist_ok=True)
    save_path = save_dir / f"{tweet_id}_{filename}"

    # Skip existing files
    if save_path.exists():
        return jsonify({"ok": True, "path": str(save_path), "size": save_path.stat().st_size, "skipped": True})

    file.save(str(save_path))
    size = save_path.stat().st_size
    print(f"  [upload] ✓ {filename} ({size} bytes)")

    return jsonify({"ok": True, "path": str(save_path), "size": size})


# ==================== Media Download (server-side yt-dlp fallback, video only) ====================

@app.route("/api/media/download-video", methods=["POST"])
def api_media_download_video():
    """Server-side fallback: use yt-dlp to download video (called when all frontend strategies fail)

    Body: { "tweet_url": "https://x.com/xxx/status/xxx" }
    """
    body = request.get_json(force=True) or {}
    tweet_url = body.get("tweet_url", "")
    if not tweet_url:
        return jsonify({"ok": False, "error": "Missing 'tweet_url' parameter"}), 400

    video_dir = get_data_dir() / "videos"
    video_dir.mkdir(parents=True, exist_ok=True)

    # Read config
    saved_config = _load_json(get_data_dir() / "server_config.json") or {}
    proxy = saved_config.get("proxy", "")
    cookies_file = saved_config.get("ytdlp_cookies_file", "")

    # Record files before download
    before = set(str(p) for p in video_dir.glob("*"))

    try:
        cmd = [
            "yt-dlp",
            "-o", str(video_dir / "%(id)s_%(title).100s.%(ext)s"),
            "--no-playlist",
            "--max-filesize", "500M",
        ]
        if proxy:
            cmd.insert(1, proxy)
            cmd.insert(1, "--proxy")
        if cookies_file:
            cookies_path = get_data_dir() / cookies_file
            if cookies_path.exists():
                cmd.insert(1, str(cookies_path))
                cmd.insert(1, "--cookies")
            else:
                print(f"[yt-dlp] ⚠ cookie file not found: {cookies_path}")
        cmd.append(tweet_url)
        print(f"[yt-dlp] executing: {' '.join(cmd)}")
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        print(f"[yt-dlp] returncode={result.returncode}")
        if result.stdout.strip():
            print(f"[yt-dlp] stdout: {result.stdout.strip()[:500]}")
        if result.stderr.strip():
            print(f"[yt-dlp] stderr: {result.stderr.strip()[:500]}")
        if result.returncode == 0:
            after = set(str(p) for p in video_dir.glob("*"))
            new_files = list(after - before)
            print(f"[yt-dlp] new files: {new_files}")
            return jsonify({"ok": True, "files": new_files, "count": len(new_files)})
        else:
            return jsonify({"ok": False, "error": result.stderr[:300]})
    except FileNotFoundError:
        print("[yt-dlp] ✗ yt-dlp not installed")
        return jsonify({"ok": False, "error": "yt-dlp not installed"})
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "yt-dlp timeout"})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)})


# ==================== Browse Page ====================

@app.route("/view")
@app.route("/view/")
def view_index():
    """Main page for browsing classification results"""
    index_path = get_data_dir() / "index.html"
    if not index_path.exists():
        output = _build_classified_output() if _get_classified_ids() else {
            "timestamp": datetime.now().isoformat(),
            "total_classified": 0,
            "total_unclassified": 0,
            "categories": {},
            "by_category": {},
            "unclassified": [],
        }
        _generate_index_html(output, get_data_dir())
    html = index_path.read_text(encoding="utf-8")
    # When Python f-strings write to file, {{ → {, }} → } escapes need to be reversed for JS double braces
    html = html.replace("{{", "{").replace("}}", "}")
    return html, 200, {"Content-Type": "text/html; charset=utf-8"}


@app.route("/api/view/refresh", methods=["POST"])
def api_view_refresh():
    """Manually refresh the browse page"""
    output = _build_classified_output()
    return jsonify({"ok": True, "view_url": "/view"})


# ==================== Media File Serving ====================

@app.route("/media/<path:subpath>")
def serve_media(subpath):
    """Serve downloaded media files"""
    from flask import send_file
    file_path = get_data_dir() / subpath
    if file_path.exists() and file_path.is_file():
        return send_file(str(file_path))
    return jsonify({"error": "file not found"}), 404


# ==================== Config Save/Load ====================

@app.route("/api/config", methods=["GET", "POST"])
def api_config():
    """Read/write server config (LLM API config etc., stored in local JSON)"""
    config_file = get_data_dir() / "server_config.json"

    if request.method == "GET":
        config = _load_json(config_file) or {}
        # Don't return full api_key value
        if "api_key" in config:
            key = config["api_key"]
            config["api_key"] = key[:4] + "****" + key[-4:] if len(key) > 8 else "****"
        return jsonify({"ok": True, "config": config})

    else:  # POST
        body = request.get_json(force=True)
        if not body:
            return jsonify({"ok": False, "error": "Request body is empty"}), 400
        _save_json(config_file, body)
        return jsonify({"ok": True})


# ==================== Startup ====================

def main():
    parser = argparse.ArgumentParser(description="Twitter Content Collector - Local Data Server")
    parser.add_argument("--port", type=int, default=8765, help="Listening port (default: 8765)")
    parser.add_argument("--data-dir", type=str, default=None, help="Data storage directory")
    parser.add_argument("--host", type=str, default="127.0.0.1", help="Listening address (default: 127.0.0.1)")
    args = parser.parse_args()

    global data_dir
    if args.data_dir:
        data_dir = Path(args.data_dir)

    d = get_data_dir()
    d.mkdir(parents=True, exist_ok=True)

    print(f"=" * 60)
    print(f"  Twitter Content Collector - Local Data Server")
    print(f"  Listening: http://{args.host}:{args.port}")
    print(f"  Data directory: {d}")
    print(f"=" * 60)
    print(f"  Available endpoints:")
    print(f"    GET  /api/status              - Status check")
    print(f"    POST /api/data/save           - Save data")
    print(f"    GET  /api/data/load           - Load data")
    print(f"    GET  /api/data/last-batch     - Get latest batch")
    print(f"    POST /api/data/clear          - Clear data")
    print(f"    POST /api/classify            - LLM classification")
    print(f"    GET|POST /api/config          - Config management")
    print(f"    POST /api/media/upload         - Receive frontend-uploaded media files")
    print(f"    POST /api/media/download-video - yt-dlp video download fallback")
    print(f"    GET  /view                    - Browse classification results")
    print(f"=" * 60)

    app.run(host=args.host, port=args.port, debug=False)


if __name__ == "__main__":
    main()
