import json
import logging
import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import ForeignKey, func, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .lead_search import ego_executable
from .services import Base, DeletedBatch, Task, engine

router = APIRouter(prefix="/api")
metrics_lock = Lock()
SHANGHAI = timezone(timedelta(hours=8))
logger = logging.getLogger("uvicorn.error")


class WorkMetric(Base):
    __tablename__ = "work_metrics"
    id: Mapped[str] = mapped_column(primary_key=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), index=True)
    title: Mapped[str]
    published_at: Mapped[str]
    observed_at: Mapped[str]
    views: Mapped[int | None]
    likes: Mapped[int | None]
    comments: Mapped[int | None]
    shares: Mapped[int | None]

class WorkMetricPeriod(Base):
    __tablename__ = "work_metric_periods"
    metric_id: Mapped[str] = mapped_column(ForeignKey("work_metrics.id"), primary_key=True)
    label: Mapped[str]


class VideoMetrics(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["wechat_single_video", "wechat_studio", "manual"] = "wechat_studio"
    title: str = Field(default="", max_length=500)
    published_at: str = Field(default="", max_length=40)
    period: str = Field(default="", max_length=50)
    views: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    likes: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    comments: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    shares: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)


def require_published_task(db: Session, task_id: str) -> Task:
    task = db.get(Task, task_id)
    if not task or db.get(DeletedBatch, task.batch_id):
        raise HTTPException(404, "找不到这条发布任务")
    if task.status != "published":
        raise HTTPException(409, "请先把这条任务登记为已发布")
    return task


def snapshot(metric: WorkMetric, period: WorkMetricPeriod | None = None) -> dict:
    # Existing video assistant snapshots have a platform publication time.
    return {
        **{key: getattr(metric, key) for key in ("id", "title", "published_at", "observed_at", "views", "likes", "comments", "shares")},
        "source": "wechat_single_video" if period else "wechat_studio" if metric.published_at else "manual",
        "period": period.label if period else "",
    }


@router.get("/work-metrics")
def latest_metrics(cumulative_only: bool = False):
    ordered = (
        select(WorkMetric.id, func.row_number().over(
            partition_by=WorkMetric.task_id, order_by=(WorkMetric.observed_at.desc(), WorkMetric.id.desc()),
        ).label("position"))
        .join(Task, Task.id == WorkMetric.task_id)
        .outerjoin(DeletedBatch, DeletedBatch.batch_id == Task.batch_id)
        .where(Task.status == "published", DeletedBatch.batch_id.is_(None))
    )
    if cumulative_only:
        ordered = ordered.outerjoin(WorkMetricPeriod, WorkMetricPeriod.metric_id == WorkMetric.id).where(
            WorkMetricPeriod.metric_id.is_(None))
    ordered = ordered.subquery()
    with Session(engine) as db:
        rows = db.execute(select(WorkMetric, WorkMetricPeriod).join(ordered, ordered.c.id == WorkMetric.id)
                          .outerjoin(WorkMetricPeriod).where(ordered.c.position == 1))
        return {metric.task_id: snapshot(metric, period) for metric, period in rows}


@router.get("/work-metrics/trend")
def work_metrics_trend(days: Literal["7", "30", "90"] = "30"):
    from .creator_metrics import CreatorWork, daily_creator_metrics

    today = datetime.now(SHANGHAI).date()
    count = int(days)
    start = today - timedelta(days=count - 1)
    daily = {(start + timedelta(days=i)).isoformat(): {} for i in range(count)}
    with Session(engine) as db:
        rows = db.execute(
            select(WorkMetric.task_id, Task.platform, WorkMetric.observed_at,
                   WorkMetric.views, WorkMetric.likes, WorkMetric.comments, WorkMetric.shares)
            .join(Task, Task.id == WorkMetric.task_id)
            .outerjoin(DeletedBatch, DeletedBatch.batch_id == Task.batch_id)
            .outerjoin(WorkMetricPeriod, WorkMetricPeriod.metric_id == WorkMetric.id)
            .where(Task.status == "published", DeletedBatch.batch_id.is_(None),
                   WorkMetricPeriod.metric_id.is_(None), WorkMetric.views.is_not(None),
                   ~select(CreatorWork.id).where(CreatorWork.platform == Task.platform,
                                                CreatorWork.work_id == Task.platform_work_id).exists())
            .order_by(WorkMetric.task_id, WorkMetric.observed_at, WorkMetric.id)
        )
        ends = {}
        for task_id, platform, observed_at, views, likes, comments, shares in rows:
            day = datetime.fromisoformat(observed_at).astimezone(SHANGHAI).date().isoformat()
            ends[task_id, day] = platform, (views, likes, comments, shares)
        for work_id, platform, day, metrics in daily_creator_metrics(db, start):
            ends[work_id, day] = platform, metrics
        previous = None
        for (task_id, day), (platform, metrics) in sorted(ends.items()):
            views = metrics[0]
            if previous and previous[0] == task_id and day in daily and day > previous[1] and views >= previous[2][0]:
                # Multi-day gaps do not tell us which day the growth occurred.
                if (datetime.fromisoformat(day) - datetime.fromisoformat(previous[1])).days == 1:
                    change = views - previous[2][0]
                    point = daily[day].setdefault(platform, {"views": 0, "works": 0,
                        "interactions": 0, "interaction_views": 0, "interaction_works": 0})
                    point["views"] += change
                    point["works"] += 1
                    before, after = previous[2][1:], metrics[1:]
                    if all(value is not None for value in (*before, *after)):
                        point["interactions"] += sum(after) - sum(before)
                        point["interaction_views"] += change
                        point["interaction_works"] += 1
            previous = (task_id, day, metrics)
    return [{"date": day, "platforms": points} for day, points in daily.items()]


@router.get("/operations-overview")
def operations_overview():
    from .creator_metrics import published_works_in_range
    from .followers import followers_by_platform

    now = datetime.now(timezone.utc)
    today = now.astimezone(SHANGHAI).date()
    start = today - timedelta(days=6)
    start_at = datetime.combine(start, datetime.min.time(), SHANGHAI).astimezone(timezone.utc)
    trend = work_metrics_trend("7")
    observed_days = [day for day in trend if day["platforms"]]
    views = sum(point["views"] for day in observed_days for point in day["platforms"].values()) if observed_days else None

    comparable_days = [[p for p in day["platforms"].values() if p["interaction_works"]]
                       for day in observed_days]
    comparable = [p for points in comparable_days for p in points]
    interactions = sum(p["interactions"] for p in comparable) if comparable else None
    interaction_views = sum(p["interaction_views"] for p in comparable)

    with Session(engine) as db:
        new_works, dated_works = published_works_in_range(db, start_at, now)
        follower_cards = followers_by_platform(db, today)
        weekly = [card["week"] for card in follower_cards if card["week"]["value"] is not None]

    return {
        "start_date": start.isoformat(), "end_date": today.isoformat(),
        "new_views": views, "views_days": len(observed_days),
        "net_followers": sum(item["value"] for item in weekly) if weekly else None,
        "follower_accounts": sum(item["accounts"] for item in weekly),
        "new_interactions": interactions,
        "interaction_days": sum(bool(points) for points in comparable_days),
        "interaction_rate": interactions / interaction_views * 100 if interactions is not None and interaction_views > 0 else None,
        "new_works": new_works, "dated_works": dated_works,
    }


@router.get("/tasks/{task_id}/work-metrics")
def list_metrics(task_id: str):
    with Session(engine) as db:
        require_published_task(db, task_id)
        rows = db.execute(select(WorkMetric, WorkMetricPeriod).outerjoin(WorkMetricPeriod).where(WorkMetric.task_id == task_id)
                          .order_by(WorkMetric.observed_at.desc()).limit(30))
        return [snapshot(metric, period) for metric, period in rows]


@router.post("/tasks/{task_id}/work-metrics/read", response_model=list[VideoMetrics])
def read_wechat_metrics(task_id: str, open_only: bool = False):
    with Session(engine) as db:
        if require_published_task(db, task_id).platform != "wechat":
            raise HTTPException(422, "这条作品不属于微信视频号")
    if not metrics_lock.acquire(blocking=False):
        raise HTTPException(409, "已有一条作品正在刷新数据，请稍后再试。")
    try:
        script = Path(__file__).with_name("wechat_metrics_browser.mjs").as_uri()
        command = f"await (await import({json.dumps(script)})).runWechatMetrics({json.dumps(open_only)});"
        process = subprocess.run(
            [ego_executable(), "nodejs", "-e", command],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=50, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        prefix = "WORKBENCH_METRICS "
        result = next((line[len(prefix):] for line in (process.stdout + "\n" + process.stderr).splitlines()
                       if line.startswith(prefix)), "")
        if process.returncode or not result:
            failure = re.search(r"^(?:Error: )?([A-Za-z]+Error):", process.stderr, re.MULTILINE)
            logger.warning("ego lite WeChat metrics command failed (exit=%s, error=%s)",
                           process.returncode, failure.group(1) if failure else "no result")
            raise HTTPException(502, "工作台未能连接 ego lite，请确认窗口可操作后重试。")
        report = json.loads(result)
        if report["state"] == "opened" and open_only:
            return []
        if report["state"] == "navigation_timeout":
            raise HTTPException(504, "ego lite 已连接，但视频号助手页面加载超时，请再试一次。")
        if report["state"] == "login":
            raise HTTPException(409, "请在 ego lite 的视频号助手扫码登录，再回工作台点「刷新数据」。")
        if report["state"] == "empty":
            raise HTTPException(502, "视频号助手的「最近视频」暂时没有可读指标，请确认作品已显示。")
        if report["state"] != "done":
            raise HTTPException(502, "暂未读到视频号助手的「最近视频」，请检查官方页面后重试。")
        return [VideoMetrics.model_validate(row) for row in report["videos"]]
    except subprocess.TimeoutExpired as error:
        raise HTTPException(504, "读取视频号助手超时，请稍后重试。") from error
    except (OSError, ValueError, KeyError) as error:
        raise HTTPException(502, "未能读取视频号助手作品数据，请重试。") from error
    finally:
        metrics_lock.release()


@router.post("/tasks/{task_id}/work-metrics", status_code=201)
def save_metrics(task_id: str, body: VideoMetrics):
    if all(getattr(body, field) is None for field in ("views", "likes", "comments", "shares")):
        raise HTTPException(422, "这条作品没有可读取的指标")
    with Session(engine) as db:
        task = require_published_task(db, task_id)
        values = body.model_dump(exclude={"source", "period"})
        if body.source != "manual":
            if task.platform != "wechat" or not body.title.strip() or not re.fullmatch(
                r"\d{4}年\d{1,2}月\d{1,2}日(?:\s+\d{1,2}:\d{2})?", body.published_at,
            ):
                raise HTTPException(422, "请选择一条有效的视频号作品")
        else:
            values.update(title=task.title, published_at="")
        metric = WorkMetric(id=uuid4().hex, task_id=task_id, observed_at=datetime.now(timezone.utc).isoformat(), **values)
        db.add(metric)
        period = None
        if body.source == "wechat_single_video":
            db.flush()
            period = WorkMetricPeriod(metric_id=metric.id, label=body.period)
            db.add(period)
        db.commit()
        return snapshot(metric, period)
