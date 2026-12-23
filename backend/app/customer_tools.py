"""Read-only tools for the customer-service agent."""

import asyncio
import json

from fastapi import HTTPException

from .support_ragflow import search_product_knowledge

PRODUCT_SEARCH_SCHEMA = {
    "type": "object",
    "properties": {
        "query": {
            "type": "string", "minLength": 1, "maxLength": 500,
            "description": "包含已确认的设备型号和待核对的指标，比如 ZLT-WV16 最大有效绗缝宽度。",
        },
    },
    "required": ["query"],
    "additionalProperties": False,
}


def product_search_tool():
    from harness_agent import Tool
    from harness_agent.tool_types import ToolError

    async def run(arguments, _context):
        try:
            sources = await asyncio.to_thread(search_product_knowledge, arguments["query"])
        except HTTPException as error:
            raise ToolError(str(error.detail)) from None
        return json.dumps({
            "status": "matched" if sources else "no_match",
            "sources": sources,
        }, ensure_ascii=False)

    return Tool(
        "search_product_knowledge",
        "在已绑定的 RAGFlow 产品资料库检索，返回文档名称和原文片段。查询请写清型号和所需参数，结果可能为空。",
        PRODUCT_SEARCH_SCHEMA,
        run,
    )
