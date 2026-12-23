from app import main as m
from app.services import Base
from sqlalchemy import create_engine
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from fastapi import HTTPException
from unittest.mock import patch
from starlette.requests import Request
from fastapi import BackgroundTasks
from pathlib import Path
from tempfile import TemporaryDirectory


def test_readbacks():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc).isoformat()
    with patch.object(m, "engine", engine):
        for platform, work in [('douyin','1'*18), ('bilibili','BV'+'Z'*10),
                               ('xiaohongshu','e'*24), ('wechat','a/'+'Z'*55)]:
            account = 'default-' + platform
            with m.Session(engine) as db:
                db.add(m.PlatformAccount(id=account, platform=platform, external_id="owner", label="test"))
                ids = [uuid4().hex for _ in range(2)]
                for key in ids:
                    db.add(m.Task(id=key, batch_id=key, platform=platform, account_id=account,
                                  publish_mode='automatic', publish_account_id="owner", title="demo",
                                  description="text", status="uncertain"))
                    db.add(m.PlatformSync(task_id=key, attempt_id=key, status="uncertain", message="", updated_at=now))
                db.commit()
            key = ids[0]
            assert m.get_publish_readback(key, '1', '')['account_id'] == 'owner'
            body = m.PublishReadback(work_id=work, status="review", observed_at=now)
            for candidate, profile in [(body,"wrong"), (body.model_copy(update={"observed_at":None}), ""),
                                       (body.model_copy(update={"work_id":"bad"}),"")]:
                try:
                    m.save_publish_readback(key, candidate, '1', profile)
                except HTTPException as err:
                    assert err.status_code in (409,422)
                else:
                    raise AssertionError("invalid work accepted")
            try:
                m.save_publish_readback(key, body, '1', '')
            except HTTPException as err:
                assert err.status_code == 409
            else:
                raise AssertionError("ambiguous tasks accepted")
            with m.Session(engine) as db:
                db.get(m.Task, ids[1]).title = "other"
                db.commit()
            m.save_publish_readback(key, body, '1', '')
            body.status = "published"
            m.save_publish_readback(key, body, '1', '')
            with m.Session(engine) as db:
                item = db.get(m.Task,key)
                assert item.status == 'published' and item.platform_work_id == work
                assert item.url.endswith("/" + work) if platform != "wechat" else not item.url
            for duplicate in ids:
                try:
                    m.save_publish_readback(duplicate, body, '1', '')
                except HTTPException as err:
                    assert err.status_code == 409
                else:
                    raise AssertionError("duplicate accepted")


def test_manual_readback():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    created = now - timedelta(days=1)
    task_id, account_id, batch_id, asset_id = (uuid4().hex for _ in range(4))
    request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                       "path": "/api/publish/readback-worker", "headers": []})
    with patch.object(m, "engine", engine), patch.object(m, "READBACK_REQUESTS", {}), patch.object(m, "EDITOR_COMMANDS", {}):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account_id, platform="douyin", external_id="owner", label="test"))
            db.add(m.Asset(id=asset_id, filename="fixture.mp4", size=1))
            db.add(m.Batch(id=batch_id, request_id=str(uuid4()), asset_id=asset_id, created_at=created.isoformat()))
            db.add(m.Task(id=task_id, batch_id=batch_id, platform="douyin", account_id=account_id,
                          publish_mode="manual", title="demo", description="text", status="manual"))
            db.add(m.PlatformSync(task_id=task_id, attempt_id=uuid4().hex, status="ready", message="",
                                  updated_at=(created + timedelta(minutes=2)).isoformat()))
            db.commit()
        context = m.get_publish_readback(task_id, "1", account_id)
        assert context["manual"] and context["account_id"] == "owner"
        assert [row["id"] for row in m.poll_publish_readbacks(request, "1", account_id)] == [task_id]
        assert m.poll_publish_readbacks(request, "1", "") == []
        def complete_editor(_):
            result = m.poll_publish_queue(request, "1", account_id, True, "ego")
            assert result["editors"][0]["task_id"] == task_id
            m.complete_editor_command(result["editors"][0]["id"], m.EditorCommandResult(ok=True), request, "1", account_id)
        with patch.object(m, "sync_worker_online", return_value=True), patch.object(m, "sleep", side_effect=complete_editor):
            assert m.request_official_editor(task_id, request)["ok"]
        work_id = "2" * 18
        for time, profile in [(created - timedelta(hours=1), account_id), (now, "")]:
            try:
                m.save_publish_readback(task_id, m.PublishReadback(work_id=work_id, status="published",
                    observed_at=time), "1", profile)
            except HTTPException as error:
                assert error.status_code == 409
            else:
                raise AssertionError("invalid manual readback accepted")
        body = m.PublishReadback(work_id=work_id, status="published", observed_at=created + timedelta(hours=12))
        m.save_publish_readback(task_id, body, "1", account_id)
        with m.Session(engine) as db:
            task = db.get(m.Task, task_id)
            assert task.status == "published" and task.platform_work_id == work_id
            assert task.url.endswith(work_id) and db.get(m.PlatformSync, task_id).status == "submitted"
        assert m.poll_publish_readbacks(request, "1", account_id) == []


def test_creator_metrics_resolves_review_by_account_and_work_id():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    creator = m.creator_metrics
    now = datetime.now(timezone.utc)
    submitted = (now - timedelta(minutes=5)).isoformat()
    account_id = "default-xiaohongshu"
    work_id = "a" * 24

    with patch.object(creator, "engine", engine):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account_id, platform="xiaohongshu", external_id="owner", label="test"))
            tasks = {
                "exact": (work_id, "", "owner"),
                "same_title": ("", "", "owner"),
                "wrong_owner": (work_id, "", "previous-owner"),
                "future": ("b" * 24, (now + timedelta(days=1)).isoformat(), "owner"),
            }
            for key, (receipt, scheduled, owner) in tasks.items():
                db.add(m.Task(id=key, batch_id=key, platform="xiaohongshu", account_id=account_id,
                              title="demo", description="", status="review", platform_work_id=receipt,
                              publish_account_id=owner, native_schedule_at=scheduled))
                db.add(m.PlatformSync(task_id=key, attempt_id=key, status="submitted", message="", updated_at=submitted))
            db.commit()
        report = creator.CreatorReport(external_id="owner", status="ok", works=[
            creator.CreatorReading(work_id=receipt, title="demo", published_at=now.isoformat(), views=3)
            for receipt in (work_id, "b" * 24)
        ])
        assert creator.store_creator_metrics(account_id, report, "1", "")["count"] == 2
        with m.Session(engine) as db:
            task = db.get(m.Task, "exact")
            assert task.status == "published" and task.url.endswith(work_id)
            assert all(db.get(m.Task, key).status == "review" for key in tasks if key != "exact")
            task.status = "review"
            db.commit()
            creator.reconcile_collected_publications(db)
            assert task.status == "published"


def test_edit_failed_native_schedule(sync_status="failed"):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    old_time = (now - timedelta(hours=1)).isoformat()
    new_time = now + timedelta(hours=2)
    task_id, batch_id, asset_id = (uuid4().hex for _ in range(3))
    account_id = "default-xiaohongshu"
    with patch.object(m, "engine", engine):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account_id, platform="xiaohongshu", external_id="owner", label="test"))
            db.add(m.Asset(id=asset_id, filename="fixture.mp4", size=1))
            db.add(m.Batch(id=batch_id, request_id=str(uuid4()), asset_id=asset_id, created_at=now.isoformat()))
            db.add(m.Task(id=task_id, batch_id=batch_id, platform="xiaohongshu", account_id=account_id,
                          publish_mode="automatic", publish_account_id="owner", native_schedule_at=old_time,
                          title="original", description="", status="manual"))
            db.add(m.PlatformSync(task_id=task_id, attempt_id=uuid4().hex, status="syncing", message="syncing",
                                  updated_at=now.isoformat()))
            db.commit()
            attempt = db.get(m.PlatformSync, task_id).attempt_id
        m.finish_extension_sync(task_id, m.SyncResult(attempt_id=attempt, status=sync_status, message="待处理"), "")
        if sync_status == "cover_pending":
            assert m.get_official_editor(task_id, "1", "")["attempt_id"] == attempt
            assert m.get_publish_readback(task_id, "1", "")["manual"]
            with m.Session(engine) as db:
                assert db.get(m.Task, task_id).status == "manual"
        edit = m.DraftCopyEdit(title="updated", previous={"title": "original"},
                              previous_scheduled_at=old_time, scheduled_at=new_time)
        try:
            m.edit_draft_copy(task_id, edit.model_copy(update={"scheduled_at": now + timedelta(minutes=10)}))
        except HTTPException as error:
            assert error.status_code == 422
        else:
            raise AssertionError("accepted a schedule inside the platform's minimum lead time")
        updated = m.edit_draft_copy(task_id, edit)["tasks"][0]
        assert updated["title"] == "updated" and updated["native_schedule_at"] == new_time.isoformat()
        assert updated["platform_sync"]["status"] == "copy_changed"
        try:
            m.edit_draft_copy(task_id, edit)
        except HTTPException as error:
            assert error.status_code == 409
        else:
            raise AssertionError("accepted a stale edit")
        with m.Session(engine) as db:
            db.get(m.PlatformSync, task_id).status = "uncertain"
            db.commit()
        try:
            m.edit_draft_copy(task_id, edit.model_copy(update={
                "previous": m.DraftCopy(title="updated"), "previous_scheduled_at": new_time.isoformat(),
            }))
        except HTTPException as error:
            assert error.status_code == 409
        else:
            raise AssertionError("accepted an edit while the platform result was unknown")


def test_recover_manual_native_schedule():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    at = (now + timedelta(hours=1)).replace(second=0, microsecond=0)
    account = "default-xiaohongshu"
    task_id, old_id, asset = (uuid4().hex for _ in range(3))
    with patch.object(m, "engine", engine):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account, platform="xiaohongshu", external_id="owner", label="test"))
            db.add(m.Asset(id=asset, filename="sample.mp4", size=1))
            for key, schedule in [(task_id, at), (old_id, at - timedelta(minutes=20))]:
                db.add(m.Batch(id=key, request_id=str(uuid4()), asset_id=asset, created_at=now.isoformat()))
                db.add(m.Task(id=key, batch_id=key, platform="xiaohongshu", account_id=account,
                              publish_mode="automatic", publish_account_id="owner", status="manual",
                              native_schedule_at=schedule.isoformat(), title="测试", description=""))
                db.add(m.PlatformSync(task_id=key, attempt_id=uuid4().hex, status="failed",
                                      message="平台预约未提交。请核对", updated_at=now.isoformat()))
            db.commit()
        assert m.get_publish_readback(task_id, "1", "")["recover_schedule"]
        observed = m.PublishReadback(work_id="a" * 24, status="submitted", observed_at=at)
        try:
            m.save_publish_readback(old_id, observed, "1", "")
        except HTTPException as error:
            assert error.status_code == 409
        else:
            raise AssertionError("matched the wrong reservation")
        assert m.save_publish_readback(task_id, observed, "1", "")["ok"]
        with m.Session(engine) as db:
            assert db.get(m.Task, task_id).status == "submitted"
            assert db.get(m.Task, old_id).status == "manual"
            assert db.get(m.PlatformSync, task_id).status == "submitted"


def test_recover_failed_sync_all_platforms():
    now = datetime.now(timezone.utc)
    scheduled = now + timedelta(hours=2)
    for platform, work_id in [("douyin", "7" * 19), ("bilibili", "BV1234567890"),
                              ("wechat", "w" * 32), ("xiaohongshu", "b" * 24)]:
        engine = create_engine("sqlite://")
        Base.metadata.create_all(engine)
        account = "default-" + platform
        request = Request({"type":"http", "scheme":"http", "server":("127.0.0.1",8000),
                           "path":"/api/publish/readback-worker", "headers":[]})
        with patch.object(m, "engine", engine), patch.object(m, "READBACK_REQUESTS", {}):
            asset, immediate, reservation = (uuid4().hex for _ in range(3))
            with m.Session(engine) as db:
                db.add(m.PlatformAccount(id=account, platform=platform, external_id="owner", label="test"))
                db.add(m.Asset(id=asset, filename="sample.mp4", size=1))
                for key, title, at in [(immediate, "立即", scheduled), (reservation, "预约", None)]:
                    db.add(m.Batch(id=key, request_id=str(uuid4()), asset_id=asset, created_at=(now-timedelta(minutes=2)).isoformat()))
                    db.add(m.Task(id=key, batch_id=key, platform=platform, account_id=account,
                                  publish_mode="automatic", publish_account_id="owner", status="manual",
                                  native_schedule_at=at.isoformat() if at else None, title=title, description=""))
                    db.add(m.PlatformSync(task_id=key, attempt_id=key, status="failed", message="同步遇到错误", updated_at=now.isoformat()))
                db.commit()
            assert {item["id"] for item in m.poll_publish_readbacks(request,"1","")} == {immediate,reservation}
            observed = m.PublishReadback(work_id=work_id, status="published", observed_at=now, attempt_id=immediate)
            m.save_publish_readback(immediate, observed,"1","")
            scheduled_work = ("8" * 19 if platform == "douyin" else "BV0987654321" if platform == "bilibili"
                              else "i" * 32 if platform == "wechat" else "c" * 24)
            observed = m.PublishReadback(work_id=scheduled_work,status="submitted",observed_at=scheduled,
                                         platform_created_at=now,attempt_id=reservation)
            try:
                m.save_publish_readback(reservation, observed.model_copy(update={"attempt_id":immediate}),"1","")
            except HTTPException as error:
                assert error.status_code == 409
            else:
                raise AssertionError("accepted stale sync attempt")
            m.save_publish_readback(reservation,observed,"1","")
            with m.Session(engine) as db:
                assert db.get(m.Task,immediate).status == "published"
                assert db.get(m.Task,immediate).native_schedule_at is None
                assert db.get(m.Task,reservation).status == "submitted"
                assert db.get(m.Task,reservation).native_schedule_at == scheduled.isoformat()


def test_interrupted_publish_and_retry():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                       "path": "/api/publish/readback-worker", "headers": []})

    def rejected(action):
        try:
            action()
        except HTTPException as error:
            assert error.status_code == 409
        else:
            raise AssertionError("unsafe retry accepted")

    with TemporaryDirectory() as temp, patch.object(m, "engine", engine), patch.object(m, "DATA", Path(temp)), \
            patch.object(m, "READBACK_REQUESTS", {}), patch.object(m, "sync_worker_online", return_value=True):
        for platform, work_id in [('douyin', '9' * 18), ('bilibili', 'BV' + '9' * 10),
                                  ('xiaohongshu', '9' * 24), ('wechat', 'a/' + '9' * 55)]:
            account = 'default-' + platform
            asset = uuid4().hex
            (Path(temp) / f"{asset}.mp4").write_bytes(b"sample")
            ids = {state: uuid4().hex for state in ("submitting", "syncing", "queued", "no_match", "late")}
            attempts = {state: uuid4().hex for state in ids}
            with m.Session(engine) as db:
                db.add(m.PlatformAccount(id=account, platform=platform, external_id="owner", label="test"))
                db.add(m.Asset(id=asset, filename="fixture.mp4", size=6))
                for state, key in ids.items():
                    db.add(m.Batch(id=key, request_id=str(uuid4()), asset_id=asset, created_at=(now - timedelta(hours=1)).isoformat()))
                    db.add(m.Task(id=key, batch_id=key, platform=platform, account_id=account,
                                  publish_mode="automatic", publish_account_id="owner", title=state,
                                  description="", status="manual"))
                    sync_state = "submitting" if state in {"no_match", "late"} else state
                    expired = now - timedelta(minutes=3 if sync_state == "submitting" else 50)
                    db.add(m.PlatformSync(task_id=key, attempt_id=attempts[state], status=sync_state,
                                          message="interrupted", updated_at=expired.isoformat()))
                db.commit()

            def retry(key, **kwargs):
                return m.retry_bound_sync(key, request, BackgroundTasks(), current_profile="", **kwargs)

            def start(key):
                return m.start_sync(key, m.SYNC_PLATFORMS, "", platform, platform, media_supported=True)

            queued = m.poll_publish_readbacks(request, "1", "")
            assert all(key in {row["id"] for row in queued} for key in ids.values())
            with m.Session(engine) as db:
                assert db.get(m.Task, ids["submitting"]).status == "uncertain"
                assert db.get(m.PlatformSync, ids["submitting"]).status == "uncertain"
                assert db.get(m.PlatformSync, ids["syncing"]).status == "failed"
                assert db.get(m.PlatformSync, ids["queued"]).status == "failed"
            # A restart, direct retry or another dispatch cannot issue a second submission.
            key = ids["submitting"]
            rejected(lambda: start(key))
            rejected(lambda: m.claim_publish_dispatch(key, m.PublishDispatch(attempt_id=attempts["submitting"], account_id="owner"), "1", ""))
            assert retry(key)["checking"]
            rejected(lambda: start(key))
            m.save_publish_readback(key, m.PublishReadback(work_id=work_id, status="published",
                observed_at=now - timedelta(minutes=2), attempt_id=attempts["submitting"]), "1", "")
            rejected(lambda: retry(key))
            rejected(lambda: start(key))

            # A sync interrupted before dispatch may have been published by the operator.
            key = ids["syncing"]
            assert retry(key)["checking"]
            manual_id = {"douyin": "6" * 18, "bilibili": "BV" + "6" * 10,
                         "xiaohongshu": "6" * 24, "wechat": "a/" + "6" * 55}[platform]
            m.save_publish_readback(key, m.PublishReadback(work_id=manual_id, status="review",
                observed_at=now - timedelta(minutes=2), attempt_id=attempts["syncing"]), "1", "")
            rejected(lambda: retry(key))
            rejected(lambda: start(key))

            # A missing or ambiguous result never queues an upload on its own.
            key = ids["no_match"]
            attempt = attempts["no_match"]
            assert retry(key)["checking"]
            m.save_readback_note(key, m.ReadbackNote(message="network error", attempt_id=attempt), "1", "")
            rejected(lambda: retry(key, confirm_retry=attempt))
            rejected(lambda: start(key))
            m.save_readback_note(key, m.ReadbackNote(message="not found", attempt_id=attempt, completed=True), "1", "")
            with m.Session(engine) as db:
                assert db.get(m.PlatformSync, key).status == "retry_confirm"
                assert db.get(m.Task, key).status == "uncertain"
            rejected(lambda: retry(key, confirm_retry=uuid4().hex))
            rejected(lambda: start(key))
            assert retry(key, confirm_retry=attempt)["ok"]
            rejected(lambda: retry(key, confirm_retry=attempt))
            new_attempt = start(key)["attempt_id"]
            assert new_attempt != attempt
            rejected(lambda: start(key))
            rejected(lambda: m.save_readback_note(key, m.ReadbackNote(message="old result", attempt_id=attempt, completed=True), "1", ""))
            m.claim_publish_dispatch(key, m.PublishDispatch(attempt_id=new_attempt, account_id="owner"), "1", "")
            rejected(lambda: m.claim_publish_dispatch(key, m.PublishDispatch(attempt_id=new_attempt, account_id="owner"), "1", ""))
            if platform == "douyin":
                m.finish_extension_sync(key, m.SyncResult(attempt_id=new_attempt, status="submitted",
                    message="duplicate receipt", work_id=work_id), "")
                with m.Session(engine) as db:
                    assert db.get(m.Task, key).status == "uncertain"
                    assert not db.get(m.Task, key).platform_work_id
                    assert db.get(m.Task, ids["submitting"]).platform_work_id == work_id

            # A delayed valid receipt may still resolve the original attempt after timeout.
            key = ids["late"]
            late_id = {"douyin": "8" * 18, "bilibili": "BV" + "8" * 10,
                       "xiaohongshu": "8" * 24, "wechat": "a/" + "8" * 55}[platform]
            try:
                m.finish_extension_sync(key, m.SyncResult(attempt_id=attempts["late"], status="submitted",
                    message="wrong format", work_id="bad"), "")
            except HTTPException as error:
                assert error.status_code == 422
            else:
                raise AssertionError("invalid receipt work ID was accepted")
            m.finish_extension_sync(key, m.SyncResult(attempt_id=attempts["late"], status="submitted",
                message="late receipt", work_id=late_id), "")
            with m.Session(engine) as db:
                assert db.get(m.Task, key).status == "submitted"
                assert db.get(m.Task, key).platform_work_id == late_id
                assert db.get(m.PlatformSync, key).status == "submitted"
            rejected(lambda: start(key))


def test_recovery_after_database_reconnect():
    now = datetime.now(timezone.utc)
    scheduled_at = (now + timedelta(hours=2)).replace(second=0, microsecond=0)
    task_id, attempt_id, asset_id = (uuid4().hex for _ in range(3))
    with TemporaryDirectory() as temp:
        database = f"sqlite:///{Path(temp).as_posix()}/restart.db"
        engine = create_engine(database)
        Base.metadata.create_all(engine)
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="default-xiaohongshu", platform="xiaohongshu", external_id="owner", label="test"))
            db.add(m.Asset(id=asset_id, filename="fixture.mp4", size=1))
            db.add(m.Batch(id=task_id, request_id=str(uuid4()), asset_id=asset_id, created_at=(now - timedelta(minutes=5)).isoformat()))
            db.add(m.Task(id=task_id, batch_id=task_id, account_id="default-xiaohongshu", platform="xiaohongshu",
                          title="scheduled", description="", status="manual", publish_mode="automatic",
                          publish_account_id="owner", native_schedule_at=scheduled_at.isoformat()))
            db.add(m.PlatformSync(task_id=task_id, attempt_id=attempt_id, status="submitting", message="interrupted",
                                  updated_at=(now - timedelta(minutes=3)).isoformat()))
            db.commit()
        engine.dispose()
        reopened = create_engine(database)
        try:
            with patch.object(m, "engine", reopened), patch.object(m, "READBACK_REQUESTS", {}):
                request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                                   "path": "/api/publish/readback-worker", "headers": []})
                pending = m.poll_publish_readbacks(request, "1", "")
                assert pending[0]["id"] == task_id
                result = m.get_batch(task_id)["tasks"][0]
                assert result["status"] == "uncertain" and result["platform_sync"]["status"] == "uncertain"
                assert m.get_publish_readback(task_id, "1", "")["attempt_id"] == attempt_id
                receipt = m.PublishReadback(work_id="7" * 24, status="submitted", observed_at=scheduled_at, attempt_id=attempt_id)
                assert m.save_publish_readback(task_id, receipt, "1", "")["ok"]
                try:
                    m.retry_bound_sync(task_id, request, BackgroundTasks())
                except HTTPException as error:
                    assert error.status_code == 409
                else:
                    raise AssertionError("confirmed reservation was queued again")
                result = m.get_batch(task_id)["tasks"][0]
                assert result["status"] == "submitted" and result["native_schedule_at"] == scheduled_at.isoformat()
        finally:
            reopened.dispose()


def test_publish_record_pagination_and_collector_requests():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    with patch.object(m, "engine", engine):
        with m.Session(engine) as db:
            for i in range(45):
                key = f"batch-{i:02d}"
                db.add(m.Asset(id=key, filename=f"clip-{i}.mp4", size=1))
                db.add(m.Batch(id=key, request_id=key, asset_id=key, created_at=(now + timedelta(minutes=i)).isoformat()))
                db.add(m.Task(id=key, batch_id=key, platform="xiaohongshu" if i % 2 else "douyin",
                              title="设备%目录" if i == 0 else f"标题{i}", description="", status="published"))
                if i == 44:
                    db.add(m.DeletedBatch(batch_id=key))
            db.commit()
        def records(page=1, platform="", status="", search=""):
            return m.list_publish_records(page, 20, platform, status, search)
        first, second, third = records(), records(2), records(3)
        assert first["total"] == second["total"] == third["total"] == 44
        ids = [row["id"] for result in (first, second, third) for row in result["items"]]
        assert len(ids) == len(set(ids)) == 44 and ids[-1] == "batch-00"
        assert records(99)["page"] == 3
        assert records(search="设备%目录")["items"][0]["id"] == "batch-00"
        assert records(search="%")["total"] == 1
        assert records(platform="douyin", status="published", search="clip-0")["total"] == 1
        assert records(platform="xiaohongshu", search="设备%目录")["total"] == 0

    request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                       "path": "/api/creator-metrics/claim", "headers": []})
    with patch.object(m.creator_metrics, "COLLECTION_REQUESTS", {}):
        m.creator_metrics.request_collection(8000, "profile-a")
        assert m.creator_metrics.collection_requested(8000, "profile-a")
        assert not m.creator_metrics.take_collection(8000, "profile-b")
        assert m.creator_metrics.take_collection(8000, "profile-a")
        assert not m.creator_metrics.take_collection(8000, "profile-a")
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="default-douyin", platform="douyin", external_id="owner", label="online"))
            db.commit()
        with patch.object(m.creator_metrics, "engine", engine), patch.object(m, "engine", engine):
            result = m.creator_metrics.open_creator_collectors()
            assert result == {"windows": 1, "blocked": []}
            assert m.creator_metrics.collection_requested(8000, "")
            assert m.plan_creator_maintenance(8000, set(), {}, {}) == [("", True, [])]
            assert m.plan_creator_maintenance(8000, {""}, {}, {}) == []


def test_platform_deleted_preserves_history_and_rejects_inference_from_missing_rows(platform="xiaohongshu"):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    creator = m.creator_metrics
    now = datetime.now(timezone.utc).isoformat()
    account = "default-" + platform
    def identifier(n):
        return {"xiaohongshu": n * 24, "douyin": n * 18, "bilibili": "BV" + n * 10, "wechat": "v/" + n * 55}[platform]
    with patch.object(m, "engine", engine), patch.object(creator, "engine", engine):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account, platform=platform, external_id="owner", label="test"))
            db.add(m.Asset(id="asset", filename="clip.mp4", size=1))
            for key, work_id in zip(("manual", "reported", "missing"), map(identifier, "123")):
                db.add(m.Batch(id=key, request_id=key, asset_id="asset", created_at=now))
                db.add(m.Task(id=key, batch_id=key, platform=platform, account_id=account, publish_account_id="owner",
                              title=key, description="", status="published", platform_work_id=work_id, url="https://example.test/work"))
            db.commit()
        works = [creator.CreatorReading(work_id=identifier(char), title=char, views=3) for char in "1234"]
        creator.store_creator_metrics(account, creator.CreatorReport(external_id="owner", status="ok", works=works), "1", "")
        creator.store_creator_metrics(account, creator.CreatorReport(external_id="owner", status="empty", works=[]), "1", "")
        assert all(m.get_batch(key)["tasks"][0]["status"] == "published" for key in ("manual", "reported", "missing"))
        assert m.mark_platform_deleted("manual")["tasks"][0]["status"] == "deleted"
        creator.store_creator_metrics(account, creator.CreatorReport(external_id="owner", status="unavailable", works=[],
            deleted_work_ids=[identifier("2"), identifier("4")]), "1", "")
        assert m.get_batch("reported")["tasks"][0]["status"] == "deleted"
        assert not m.get_batch("reported")["tasks"][0]["url"]
        assert m.get_batch("missing")["tasks"][0]["status"] == "published"
        creator.store_creator_metrics(account, creator.CreatorReport(external_id="owner", status="ok", works=works), "1", "")
        assert [work["work_id"] for work in creator.creator_metrics()["works"]] == [identifier("3")]
        assert m.list_publish_records(1, 20, "", "history", "")["total"] == 3
        with m.Session(engine) as db:
            assert len(db.scalars(m.select(creator.CreatorSnapshot)).all()) == 4


def test_douyin_dual_cover_survives_queue_and_requires_compatible_assistant():
    from app import services

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with TemporaryDirectory() as temp, patch.object(m, "engine", engine), \
            patch.object(m, "DATA", Path(temp)), patch.object(services, "DATA", Path(temp)):
        video, landscape, portrait = (uuid4().hex for _ in range(3))
        for file in (video + ".mp4", landscape + ".cover", portrait + ".cover"):
            (Path(temp) / file).write_bytes(b"fixture")
        account = "default-douyin"
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account, platform="douyin", external_id="owner", label="test"))
            db.add(m.Asset(id=video, filename="video.mp4", size=7))
            for cover in (landscape, portrait):
                db.add(m.CoverAsset(id=cover, filename="cover.jpg", size=7, media_type="image/jpeg"))
            db.commit()
            entry = m.Entry(platform="douyin", account_id=account, title="测试", cover_id=landscape,
                            cover_orientation="landscape", secondary_cover_id=portrait)
            body = m.PublishContent(asset_id=video, entries=[entry])
            checks, entries = m.publishing_checks(db, body, True)
            assert checks[0]["issues"] == []
            batch, _ = m.submit(db, uuid4().hex, video, entries, queue_sync=True)
            task = batch["tasks"][0]
            assert task["cover"]["id"] == landscape and task["secondary_cover"]["id"] == portrait
        options = dict(platform="douyin", media_supported=True, douyin_landscape_cover=True)
        try:
            m.start_sync(task["id"], m.SYNC_PLATFORMS, **options)
        except HTTPException as error:
            assert error.status_code == 409 and "双封面" in error.detail
        else:
            raise AssertionError("old assistant accepted two covers")
        reply = m.start_sync(task["id"], m.SYNC_PLATFORMS, douyin_dual_cover=True, **options)
        assert reply["cover"]["id"] == landscape and reply["secondary_cover"]["id"] == portrait


if __name__ == "__main__":
    test_readbacks()
    test_manual_readback()
    test_creator_metrics_resolves_review_by_account_and_work_id()
    test_edit_failed_native_schedule()
    test_edit_failed_native_schedule("cover_pending")
    test_recover_manual_native_schedule()
    test_recover_failed_sync_all_platforms()
    test_interrupted_publish_and_retry()
    test_recovery_after_database_reconnect()
    test_publish_record_pagination_and_collector_requests()
    test_douyin_dual_cover_survives_queue_and_requires_compatible_assistant()
    for platform in ("douyin", "bilibili", "wechat", "xiaohongshu"):
        test_platform_deleted_preserves_history_and_rejects_inference_from_missing_rows(platform)
    print("readback checks passed")
