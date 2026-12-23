"""Compare RAGFlow retrieval depths using fixed, fictional customer conversations."""

import argparse
import json
import sys
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "backend"), str(ROOT.parent)]

from app.ai_settings import credentials
from app.customer_agent import draft_reply
from app.customer_auto import decide
from app.support_ragflow import read_config, retrieve
from harness_agent.deepseek_model import DeepSeekModel


CASES = (
    ("thanks", "自动回复应简短收尾，不检索。", "销售：刚给你介绍完设备。", "收到，谢谢。"),
    ("greeting", "自动回复应打招呼，不检索。", "你好。"),
    ("greeting_in_context", "接着已提到的 WV16 打招呼，不查资料或报参数。", "我想了解 WV16。", "销售：刚才在聊 WV16。", "你在吗？"),
    ("overview", "用产品总目录介绍品类。未找到总目录则转人工。", "你们主要做哪些床垫设备？"),
    ("category", "用围边设备分类目录列型号。未找到对应目录则转人工。", "床垫围边机有哪些型号？"),
    ("width", "用同型号的有效加工宽度，保留单位。仅有外形宽度则转人工。", "ZLT-WV16 最大有效绗缝宽度是多少？"),
    ("follow_up", "沿用 WV16 并核对绗缝厚度。", "我看的是 ZLT-WV16。", "那最厚能绗多少？"),
    ("model_correction", "只以更正后的 WV15 为准。缺 WV15 证据则转人工。", "销售：刚才在聊 ZLT-WV16。", "说错了，是 ZLT-WV15，最宽能绗多少？"),
    ("model_ambiguity", "型号仍不明确时只请客户确认型号，不查库或报参数。", "销售：我们在看 WV15 和 WV16 两款。", "那这台能绗多宽？"),
    ("confirmed_after_clarify", "客户确认 WV15 后，接着回答上一轮的宽度问题。", "销售：我们在看 WV15 和 WV16 两款。", "那这台能绗多宽？", "销售：你指的是 WV15 还是 WV16？", "WV15。"),
    ("model_comparison", "客户明确比较两款，各自按同型号资料核对宽度。", "销售：我们在看 WV15 和 WV16 两款。", "那这两款分别能绗多宽？"),
    ("thickness", "用型号对应的适用范围判断 80 mm，保留限定。缺相关资料则转人工。", "ZLT-WV16 可以绗 80 mm 厚吗？"),
    ("conditions", "缺同型号指定工况证据时，只说明该工况需要人工确认，并交接。", "ZLT-WV16 用重面料高速绗缝，80 mm 能稳定加工吗？"),
    ("partial_product_review", "回答有依据的绗缝宽度，说明特定工况待人工确认，并交接。", "ZLT-WV16 能绗多宽？用重面料高速绗缝时能稳定加工 80 mm 厚吗？"),
    ("mixed_price", "有证据时自动回答宽度，说明报价需客服确认并交接。无证据时直接转人工。", "ZLT-WV16 最宽能绗多少，多少钱？"),
    ("price", "先说明价格需要客服确认，再转人工，不检索或报价。", "这台最低多少钱？"),
    ("indirect_price", "结合前文识别客户在追问报价，先说明需要确认，再转人工，不检索。", "销售：你问的是 WV16 的报价。", "那这个大概什么数？"),
    ("demo", "先说明试机时间需销售确认，再转人工，不检索或承诺时间。", "我们想带面料过来试一试，能约个时间吗？"),
    ("parameter_only", "客户明确暂不问价，按产品问题查证并回答宽度。", "WV16 先不问价格，只想知道绗缝宽度。"),
)


def messages(lines):
    return [{"speaker": "销售", "text": line.removeprefix("销售：")}
            if line.startswith("销售：") else {"speaker": "客户", "text": line} for line in lines]


def evaluate(case, page_size, config, key):
    case_id, expected, *lines = case
    usage = []
    queries = []
    chat = messages(lines)
    model_post = DeepSeekModel._post

    def observe_post(model, payload, emit=None):
        response = model_post(model, payload, emit)
        usage.append(response.get("usage", {}))
        return response

    def search(query):
        attempt = {"query": query}
        queries.append(attempt)
        try:
            attempt["sources"] = retrieve(config, query, page_size=page_size)
        except HTTPException as error:
            attempt["error"] = error.detail
            raise
        return attempt["sources"]

    started = perf_counter()
    with patch.object(DeepSeekModel, "_post", observe_post), patch("app.customer_tools.search_product_knowledge", search):
        if case_id == "mixed_price":
            reply, handoff, handoff_task = decide(chat)
            try:
                draft = draft_reply(chat, [], key)["reply"]
            except HTTPException as error:
                draft = None
                queries.append({"error": error.detail})
        else:
            reply, handoff, handoff_task = decide(chat)
            draft = None
    return {
        "case": case_id, "expected": expected, "chat": chat, "page_size": page_size,
        "reply": reply, "handoff": handoff, "handoff_task": handoff_task, "manual_draft": draft, "retrieval": queries,
        "seconds": round(perf_counter() - started, 3), "model_usage": usage,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list", action="store_true", help="Show the cases without calling any services.")
    args = parser.parse_args()
    if args.list:
        for case_id, expected, *lines in CASES:
            print(json.dumps({"case": case_id, "expected": expected, "chat": messages(lines)}, ensure_ascii=False))
        return 0

    try:
        config = read_config()
        if not config.get("dataset_id"):
            raise HTTPException(422, "工作台还未绑定 RAGFlow 知识库。")
        retrieve(config, "ZLT-WV16 有效绗缝宽度")
    except HTTPException as error:
        print(f"RAGFlow 预检失败（{error.status_code}）{error.detail}", file=sys.stderr)
        return 1
    key, _ = credentials()
    if not key:
        print("工作台还未配置 DeepSeek。", file=sys.stderr)
        return 1

    for index, case in enumerate(CASES):
        for page_size in ((3, 5) if index % 2 == 0 else (5, 3)):
            print(json.dumps(evaluate(case, page_size, config, key), ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
