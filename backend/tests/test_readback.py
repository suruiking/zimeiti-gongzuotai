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
            result = m.poll_publish_queue(request, "1", account_id, True, "ego", m.PUBLISH_WORKER_REVISION)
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
            assert {row["id"] for row in queued}.intersection(ids.values()) == set(ids.values()) - {ids["queued"]}
            with m.Session(engine) as db:
                assert db.get(m.Task, ids["submitting"]).status == "uncertain"
                assert db.get(m.PlatformSync, ids["submitting"]).status == "uncertain"
                assert db.get(m.PlatformSync, ids["syncing"]).status == "failed"
                assert db.get(m.PlatformSync, ids["queued"]).status == "launch_failed"
            assert not retry(ids["queued"]).get("checking", False)
            assert start(ids["queued"])["attempt_id"] != attempts["queued"]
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
            for port in (8000, 5173):
                with patch.dict(m.os.environ, {"WORKBENCH_PORT": str(port)}):
                    result = m.creator_metrics.open_creator_collectors()
                    assert result["windows"] == 1 and result["blocked"] == []
                    assert result["account_ids"] == ["default-douyin"]
                    assert datetime.fromisoformat(result["started_at"]).tzinfo
                    assert m.creator_metrics.collection_requested(port, "")
                    assert m.plan_creator_maintenance(port, set(), {}, {}) == [("", True, [])]
                    assert m.plan_creator_maintenance(port, {""}, {}, {}) == []
                    assert m.creator_metrics.take_collection(port, "")


def test_duplicate_account_ids_preserve_history_without_allowing_new_sync():
    from app import accounts

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    creator = m.creator_metrics
    with patch.object(accounts, "engine", engine), patch.object(creator, "engine", engine), patch.object(m, "engine", engine):
        empty = creator.open_creator_collectors()
        assert empty["windows"] == 0 and "账号管理" in empty["blocked"][0]
        original = accounts.add_account(accounts.NewAccount(platform="bilibili", label="原账号"))
        duplicate = accounts.add_account(accounts.NewAccount(platform="bilibili", label="重复账号"))
        another_platform = accounts.add_account(accounts.NewAccount(platform="douyin", label="其他平台"))
        identity = accounts.AccountIdentity(external_id="account-1", source="manual")
        accounts.set_account_identity(original["id"], identity)
        accounts.set_account_identity(another_platform["id"], identity)
        for source in ("manual", "observed"):
            try:
                accounts.set_account_identity(duplicate["id"], identity.model_copy(update={"source": source}))
            except HTTPException as error:
                assert error.status_code == 409 and error.detail == accounts.ACCOUNT_ID_CONFLICT
            else:
                raise AssertionError("duplicate identity accepted")
        report = creator.CreatorReport(external_id=identity.external_id, status="ok", works=[
            creator.CreatorReading(work_id="BVabcdefghij", title="历史作品", views=9)])
        creator.store_creator_metrics(original["id"], report, "1", original["id"])
        with m.Session(engine) as db:
            db.get(m.PlatformAccount, duplicate["id"]).external_id = identity.external_id
            db.commit()
        listed = {account["id"]: account for account in accounts.list_accounts()}
        assert listed[original["id"]]["identity_conflict"] and listed[duplicate["id"]]["identity_conflict"]
        assert not listed[another_platform["id"]]["identity_conflict"]
        assert not creator.metric_accounts("1", original["id"], "1")
        assert creator.creator_metrics()["works"][0]["account_label"] == "ID account-1（重复登记）"
        with m.Session(engine) as db:
            body = m.PublishContent(asset_id="missing", entries=[
                m.Entry(platform="bilibili", account_id=original["id"], title="demo")])
            checks, _ = m.publishing_checks(db, body, False)
            assert accounts.ACCOUNT_ID_CONFLICT in checks[0]["issues"]
        accounts.set_account_identity(duplicate["id"], identity.model_copy(update={"external_id": "account-2"}))
        assert not any(account["identity_conflict"] for account in accounts.list_accounts())
        assert creator.creator_metrics()["works"][0]["account_label"] == "原账号"


def test_native_schedule_leaves_upload_time_and_aligns_bilibili():
    now = datetime(2026, 12, 24, 1, 41, tzinfo=timezone.utc)
    with patch.object(m, "datetime") as clock:
        clock.now.return_value = now
        near_douyin_limit = now + timedelta(hours=2, minutes=1)
        assert not m.native_schedule_issue("douyin", near_douyin_limit)
        assert "上传余量" in m.native_schedule_issue("douyin", near_douyin_limit, before_upload=True)
        assert "5 分钟间隔" in m.native_schedule_issue("bilibili", near_douyin_limit, before_upload=True)
        common_time = now + timedelta(hours=2, minutes=9)
        for platform in ("douyin", "wechat", "xiaohongshu", "bilibili"):
            assert not m.native_schedule_issue(platform, common_time, before_upload=True)
        reserves = {item["id"]: item["schedule"] for item in m.platforms() if "schedule" in item}
        assert reserves["douyin"]["min_minutes"] == 125
        assert reserves["bilibili"]["step_minutes"] == 5


def test_mixed_native_schedule_keeps_manual_tasks_ready_for_the_official_editor():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    schedule = (now + timedelta(hours=4)).replace(minute=0, second=0, microsecond=0)
    with patch.object(m, "engine", engine), patch.object(m, "DATA") as data:
        (data / "asset.mp4").is_file.return_value = True
        (data / "asset.mp4").stat.return_value.st_size = 10
        with m.Session(engine) as db:
            db.add(m.Asset(id="asset", filename="video.mp4", size=10))
            for platform in ("xiaohongshu", "bilibili"):
                db.add(m.PlatformAccount(id=f"default-{platform}", platform=platform, external_id=platform, label=platform))
            db.commit()
            manual = m.Entry(platform="xiaohongshu", account_id="default-xiaohongshu", title="demo")
            auto = m.Entry(platform="bilibili", account_id="default-bilibili", title="demo", publish_mode="automatic")
            body = m.PublishContent(asset_id="asset", scheduled_at=schedule, entries=[manual, auto])
            checks, _ = m.publishing_checks(db, body, True)
            assert not checks[0]["issues"] and "创作声明" in checks[1]["issues"][0]
            body.entries[1] = auto.model_copy(update={"bilibili_declaration": "内容无需标注"})
            checks, entries = m.publishing_checks(db, body, True)
            assert all(not check["issues"] for check in checks)
            batch, created = m.submit(db, uuid4().hex, "asset", entries, True, scheduled_at=schedule)
            assert created
            tasks = {task["platform"]: task for task in batch["tasks"]}
            for task in tasks.values():
                assert task["native_schedule_at"] == schedule.isoformat()
                assert task["platform_sync"]["status"] == "queued"
            assert tasks["bilibili"]["publish_mode"] == "automatic"
            manual_id = tasks["xiaohongshu"]["id"]
            assert "publish_mode" not in tasks["xiaohongshu"]
        prepared = m.start_sync(manual_id, {"xiaohongshu"}, native_schedule=["xiaohongshu"], manual_schedule=True)
        assert prepared["publish_mode"] == "manual"
        assert prepared["native_schedule_at"] == schedule.isoformat()
        m.finish_sync(manual_id, m.SyncResult(status="ready", message="待确认预约", attempt_id=prepared["attempt_id"]), {"xiaohongshu"})
        assert m.get_official_editor(manual_id, "1", "")["attempt_id"] == prepared["attempt_id"]
        with m.Session(engine) as db:
            manual_bili = body.entries[1].model_copy(update={"publish_mode": "manual"})
            checks, entries = m.publishing_checks(db, body.model_copy(update={"entries": [manual_bili]}), True)
            assert not checks[0]["issues"]
            batch, _ = m.submit(db, uuid4().hex, "asset", entries, True, scheduled_at=schedule)
            bili_id = batch["tasks"][0]["id"]
        request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                           "path": "/api/publish/queue-worker", "headers": []})
        with patch.object(m, "SYNC_WORKERS", {}), patch.object(m, "PUBLISH_WORKER_RELEASES", {}):
            assert bili_id not in {task["id"] for task in m.poll_publish_queue(request, "1", "", False, "ego")}
            assert bili_id in {task["id"] for task in m.poll_publish_queue(request, "1", "", False, "ego", m.PUBLISH_WORKER_REVISION)}
        try:
            m.start_sync(bili_id, {"bilibili"}, native_schedule=["bilibili"], manual_schedule=True)
        except HTTPException as error:
            assert error.status_code == 409 and "创作声明" in error.detail
        else:
            raise AssertionError("old assistant accepted a manual Bilibili declaration")
        prepared = m.start_sync(bili_id, {"bilibili"}, native_schedule=["bilibili"], manual_schedule=True,
                                bilibili_manual_declaration=True)
        assert prepared["publish_mode"] == "manual"
        assert prepared["bilibili_declaration"] == "内容无需标注"


def test_wechat_preflight_checks_short_title_only_for_wechat():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with m.Session(engine) as db:
        checks, _ = m.publishing_checks(db, m.PublishContent(asset_id="asset", entries=[
            m.Entry(platform="wechat", title="卓力格 ZLG-2-2 试机"),
            m.Entry(platform="douyin", title="卓力格 ZLG-2-2 试机"),
        ]), False)
        assert any("短标题" in message for message in checks[0]["issues"])
        assert not any("短标题" in message for message in checks[1]["issues"])
        checks, _ = m.publishing_checks(db, m.PublishContent(asset_id="asset", entries=[
            m.Entry(platform="wechat", title="卓力格 ZLG 2 2：试机"),
        ]), False)
        assert not any("短标题" in message for message in checks[0]["issues"])


def test_new_batch_blocks_only_fresh_login_problems_in_the_bound_profile():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    profile = uuid4().hex
    other_profile = uuid4().hex
    clock = 100.0
    request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                       "path": "/api/batches", "headers": []})
    with patch.object(m, "engine", engine), patch.object(m, "DATA") as data, \
            patch.object(m, "monotonic", return_value=clock), \
            patch.object(m, "SYNC_WORKERS", {(8000, profile): clock, (8000, other_profile): clock}), \
            patch.object(m, "ACCOUNT_LOGIN_REPORTS", {
                (8000, profile): (clock, {"bilibili": "needs_login"}, {}),
                (8000, other_profile): (clock, {"bilibili": "logged_in"}, {"bilibili": "owner"}),
            }):
        (data / "asset.mp4").is_file.return_value = True
        (data / "asset.mp4").stat.return_value.st_size = 10
        with m.Session(engine) as db:
            db.add(m.Asset(id="asset", filename="video.mp4", size=10))
            db.add(m.PlatformAccount(id=profile, platform="bilibili", external_id="owner", label="登录测试"))
            db.commit()
        body = m.Submission(request_id=uuid4(), asset_id="asset", queue_sync=True,
                            entries=[m.Entry(platform="bilibili", account_id=profile, title="demo")])
        assert m.account_login_states(request)[profile] == "needs_login"
        for reported, message in [
            ((clock, {"bilibili": "needs_login"}, {}), "请先登录"),
            ((clock, {"bilibili": "logged_in"}, {"bilibili": "other"}), "请切换到正确账号"),
        ]:
            m.ACCOUNT_LOGIN_REPORTS[(8000, profile)] = reported
            try:
                m.create_batch(body, request, m.BackgroundTasks())
            except HTTPException as error:
                assert error.status_code == 409 and message in error.detail
            else:
                raise AssertionError("unusable account was queued")
        with m.Session(engine) as db:
            assert db.scalar(m.select(m.Batch)) is None
        m.ACCOUNT_LOGIN_REPORTS[(8000, profile)] = (clock - 46, {"bilibili": "needs_login"}, {})
        assert profile not in m.account_login_states(request)
        result = m.create_batch(body, request, m.BackgroundTasks())
        assert result["tasks"][0]["platform_sync"]["status"] == "queued"


def test_single_video_keeps_ready_platforms_when_one_login_fails_and_one_upload_stops():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    platforms = ("douyin", "wechat", "xiaohongshu", "bilibili")
    request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000),
                       "path": "/api/batches", "headers": []})
    with TemporaryDirectory() as temp, patch.object(m, "engine", engine), patch.object(m, "DATA", Path(temp)), \
            patch.object(m, "READBACK_REQUESTS", {}), patch.object(m, "sync_worker_online", return_value=True), \
            patch.object(m, "current_account_login_states", return_value={"default-xiaohongshu": "needs_login"}):
        (Path(temp) / "asset.mp4").write_bytes(b"sample")
        with m.Session(engine) as db:
            db.add(m.Asset(id="asset", filename="video.mp4", size=6))
            db.add_all(m.PlatformAccount(id=f"default-{platform}", platform=platform, external_id="owner", label=platform)
                       for platform in platforms)
            db.commit()
        body = m.Submission(request_id=uuid4(), asset_id="asset", queue_sync=True, allow_partial=True,
                            entries=[m.Entry(platform=platform, account_id=f"default-{platform}", title="同一条视频")
                                     for platform in platforms])
        batch = m.create_batch(body, request, m.BackgroundTasks())
        tasks = {task["platform"]: task["id"] for task in batch["tasks"]}
        assert set(tasks) == {"douyin", "wechat", "bilibili"}
        assert batch["skipped_accounts"][0]["account_id"] == "default-xiaohongshu"
        repeated = m.create_batch(body, request, m.BackgroundTasks())
        assert repeated["id"] == batch["id"]
        assert {task["id"] for task in repeated["tasks"]} == set(tasks.values())
        for platform, task_id in tasks.items():
            attempt = m.start_sync(task_id, m.SYNC_PLATFORMS, "", platform=platform)["attempt_id"]
            m.finish_extension_sync(task_id, m.SyncResult(attempt_id=attempt,
                status="failed" if platform == "bilibili" else "ready", message="upload result"), "")
        assert m.check_publish_tasks(m.PublishCheckRequest(task_ids=[*tasks.values(), tasks["douyin"], "missing"])) == {"queued": 3}
        assert m.READBACK_REQUESTS == {(8000, ""): set(tasks.values())}
        assert m.retry_bound_sync(tasks["bilibili"], request, m.BackgroundTasks(), current_profile="")["checking"]
        with m.Session(engine) as db:
            assert db.get(m.PlatformSync, tasks["douyin"]).status == "ready"
            assert db.get(m.PlatformSync, tasks["wechat"]).status == "ready"
            assert db.get(m.PlatformSync, tasks["bilibili"]).status == "retry_check"
            wechat = db.get(m.PlatformSync, tasks["wechat"])
            wechat.status = "syncing"
            db.commit()
        [(profile, collect, checks)] = m.plan_creator_maintenance(8000, set(), {}, {})
        assert profile == "" and not collect
        assert {key[0] for key in checks} == {tasks["douyin"], tasks["bilibili"]}

        launch_body = body.model_copy(update={"request_id": uuid4()})
        launch_batch = m.create_batch(launch_body, request, m.BackgroundTasks())
        failed_id = next(task["id"] for task in launch_batch["tasks"] if task["platform"] == "douyin")
        attempt = m.start_sync(failed_id, m.SYNC_PLATFORMS, "", platform="douyin")["attempt_id"]
        failure = m.SyncResult(attempt_id=attempt, status="launch_failed", message="上传前无法核对账号")
        m.finish_extension_sync(failed_id, failure, "")
        assert not m.retry_bound_sync(failed_id, request, m.BackgroundTasks(), current_profile="").get("checking")
        with m.Session(engine) as db:
            retried = db.get(m.PlatformSync, failed_id)
            assert retried.status == "queued" and retried.attempt_id != attempt


def test_maintenance_dispatch_on_port_5173():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc).isoformat()
    with patch.object(m, "engine", engine), patch.object(m, "READBACK_REQUESTS", {}), \
            patch.dict(m.os.environ, {"WORKBENCH_PORT": "5173"}):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="default-wechat", platform="wechat", external_id="owner", label="test"))
            db.add(m.Batch(id="batch", request_id=str(uuid4()), asset_id="asset", created_at=now))
            db.add(m.Task(id="task", batch_id="batch", platform="wechat", account_id="default-wechat",
                          title="demo", description="", status="manual"))
            db.add(m.PlatformSync(task_id="task", attempt_id=uuid4().hex, status="ready", message="", updated_at=now))
            db.commit()
        request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 5173),
                           "path": "/api/tasks/task/check-publish", "headers": []})
        assert m.open_publish_check("task", request)["ok"]
        assert m.READBACK_REQUESTS == {(5173, ""): {"task"}}
        assert m.plan_creator_maintenance(8000, set(), {"": float("inf")}, {}) == []
        jobs = m.plan_creator_maintenance(5173, set(), {}, {})
        assert jobs[0][0] == "" and jobs[0][2][0][0] == "task"
        m.READBACK_REQUESTS.clear()
        assert m.retry_bound_sync("task", request, m.BackgroundTasks(), resync=True)["checking"]
        assert m.READBACK_REQUESTS == {(5173, ""): {"task"}}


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
        with m.Session(engine) as db:
            for key in ("manual", "reported"):
                task = db.get(m.Task, key)
                task.status = "submitted"
                task.native_schedule_at = (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat()
            db.commit()
        assert m.mark_platform_deleted("manual")["tasks"][0]["status"] == "deleted"
        assert m.mark_platform_deleted("manual")["tasks"][0]["native_schedule_at"]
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
    check_dual_cover_survives_queue("douyin")


def test_wechat_dual_cover_survives_queue_and_requires_compatible_assistant():
    check_dual_cover_survives_queue("wechat")


def check_dual_cover_survives_queue(platform):
    from app import services

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with TemporaryDirectory() as temp, patch.object(m, "engine", engine), \
            patch.object(m, "DATA", Path(temp)), patch.object(services, "DATA", Path(temp)):
        video, landscape, portrait = (uuid4().hex for _ in range(3))
        for file in (video + ".mp4", landscape + ".cover", portrait + ".cover"):
            (Path(temp) / file).write_bytes(b"fixture")
        account = "default-" + platform
        primary, secondary = (portrait, landscape) if platform == "wechat" else (landscape, portrait)
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account, platform=platform, external_id="owner", label="test"))
            db.add(m.Asset(id=video, filename="video.mp4", size=7))
            for cover in (landscape, portrait):
                db.add(m.CoverAsset(id=cover, filename="cover.jpg", size=7, media_type="image/jpeg"))
            db.commit()
            entry = m.Entry(platform=platform, account_id=account, title="测试", cover_id=primary,
                            cover_orientation="portrait" if platform == "wechat" else "landscape", secondary_cover_id=secondary,
                            cover_target="wechat_profile" if platform == "wechat" else None,
                            publish_mode="automatic" if platform == "wechat" else "manual")
            body = m.PublishContent(asset_id=video, entries=[entry])
            checks, entries = m.publishing_checks(db, body, True)
            assert checks[0]["issues"] == []
            batch, _ = m.submit(db, uuid4().hex, video, entries, queue_sync=True)
            task = batch["tasks"][0]
            assert task["cover"]["id"] == primary and task["secondary_cover"]["id"] == secondary
        options = dict(platform=platform, auto_supported=platform, media_supported=True, douyin_landscape_cover=True,
                       saved_cover_verify=True, wechat_cover_target=True)
        try:
            m.start_sync(task["id"], m.SYNC_PLATFORMS, **options)
        except HTTPException as error:
            assert error.status_code == 409 and "双封面" in error.detail
        else:
            raise AssertionError("old assistant accepted two covers")
        reply = m.start_sync(task["id"], m.SYNC_PLATFORMS,
                             douyin_dual_cover=platform == "douyin", wechat_cover_verify=platform == "wechat", **options)
        assert reply["cover"]["id"] == primary and reply["secondary_cover"]["id"] == secondary
        if platform == "wechat":
            assert reply["cover_target"] == "wechat_profile"


def test_successful_browser_launch_without_current_worker_stops_queue():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    account = "default-douyin"
    now = datetime.now(timezone.utc)
    with (
        patch.object(m, "engine", engine),
        patch.object(m, "SYNC_WORKERS", {}),
        patch.object(m, "PUBLISH_WORKER_RELEASES", {}),
        patch.object(m, "sleep"),
        patch.object(m, "open_registered_account", return_value=False) as launch,
    ):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id=account, platform="douyin", external_id="owner", label="test"))
            for task_id, status in (("queued", "queued"), ("syncing", "syncing")):
                db.add(m.Task(id=task_id, batch_id=task_id, platform="douyin", account_id=account,
                              title=task_id, description="", status="manual"))
                db.add(m.PlatformSync(task_id=task_id, attempt_id=uuid4().hex, status=status,
                                      message="", updated_at=(now - timedelta(minutes=3)).isoformat()))
            db.commit()
        request = Request({"type": "http", "scheme": "http", "server": ("127.0.0.1", 8000), "path": "/", "headers": []})
        assert not m.poll_publish_queue(request, "1", "", False, "ego", "2")
        m.launch_sync_windows("batch", [{"id": key, "account_id": account, "platform": "douyin"} for key in ("queued", "syncing")], 8000)
        launch.assert_called_once()
        with m.Session(engine) as db:
            row = db.get(m.PlatformSync, "queued")
            assert row.status == "launch_failed" and "新版发布队列" in row.message
            assert db.get(m.PlatformSync, "syncing").status == "syncing"
            row.status, row.updated_at = "queued", (now - timedelta(minutes=3)).isoformat()
            db.commit()
            m.fail_disconnected_publish_queue(db)
            assert db.get(m.PlatformSync, "queued").status == "launch_failed"
            row.status, row.updated_at = "queued", (now - timedelta(minutes=3)).isoformat()
            db.commit()
            assert m.poll_publish_queue(request, "1", "", False, "ego", m.PUBLISH_WORKER_REVISION)
            m.fail_disconnected_publish_queue(db)
            assert db.get(m.PlatformSync, "queued").status == "queued"


def test_bilibili_receipt_keeps_reserved_id_while_awaiting_matching_time():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    at = now + timedelta(hours=3)
    key, attempt = uuid4().hex, uuid4().hex
    with patch.object(m, "engine", engine):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="default-bilibili", platform="bilibili", external_id="owner", label="test"))
            db.add(m.Task(id=key, batch_id=key, platform="bilibili", account_id="default-bilibili",
                          publish_mode="automatic", publish_account_id="owner", native_schedule_at=at.isoformat(),
                          title="预约回执", description="", status="manual"))
            db.add(m.PlatformSync(task_id=key, attempt_id=attempt, status="submitting", message="", updated_at=now.isoformat()))
            db.commit()
        bvid = "BV1234567890"
        m.finish_extension_sync(key, m.SyncResult(attempt_id=attempt, status="uncertain", message="回执待核实", work_id=bvid), "")
        assert m.get_publish_readback(key, "1", "")["work_id"] == bvid
        for status, observed in [("submitted", at + timedelta(minutes=5)), ("published", now)]:
            try:
                m.save_publish_readback(key, m.PublishReadback(work_id=bvid, attempt_id=attempt,
                    status=status, observed_at=observed), "1", "")
            except HTTPException as error:
                assert error.status_code == 409
            else:
                raise AssertionError("incorrect Bilibili schedule was accepted")
        m.save_publish_readback(key, m.PublishReadback(work_id=bvid, attempt_id=attempt,
            status="submitted", observed_at=at), "1", "")
        with m.Session(engine) as db:
            task = db.get(m.Task, key)
            assert task.status == "submitted" and task.platform_work_id == bvid


def test_receipt_priority_and_schedule_transition():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    with patch.object(m, "engine", engine), patch.object(m, "READBACK_REQUESTS", {}), \
            patch.object(m.creator_metrics, "collection_profiles_due", return_value=set()):
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="default-wechat", platform="wechat", external_id="owner", label="test"))
            for key, status, age, offset in [
                    ("old", "manual", 40, None), ("old2", "manual", 45, None), ("old3", "manual", 50, None),
                    ("receipt", "uncertain", 55, 300), ("new", "uncertain", 2, None),
                    ("reserved", "submitted", 90, 300), ("due", "submitted", 95, -20),
                    ("settling", "submitted", 100, -2), ("done", "published", 105, -60)]:
                db.add(m.Batch(id=key, request_id=str(uuid4()), asset_id="asset", created_at=now.isoformat()))
                db.add(m.Task(id=key, batch_id=key, platform="wechat", account_id="default-wechat",
                              publish_mode="manual" if status == "manual" else "automatic",
                              native_schedule_at=(now + timedelta(seconds=offset)).isoformat() if offset else None,
                              publish_account_id="owner", title=key, description="text", status=status))
                db.add(m.PlatformSync(task_id=key, attempt_id=key, status="ready" if status == "manual" else
                                      "uncertain" if status == "uncertain" else "submitted", message="",
                                      updated_at=(now - timedelta(seconds=age)).isoformat()))
            db.commit()
        backoff = {("due", "due", "submitted", "submitted", "reserved"): (4, float("inf"))}
        def checks():
            return m.plan_creator_maintenance(8000, set(), {}, backoff)[0][2]
        first = checks()
        assert [item[0] for item in first] == ["receipt", "due", "old"]
        assert not backoff
        backoff.update({key: (1, float("inf")) for key in first[:2]})
        assert {item[0] for item in checks()} == {"old", "old2", "old3"}
        m.READBACK_REQUESTS[(8000, "")] = {"reserved"}
        assert checks()[0][0] == "reserved"
        assert [m.readback_delay("receipt", n) for n in range(6)] == [20, 45, 120, 600, 3600, 3600]
        assert m.readback_delay("due", 0) == 20 and m.readback_delay("manual", 0) == 120
        m.READBACK_REQUESTS.clear()
        with m.Session(engine) as db:
            db.add(m.PlatformAccount(id="zz-profile", platform="douyin", external_id="other", label="other"))
            db.commit()
        with patch.object(m.creator_metrics, "COLLECTION_REQUESTS", {}):
            m.creator_metrics.request_collection(8000, "zz-profile")
            jobs = m.plan_creator_maintenance(8000, set(), {}, backoff)
            assert jobs[0] == ("zz-profile", True, [])
            assert jobs[1][0] == "" and jobs[1][2]
            m.creator_metrics.request_collection(8000, "")
            assert m.plan_creator_maintenance(8000, set(), {}, backoff)[0] == ("", True, [])


if __name__ == "__main__":
    test_receipt_priority_and_schedule_transition()
    test_readbacks()
    test_manual_readback()
    test_creator_metrics_resolves_review_by_account_and_work_id()
    test_edit_failed_native_schedule()
    test_edit_failed_native_schedule("cover_pending")
    test_recover_manual_native_schedule()
    test_recover_failed_sync_all_platforms()
    test_interrupted_publish_and_retry()
    test_successful_browser_launch_without_current_worker_stops_queue()
    test_bilibili_receipt_keeps_reserved_id_while_awaiting_matching_time()
    test_recovery_after_database_reconnect()
    test_publish_record_pagination_and_collector_requests()
    test_duplicate_account_ids_preserve_history_without_allowing_new_sync()
    test_maintenance_dispatch_on_port_5173()
    test_native_schedule_leaves_upload_time_and_aligns_bilibili()
    test_mixed_native_schedule_keeps_manual_tasks_ready_for_the_official_editor()
    test_wechat_preflight_checks_short_title_only_for_wechat()
    test_new_batch_blocks_only_fresh_login_problems_in_the_bound_profile()
    test_single_video_keeps_ready_platforms_when_one_login_fails_and_one_upload_stops()
    test_douyin_dual_cover_survives_queue_and_requires_compatible_assistant()
    test_wechat_dual_cover_survives_queue_and_requires_compatible_assistant()
    for platform in ("douyin", "bilibili", "wechat", "xiaohongshu"):
        test_platform_deleted_preserves_history_and_rejects_inference_from_missing_rows(platform)
    print("readback checks passed")
