"""Persistent inquiry schedules and Feishu delivery."""
import json
import sqlite3
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from harness_agent import Tool
from harness_agent.scheduler import Scheduler
from harness_agent.tool_types import ToolError
from lead_agent import ORDER_SCHEMA, PLATFORMS, SEARCH_SCHEMA, SHANGHAI, format_search_result, search_in_order, search_workbench


DAY_SECONDS = 24 * 60 * 60
HOUR = {"type": "integer", "minimum": 0, "maximum": 23}
MINUTE = {"type": "integer", "minimum": 0, "maximum": 59}
DATE = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"}
TASK_MATCH = {"task_id": {"type": "string", "pattern": r"^[0-9a-fA-F]{8,32}$"},
              "date": DATE, "hour": HOUR, "minute": MINUTE}


def find_pending(db, args: dict, sender_id: str, group_id: str | None):
    prefix, hour = args.get("task_id", "").lower(), args.get("hour")
    if not prefix and hour is None:
        raise ToolError("请提供原任务的编号，或明确原任务的北京时间。")
    try:
        target_date = date.fromisoformat(args["date"]) if args.get("date") else None
    except ValueError:
        raise ToolError("原任务日期无效。") from None
    rows = db.execute("""
        SELECT id, due, prompt, interval_seconds FROM jobs
        WHERE json_extract(prompt, '$.sender_id') = ? AND json_extract(prompt, '$.group_id') IS ?
        ORDER BY due, id
    """, (sender_id, group_id))
    matches = []
    for row in rows:
        job_id, timestamp, _, _ = row
        due = datetime.fromtimestamp(timestamp, SHANGHAI)
        if prefix and not job_id.startswith(prefix):
            continue
        if hour is not None and (due.hour, due.minute) != (hour, args.get("minute", 0)):
            continue
        if target_date and due.date() != target_date:
            continue
        matches.append(row)
    if not matches:
        raise ToolError("当前会话里没有匹配的待执行任务。请核对编号和时间。")
    if len(matches) > 1:
        ids = "、".join(row[0][:8] for row in matches[:10])
        raise ToolError(f"找到多条匹配任务。请用编号指定一条。可选编号为 {ids}。")
    return matches[0]


class InquirySchedule:
    def __init__(self, path: Path) -> None:
        self.scheduler = Scheduler(path)
        self.path = path
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("PRAGMA user_version").fetchone()[0] == 0:
                legacy = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inquiry_delivery'").fetchone()
                db.execute("DROP TRIGGER IF EXISTS persist_inquiry_claim")
                if legacy:
                    db.execute("ALTER TABLE inquiry_delivery RENAME TO inquiry_delivery_legacy")
                db.execute("""CREATE TABLE inquiry_delivery (
                    job_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, payload TEXT NOT NULL,
                    due REAL NOT NULL, report TEXT, delivered INTEGER NOT NULL DEFAULT 0,
                    retry_at REAL NOT NULL DEFAULT 0
                )""")
                if legacy:
                    db.execute("INSERT INTO inquiry_delivery SELECT * FROM inquiry_delivery_legacy")
                    db.execute("DROP TABLE inquiry_delivery_legacy")
                db.execute("PRAGMA user_version = 1")
            db.execute("CREATE INDEX IF NOT EXISTS inquiry_delivery_origin ON inquiry_delivery(message_id)")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS inquiry_origin ON jobs(json_extract(prompt, '$.message_id'))")
            if db.execute("PRAGMA user_version").fetchone()[0] < 2:
                db.execute("""CREATE TABLE IF NOT EXISTS inquiry_cancellation (
                    job_id TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, cancelled_at REAL NOT NULL
                )""")
                db.execute("DROP TRIGGER IF EXISTS persist_inquiry_claim")
                db.execute("PRAGMA user_version = 2")
            if db.execute("PRAGMA user_version").fetchone()[0] < 3:
                db.execute("CREATE TABLE IF NOT EXISTS inquiry_edits (message_id TEXT PRIMARY KEY, receipt TEXT NOT NULL)")
                db.execute("DROP TRIGGER IF EXISTS persist_daily_inquiry_claim")
                db.execute("PRAGMA user_version = 3")
            db.execute("""
                CREATE TRIGGER IF NOT EXISTS persist_inquiry_claim AFTER DELETE ON jobs
                WHEN NOT EXISTS (SELECT 1 FROM inquiry_cancellation WHERE job_id = OLD.id) BEGIN
                    INSERT INTO inquiry_delivery (job_id, message_id, payload, due)
                    VALUES (OLD.id, json_extract(OLD.prompt, '$.message_id'), OLD.prompt, OLD.due);
                END
            """)
            db.execute("""
                CREATE TRIGGER IF NOT EXISTS persist_daily_inquiry_claim AFTER UPDATE OF due ON jobs
                WHEN OLD.interval_seconds IS NOT NULL AND NEW.due > OLD.due AND OLD.prompt = NEW.prompt BEGIN
                    INSERT INTO inquiry_delivery (job_id, message_id, payload, due)
                    VALUES (OLD.id || ':' || CAST(OLD.due AS TEXT), json_extract(OLD.prompt, '$.message_id'),
                            OLD.prompt, OLD.due);
                END
            """)

    def tool(self, message_id: str, sender_id: str, group_id: str | None, *, daily: bool = False,
             fixed: bool = False) -> Tool:
        async def schedule(args: dict) -> str:
            search = {key: args[key] for key in SEARCH_SCHEMA["required"]}
            if args.get("then_platform") and args["then_platform"] != search["platform"]:
                search["then_platform"] = args["then_platform"]
            now = datetime.now(SHANGHAI)
            if fixed:
                try:
                    due = datetime.combine(date.fromisoformat(args["date"]), time(args["hour"], args["minute"]), SHANGHAI)
                except ValueError:
                    raise ToolError("指定的日期或时间无效，请核对后重新安排。") from None
            elif daily:
                due = now.replace(hour=args["hour"], minute=args["minute"], second=0, microsecond=0)
                if due <= now:
                    due += timedelta(days=1)
            else:
                due = now + timedelta(seconds=args["delay_seconds"])
            payload = json.dumps({"message_id": message_id, "sender_id": sender_id,
                                  "group_id": group_id, "search": search, "daily": daily}, ensure_ascii=False)
            with closing(sqlite3.connect(self.path)) as db:
                cancelled = db.execute("SELECT job_id FROM inquiry_cancellation WHERE message_id = ?", (message_id,)).fetchone()
                if cancelled:
                    return json.dumps({"scheduled_message": f"任务 {cancelled[0][:8]} 已取消。"}, ensure_ascii=False)
                previous = db.execute("""
                    SELECT id, due, prompt FROM jobs WHERE json_extract(prompt, '$.message_id') = ?
                    UNION ALL SELECT job_id, due, payload FROM inquiry_delivery WHERE message_id = ?
                    LIMIT 1
                """, (message_id, message_id)).fetchone()
            if previous:
                job_id, timestamp, saved = previous
                due = datetime.fromtimestamp(timestamp, SHANGHAI)
                saved_task = json.loads(saved)
                search = saved_task["search"]
                repeats = saved_task.get("daily", False)
            else:
                if due <= now:
                    raise ToolError("指定时间已经过去，请提供将来的北京时间。")
                job_id = self.scheduler.schedule(payload, due, every_seconds=DAY_SECONDS if daily else None)
                repeats = daily
            timing = (f"已安排每天 {due:%H:%M}（北京时间），下次 {due:%m月%d日 %H:%M} 执行。"
                      if repeats else f"已安排 {due:%m月%d日 %H:%M:%S} 执行一次。")
            platforms = PLATFORMS[search["platform"]]
            if search.get("then_platform"):
                platforms += "，再查" + PLATFORMS[search["then_platform"]]
            scheduled_message = (
                timing +
                f"查询{platforms}「{search['keyword']}」最近 {search['days']} 天的询盘。"
                f"结果会发回当前会话。任务编号 {job_id[:8]}。"
            )
            return json.dumps({"scheduled_message": scheduled_message}, ensure_ascii=False)

        timing_params = ({"hour": {"type": "integer", "minimum": 0, "maximum": 23},
                          "minute": {"type": "integer", "minimum": 0, "maximum": 59}}
                         if daily or fixed else {"delay_seconds": {"type": "integer", "minimum": 1}})
        if fixed:
            timing_params["date"] = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"}
        schema = {
            **ORDER_SCHEMA,
            "properties": {**ORDER_SCHEMA["properties"], **timing_params},
            "required": [*SEARCH_SCHEMA["required"], *timing_params],
        }
        if daily:
            return Tool("schedule_daily_inquiry", "登记每天北京时间固定时分执行的询盘搜索。", schema, schedule)
        if fixed:
            return Tool("schedule_inquiry_at", "在指定的北京时间执行一次询盘搜索。", schema, schedule)
        return Tool("schedule_inquiry", "登记明确要求延后执行的一次性询盘搜索。延迟单位为秒。", schema, schedule)

    def cancel_tool(self, sender_id: str, group_id: str | None) -> Tool:
        async def cancel(args: dict) -> str:
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                job_id, _, raw, _ = find_pending(db, args, sender_id, group_id)
                db.execute("INSERT INTO inquiry_cancellation VALUES (?, ?, ?)",
                           (job_id, json.loads(raw)["message_id"], datetime.now(timezone.utc).timestamp()))
                db.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
            return json.dumps({"scheduled_message": f"已取消定时任务 {job_id[:8]}，它不会再触发查询。"}, ensure_ascii=False)

        schema = {"type": "object", "properties": TASK_MATCH, "additionalProperties": False}
        return Tool("cancel_inquiry_schedule", "按编号或北京时间取消当前会话中由本人登记的任务。", schema, cancel)

    def edit_tool(self, message_id: str, sender_id: str, group_id: str | None) -> Tool:
        fields = {**ORDER_SCHEMA["properties"], "new_date": DATE, "new_hour": HOUR, "new_minute": MINUTE}

        async def edit(args: dict) -> str:
            if not args.keys() & fields.keys():
                raise ToolError("请提供修改后的时间、关键词、平台或评论范围。")
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                receipt = db.execute("SELECT receipt FROM inquiry_edits WHERE message_id = ?", (message_id,)).fetchone()
                if receipt:
                    return receipt[0]
                job_id, timestamp, raw, interval = find_pending(db, args, sender_id, group_id)
                due = datetime.fromtimestamp(timestamp, SHANGHAI)
                try:
                    day = date.fromisoformat(args["new_date"]) if args.get("new_date") else due.date()
                    clock = time(args.get("new_hour", due.hour), args.get("new_minute", due.minute))
                except ValueError:
                    raise ToolError("新日期或时间无效，原任务保留。") from None
                if args.keys() & {"new_date", "new_hour", "new_minute"}:
                    due = datetime.combine(day, clock, SHANGHAI)
                if due <= datetime.now(SHANGHAI):
                    raise ToolError("新的执行时间已经过去，原任务保留。")
                task = json.loads(raw)
                search = task["search"]
                search.update({key: args[key] for key in ORDER_SCHEMA["properties"] if key in args})
                if search.get("then_platform") == search["platform"]:
                    search.pop("then_platform", None)
                task["last_update_message"] = message_id
                db.execute("UPDATE jobs SET due = ?, prompt = ? WHERE id = ?",
                           (due.timestamp(), json.dumps(task, ensure_ascii=False), job_id))
                platforms = PLATFORMS[search["platform"]]
                if search.get("then_platform"):
                    platforms += "，再查" + PLATFORMS[search["then_platform"]]
                cadence = "每日任务" if interval else "单次任务"
                message = (f"已更新{cadence} {job_id[:8]}。下次执行为北京时间 {due:%m月%d日 %H:%M}。"
                           f"查{platforms}「{search['keyword']}」最近 {search['days']} 天。")
                result = json.dumps({"scheduled_message": message}, ensure_ascii=False)
                db.execute("INSERT INTO inquiry_edits VALUES (?, ?)", (message_id, result))
                return result

        schema = {"type": "object", "properties": {**TASK_MATCH, **fields}, "additionalProperties": False}
        return Tool("edit_inquiry_schedule", "一次更新本人在当前会话的待执行任务。原时刻用 hour/minute，新的用 new_hour/new_minute。", schema, edit)

    def dispatch_one(self, send, is_authorized) -> None:
        now = datetime.now(timezone.utc)
        self.scheduler.claim_due(now)
        with closing(sqlite3.connect(self.path)) as db, db:
            job = db.execute("""
                SELECT job_id, message_id, payload, report FROM inquiry_delivery
                WHERE delivered = 0 AND retry_at <= ? ORDER BY due, job_id LIMIT 1
            """, (now.timestamp(),)).fetchone()
            if job is None:
                return
            job_id, message_id, raw, report = job
            task = json.loads(raw)
            if not is_authorized(task["sender_id"], task["group_id"]):
                db.execute("UPDATE inquiry_delivery SET delivered = 1 WHERE job_id = ?", (job_id,))
                return
            if report is None:
                try:
                    report = format_search_result(json.loads(search_in_order(task["search"], search_workbench)))
                except ToolError as error:
                    report = f"搜索未完成。{error}"
                except (KeyError, TypeError, ValueError):
                    report = "搜索未完成。工作台返回了无法用于汇报的结果。"
                heading = "每日询盘结果" if task.get("daily") else "定时询盘结果"
                report = heading + "\n" + report
                db.execute("UPDATE inquiry_delivery SET report = ? WHERE job_id = ?", (report, job_id))
                db.commit()
            if task.get("daily"):
                destination = task["group_id"] or task["sender_id"]
                destination_type = "chat_id" if task["group_id"] else "open_id"
                delivered = send(destination, report, f"scheduled-{job_id}", recipient_type=destination_type)
            else:
                delivered = send(message_id, report, f"scheduled-{job_id}")
            if delivered:
                db.execute("UPDATE inquiry_delivery SET delivered = 1 WHERE job_id = ?", (job_id,))
            else:
                retry_at = (datetime.now(timezone.utc) + timedelta(seconds=60)).timestamp()
                db.execute("UPDATE inquiry_delivery SET retry_at = ? WHERE job_id = ?", (retry_at, job_id))
